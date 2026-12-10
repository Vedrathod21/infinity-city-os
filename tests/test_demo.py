"""Runs the full simulated pilot and asserts the invariants that matter."""
import pytest

from demo.run_demo import run


@pytest.fixture(scope="module")
def res(tmp_path_factory):
    return run(tmp_path_factory.mktemp("demo") / "out", seed=2026)


def test_no_non_pothole_reaches_the_map(res):
    assert res["intake"]["non_pothole_accepted_onto_map"] == 0


def test_abuse_controls(res):
    i = res["intake"]
    assert i["blurry_rejected"] == i["blurry_total"] and i["outside_area_rejected"] == i["outside_area_total"]
    assert i["replays_rejected"] == i["replays_total"] and i["garbage_rejected"] == 1
    assert i["spam_burst"]["rate_limited"] > 0


def test_duplicate_grouping_quality(res):
    g = res["grouping"]
    assert g["pairwise_precision"] >= 0.95 and g["pairwise_recall"] >= 0.9
    assert g["problems_created"] == g["ground_truth_potholes"]
    assert g["close_pair_12m_kept_separate"]


def test_priority_tracks_severity(res):
    assert res["priority"]["spearman_priority_vs_true_severity"] > 0.5


def test_accountability_workflow(res):
    w = res["workflow"]
    assert all(w["fraud_attempts"].values()) and w["crew_self_verification_blocked"]
    assert w["honest_repairs_passing_system_check"] == 6
    assert w["reopened_then_verified"] == "VERIFIED_COMPLETE" and w["recurrence_new_problem"]
    assert set(w["outcomes"].values()) == {"VERIFIED_COMPLETE", "REOPENED", "REPAIR_CLAIMED"}


def test_federation_and_audit(res):
    assert res["federation"]["tampered_bundle_rejected"] and res["federation"]["imported_by_peer"] == res["federation"]["bundle_problems"]
    assert res["audit_chain"]["ok"]


def test_artifacts_written(tmp_path):
    out = tmp_path / "o"
    run(out, seed=7)
    for f in ("dashboard.html", "results.json", "open_data.geojson", "open311.json", "samples/synthetic_contact_sheet.jpg"):
        assert (out / f).stat().st_size > 500
    html = (out / "dashboard.html").read_text()
    assert "ICOS_SNAPSHOT" in html and "#C8A96B" in html.upper() or "--cd-gold" in html
