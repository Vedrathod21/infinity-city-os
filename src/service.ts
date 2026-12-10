import crypto from "node:crypto";
import { CITY, NODE_ID, PILOT_AREA } from "./cityData.ts";
import { PotholeClassifier, bboxFraction, levelForScore } from "./classifier.ts";
import { matchScore } from "./duplicates.ts";
import { Conflict, Forbidden, NotFound, ValidationError } from "./errors.ts";
import { FederationSigner } from "./federation.ts";
import { BBox, haversineM, validCoord } from "./geo.ts";
import {
  decodeImage,
  dhash,
  normalizeForStorage,
  qualityReport,
  sceneSimilarity,
  sha256Hex,
} from "./imaging.ts";
import type { DecodedImage, QualityReport } from "./imaging.ts";
import { assessWithCascade } from "./multiModel.ts";
import { computePriority } from "./priority.ts";
import type { PriorityDetail } from "./priority.ts";
import { RateLimiter } from "./security.ts";
import { SEEDED_PROBLEMS, SEEDED_STATS } from "./seedData.ts";

export const OPEN = "OPEN";
export const ASSIGNED = "ASSIGNED";
export const CLAIMED = "REPAIR_CLAIMED";
export const DONE = "VERIFIED_COMPLETE";
export const REOPENED = "REOPENED";

const TRANSITIONS: Record<string, Set<string>> = {
  [OPEN]: new Set([ASSIGNED]),
  [REOPENED]: new Set([ASSIGNED]),
  [ASSIGNED]: new Set([ASSIGNED, CLAIMED]),
  [CLAIMED]: new Set([DONE, REOPENED]),
  [DONE]: new Set(),
};

const CREW_MAX_DISTANCE_M = 40.0;
const SCENE_MIN_SIMILARITY = 0.45;
const REPAIR_MAX_RESIDUAL_CONF = 0.5;
const COMMUNITY_QUORUM = 2;
const REJECT_CONF = 0.7;
const PRIOR_REPAIR_RADIUS_M = 30.0;
const GENESIS = "0".repeat(64);

export interface PublicProblemView {
  id: string;
  category: string;
  lat: number;
  lon: number;
  status: string;
  severity: string;
  priority: number;
  trust: string;
  trust_basis: string | null;
  n_reporters: number;
  first_seen: number;
  last_seen: number;
  road: string;
  verification_basis: string | null;
  reopened_count: number;
}

interface StoredReport {
  id: string;
  problem_id: string | null;
  reporter: string;
  device: string;
  lat: number;
  lon: number;
  acc_m: number;
  captured_at: number;
  received_at: number;
  image_sha256: string;
  image_path: string | null;
  dhash: string | null;
  category: string;
  ai_label: string | null;
  ai_conf: number | null;
  ai_severity: string | null;
  ai_sev_score: number | null;
  ai_model: string | null;
  quality: QualityReport | Record<string, never>;
  decision: "accepted" | "needs_review" | "rejected";
  reasons: string[];
}

interface StoredProblem {
  id: string;
  category: string;
  lat: number;
  lon: number;
  status: string;
  severity_score: number;
  severity: string;
  priority: number;
  priority_detail: PriorityDetail | null;
  n_reports: number;
  n_reporters: number;
  mean_conf: number;
  first_seen: number;
  last_seen: number;
  assigned_to: string | null;
  assigned_at: number | null;
  trust: string;
  trust_basis: string | null;
  repair_claimed_by: string | null;
  repair_claimed_at: number | null;
  verified_at: number | null;
  verified_by: string | null;
  verification_basis: string | null;
  reopened_count: number;
  road_name: string;
}

interface StoredRepair {
  id: string;
  problem_id: string;
  crew: string;
  lat: number;
  lon: number;
  image_sha256: string;
  image_path: string;
  after_label: string;
  after_conf: number;
  scene_similarity: number | null;
  distance_m: number;
  system_check_pass: boolean;
  checks: Record<string, boolean>;
  notes: string;
  created_at: number;
}

interface AuditEvent {
  seq: number;
  ts: number;
  actor: string;
  type: string;
  subject: string;
  payload: string;
  prev_hash: string;
  hash: string;
}

function eventHash(
  seq: number,
  ts: number,
  actor: string,
  typ: string,
  subject: string,
  payload: string,
  prev: string,
): string {
  const raw = `${seq}|${ts}|${actor}|${typ}|${subject}|${payload}|${prev}`;
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function round5(n: number): number {
  return Math.round(n * 100000) / 100000;
}

export class CityNode {
  public readonly nodeId = NODE_ID;
  public readonly city = CITY;
  public readonly bbox: BBox = PILOT_AREA;
  public readonly clf = new PotholeClassifier();
  private readonly signer = new FederationSigner();
  private readonly limiter = new RateLimiter(20, 3600.0);

  private counters = new Map<string, number>();
  private problems = new Map<string, StoredProblem>();
  private reports = new Map<string, StoredReport>();
  private repairs: StoredRepair[] = [];
  private feedbackVotes = new Map<string, Set<string>>(); // `${pid}:${kind}` -> set of users
  private images = new Map<string, Buffer>();
  private events: AuditEvent[] = [];
  private seededDecisionCounts: Record<string, number> = { ...SEEDED_STATS.reports_by_decision };

  constructor(seedDemo = true) {
    if (seedDemo) {
      this.seed();
    }
  }

  clock(): number {
    return Date.now() / 1000;
  }

  private nextId(prefix: string, width = 6): string {
    const val = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, val);
    return `${prefix}-${String(val).padStart(width, "0")}`;
  }

  private appendEvent(actor: string, typ: string, subject: string, payload: Record<string, unknown>, ts?: number): string {
    const last = this.events[this.events.length - 1];
    const seq = last ? last.seq + 1 : 1;
    const prev = last ? last.hash : GENESIS;
    const t = ts ?? this.clock();
    const sortedKeys = Object.keys(payload).sort();
    const canonicalObj: Record<string, unknown> = {};
    for (const k of sortedKeys) canonicalObj[k] = payload[k];
    const body = JSON.stringify(canonicalObj);
    const hash = eventHash(seq, t, actor, typ, subject, body, prev);
    this.events.push({ seq, ts: t, actor, type: typ, subject, payload: body, prev_hash: prev, hash });
    return hash;
  }

  verifyChain() {
    let prev = GENESIS;
    let n = 0;
    for (const r of this.events) {
      const expect = eventHash(r.seq, r.ts, r.actor, r.type, r.subject, r.payload, prev);
      if (r.prev_hash !== prev || r.hash !== expect || r.seq !== n + 1) {
        return { ok: false, length: n, head: prev, broken_at: r.seq };
      }
      prev = r.hash;
      n++;
    }
    return { ok: true, length: n, head: prev, broken_at: null };
  }

  private seed() {
    for (const sp of SEEDED_PROBLEMS) {
      const p: StoredProblem = {
        id: sp.id,
        category: sp.category,
        lat: sp.lat,
        lon: sp.lon,
        status: sp.status,
        severity_score: sp.details.factors.severity ?? 0.5,
        severity: sp.severity,
        priority: sp.priority,
        priority_detail: {
          score: sp.priority,
          band: sp.details.band,
          factors: sp.details.factors,
          contributions: {},
          road: { name: sp.road, class: "arterial", distance_m: 0 },
          poi_distance_m: 150,
          explanation: sp.details.explanation,
          weights_status: "initial-untuned",
        },
        n_reports: sp.n_reporters,
        n_reporters: sp.n_reporters,
        mean_conf: 0.9,
        first_seen: sp.first_seen,
        last_seen: sp.last_seen,
        assigned_to: sp.status === ASSIGNED ? "crew01" : null,
        assigned_at: sp.status === ASSIGNED ? sp.last_seen : null,
        trust: sp.trust,
        trust_basis: sp.trust_basis,
        repair_claimed_by: sp.status === CLAIMED ? "crew02" : null,
        repair_claimed_at: sp.status === CLAIMED ? sp.last_seen : null,
        verified_at: sp.status === DONE ? sp.last_seen : null,
        verified_by: sp.status === DONE ? "verifier01" : null,
        verification_basis: sp.verification_basis,
        reopened_count: sp.reopened_count,
        road_name: sp.road,
      };
      this.problems.set(p.id, p);
      this.appendEvent("pilot_seed", "problem_seeded", p.id, { status: p.status, priority: p.priority }, sp.first_seen);
    }
    this.counters.set("P", SEEDED_PROBLEMS.length);
  }

  private getProblem(pid: string): StoredProblem {
    const p = this.problems.get(pid);
    if (!p) throw new NotFound(`problem ${pid} not found`);
    return p;
  }

  private transition(p: StoredProblem, to: string, actor: string, why = "") {
    if (!TRANSITIONS[p.status]?.has(to)) {
      throw new Conflict(`illegal transition ${p.status} -> ${to}`, "illegal_transition");
    }
    const from = p.status;
    p.status = to;
    this.appendEvent(actor, "status_change", p.id, { from, to, why });
  }

  private parseNum(v: unknown, name: string): number {
    const n = typeof v === "number" ? v : Number(v);
    if (v === "" || v === null || v === undefined || !Number.isFinite(n)) {
      throw new ValidationError(`${name}_invalid`, `${name}_invalid`);
    }
    return n;
  }

  private saveImage(jpeg: Buffer): string {
    const h = sha256Hex(jpeg);
    const rel = `images/${h}.jpg`;
    if (!this.images.has(rel)) {
      this.images.set(rel, jpeg);
    }
    return rel;
  }

  loadImageBytes(rel: string): Buffer | null {
    return this.images.get(rel) ?? null;
  }

  getProblemImage(pid: string, which: "before" | "after"): Buffer {
    if (which === "before") {
      const reps = Array.from(this.reports.values())
        .filter((r) => r.problem_id === pid && r.image_path)
        .sort((a, b) => (b.ai_conf ?? 0) - (a.ai_conf ?? 0));
      const path = reps[0]?.image_path;
      const bytes = path ? this.loadImageBytes(path) : null;
      if (!bytes) throw new NotFound("image not found");
      return bytes;
    }
    const reps = this.repairs
      .filter((r) => r.problem_id === pid && r.image_path)
      .sort((a, b) => b.created_at - a.created_at);
    const path = reps[0]?.image_path;
    const bytes = path ? this.loadImageBytes(path) : null;
    if (!bytes) throw new NotFound("image not found");
    return bytes;
  }

  async submitReport(args: {
    user: string;
    device: string;
    imageBytes: Buffer;
    lat: unknown;
    lon: unknown;
    accuracyM?: unknown;
    capturedAt?: unknown;
    category?: string;
  }) {
    const now = this.clock();
    const category = args.category || "pothole";
    if (category !== "pothole") {
      throw new ValidationError("category_not_supported_in_pilot", "category_not_supported_in_pilot");
    }
    const lat = this.parseNum(args.lat, "lat");
    const lon = this.parseNum(args.lon, "lon");
    const acc = this.parseNum(args.accuracyM ?? 10.0, "accuracy");
    if (!validCoord(lat, lon) || !(acc > 0 && acc <= 5000)) {
      throw new ValidationError("coordinates_invalid", "coordinates_invalid");
    }
    const captured = args.capturedAt == null || args.capturedAt === "" ? now : this.parseNum(args.capturedAt, "captured_at");
    if (captured > now + 300 || captured < now - 86400) {
      throw new ValidationError("timestamp_out_of_window", "timestamp_out_of_window");
    }
    this.limiter.check(args.user, now);

    const rid = this.nextId("R");
    const sha = sha256Hex(args.imageBytes);

    const reject = (reasons: string[], quality?: QualityReport) => {
      const rep: StoredReport = {
        id: rid,
        problem_id: null,
        reporter: args.user,
        device: args.device,
        lat,
        lon,
        acc_m: acc,
        captured_at: captured,
        received_at: now,
        image_sha256: sha,
        image_path: null,
        dhash: null,
        category,
        ai_label: null,
        ai_conf: null,
        ai_severity: null,
        ai_sev_score: null,
        ai_model: null,
        quality: quality ?? {},
        decision: "rejected",
        reasons,
      };
      this.reports.set(rid, rep);
      this.appendEvent(args.user, "report_rejected", rid, { reasons });
      return {
        report_id: rid,
        decision: "rejected",
        reasons,
        problem_id: null,
        new_problem: false,
        match: null,
        ai: null,
        quality: quality ?? null,
      };
    };

    for (const r of this.reports.values()) {
      if (r.image_sha256 === sha) {
        return reject(["duplicate_image_submission"]);
      }
    }
    if (!this.bbox.contains(lat, lon)) {
      return reject(["outside_service_area"]);
    }

    let img: DecodedImage;
    try {
      img = await decodeImage(args.imageBytes);
    } catch (e) {
      const code = e instanceof ValidationError ? e.code : "image_undecodable";
      return reject([code]);
    }

    const quality = await qualityReport(img);
    if (!quality.ok) {
      return reject(quality.reasons, quality);
    }

    const stage1 = await this.clf.predict(img);
    const jpeg = await normalizeForStorage(img);
    const ensemble = await assessWithCascade(stage1, jpeg);
    const det = {
      ...stage1,
      label: ensemble.final_label,
      confidence: ensemble.final_confidence,
      severity: ensemble.final_severity,
      severity_score: ensemble.final_severity_score,
      model_version: ensemble.model_chain.join(" -> "),
    };
    const path = this.saveImage(jpeg);
    const dh = await dhash(img);
    const dhashHex = dh.toString(16).padStart(16, "0");

    if (det.label !== "pothole") {
      const decision: "rejected" | "needs_review" = det.confidence >= REJECT_CONF ? "rejected" : "needs_review";
      const reasons = decision === "rejected" ? ["ai_no_pothole_detected"] : ["ai_uncertain"];
      const rep: StoredReport = {
        id: rid,
        problem_id: null,
        reporter: args.user,
        device: args.device,
        lat,
        lon,
        acc_m: acc,
        captured_at: captured,
        received_at: now,
        image_sha256: sha,
        image_path: path,
        dhash: dhashHex,
        category,
        ai_label: det.label,
        ai_conf: det.confidence,
        ai_severity: det.severity,
        ai_sev_score: det.severity_score,
        ai_model: det.model_version,
        quality,
        decision,
        reasons,
      };
      this.reports.set(rid, rep);
      this.appendEvent(args.user, `report_${decision}`, rid, { reasons, ai: det, stage2: ensemble.stage2.status });
      return {
        report_id: rid,
        decision,
        reasons,
        problem_id: null,
        new_problem: false,
        match: null,
        ai: det,
        ensemble: {
          model_chain: ensemble.model_chain,
          stage2: ensemble.stage2,
        },
        quality,
      };
    }

    const { pid, isNew, match } = this.attach(args.user, lat, lon, acc, now, category, dh);
    const rep: StoredReport = {
      id: rid,
      problem_id: pid,
      reporter: args.user,
      device: args.device,
      lat,
      lon,
      acc_m: acc,
      captured_at: captured,
      received_at: now,
      image_sha256: sha,
      image_path: path,
      dhash: dhashHex,
      category,
      ai_label: det.label,
      ai_conf: det.confidence,
      ai_severity: det.severity,
      ai_sev_score: det.severity_score,
      ai_model: det.model_version,
      quality,
      decision: "accepted",
      reasons: [],
    };
    this.reports.set(rid, rep);
    this.appendEvent(args.user, "report_accepted", rid, {
      problem: pid,
      new_problem: isNew,
      match,
      ai_conf: Math.round(det.confidence * 1000) / 1000,
      model_chain: ensemble.model_chain,
    });
    this.afterAttach(pid, args.user);
    return {
      report_id: rid,
      decision: "accepted",
      reasons: [],
      problem_id: pid,
      new_problem: isNew,
      match,
      ai: det,
      ensemble: {
        model_chain: ensemble.model_chain,
        stage2: ensemble.stage2,
      },
      quality,
    };
  }

  private attach(
    reporter: string,
    lat: number,
    lon: number,
    acc: number,
    received: number,
    category: string,
    dh: bigint,
  ) {
    const pad = 0.0009;
    let best: StoredProblem | null = null;
    let bestM: ReturnType<typeof matchScore> | null = null;

    for (const p of this.problems.values()) {
      if (p.status === DONE) continue;
      if (p.lat < lat - pad || p.lat > lat + pad || p.lon < lon - pad || p.lon > lon + pad) continue;
      const d = haversineM(lat, lon, p.lat, p.lon);
      const hashes = Array.from(this.reports.values())
        .filter((r) => r.problem_id === p.id && r.dhash)
        .map((r) => BigInt("0x" + r.dhash!));
      const m = matchScore(d, acc, 10.0, dh, hashes);
      if (m.is_duplicate && (!bestM || m.score > bestM.score)) {
        best = p;
        bestM = m;
      }
    }

    if (best) {
      return { pid: best.id, isNew: false, match: bestM };
    }

    const pid = this.nextId("P");
    const pr = computePriority({
      lat,
      lon,
      severityScore: 0.5,
      nReporters: 1,
      meanConfidence: 0.8,
      ageDays: 0,
      priorRepairsNearby: 0,
      fieldConfirmed: false,
    });
    const np: StoredProblem = {
      id: pid,
      category,
      lat,
      lon,
      status: OPEN,
      severity_score: 0.5,
      severity: "medium",
      priority: pr.score,
      priority_detail: pr,
      n_reports: 0,
      n_reporters: 0,
      mean_conf: 0,
      first_seen: received,
      last_seen: received,
      assigned_to: null,
      assigned_at: null,
      trust: "UNVERIFIED",
      trust_basis: null,
      repair_claimed_by: null,
      repair_claimed_at: null,
      verified_at: null,
      verified_by: null,
      verification_basis: null,
      reopened_count: 0,
      road_name: pr.road.name,
    };
    this.problems.set(pid, np);
    this.appendEvent(reporter, "problem_opened", pid, { lat, lon });
    return { pid, isNew: true, match: null };
  }

  private afterAttach(pid: string, actor: string) {
    const p = this.getProblem(pid);
    if (p.status === CLAIMED) {
      p.reopened_count += 1;
      this.transition(p, REOPENED, actor, "new_pothole_report_at_claimed_repair_site");
    }
    this.refreshProblem(pid);
  }

  reviewReport(reportId: string, admin: string, approve: boolean) {
    const r = this.reports.get(reportId);
    if (!r) throw new NotFound("report not found");
    if (r.decision !== "needs_review") {
      throw new Conflict("report is not awaiting review", "not_in_review");
    }
    if (!approve) {
      r.decision = "rejected";
      r.reasons = ["rejected_by_reviewer"];
      this.appendEvent(admin, "review_rejected", reportId, {});
      return { report_id: reportId, decision: "rejected", problem_id: null };
    }
    const dh = r.dhash ? BigInt("0x" + r.dhash) : 0n;
    const { pid, isNew } = this.attach(r.reporter, r.lat, r.lon, r.acc_m, r.received_at, r.category, dh);
    r.decision = "accepted";
    r.problem_id = pid;
    r.reasons = [];
    this.appendEvent(admin, "review_approved", reportId, { problem: pid, new_problem: isNew });
    this.afterAttach(pid, admin);
    return { report_id: reportId, decision: "accepted", problem_id: pid };
  }

  refreshProblem(pid: string): StoredProblem {
    const p = this.getProblem(pid);
    const reps = Array.from(this.reports.values()).filter((r) => r.problem_id === pid && r.decision === "accepted");
    if (reps.length === 0) {
      return p;
    }

    const ws = reps.map((r) => 1.0 / Math.max(r.acc_m, 5.0) ** 2);
    const tw = ws.reduce((a, b) => a + b, 0);
    const lat = reps.reduce((acc, r, i) => acc + ws[i] * r.lat, 0) / tw;
    const lon = reps.reduce((acc, r, i) => acc + ws[i] * r.lon, 0) / tw;
    const sev = reps.reduce((acc, r) => acc + (r.ai_sev_score ?? 0), 0) / reps.length;
    const conf = reps.reduce((acc, r) => acc + (r.ai_conf ?? 0), 0) / reps.length;
    const nRep = new Set(reps.map((r) => r.reporter)).size;
    const first = Math.min(...reps.map((r) => r.received_at));
    const last = Math.max(...reps.map((r) => r.received_at));
    const field = p.trust_basis === "field_verifier";
    const trust = field || nRep >= 2 ? "CONFIRMED" : "UNVERIFIED";
    const basis = field ? "field_verifier" : nRep >= 2 ? "multiple_independent_reporters" : null;
    const now = this.clock();
    const prior = this.priorRepairs(lat, lon, pid, now);
    const pr = computePriority({
      lat,
      lon,
      severityScore: sev,
      nReporters: nRep,
      meanConfidence: conf,
      ageDays: (now - first) / 86400.0,
      priorRepairsNearby: prior,
      fieldConfirmed: field,
    });

    p.lat = lat;
    p.lon = lon;
    p.severity_score = sev;
    p.severity = levelForScore(sev);
    p.priority = pr.score;
    p.priority_detail = pr;
    p.n_reports = reps.length;
    p.n_reporters = nRep;
    p.mean_conf = conf;
    p.first_seen = first;
    p.last_seen = last;
    p.trust = trust;
    p.trust_basis = basis;
    p.road_name = pr.road.name;
    return p;
  }

  private priorRepairs(lat: number, lon: number, excludePid: string, now: number): number {
    let count = 0;
    for (const p of this.problems.values()) {
      if (p.status === DONE && p.id !== excludePid && (p.verified_at ?? 0) > now - 365 * 86400) {
        if (haversineM(lat, lon, p.lat, p.lon) <= PRIOR_REPAIR_RADIUS_M) {
          count++;
        }
      }
    }
    return count;
  }

  assign(problemId: string, admin: string, crewUser: string): StoredProblem {
    const p = this.getProblem(problemId);
    this.transition(p, ASSIGNED, admin, `assigned_to:${crewUser}`);
    p.assigned_to = crewUser;
    p.assigned_at = this.clock();
    return p;
  }

  fieldConfirm(problemId: string, verifier: string): StoredProblem {
    const p = this.getProblem(problemId);
    p.trust_basis = "field_verifier";
    p.trust = "CONFIRMED";
    this.appendEvent(verifier, "field_confirmed", problemId, {});
    return this.refreshProblem(problemId);
  }

  async claimRepair(
    problemId: string,
    crew: string,
    imageBytes: Buffer,
    latIn: unknown,
    lonIn: unknown,
    notes = "",
  ) {
    const p = this.getProblem(problemId);
    if (p.status !== ASSIGNED) {
      throw new Conflict(`problem is ${p.status}, expected ASSIGNED`, "illegal_transition");
    }
    if (p.assigned_to !== crew) {
      throw new Forbidden("problem is assigned to a different crew");
    }
    const lat = this.parseNum(latIn, "lat");
    const lon = this.parseNum(lonIn, "lon");
    if (!validCoord(lat, lon)) {
      throw new ValidationError("coordinates_invalid", "coordinates_invalid");
    }

    const img = await decodeImage(imageBytes);
    const q = await qualityReport(img);
    const det = await this.clf.predict(img);
    const dist = haversineM(lat, lon, p.lat, p.lon);

    const beforeRep = Array.from(this.reports.values())
      .filter((r) => r.problem_id === problemId && r.decision === "accepted" && r.image_path)
      .sort((a, b) => (b.ai_conf ?? 0) - (a.ai_conf ?? 0))[0];

    let sim: number | null = null;
    if (beforeRep?.image_path) {
      const bBytes = this.loadImageBytes(beforeRep.image_path);
      if (bBytes) {
        const bImg = await decodeImage(bBytes);
        const bDet = await this.clf.predict(bImg);
        const excl = [
          bboxFraction(bDet.bbox, bImg.width, bImg.height),
          bboxFraction(det.bbox, img.width, img.height),
        ].filter((x): x is [number, number, number, number] => x !== null);
        sim = await sceneSimilarity(bImg, img, 48, excl);
      }
    }

    const checks = {
      location_within_40m: dist <= CREW_MAX_DISTANCE_M,
      image_quality_ok: q.ok,
      defect_no_longer_detected: !(det.label === "pothole" && det.confidence >= REPAIR_MAX_RESIDUAL_CONF),
      same_scene_as_before: sim !== null && sim >= SCENE_MIN_SIMILARITY,
    };
    const passed = Object.values(checks).every(Boolean);
    const rid = this.nextId("F");
    const path = this.saveImage(await normalizeForStorage(img));

    this.repairs.push({
      id: rid,
      problem_id: problemId,
      crew,
      lat,
      lon,
      image_sha256: sha256Hex(imageBytes),
      image_path: path,
      after_label: det.label,
      after_conf: det.confidence,
      scene_similarity: sim,
      distance_m: dist,
      system_check_pass: passed,
      checks,
      notes,
      created_at: this.clock(),
    });

    this.appendEvent(crew, "repair_submitted", problemId, {
      repair: rid,
      passed,
      checks,
      scene_similarity: sim === null ? null : Math.round(sim * 1000) / 1000,
    });

    if (passed) {
      this.transition(p, CLAIMED, crew, "system_checks_passed");
      p.repair_claimed_by = crew;
      p.repair_claimed_at = this.clock();
      this.feedbackVotes.delete(`${problemId}:fixed`);
      this.feedbackVotes.delete(`${problemId}:not_fixed`);
    }

    return {
      repair_id: rid,
      system_check_pass: passed,
      checks,
      scene_similarity: sim,
      distance_m: dist,
      status: p.status,
    };
  }

  verify(problemId: string, verifier: string, outcome: unknown): StoredProblem {
    const p = this.getProblem(problemId);
    if (outcome !== "fixed" && outcome !== "not_fixed") {
      throw new ValidationError("outcome_invalid", "outcome_invalid");
    }
    if (verifier === p.assigned_to || verifier === p.repair_claimed_by) {
      throw new Forbidden("verifier must be independent of the repair crew", "not_independent");
    }
    if (p.status !== CLAIMED) {
      throw new Conflict(`problem is ${p.status}, expected REPAIR_CLAIMED`, "illegal_transition");
    }
    if (outcome === "fixed") {
      this.transition(p, DONE, verifier, "field_verifier_confirmed");
      p.verified_at = this.clock();
      p.verified_by = verifier;
      p.verification_basis = "field_verifier";
    } else {
      this.transition(p, REOPENED, verifier, "field_verifier_rejected_repair");
      p.reopened_count += 1;
    }
    return this.refreshProblem(problemId);
  }

  feedback(problemId: string, citizen: string, kind: unknown): StoredProblem {
    const p = this.getProblem(problemId);
    if (kind !== "fixed" && kind !== "not_fixed") {
      throw new ValidationError("kind_invalid", "kind_invalid");
    }
    if (p.status !== CLAIMED) {
      throw new Conflict("feedback is accepted only while a repair is awaiting verification", "illegal_transition");
    }
    const fixedSet = this.feedbackVotes.get(`${problemId}:fixed`) ?? new Set<string>();
    const notSet = this.feedbackVotes.get(`${problemId}:not_fixed`) ?? new Set<string>();
    if (fixedSet.has(citizen) || notSet.has(citizen)) {
      throw new Conflict("one feedback entry per citizen per problem", "already_voted");
    }
    if (kind === "fixed") {
      fixedSet.add(citizen);
      this.feedbackVotes.set(`${problemId}:fixed`, fixedSet);
    } else {
      notSet.add(citizen);
      this.feedbackVotes.set(`${problemId}:not_fixed`, notSet);
    }
    this.appendEvent(citizen, "citizen_feedback", problemId, { kind });

    const nFixed = fixedSet.size;
    const nNot = notSet.size;
    if (nNot >= COMMUNITY_QUORUM && nNot > nFixed) {
      this.transition(p, REOPENED, citizen, "community_quorum_not_fixed");
      p.reopened_count += 1;
    } else if (nFixed >= COMMUNITY_QUORUM && nFixed > nNot) {
      this.transition(p, DONE, citizen, "community_quorum_fixed");
      p.verified_at = this.clock();
      p.verified_by = "community";
      p.verification_basis = "community_quorum";
    }
    return this.refreshProblem(problemId);
  }

  listProblems(status?: string | null, bbox?: number[] | null, minPriority?: number | null, limit = 500): StoredProblem[] {
    let rows = Array.from(this.problems.values());
    if (status) rows = rows.filter((p) => p.status === status);
    if (bbox) {
      rows = rows.filter((p) => p.lat >= bbox[0] && p.lat <= bbox[2] && p.lon >= bbox[1] && p.lon <= bbox[3]);
    }
    if (minPriority !== undefined && minPriority !== null && Number.isFinite(minPriority)) {
      rows = rows.filter((p) => p.priority >= minPriority);
    }
    rows.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
    return rows.slice(0, limit);
  }

  problemDetail(pid: string) {
    const p = this.getProblem(pid);
    const reports = Array.from(this.reports.values())
      .filter((r) => r.problem_id === pid)
      .sort((a, b) => a.received_at - b.received_at)
      .map((r) => ({
        id: r.id,
        received_at: r.received_at,
        acc_m: r.acc_m,
        ai_conf: r.ai_conf,
        ai_severity: r.ai_severity,
        decision: r.decision,
      }));
    const repairs = this.repairs
      .filter((r) => r.problem_id === pid)
      .map((r) => ({
        id: r.id,
        crew: r.crew,
        created_at: r.created_at,
        system_check_pass: r.system_check_pass,
        scene_similarity: r.scene_similarity,
        distance_m: r.distance_m,
        check_json: JSON.stringify(r.checks),
      }));
    const timeline = this.events
      .filter((e) => e.subject === pid)
      .map((e) => ({ seq: e.seq, ts: e.ts, actor: e.actor, type: e.type, payload: e.payload }));

    return {
      ...p,
      reports,
      repairs,
      timeline,
    };
  }

  publicView(p: StoredProblem): PublicProblemView {
    return {
      id: p.id,
      category: p.category,
      lat: round5(p.lat),
      lon: round5(p.lon),
      status: p.status,
      severity: p.severity,
      priority: p.priority,
      trust: p.trust,
      trust_basis: p.trust_basis,
      n_reporters: p.n_reporters,
      first_seen: p.first_seen,
      last_seen: p.last_seen,
      road: p.road_name,
      verification_basis: p.verification_basis,
      reopened_count: p.reopened_count,
    };
  }

  geojson(status?: string | null) {
    const features = this.listProblems(status).map((p) => {
      const v = this.publicView(p);
      const { lat, lon, ...rest } = v;
      return {
        type: "Feature",
        id: v.id,
        geometry: { type: "Point", coordinates: [lon, lat] },
        properties: rest,
      };
    });
    return { type: "FeatureCollection", node: this.nodeId, features };
  }

  stats() {
    const by: Record<string, number> = {};
    for (const p of this.problems.values()) {
      by[p.status] = (by[p.status] ?? 0) + 1;
    }
    const dec: Record<string, number> = { ...this.seededDecisionCounts };
    for (const r of this.reports.values()) {
      dec[r.decision] = (dec[r.decision] ?? 0) + 1;
    }
    return {
      node_id: this.nodeId,
      city: this.city,
      problems_by_status: by,
      reports_by_decision: dec,
      problems_total: this.problems.size,
      audit: this.verifyChain(),
    };
  }

  exportSignedBundle(status?: string | null) {
    const chain = this.verifyChain();
    const problems = this.listProblems(status).map((p) => this.publicView(p));
    return this.signer.signBundle({
      schema: "icos.federation.v1",
      node_id: this.nodeId,
      city: this.city,
      exported_at: new Date().toISOString(),
      audit_head: chain.head,
      audit_length: chain.length,
      problems,
    });
  }
}
