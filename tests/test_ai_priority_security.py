import json
from pathlib import Path

import numpy as np
import pytest

from icos import duplicates, synth
from icos.classifier import FEATURE_NAMES, PotholeClassifier, level_for_score, extract_features
from icos.errors import AuthError, Forbidden, RateLimited
from icos.priority import WEIGHTS, PriorityInputs, compute_priority, evidence_strength
from icos.security import RateLimiter, make_token, require_role, verify_token
from icos.store import Store

# ---------------- classifier ----------------
@pytest.fixture(scope="module")
def clf():
    return PotholeClassifier.load()


def test_weights_file_consistent(clf):
    w = json.loads((Path(__file__).parent.parent / "icos" / "model_weights.json").read_text())
    assert w["feature_names"] == FEATURE_NAMES
    assert len(w["coef"]) == len(w["mean"]) == len(w["std"]) == len(FEATURE_NAMES)
    assert "synthetic" in w["model_version"]


def test_heldout_fresh_seeds_accuracy(clf):
    """Fresh seeds, never used in training. SYNTHETIC data: regression guard only."""
    rng = np.random.default_rng(424242)
    correct = total = 0
    per = {}
    for kind in synth.KINDS:
        for _ in range(25):
            scene = int(rng.integers(7_000_000, 8_000_000))
            kw = {"severity": float(rng.uniform(0.0, 1.0)), "irregular": float(rng.uniform(0.1, 0.35))} if kind == "pothole" else {}
            img = synth.render(kind, scene, int(rng.integers(0, 2**31)), **synth.random_shot_params(rng), **kw)
            ok = (clf.predict(img).label == "pothole") == (kind == "pothole")
            correct += ok
            total += 1
            per[kind] = per.get(kind, 0) + ok
    assert correct / total >= 0.90, per
    assert per["pothole"] >= 22 and per["shadow"] >= 23 and per["clean"] >= 24


def test_severity_increases_with_defect_size(clf):
    def mean_sev(sev):
        return np.mean([clf.predict(synth.render("pothole", 900 + i, i, severity=sev)).severity_score for i in range(8)])
    lo, mid, hi = mean_sev(0.2), mean_sev(0.55), mean_sev(0.95)
    assert lo < mid < hi


def test_clean_road_uses_rule_path(clf):
    d = clf.predict(synth.render("clean", 31, 1))
    assert d.label == "no_pothole" and d.severity == "none" and "rule" in d.features


def test_level_boundaries():
    assert [level_for_score(s) for s in (0.1, 0.3, 0.6, 0.9)] == ["low", "medium", "high", "critical"]


def test_feature_vector_shape():
    vec, info = extract_features(synth.render("pothole", 2, 2))
    assert vec.shape == (len(FEATURE_NAMES),) and info["area_ratio"] > 0.01


# ---------------- duplicates ----------------
def test_duplicate_scoring_cases():
    same_place_no_img = duplicates.match_score(0.0, 10, 10, None, [])
    assert same_place_no_img.is_duplicate and same_place_no_img.score == pytest.approx(0.55)
    far = duplicates.match_score(80.0, 10, 10, 0, [0])
    assert not far.is_duplicate and far.geo == 0.0          # image identity cannot override distance
    near_unrelated = duplicates.match_score(10.0, 10, 10, 0, [int("5" * 16, 16)])
    assert not near_unrelated.is_duplicate
    near_similar = duplicates.match_score(10.0, 10, 10, 0b1111, [0b1110])
    assert near_similar.is_duplicate


def test_poor_gps_widens_radius():
    assert duplicates.search_radius(40, 40) > duplicates.search_radius(5, 5)
    assert duplicates.search_radius(500, 500) == duplicates.search_radius(30, 30)  # capped


# ---------------- priority ----------------
def base_inp(**kw):
    d = dict(lat=23.0361, lon=72.5601, severity_score=0.5, n_reporters=1, mean_confidence=0.9,
             age_days=5, prior_repairs_nearby=0)
    d.update(kw)
    return PriorityInputs(**d)


def test_weights_sum_to_one():
    assert sum(WEIGHTS.values()) == pytest.approx(1.0)


def test_priority_monotonic_in_each_factor():
    base = compute_priority(base_inp())["score"]
    assert compute_priority(base_inp(severity_score=0.9))["score"] > base
    assert compute_priority(base_inp(n_reporters=4))["score"] > base
    assert compute_priority(base_inp(age_days=40))["score"] > base
    assert compute_priority(base_inp(prior_repairs_nearby=2))["score"] > base
    assert compute_priority(base_inp(field_confirmed=True))["score"] > base


def test_priority_road_class_and_poi_effect():
    arterial = compute_priority(base_inp(lat=23.0390, lon=72.5602))      # on Arterial-1
    lane = compute_priority(base_inp(lat=23.0375, lon=72.5617))          # on Lane-1
    assert arterial["road"]["class"] == "arterial" and lane["road"]["class"] == "lane"
    assert arterial["score"] > lane["score"]
    near_school = compute_priority(base_inp(lat=23.0398, lon=72.5610))
    assert near_school["factors"]["safety_risk"] > compute_priority(base_inp(lat=23.0345, lon=72.5577))["factors"]["safety_risk"]


def test_priority_bounds_and_explainability():
    lo = compute_priority(base_inp(severity_score=0, n_reporters=0, age_days=0, mean_confidence=0))
    hi = compute_priority(base_inp(lat=23.0390, lon=72.5602, severity_score=1, age_days=999,
                                   prior_repairs_nearby=9, field_confirmed=True))
    assert 0 <= lo["score"] < hi["score"] <= 100
    assert sum(hi["contributions"].values()) == pytest.approx(hi["score"], abs=0.05)
    assert hi["explanation"] and hi["weights_status"] == "initial-untuned"


def test_evidence_strength():
    assert evidence_strength(1, 1.0, False) == pytest.approx(0.5)
    assert evidence_strength(3, 1.0, False) == pytest.approx(0.875)
    assert evidence_strength(1, 0.2, True) == 1.0


# ---------------- security ----------------
SECRET = b"unit-test-secret"


def test_token_roundtrip_and_tamper():
    t = make_token(SECRET, "asha", "citizen", ttl_s=60, now=1000)
    assert verify_token(SECRET, t, now=1010) == {"user": "asha", "role": "citizen"}
    payload, sig = t.split(".")
    forged = make_token(b"other-secret", "asha", "admin", ttl_s=60, now=1000)
    for bad in (t[:-2] + "xx", forged, payload + "." + sig[::-1], "garbage", ""):
        with pytest.raises(AuthError):
            verify_token(SECRET, bad, now=1010)
    with pytest.raises(AuthError):
        verify_token(SECRET, t, now=1061)          # expired


def test_role_enforcement():
    ident = {"user": "u", "role": "citizen"}
    require_role(ident, "citizen", "admin")
    with pytest.raises(Forbidden):
        require_role(ident, "admin")
    with pytest.raises(ValueError):
        make_token(SECRET, "u", "superuser")


def test_rate_limiter_window():
    rl = RateLimiter(3, 100)
    for i in range(3):
        rl.check("a", 10 + i)
    with pytest.raises(RateLimited):
        rl.check("a", 20)
    rl.check("b", 20)                 # other user unaffected
    rl.check("a", 200)                # window slid


# ---------------- audit chain ----------------
def test_audit_chain_detects_tamper_and_deletion(tmp_path):
    s = Store(tmp_path / "s")
    for i in range(6):
        s.append_event(100.0 + i, "u", "t", f"S{i}", {"i": i})
    assert s.verify_chain() == {"ok": True, "length": 6, "head": s.verify_chain()["head"], "broken_at": None}
    s.exec("UPDATE events SET payload='{\"i\":99}' WHERE seq=3")
    assert s.verify_chain()["broken_at"] == 3
    s2 = Store(tmp_path / "s2")
    for i in range(5):
        s2.append_event(1.0 + i, "u", "t", "S", {"i": i})
    s2.exec("DELETE FROM events WHERE seq=2")
    assert not s2.verify_chain()["ok"]


def test_ids_are_sequential_and_images_content_addressed(tmp_path):
    s = Store(tmp_path / "x")
    assert [s.next_id("P") for _ in range(3)] == ["P-000001", "P-000002", "P-000003"]
    a = s.save_image(b"abc")
    assert a == s.save_image(b"abc") and s.load_image_bytes(a) == b"abc"
