"""CityNode: the independent per-city intelligence node (orchestration layer).

Pipeline for a citizen observation:
  validate -> rate-limit -> replay check -> image quality gate -> AI detection
  -> duplicate matching -> problem aggregate -> priority -> audit event.
Every state change appends to the hash-chained audit log.
"""
from __future__ import annotations

import json
import threading
import time

from . import city_data, duplicates, imaging
from .classifier import PotholeClassifier, bbox_fraction, level_for_score
from .errors import Conflict, Forbidden, NotFound, ValidationError
from .geo import BBox, haversine_m, valid_coord
from .priority import PriorityInputs, compute_priority
from .security import RateLimiter
from .store import Store

OPEN, ASSIGNED, CLAIMED, DONE, REOPENED = "OPEN", "ASSIGNED", "REPAIR_CLAIMED", "VERIFIED_COMPLETE", "REOPENED"
ACTIVE = (OPEN, ASSIGNED, CLAIMED, REOPENED)
TRANSITIONS = {
    OPEN: {ASSIGNED},
    REOPENED: {ASSIGNED},
    ASSIGNED: {ASSIGNED, CLAIMED},
    CLAIMED: {DONE, REOPENED},
    DONE: set(),
}
CREW_MAX_DISTANCE_M = 40.0
SCENE_MIN_SIMILARITY = 0.45
REPAIR_MAX_RESIDUAL_CONF = 0.5     # after-photo must not look like a pothole with p >= this
COMMUNITY_QUORUM = 2
REJECT_CONF = 0.70                 # AI says "not a pothole" with >= this confidence -> reject
PRIOR_REPAIR_RADIUS_M = 30.0


class CityNode:
    def __init__(self, data_dir, *, node_id=city_data.NODE_ID, city=city_data.CITY,
                 bbox: BBox = city_data.PILOT_AREA, classifier=None, clock=time.time,
                 rate_limit=(20, 3600.0)):
        self.node_id, self.city, self.bbox = node_id, city, bbox
        self.clock = clock
        self.store = Store(data_dir)
        self.clf = classifier or PotholeClassifier.load()
        self.limiter = RateLimiter(*rate_limit)
        self.lock = threading.RLock()

    # ------------------------------------------------------------------ helpers
    def _event(self, actor, typ, subject, payload):
        self.store.append_event(self.clock(), actor, typ, subject, payload)

    def _problem(self, pid):
        p = self.store.one("SELECT * FROM problems WHERE id=?", (pid,))
        if not p:
            raise NotFound(f"problem {pid} not found")
        return p

    def _transition(self, p, to, actor, why=""):
        if to not in TRANSITIONS[p["status"]]:
            raise Conflict(f"illegal transition {p['status']} -> {to}", "illegal_transition")
        self.store.exec("UPDATE problems SET status=? WHERE id=?", (to, p["id"]))
        self._event(actor, "status_change", p["id"], {"from": p["status"], "to": to, "why": why})

    @staticmethod
    def _num(v, name):
        try:
            return float(v)
        except (TypeError, ValueError):
            raise ValidationError(f"{name}_invalid", f"{name}_invalid")

    # ------------------------------------------------------------------ intake
    def submit_report(self, *, user, device, image_bytes, lat, lon, accuracy_m=10.0,
                      captured_at=None, category="pothole"):
        with self.lock:
            now = self.clock()
            if category != "pothole":
                raise ValidationError("category_not_supported_in_pilot", "category_not_supported_in_pilot")
            lat, lon, acc = self._num(lat, "lat"), self._num(lon, "lon"), self._num(accuracy_m, "accuracy")
            if not valid_coord(lat, lon) or not (0 < acc <= 5000):
                raise ValidationError("coordinates_invalid", "coordinates_invalid")
            captured = now if captured_at is None else self._num(captured_at, "captured_at")
            if captured > now + 300 or captured < now - 86400:
                raise ValidationError("timestamp_out_of_window", "timestamp_out_of_window")
            self.limiter.check(user, now)

            rid = self.store.next_id("R")
            sha = imaging.sha256_hex(image_bytes)
            base = dict(id=rid, reporter=user, device=device, lat=lat, lon=lon, acc=acc,
                        captured=captured, received=now, sha=sha, category=category)

            if self.store.one("SELECT id FROM reports WHERE image_sha256=?", (sha,)):
                return self._reject(base, ["duplicate_image_submission"])
            if not self.bbox.contains(lat, lon):
                return self._reject(base, ["outside_service_area"])
            try:
                img = imaging.decode_image(image_bytes)
            except ValidationError as e:
                return self._reject(base, [e.code])
            quality = imaging.quality_report(img)
            if not quality["ok"]:
                return self._reject(base, quality["reasons"], quality=quality)

            det = self.clf.predict(img)
            jpeg = imaging.normalize_for_storage(img)
            path = self.store.save_image(jpeg)
            dh = imaging.dhash(img)
            base.update(path=path, dhash=f"{dh:016x}", quality=quality, det=det)

            if det.label != "pothole":
                decision = "rejected" if det.confidence >= REJECT_CONF else "needs_review"
                reasons = ["ai_no_pothole_detected"] if decision == "rejected" else ["ai_uncertain"]
                self._insert_report(base, decision, reasons, None)
                self._event(user, "report_" + decision, rid, {"reasons": reasons, "ai": det.to_dict()})
                return {"report_id": rid, "decision": decision, "reasons": reasons, "problem_id": None,
                        "new_problem": False, "match": None, "ai": det.to_dict(), "quality": quality}

            pid, new, match = self._attach(base, dh)
            self._insert_report(base, "accepted", [], pid)
            self._event(user, "report_accepted", rid,
                        {"problem": pid, "new_problem": new, "match": match, "ai_conf": round(det.confidence, 3)})
            self._after_attach(pid, user)
            return {"report_id": rid, "decision": "accepted", "reasons": [], "problem_id": pid,
                    "new_problem": new, "match": match, "ai": det.to_dict(), "quality": quality}

    def _reject(self, base, reasons, quality=None):
        base = dict(base, quality=quality or {}, path=None, dhash=None, det=None)
        self._insert_report(base, "rejected", reasons, None)
        self._event(base["reporter"], "report_rejected", base["id"], {"reasons": reasons})
        return {"report_id": base["id"], "decision": "rejected", "reasons": reasons, "problem_id": None,
                "new_problem": False, "match": None, "ai": None, "quality": quality}

    def _insert_report(self, b, decision, reasons, pid):
        d = b.get("det")
        self.store.exec(
            "INSERT INTO reports VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (b["id"], pid, b["reporter"], b["device"], b["lat"], b["lon"], b["acc"], b["captured"],
             b["received"], b["sha"], b.get("path"), b.get("dhash"), b["category"],
             d.label if d else None, d.confidence if d else None, d.severity if d else None,
             d.severity_score if d else None, d.model_version if d else None,
             json.dumps(b.get("quality") or {}), decision, json.dumps(reasons)))

    # ------------------------------------------------------------------ duplicate matching
    def _attach(self, b, dh: int):
        """Match to an existing active problem or open a new one. Returns (pid, is_new, match)."""
        lat, lon, acc = b["lat"], b["lon"], b["acc"]
        pad = 0.0009  # ~100 m pre-filter
        cands = self.store.all(
            "SELECT * FROM problems WHERE status != ? AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?",
            (DONE, lat - pad, lat + pad, lon - pad, lon + pad))
        best, best_m = None, None
        for p in cands:
            d = haversine_m(lat, lon, p["lat"], p["lon"])
            hashes = [int(r["dhash"], 16) for r in self.store.all(
                "SELECT dhash FROM reports WHERE problem_id=? AND dhash IS NOT NULL", (p["id"],))]
            m = duplicates.match_score(d, acc, 10.0, dh, hashes)
            if m.is_duplicate and (best_m is None or m.score > best_m.score):
                best, best_m = p, m
        if best:
            return best["id"], False, best_m.to_dict()
        pid = self.store.next_id("P")
        self.store.exec(
            "INSERT INTO problems(id,category,lat,lon,status,n_reports,n_reporters,first_seen,last_seen,"
            "trust,reopened_count) VALUES(?,?,?,?,?,?,?,?,?,?,0)",
            (pid, b["category"], lat, lon, OPEN, 0, 0, b["received"], b["received"], "UNVERIFIED"))
        self._event(b["reporter"], "problem_opened", pid, {"lat": lat, "lon": lon})
        return pid, True, None

    def _after_attach(self, pid, actor):
        p = self._problem(pid)
        if p["status"] == CLAIMED:   # fresh pothole photo at a site claimed as repaired
            self.store.exec("UPDATE problems SET reopened_count=reopened_count+1 WHERE id=?", (pid,))
            self._transition(p, REOPENED, actor, "new_pothole_report_at_claimed_repair_site")
        self.refresh_problem(pid)

    def review_report(self, report_id, admin, approve: bool):
        """Admin resolves an 'needs_review' report."""
        with self.lock:
            r = self.store.one("SELECT * FROM reports WHERE id=?", (report_id,))
            if not r:
                raise NotFound("report not found")
            if r["decision"] != "needs_review":
                raise Conflict("report is not awaiting review", "not_in_review")
            if not approve:
                self.store.exec("UPDATE reports SET decision='rejected', reasons=? WHERE id=?",
                                (json.dumps(["rejected_by_reviewer"]), report_id))
                self._event(admin, "review_rejected", report_id, {})
                return {"report_id": report_id, "decision": "rejected", "problem_id": None}
            b = {"id": r["id"], "reporter": r["reporter"], "lat": r["lat"], "lon": r["lon"],
                 "acc": r["acc_m"], "received": r["received_at"], "category": r["category"]}
            pid, new, match = self._attach(b, int(r["dhash"], 16))
            self.store.exec("UPDATE reports SET decision='accepted', problem_id=?, reasons='[]' WHERE id=?",
                            (pid, report_id))
            self._event(admin, "review_approved", report_id, {"problem": pid, "new_problem": new})
            self._after_attach(pid, admin)
            return {"report_id": report_id, "decision": "accepted", "problem_id": pid}

    # ------------------------------------------------------------------ aggregation + priority
    def refresh_problem(self, pid):
        with self.lock:
            p = self._problem(pid)
            reps = self.store.all("SELECT * FROM reports WHERE problem_id=? AND decision='accepted'", (pid,))
            if not reps:
                return p
            ws = [1.0 / max(r["acc_m"], 5.0) ** 2 for r in reps]
            tw = sum(ws)
            lat = sum(w * r["lat"] for w, r in zip(ws, reps)) / tw
            lon = sum(w * r["lon"] for w, r in zip(ws, reps)) / tw
            sev = sum(r["ai_sev_score"] or 0 for r in reps) / len(reps)
            conf = sum(r["ai_conf"] or 0 for r in reps) / len(reps)
            n_rep = len({r["reporter"] for r in reps})
            first = min(r["received_at"] for r in reps)
            last = max(r["received_at"] for r in reps)
            field = p["trust_basis"] == "field_verifier"
            if field:
                trust, basis = "CONFIRMED", "field_verifier"
            elif n_rep >= 2:
                trust, basis = "CONFIRMED", "multiple_independent_reporters"
            else:
                trust, basis = "UNVERIFIED", None
            now = self.clock()
            prior = self._prior_repairs(lat, lon, pid, now)
            pr = compute_priority(PriorityInputs(lat, lon, sev, n_rep, conf, (now - first) / 86400.0, prior, field))
            self.store.exec(
                "UPDATE problems SET lat=?,lon=?,severity_score=?,severity=?,priority=?,priority_json=?,"
                "n_reports=?,n_reporters=?,mean_conf=?,first_seen=?,last_seen=?,trust=?,trust_basis=?,road_name=? "
                "WHERE id=?",
                (lat, lon, sev, level_for_score(sev), pr["score"], json.dumps(pr), len(reps), n_rep, conf,
                 first, last, trust, basis, pr["road"]["name"], pid))
            return self._problem(pid)

    def refresh_all(self):
        for p in self.store.all("SELECT id FROM problems"):
            self.refresh_problem(p["id"])

    def _prior_repairs(self, lat, lon, exclude_pid, now):
        rows = self.store.all(
            "SELECT lat, lon FROM problems WHERE status=? AND id!=? AND verified_at > ?",
            (DONE, exclude_pid, now - 365 * 86400))
        return sum(1 for r in rows if haversine_m(lat, lon, r["lat"], r["lon"]) <= PRIOR_REPAIR_RADIUS_M)

    # ------------------------------------------------------------------ action & accountability
    def assign(self, problem_id, admin, crew_user):
        with self.lock:
            p = self._problem(problem_id)
            self._transition(p, ASSIGNED, admin, f"assigned_to:{crew_user}")
            self.store.exec("UPDATE problems SET assigned_to=?, assigned_at=? WHERE id=?",
                            (crew_user, self.clock(), problem_id))
            return self._problem(problem_id)

    def field_confirm(self, problem_id, verifier):
        """A field verifier confirms the defect physically exists (raises evidence level)."""
        with self.lock:
            self._problem(problem_id)
            self.store.exec("UPDATE problems SET trust_basis='field_verifier' WHERE id=?", (problem_id,))
            self._event(verifier, "field_confirmed", problem_id, {})
            return self.refresh_problem(problem_id)

    def claim_repair(self, problem_id, crew, image_bytes, lat, lon, accuracy_m=10.0, notes=""):
        with self.lock:
            p = self._problem(problem_id)
            if p["status"] != ASSIGNED:
                raise Conflict(f"problem is {p['status']}, expected ASSIGNED", "illegal_transition")
            if p["assigned_to"] != crew:
                raise Forbidden("problem is assigned to a different crew")
            lat, lon = self._num(lat, "lat"), self._num(lon, "lon")
            if not valid_coord(lat, lon):
                raise ValidationError("coordinates_invalid", "coordinates_invalid")
            img = imaging.decode_image(image_bytes)
            q = imaging.quality_report(img)
            det = self.clf.predict(img)
            dist = haversine_m(lat, lon, p["lat"], p["lon"])
            before = self.store.one(
                "SELECT image_path FROM reports WHERE problem_id=? AND decision='accepted' AND image_path IS NOT NULL "
                "ORDER BY ai_conf DESC LIMIT 1", (problem_id,))
            sim = None
            if before:
                b_img = imaging.decode_image(self.store.load_image_bytes(before["image_path"]))
                # a repair legitimately changes the defect area, so compare the surroundings only
                excl = [f for f in (bbox_fraction(self.clf.predict(b_img).bbox, b_img.shape),
                                    bbox_fraction(det.bbox, img.shape)) if f]
                sim = imaging.scene_similarity(b_img, img, exclude=excl)
            checks = {
                "location_within_40m": dist <= CREW_MAX_DISTANCE_M,
                "image_quality_ok": q["ok"],
                "defect_no_longer_detected": not (det.label == "pothole" and det.confidence >= REPAIR_MAX_RESIDUAL_CONF),
                "same_scene_as_before": sim is not None and sim >= SCENE_MIN_SIMILARITY,
            }
            passed = all(checks.values())
            rid = self.store.next_id("F")
            path = self.store.save_image(imaging.normalize_for_storage(img))
            self.store.exec(
                "INSERT INTO repairs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (rid, problem_id, crew, lat, lon, imaging.sha256_hex(image_bytes), path, det.label,
                 det.confidence, sim, dist, int(passed), json.dumps(checks), notes, self.clock()))
            self._event(crew, "repair_submitted", problem_id,
                        {"repair": rid, "passed": passed, "checks": checks,
                         "scene_similarity": None if sim is None else round(sim, 3)})
            if passed:
                self._transition(p, CLAIMED, crew, "system_checks_passed")
                self.store.exec("UPDATE problems SET repair_claimed_by=?, repair_claimed_at=? WHERE id=?",
                                (crew, self.clock(), problem_id))
                self.store.exec("DELETE FROM feedback WHERE problem_id=?", (problem_id,))  # fresh vote per claim
            return {"repair_id": rid, "system_check_pass": passed, "checks": checks,
                    "scene_similarity": sim, "distance_m": dist, "status": self._problem(problem_id)["status"]}

    def verify(self, problem_id, verifier, outcome):
        """Independent field verification. Verifier must not be the assigned/claiming crew."""
        with self.lock:
            p = self._problem(problem_id)
            if outcome not in ("fixed", "not_fixed"):
                raise ValidationError("outcome_invalid", "outcome_invalid")
            if verifier in (p["assigned_to"], p["repair_claimed_by"]):
                raise Forbidden("verifier must be independent of the repair crew", "not_independent")
            if p["status"] != CLAIMED:
                raise Conflict(f"problem is {p['status']}, expected REPAIR_CLAIMED", "illegal_transition")
            if outcome == "fixed":
                self._transition(p, DONE, verifier, "field_verifier_confirmed")
                self.store.exec("UPDATE problems SET verified_at=?, verified_by=?, verification_basis=? WHERE id=?",
                                (self.clock(), verifier, "field_verifier", problem_id))
            else:
                self._transition(p, REOPENED, verifier, "field_verifier_rejected_repair")
                self.store.exec("UPDATE problems SET reopened_count=reopened_count+1 WHERE id=?", (problem_id,))
            return self.refresh_problem(problem_id)

    def feedback(self, problem_id, citizen, kind):
        """Citizen feedback on a claimed repair. Quorum of independent citizens can verify or reopen."""
        with self.lock:
            p = self._problem(problem_id)
            if kind not in ("fixed", "not_fixed"):
                raise ValidationError("kind_invalid", "kind_invalid")
            if p["status"] != CLAIMED:
                raise Conflict("feedback is accepted only while a repair is awaiting verification", "illegal_transition")
            if self.store.one("SELECT 1 AS x FROM feedback WHERE problem_id=? AND user=?", (problem_id, citizen)):
                raise Conflict("one feedback entry per citizen per problem", "already_voted")
            self.store.exec("INSERT INTO feedback VALUES(?,?,?,?)", (problem_id, citizen, kind, self.clock()))
            self._event(citizen, "citizen_feedback", problem_id, {"kind": kind})
            n_fixed = self.store.one("SELECT COUNT(*) c FROM feedback WHERE problem_id=? AND kind='fixed'", (problem_id,))["c"]
            n_not = self.store.one("SELECT COUNT(*) c FROM feedback WHERE problem_id=? AND kind='not_fixed'", (problem_id,))["c"]
            if n_not >= COMMUNITY_QUORUM and n_not > n_fixed:
                self._transition(p, REOPENED, citizen, "community_quorum_not_fixed")
                self.store.exec("UPDATE problems SET reopened_count=reopened_count+1 WHERE id=?", (problem_id,))
            elif n_fixed >= COMMUNITY_QUORUM and n_fixed > n_not:
                self._transition(p, DONE, citizen, "community_quorum_fixed")
                self.store.exec("UPDATE problems SET verified_at=?, verified_by=?, verification_basis=? WHERE id=?",
                                (self.clock(), "community", "community_quorum", problem_id))
            return self.refresh_problem(problem_id)

    # ------------------------------------------------------------------ queries / views
    def list_problems(self, status=None, bbox=None, min_priority=None, limit=500):
        sql, par = "SELECT * FROM problems WHERE 1=1", []
        if status:
            sql += " AND status=?"
            par.append(status)
        if bbox:
            sql += " AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?"
            par += [bbox[0], bbox[2], bbox[1], bbox[3]]
        if min_priority is not None:
            sql += " AND priority >= ?"
            par.append(min_priority)
        sql += " ORDER BY priority DESC, id LIMIT ?"
        par.append(int(limit))
        return self.store.all(sql, par)

    def problem_detail(self, pid):
        p = self._problem(pid)
        p["priority_detail"] = json.loads(p["priority_json"]) if p["priority_json"] else None
        p["reports"] = self.store.all(
            "SELECT id, received_at, acc_m, ai_conf, ai_severity, decision FROM reports WHERE problem_id=? ORDER BY received_at", (pid,))
        p["repairs"] = self.store.all(
            "SELECT id, crew, created_at, system_check_pass, scene_similarity, distance_m, check_json FROM repairs WHERE problem_id=?", (pid,))
        p["timeline"] = self.store.events_for(pid)
        return p

    @staticmethod
    def public_view(p: dict) -> dict:
        """Open-data view: no reporter identities, no images, ~1 m coordinate precision."""
        return {"id": p["id"], "category": p["category"], "lat": round(p["lat"], 5), "lon": round(p["lon"], 5),
                "status": p["status"], "severity": p["severity"], "priority": p["priority"],
                "trust": p["trust"], "trust_basis": p["trust_basis"], "n_reporters": p["n_reporters"],
                "first_seen": p["first_seen"], "last_seen": p["last_seen"], "road": p["road_name"],
                "verification_basis": p["verification_basis"], "reopened_count": p["reopened_count"]}

    def geojson(self, status=None):
        feats = []
        for p in self.list_problems(status=status):
            v = self.public_view(p)
            feats.append({"type": "Feature", "id": v["id"],
                          "geometry": {"type": "Point", "coordinates": [v["lon"], v["lat"]]},
                          "properties": {k: val for k, val in v.items() if k not in ("lat", "lon")}})
        return {"type": "FeatureCollection", "node": self.node_id, "features": feats}

    def stats(self):
        by = {r["status"]: r["c"] for r in self.store.all("SELECT status, COUNT(*) c FROM problems GROUP BY status")}
        dec = {r["decision"]: r["c"] for r in self.store.all("SELECT decision, COUNT(*) c FROM reports GROUP BY decision")}
        return {"node_id": self.node_id, "city": self.city, "problems_by_status": by, "reports_by_decision": dec,
                "problems_total": sum(by.values()), "audit": self.store.verify_chain()}
