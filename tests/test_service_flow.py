import json

import pytest

from icos import synth
from icos.errors import Conflict, Forbidden, RateLimited, ValidationError
from icos.service import ASSIGNED, CLAIMED, DONE, OPEN, REOPENED, CityNode

from .conftest import LAT, LON, photo


def sub(node, user, lat=LAT, lon=LON, img=None, acc=8.0, **kw):
    return node.submit_report(user=user, device="d-" + user, image_bytes=img or photo("pothole", 1),
                              lat=lat, lon=lon, accuracy_m=acc, **kw)


# ---------------- intake & rejection rules ----------------
def test_first_report_opens_problem(node):
    r = sub(node, "u1")
    assert r["decision"] == "accepted" and r["new_problem"] and r["problem_id"] == "P-000001"
    p = node.problem_detail("P-000001")
    assert p["status"] == OPEN and p["trust"] == "UNVERIFIED" and p["n_reporters"] == 1
    assert 0 < p["priority"] <= 100 and p["road_name"]


def test_same_pothole_two_citizens_merges_and_confirms(node):
    sub(node, "u1")
    r2 = sub(node, "u2", lat=LAT + 0.00004, lon=LON + 0.00003)       # ~6 m away, same place
    assert not r2["new_problem"] and r2["problem_id"] == "P-000001" and r2["match"]["is_duplicate"]
    p = node.problem_detail("P-000001")
    assert p["n_reports"] == 2 and p["n_reporters"] == 2
    assert p["trust"] == "CONFIRMED" and p["trust_basis"] == "multiple_independent_reporters"


def test_same_citizen_cannot_inflate_evidence(node):
    for _ in range(3):
        sub(node, "u1")
    p = node.problem_detail("P-000001")
    assert p["n_reports"] == 3 and p["n_reporters"] == 1 and p["trust"] == "UNVERIFIED"


def test_distinct_nearby_pothole_with_different_image_stays_separate(node):
    sub(node, "u1")
    r = sub(node, "u2", lat=LAT + 0.00011, lon=LON, img=photo("pothole", 77))   # ~12 m, other scene
    assert r["new_problem"] and r["problem_id"] == "P-000002"


def test_far_report_is_new_problem(node):
    sub(node, "u1")
    r = sub(node, "u2", lat=LAT + 0.002, lon=LON, img=photo("pothole", 1))
    assert r["new_problem"]


def test_exact_image_replay_rejected(node):
    img = photo("pothole", 1)
    assert sub(node, "u1", img=img)["decision"] == "accepted"
    r = sub(node, "u2", img=img, lat=LAT + 0.01)        # replay even from another user/place
    assert r["decision"] == "rejected" and r["reasons"] == ["duplicate_image_submission"]


def test_outside_area_rejected(node):
    r = sub(node, "u1", lat=23.0700, lon=72.6500)
    assert r["decision"] == "rejected" and r["reasons"] == ["outside_service_area"]


def test_blurry_and_dark_images_rejected_with_reasons(node):
    r = sub(node, "u1", img=photo("pothole", 1, blur_sigma=7))
    assert r["decision"] == "rejected" and "image_too_blurry" in r["reasons"]
    r = sub(node, "u1", img=photo("pothole", 1, brightness=0.08))
    assert "image_too_dark" in r["reasons"]


def test_garbage_bytes_rejected_not_crash(node):
    r = sub(node, "u1", img=b"definitely not a jpeg")
    assert r["decision"] == "rejected" and r["reasons"] == ["image_undecodable"]


def test_non_pothole_objects_not_added_to_map(node):
    for kind in ("clean", "shadow", "patch"):
        r = sub(node, "u1", img=photo(kind, 4))
        assert r["decision"] in ("rejected", "needs_review") and r["problem_id"] is None
    assert node.list_problems() == []


@pytest.mark.parametrize("kw", [dict(lat=95.0), dict(lon="abc"), dict(acc=-1), dict(lat=0.0, lon=0.0),
                                dict(captured_at=1_800_000_000 - 3 * 86400),
                                dict(captured_at=1_800_000_000 + 3600)])
def test_malformed_inputs_raise_validation(node, kw):
    with pytest.raises(ValidationError):
        sub(node, "u1", **kw)


def test_rate_limit_applies_to_all_attempts(tmp_path, clock):
    n = CityNode(tmp_path / "rl", clock=clock, rate_limit=(3, 3600.0))
    for _ in range(3):
        n.submit_report(user="spam", device="d", image_bytes=b"junk", lat=LAT, lon=LON)
    with pytest.raises(RateLimited):
        n.submit_report(user="spam", device="d", image_bytes=b"junk", lat=LAT, lon=LON)
    n.submit_report(user="other", device="d", image_bytes=b"junk", lat=LAT, lon=LON)


def test_needs_review_flow(node, monkeypatch):
    from icos.classifier import Detection
    real = node.clf.predict

    def uncertain(img):
        return Detection("no_pothole", 0.55, "none", 0.0, None, "stub")
    monkeypatch.setattr(node.clf, "predict", uncertain)
    r = sub(node, "u1")
    assert r["decision"] == "needs_review" and node.list_problems() == []
    monkeypatch.setattr(node.clf, "predict", real)
    out = node.review_report(r["report_id"], "admin1", approve=True)
    assert out["decision"] == "accepted" and node.problem_detail(out["problem_id"])["n_reports"] == 1
    with pytest.raises(Conflict):
        node.review_report(r["report_id"], "admin1", approve=True)


# ---------------- priority responds to evidence & time ----------------
def test_priority_rises_with_more_reporters_and_age(node, clock):
    sub(node, "u1")
    p0 = node.problem_detail("P-000001")["priority"]
    sub(node, "u2", lat=LAT + 0.00002)
    p1 = node.problem_detail("P-000001")["priority"]
    assert p1 > p0
    clock.advance(days=30)
    node.refresh_all()
    assert node.problem_detail("P-000001")["priority"] > p1


# ---------------- repair workflow ----------------
def setup_assigned(node, crew="crew1"):
    sub(node, "u1", img=photo("pothole", 1, severity=0.8))
    sub(node, "u2", lat=LAT + 0.00002, img=photo("pothole", 1, severity=0.8))
    node.assign("P-000001", "admin1", crew)
    return node.problem_detail("P-000001")


def after_img(kind="patch", scene=1):
    return photo(kind, scene)


def test_state_machine_illegal_transitions(node):
    setup_assigned(node)
    with pytest.raises(Conflict):
        node.verify("P-000001", "ver1", "fixed")              # not claimed yet
    with pytest.raises(Conflict):
        node.feedback("P-000001", "u9", "fixed")
    with pytest.raises(Forbidden):
        node.claim_repair("P-000001", "otherCrew", after_img(), LAT, LON)


def test_repair_with_unfixed_pothole_photo_fails_system_check(node):
    p = setup_assigned(node)
    r = node.claim_repair("P-000001", "crew1", photo("pothole", 1, severity=0.8), p["lat"], p["lon"])
    assert not r["system_check_pass"] and not r["checks"]["defect_no_longer_detected"]
    assert r["status"] == ASSIGNED


def test_repair_photo_from_wrong_place_fails(node):
    p = setup_assigned(node)
    r = node.claim_repair("P-000001", "crew1", photo("clean", 555), p["lat"], p["lon"])
    assert not r["checks"]["same_scene_as_before"] and r["status"] == ASSIGNED


def test_repair_from_far_away_fails(node):
    p = setup_assigned(node)
    r = node.claim_repair("P-000001", "crew1", after_img(), p["lat"] + 0.002, p["lon"])
    assert not r["checks"]["location_within_40m"] and r["status"] == ASSIGNED


def test_full_lifecycle_field_verified(node, clock):
    p = setup_assigned(node)
    clock.advance(days=3)
    r = node.claim_repair("P-000001", "crew1", after_img(), p["lat"], p["lon"], notes="cold-mix patch")
    assert r["system_check_pass"] and r["status"] == CLAIMED
    with pytest.raises(Forbidden):                                   # crew cannot verify own work
        node.verify("P-000001", "crew1", "fixed")
    out = node.verify("P-000001", "ver1", "fixed")
    assert out["status"] == DONE and out["verification_basis"] == "field_verifier" and out["verified_by"] == "ver1"
    ev = [e["type"] for e in node.problem_detail("P-000001")["timeline"]]
    assert ev.count("status_change") == 3 and "repair_submitted" in ev
    assert node.store.verify_chain()["ok"]


def test_verifier_rejection_reopens_and_reassign_works(node):
    p = setup_assigned(node)
    node.claim_repair("P-000001", "crew1", after_img(), p["lat"], p["lon"])
    out = node.verify("P-000001", "ver1", "not_fixed")
    assert out["status"] == REOPENED and out["reopened_count"] == 1
    assert node.assign("P-000001", "admin1", "crew2")["status"] == ASSIGNED


def test_community_quorum_verifies_repair(node):
    p = setup_assigned(node)
    node.claim_repair("P-000001", "crew1", after_img(), p["lat"], p["lon"])
    assert node.feedback("P-000001", "c1", "fixed")["status"] == CLAIMED       # 1 vote is not enough
    with pytest.raises(Conflict):
        node.feedback("P-000001", "c1", "fixed")                               # one vote per citizen
    out = node.feedback("P-000001", "c2", "fixed")
    assert out["status"] == DONE and out["verification_basis"] == "community_quorum"


def test_community_quorum_reopens(node):
    p = setup_assigned(node)
    node.claim_repair("P-000001", "crew1", after_img(), p["lat"], p["lon"])
    node.feedback("P-000001", "c1", "not_fixed")
    assert node.feedback("P-000001", "c2", "not_fixed")["status"] == REOPENED


def test_fresh_pothole_report_at_claimed_site_reopens(node):
    p = setup_assigned(node)
    node.claim_repair("P-000001", "crew1", after_img(), p["lat"], p["lon"])
    r = sub(node, "u3", lat=p["lat"], lon=p["lon"], img=photo("pothole", 1, severity=0.8))
    assert r["problem_id"] == "P-000001"
    assert node.problem_detail("P-000001")["status"] == REOPENED


def test_recurrence_after_verified_repair_creates_new_higher_priority_problem(node, clock):
    p = setup_assigned(node)
    node.claim_repair("P-000001", "crew1", after_img(), p["lat"], p["lon"])
    node.verify("P-000001", "ver1", "fixed")
    clock.advance(days=20)
    r = sub(node, "u5", lat=p["lat"], lon=p["lon"], img=photo("pothole", 1, severity=0.8))
    assert r["new_problem"] and r["problem_id"] == "P-000002"          # completed problems never absorb new reports
    pd = node.problem_detail("P-000002")
    assert pd["priority_detail"]["factors"]["recurrence"] > 0


def test_field_confirm_raises_trust(node):
    sub(node, "u1")
    out = node.field_confirm("P-000001", "ver1")
    assert out["trust"] == "CONFIRMED" and out["trust_basis"] == "field_verifier"


# ---------------- privacy / open data ----------------
def test_public_view_leaks_no_identities(node):
    setup_assigned(node)
    blob = json.dumps(node.geojson())
    for secret in ("u1", "u2", "crew1", "d-u1", "image_path", "assigned_to", "device"):
        assert secret not in blob
    f = node.geojson()["features"][0]
    assert set(f["properties"]) == {"id", "category", "status", "severity", "priority", "trust", "trust_basis",
                                    "n_reporters", "first_seen", "last_seen", "road", "verification_basis",
                                    "reopened_count"}
    assert f["geometry"]["type"] == "Point" and f["properties"]["status"] == ASSIGNED


def test_exif_not_persisted_in_stored_image(node, tmp_path):
    import cv2, io
    from PIL import Image
    im = Image.fromarray(cv2.cvtColor(synth.render("pothole", 1, 3, severity=0.6), cv2.COLOR_BGR2RGB))
    ex = Image.Exif()
    ex[0x010F] = "PhoneMakerXYZ"
    buf = io.BytesIO()
    im.save(buf, "JPEG", exif=ex, quality=90)
    r = sub(node, "u1", img=buf.getvalue())
    assert r["decision"] == "accepted"
    for f in (node.store.dir / "images").iterdir():
        assert b"PhoneMakerXYZ" not in f.read_bytes()


def test_audit_log_detects_tampering_of_workflow_history(node):
    setup_assigned(node)
    assert node.store.verify_chain()["ok"]
    node.store.exec("UPDATE events SET actor='attacker' WHERE type='status_change'")
    assert not node.store.verify_chain()["ok"]
