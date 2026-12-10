"""End-to-end SIMULATION of the Ahmedabad pothole pilot.

Everything here is synthetic: procedurally generated photos, simulated citizens,
simulated crews, an invented time-line. Ground truth is known, so pipeline
behaviour (grouping, rejection, verification) can be MEASURED - but the numbers
describe this simulator, not real Ahmedabad roads.

Usage:  python -m demo.run_demo [--out demo/output] [--seed 2026]
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
import math
import shutil
import tempfile
import time
from pathlib import Path

import cv2
import numpy as np
from scipy.stats import spearmanr

from icos import city_data, federation, synth
from icos.errors import RateLimited, ValidationError
from icos.geo import from_local_xy, haversine_m, to_local_xy
from icos.service import CityNode

ROOT = Path(__file__).resolve().parent.parent
T0 = 1_800_000_000.0
DAY = 86400.0


class SimClock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


def _sample_on_roads(rng, n, min_sep=45.0, close_pair=True):
    lat0, lon0 = city_data.PILOT_AREA.center
    segs = []
    for r in city_data.ROADS:
        for a, b in zip(r["line"], r["line"][1:]):
            L = haversine_m(*a, *b)
            segs.append((a, b, L * (3.0 if r["class"] == "arterial" else 2.0 if r["class"] == "collector" else 1.0)))
    w = np.array([s[2] for s in segs])
    w /= w.sum()
    pts = []
    while len(pts) < n:
        a, b, _ = segs[int(rng.choice(len(segs), p=w))]
        t = float(rng.uniform(0.05, 0.95))
        lat, lon = a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])
        x, y = to_local_xy(lat, lon, lat0, lon0)
        x, y = x + rng.normal(0, 2.0), y + rng.normal(0, 2.0)
        lat, lon = from_local_xy(x, y, lat0, lon0)
        if all(haversine_m(lat, lon, p[0], p[1]) >= min_sep for p in pts):
            pts.append((lat, lon))
    if close_pair:   # two DIFFERENT potholes ~12 m apart: stress test for over-merging
        x, y = to_local_xy(*pts[0], lat0, lon0)
        pts.append(from_local_xy(x, y + 12.0, lat0, lon0))
    return pts


def _noisy(rng, lat, lon, sigma_m):
    lat0, lon0 = lat, lon
    return from_local_xy(rng.normal(0, sigma_m), rng.normal(0, sigma_m), lat0, lon0)


def run(out_dir: Path, seed: int = 2026, n_potholes: int = 14) -> dict:
    out_dir = Path(out_dir)
    if out_dir.exists():
        shutil.rmtree(out_dir)
    (out_dir / "samples").mkdir(parents=True)
    rng = np.random.default_rng(seed)
    clock = SimClock(T0)
    work = Path(tempfile.mkdtemp(prefix="icos_demo_"))
    node = CityNode(work / "node", clock=clock, rate_limit=(25, 3600.0))
    citizens = [f"citizen{i:02d}" for i in range(1, 31)]

    gt = []   # ground truth potholes
    for i, (lat, lon) in enumerate(_sample_on_roads(rng, n_potholes)):
        gt.append({"id": i, "lat": lat, "lon": lon, "scene": 5000 + i,
                   "severity": float(rng.uniform(0.1, 1.0)), "irregular": float(rng.uniform(0.12, 0.3))})

    # ---------------- build the stream of submissions ----------------
    events = []   # (time, kind, payload)
    for g in gt:
        k = int(rng.choice([1, 1, 2, 2, 3, 4, 5]))
        who = rng.choice(citizens, size=k, replace=(k > len(citizens)))
        for c in who:
            lat, lon = _noisy(rng, g["lat"], g["lon"], 4.0)
            img = synth.render("pothole", g["scene"], int(rng.integers(0, 2**31)), severity=g["severity"],
                               irregular=g["irregular"], **synth.random_shot_params(rng))
            events.append((float(rng.uniform(0, 9 * DAY)), "pothole",
                           dict(gt=g["id"], user=str(c), lat=lat, lon=lon, acc=float(rng.uniform(4, 12)), img=synth.to_jpeg(img))))
    for kind, n in (("clean", 3), ("shadow", 3), ("manhole", 3), ("patch", 3), ("crack", 2)):
        for _ in range(n):
            lat, lon = _noisy(rng, *city_data.PILOT_AREA.center, 150.0)
            img = synth.render(kind, int(rng.integers(100_000, 900_000)), int(rng.integers(0, 2**31)))
            events.append((float(rng.uniform(0, 9 * DAY)), kind,
                           dict(gt=None, user=str(rng.choice(citizens)), lat=lat, lon=lon, acc=8.0, img=synth.to_jpeg(img))))
    for _ in range(4):
        g = gt[int(rng.integers(len(gt)))]
        img = synth.render("pothole", g["scene"], int(rng.integers(0, 2**31)), severity=g["severity"], blur_sigma=7.0)
        events.append((float(rng.uniform(0, 9 * DAY)), "blurry", dict(gt=None, user=str(rng.choice(citizens)),
                       lat=g["lat"], lon=g["lon"], acc=8.0, img=synth.to_jpeg(img))))
    for _ in range(3):
        img = synth.render("pothole", 777, int(rng.integers(0, 2**31)), severity=0.7)
        events.append((float(rng.uniform(0, 9 * DAY)), "outside_area",
                       dict(gt=None, user=str(rng.choice(citizens)), lat=23.0700, lon=72.6400, acc=8.0, img=synth.to_jpeg(img))))
    events.sort(key=lambda e: e[0])
    replay_src = next(e for e in events if e[1] == "pothole")
    for dt in (3 * 3600, 9 * 3600, 20 * 3600):          # exact re-uploads of an earlier photo
        events.append((replay_src[0] + dt + 1, "replay", dict(replay_src[2], gt=None, user="citizen30")))
    events.append((2 * DAY, "garbage", dict(gt=None, user="citizen29", lat=city_data.PILOT_AREA.center[0],
                                              lon=city_data.PILOT_AREA.center[1], acc=8.0, img=b"not-an-image")))
    events.sort(key=lambda e: e[0])

    # ---------------- run intake ----------------
    log, timings = [], []
    for t, kind, e in events:
        clock.t = T0 + t
        t1 = time.perf_counter()
        try:
            res = node.submit_report(user=e["user"], device="sim", image_bytes=e["img"], lat=e["lat"], lon=e["lon"],
                                     accuracy_m=e["acc"])
        except (RateLimited, ValidationError) as ex:
            res = {"decision": "error", "reasons": [ex.code], "problem_id": None, "report_id": None}
        timings.append((time.perf_counter() - t1) * 1000)
        log.append({"kind": kind, "gt": e["gt"], "decision": res["decision"], "reasons": res.get("reasons", []),
                    "problem_id": res.get("problem_id"), "report_id": res.get("report_id")})

    # spammer burst (rate limiting)
    clock.t = T0 + 9.5 * DAY
    burst = {"sent": 0, "rate_limited": 0}
    for i in range(40):
        burst["sent"] += 1
        try:
            node.submit_report(user="spam01", device="bot", image_bytes=bytes([i]) * 50,
                               lat=23.04, lon=72.56)
        except RateLimited:
            burst["rate_limited"] += 1
        except ValidationError:
            pass

    clock.t = T0 + 10 * DAY
    node.refresh_all()

    # ---------------- metrics: intake ----------------
    def by(kind):
        return [r for r in log if r["kind"] == kind]

    accepted = [r for r in log if r["decision"] == "accepted"]
    pot = by("pothole")
    non_pot_kinds = ("clean", "shadow", "manhole", "patch", "crack")
    false_pos = [r for r in log if r["kind"] in non_pot_kinds and r["decision"] == "accepted"]
    intake = {
        "events_total": len(log),
        "pothole_photos": len(pot),
        "pothole_photos_accepted": sum(r["decision"] == "accepted" for r in pot),
        "pothole_photos_rejected_or_review": sum(r["decision"] != "accepted" for r in pot),
        "pothole_photo_miss_reasons": dict(Counter(x for r in pot if r["decision"] != "accepted"
                                                   for x in (r["reasons"] or [r["decision"]]))),
        "non_pothole_photos": sum(len(by(k)) for k in non_pot_kinds),
        "non_pothole_accepted_onto_map": len(false_pos),
        "non_pothole_decisions": {d: sum(1 for r in log if r["kind"] in non_pot_kinds and r["decision"] == d)
                                  for d in ("accepted", "needs_review", "rejected")},
        "blurry_rejected": sum(r["decision"] == "rejected" for r in by("blurry")), "blurry_total": len(by("blurry")),
        "outside_area_rejected": sum(r["decision"] == "rejected" for r in by("outside_area")), "outside_area_total": len(by("outside_area")),
        "replays_rejected": sum(r["decision"] == "rejected" for r in by("replay")), "replays_total": len(by("replay")),
        "garbage_rejected": sum(r["decision"] == "rejected" for r in by("garbage")),
        "spam_burst": burst,
    }

    # grouping quality (pairwise), on accepted true-pothole reports
    acc_pot = [r for r in accepted if r["gt"] is not None]
    tp = fp = fn = 0
    for i in range(len(acc_pot)):
        for j in range(i + 1, len(acc_pot)):
            same_gt = acc_pot[i]["gt"] == acc_pot[j]["gt"]
            same_pb = acc_pot[i]["problem_id"] == acc_pot[j]["problem_id"]
            tp += same_gt and same_pb
            fp += (not same_gt) and same_pb
            fn += same_gt and (not same_pb)
    gt_with_reports = len({r["gt"] for r in acc_pot})
    problems_created = len({r["problem_id"] for r in accepted})
    grouping = {"ground_truth_potholes": len(gt), "ground_truth_with_accepted_report": gt_with_reports,
                "problems_created": problems_created,
                "pairwise_precision": round(tp / max(tp + fp, 1), 4), "pairwise_recall": round(tp / max(tp + fn, 1), 4),
                "pair_tp_fp_fn": [tp, fp, fn]}
    # the deliberately close pair (last two gt entries are gt[0] and the extra one)
    close_a, close_b = 0, len(gt) - 1
    pa = {r["problem_id"] for r in acc_pot if r["gt"] == close_a}
    pb = {r["problem_id"] for r in acc_pot if r["gt"] == close_b}
    grouping["close_pair_12m_kept_separate"] = bool(pa and pb and pa.isdisjoint(pb))

    # priority sanity: correlation of priority with ground-truth severity
    prob_gt = {}
    for r in acc_pot:
        prob_gt.setdefault(r["problem_id"], []).append(r["gt"])
    pri, sev = [], []
    for pid, gts in prob_gt.items():
        maj = max(set(gts), key=gts.count)
        pri.append(node.problem_detail(pid)["priority"])
        sev.append(gt[maj]["severity"])
    rho = float(spearmanr(pri, sev).statistic) if len(pri) > 2 else float("nan")
    priority = {"spearman_priority_vs_true_severity": round(rho, 4), "n": len(pri),
                "note": "Sanity check only: priority also depends on road class, safety exposure, evidence and age."}

    # ---------------- repair & verification workflow ----------------
    clock.t = T0 + 11 * DAY
    ranked = node.list_problems()
    to_fix = [p["id"] for p in ranked[:10]]
    for i, pid in enumerate(to_fix):
        node.assign(pid, "admin01", f"crew{(i % 3) + 1:02d}")
    scene_of = {}
    for pid, gts in prob_gt.items():
        scene_of[pid] = gt[max(set(gts), key=gts.count)]["scene"]
    wf = {"assigned": len(to_fix), "fraud_attempts": {}, "outcomes": {}}
    crew_of = {pid: node.problem_detail(pid)["assigned_to"] for pid in to_fix}

    def claim(pid, img, dlat=0.0):
        p = node.problem_detail(pid)
        return node.claim_repair(pid, crew_of[pid], synth.to_jpeg(img), p["lat"] + dlat, p["lon"], 8.0)

    def good_after(pid):
        return synth.render("patch", scene_of[pid], int(rng.integers(0, 2**31)))

    # attempts that SHOULD fail
    a = claim(to_fix[0], synth.render("pothole", scene_of[to_fix[0]], 1, severity=0.8))   # "repair" photo still shows pothole
    b = claim(to_fix[1], synth.render("clean", 987_654, 2))                               # photo of another place
    c = claim(to_fix[2], good_after(to_fix[2]), dlat=0.003)                               # crew ~330 m away
    wf["fraud_attempts"] = {"still_shows_pothole_blocked": not a["system_check_pass"],
                            "wrong_place_blocked": not b["system_check_pass"],
                            "crew_too_far_blocked": not c["system_check_pass"]}
    # honest repairs
    results = {pid: claim(pid, good_after(pid)) for pid in to_fix}
    inconclusive = [pid for pid, r in results.items() if r["scene_similarity"] is None]
    honest = [pid for pid in to_fix if results[pid]["system_check_pass"]][:6]
    wf["honest_repairs_attempted"] = len(results)
    wf["honest_repairs_inconclusive_too_little_background"] = len(inconclusive)
    results = {pid: results[pid] for pid in honest}
    wf["honest_repairs_passing_system_check"] = sum(r["system_check_pass"] for r in results.values())
    clock.t = T0 + 13 * DAY
    outcomes = {}
    outcomes[honest[0]] = node.verify(honest[0], "verifier01", "fixed")["status"]
    outcomes[honest[1]] = node.verify(honest[1], "verifier01", "fixed")["status"]
    outcomes[honest[2]] = node.verify(honest[2], "verifier02", "not_fixed")["status"]          # verifier disputes
    node.feedback(honest[3], "citizen05", "fixed")
    outcomes[honest[3]] = node.feedback(honest[3], "citizen06", "fixed")["status"]            # community quorum
    node.feedback(honest[4], "citizen07", "not_fixed")
    outcomes[honest[4]] = node.feedback(honest[4], "citizen08", "not_fixed")["status"]        # community disputes
    outcomes[honest[5]] = node.problem_detail(honest[5])["status"]                            # left awaiting verification
    try:
        node.verify(honest[5], crew_of[honest[5]], "fixed")
        crew_self_verify_blocked = False
    except Exception as ex:
        crew_self_verify_blocked = getattr(ex, "code", "") == "not_independent"
    wf["crew_self_verification_blocked"] = crew_self_verify_blocked
    wf["outcomes"] = outcomes
    # reopened problem gets repaired properly and verified
    clock.t = T0 + 15 * DAY
    node.assign(honest[2], "admin01", "crew03")
    p2 = node.problem_detail(honest[2])
    node.claim_repair(honest[2], "crew03", synth.to_jpeg(good_after(honest[2])), p2["lat"], p2["lon"], 8.0)
    wf["reopened_then_verified"] = node.verify(honest[2], "verifier02", "fixed")["status"]
    # recurrence: new pothole at a repaired site
    clock.t = T0 + 18 * DAY
    p0 = node.problem_detail(honest[0])
    rec = node.submit_report(user="citizen11", device="sim", image_bytes=synth.to_jpeg(
        synth.render("pothole", scene_of[honest[0]], 424242, severity=0.7)), lat=p0["lat"], lon=p0["lon"], accuracy_m=6)
    wf["recurrence_new_problem"] = bool(rec["new_problem"])
    wf["recurrence_factor"] = node.problem_detail(rec["problem_id"])["priority_detail"]["factors"]["recurrence"]
    node.refresh_all()

    # ---------------- audit, federation, interoperability ----------------
    audit = node.store.verify_chain()
    ida, idb = federation.NodeIdentity.generate(), federation.NodeIdentity.generate()
    peer = CityNode(work / "peer", node_id="ICOS-DEMO-PEER", clock=SimClock(T0 + 19 * DAY))
    bundle = federation.export_bundle(node, ida)
    imp = federation.import_bundle(peer, bundle, {node.node_id: ida.public_hex()})
    tampered = json.loads(json.dumps(bundle))
    tampered["body"]["problems"][0]["priority"] = 100.0
    try:
        federation.verify_bundle(tampered, {node.node_id: ida.public_hex()})
        tamper_detected = False
    except Exception:
        tamper_detected = True
    fed = {"bundle_problems": len(bundle["body"]["problems"]), "imported_by_peer": imp["imported"],
           "tampered_bundle_rejected": tamper_detected, "signature_scheme": "Ed25519"}

    # ---------------- artifacts ----------------
    stats = node.stats()
    problems = [node.public_view(p) for p in node.list_problems()]
    details = {}
    for p in problems:
        pr = node.problem_detail(p["id"])["priority_detail"]
        details[p["id"]] = {"factors": pr["factors"], "band": pr["band"], "explanation": pr["explanation"]}
    snapshot = {"layers": city_data.layers(), "problems": problems, "stats": stats, "details": details, "live": False}
    html = (ROOT / "icos" / "web" / "dashboard.html").read_text()
    css = (ROOT / "icos" / "web" / "tokens.css").read_text()
    html = html.replace('<link rel="stylesheet" href="/static/tokens.css">', f"<style>{css}</style>")
    html = html.replace("<script>\n(function () {", "<script>window.ICOS_SNAPSHOT = " + json.dumps(snapshot).replace("</", "<\\/") + ";</script>\n<script>\n(function () {", 1)
    (out_dir / "dashboard.html").write_text(html)
    (out_dir / "open_data.geojson").write_text(json.dumps(node.geojson(), indent=1))
    (out_dir / "open311.json").write_text(json.dumps([federation.to_open311(node, p) for p in problems], indent=1))

    # contact sheet of synthetic photos (and a before/after pair)
    tiles = []
    sc = gt[0]["scene"]
    for img, cap in [(synth.render("pothole", sc, 1, severity=gt[0]["severity"]), "pothole (before)"),
                     (synth.render("patch", sc, 2), "after repair"),
                     (synth.render("shadow", 31, 1), "shadow"), (synth.render("manhole", 32, 1), "manhole"),
                     (synth.render("patch", 33, 1), "old patch"), (synth.render("pothole", 34, 1, severity=0.2), "small pothole")]:
        t = img.copy()
        cv2.rectangle(t, (0, 0), (t.shape[1], 22), (0, 0, 0), -1)
        cv2.putText(t, cap + " [synthetic]", (6, 16), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (230, 230, 230), 1, cv2.LINE_AA)
        tiles.append(t)
    sheet = np.vstack([np.hstack(tiles[:3]), np.hstack(tiles[3:])])
    cv2.imwrite(str(out_dir / "samples" / "synthetic_contact_sheet.jpg"), sheet)

    results = {
        "disclaimer": "SIMULATION on synthetic images and simulated actors. Not real-world accuracy.",
        "seed": seed, "intake": intake, "grouping": grouping, "priority": priority, "workflow": wf,
        "federation": fed, "audit_chain": audit, "stats": stats,
        "performance_ms_per_report": {"mean": round(float(np.mean(timings)), 2), "p95": round(float(np.percentile(timings, 95)), 2),
                                      "max": round(float(np.max(timings)), 2), "n": len(timings),
                                      "environment": "build sandbox CPU, single process, SQLite"},
        "top5_priorities": [{"id": p["id"], "priority": p["priority"], "status": p["status"], "road": p["road"]}
                            for p in sorted(problems, key=lambda x: -x["priority"])[:5]],
    }
    (out_dir / "results.json").write_text(json.dumps(results, indent=2))
    shutil.rmtree(work, ignore_errors=True)
    return results


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(ROOT / "demo" / "output"))
    ap.add_argument("--seed", type=int, default=2026)
    a = ap.parse_args()
    r = run(Path(a.out), a.seed)
    print(json.dumps({k: r[k] for k in ("intake", "grouping", "priority", "workflow", "federation", "audit_chain")}, indent=2))
    print("performance:", r["performance_ms_per_report"])
