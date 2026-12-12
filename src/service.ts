import crypto from "node:crypto";
import { CITY, GLOBAL_CORRIDORS, NODE_ID, PILOT_AREA, ROAD_CLASSES, ROADS } from "./cityData.ts";
import { PotholeClassifier, bboxFraction, levelForScore } from "./classifier.ts";
import type { WeatherContext } from "./civicContext.ts";
import { matchScore } from "./duplicates.ts";
import { Conflict, Forbidden, NotFound, ValidationError } from "./errors.ts";
import { FederationSigner } from "./federation.ts";
import { haversineM, validCoord } from "./geo.ts";
import type { BBox } from "./geo.ts";
import {
  decodeImage,
  dhash,
  gradientCorrespondenceSimilarity,
  normalizeForStorage,
  qualityReport,
  sha256Hex,
} from "./imaging.ts";
import type { DecodedImage, QualityReport } from "./imaging.ts";
import { assessWithCascade, defaultDepartmentForCategory } from "./multiModel.ts";
import { calibratePriorityWeights, computePriority } from "./priority.ts";
import type { PriorityDetail } from "./priority.ts";
import { RateLimiter } from "./security.ts";
import { SEEDED_PROBLEMS, SEEDED_STATS } from "./seedData.ts";
import { HybridObjectStorage } from "./storage.ts";
import { VALID_CATEGORIES } from "./validation.ts";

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
const ALLOWED_CAT_SET = new Set<string>(VALID_CATEGORIES);

export interface PublicProblemView {
  id: string;
  category: string;
  damage_class: string;
  lat: number;
  lon: number;
  status: string;
  stage_label: string;
  severity: string;
  priority: number;
  trust: string;
  trust_basis: string | null;
  n_reporters: number;
  first_seen: number;
  last_seen: number;
  road: string;
  road_class: string;
  city: string;
  country: string;
  region: string;
  corridor_id: string;
  department: string;
  sla_hours: number;
  sla_deadline_ts: number;
  sla_breached: boolean;
  estimated_cost_inr: number;
  estimated_asphalt_liters: number;
  is_emergency: boolean;
  suggested_action: string | null;
  verification_basis: string | null;
  reopened_count: number;
  upvotes: number;
  has_before_image: boolean;
  has_after_image: boolean;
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
  emergency: boolean;
  ai_label: string | null;
  ai_conf: number | null;
  ai_severity: string | null;
  ai_sev_score: number | null;
  ai_model: string | null;
  ai_department: string | null;
  ai_suggested_action: string | null;
  quality: QualityReport | Record<string, never>;
  decision: "accepted" | "needs_review" | "rejected";
  reasons: string[];
}

interface StoredProblem {
  id: string;
  category: string;
  damage_class: string;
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
  road_class: string;
  department: string;
  sla_hours: number;
  estimated_cost_inr: number;
  estimated_asphalt_liters: number;
  is_emergency: boolean;
  suggested_action: string | null;
  upvotes: number;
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

interface ContributorStats {
  uid: string;
  display_name: string;
  city?: string;
  region?: string;
  points: number;
  reports_count: number;
  verified_count: number;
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

function computeSlaHours(severity: string, isEmergency: boolean): number {
  if (isEmergency) return 4;
  if (severity === "critical") return 24;
  if (severity === "high") return 48;
  if (severity === "medium") return 96;
  return 168;
}

function estimateCostInr(
  category: string,
  severity: string,
  roadClass: string,
  reopenedCount: number,
  isEmergency: boolean,
): number {
  const baseByCat: Record<string, number> = {
    pothole: 16000,
    drainage_overflow: 24000,
    fallen_tree: 18500,
    open_manhole: 34000,
    road_collapse: 68000,
  };
  const sevMult: Record<string, number> = {
    critical: 1.85,
    high: 1.4,
    medium: 1.0,
    low: 0.7,
    none: 0.5,
  };
  const roadMult: Record<string, number> = {
    arterial: 1.45,
    collector: 1.15,
    local: 0.9,
    lane: 0.75,
  };
  const base = baseByCat[category] ?? 16000;
  const repeatMult = reopenedCount > 0 ? 1 + Math.min(reopenedCount * 0.35, 0.9) : 1.0;
  const emergMult = isEmergency ? 1.25 : 1.0;
  const total = base * (sevMult[severity] ?? 1.0) * (roadMult[roadClass] ?? 1.0) * repeatMult * emergMult;
  return Math.round(total / 500) * 500;
}

function civicStageLabel(p: StoredProblem): string {
  if (p.status === DONE) return "Resolved";
  if (p.status === CLAIMED) return "In Progress";
  if (p.status === ASSIGNED) return "Assigned";
  if (p.status === REOPENED) return "Reopened";
  return p.trust === "CONFIRMED" ? "Verified" : "Reported";
}

function badgeForPoints(points: number): string {
  if (points >= 300) return "City Steward";
  if (points >= 150) return "Corridor Sentinel";
  if (points >= 75) return "Verified Scout";
  return "Civic Reporter";
}

export interface FederationPeer {
  node_id: string;
  city: string;
  endpoint_url: string;
  public_key_pem: string | null;
  status: "self" | "discovered" | "registered";
  last_seen: string;
}

export class CityNode {
  public readonly nodeId = NODE_ID;
  public readonly city = CITY;
  public readonly bbox: BBox = PILOT_AREA;
  public readonly clf = new PotholeClassifier();
  public readonly storage = new HybridObjectStorage();
  private readonly signer = new FederationSigner();
  private readonly limiter = new RateLimiter(20, 3600.0);

  private counters = new Map<string, number>();
  private problems = new Map<string, StoredProblem>();
  private reports = new Map<string, StoredReport>();
  private repairs: StoredRepair[] = [];
  private feedbackVotes = new Map<string, Set<string>>();
  private upvoteVotes = new Map<string, Set<string>>();
  private events: AuditEvent[] = [];
  private contributors = new Map<string, ContributorStats>();
  private peers = new Map<string, FederationPeer>();
  private seededDecisionCounts: Record<string, number> = { ...SEEDED_STATS.reports_by_decision };

  constructor(seedDemo = true) {
    this.peers.set(this.nodeId, {
      node_id: this.nodeId,
      city: this.city,
      endpoint_url: "/api/v1/federation/bundle",
      public_key_pem: null,
      status: "self",
      last_seen: new Date().toISOString(),
    });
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

  private saveReport(rid: string, rep: StoredReport) {
    if (!this.reports.has(rid) && this.reports.size >= 5000) {
      const oldest = this.reports.keys().next().value;
      if (oldest !== undefined) this.reports.delete(oldest);
    }
    this.reports.set(rid, rep);
  }

  private awardPoints(userId: string, pointsDelta: number, reportInc = 0, verifiedInc = 0) {
    const uid = userId.replace(/[^a-zA-Z0-9._-]/g, "_") || "citizen";
    const cur = this.contributors.get(uid) ?? {
      uid,
      display_name: uid,
      points: 0,
      reports_count: 0,
      verified_count: 0,
    };
    cur.points += pointsDelta;
    cur.reports_count += reportInc;
    cur.verified_count += verifiedInc;
    this.contributors.set(uid, cur);
  }

  private appendEvent(
    actor: string,
    typ: string,
    subject: string,
    payload: Record<string, unknown>,
    ts?: number,
  ): string {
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
    const pilotContributors: ContributorStats[] = [
      {
        uid: "aarav_west",
        display_name: "Aarav Patel",
        city: "Ahmedabad, IN",
        region: "South Asia",
        points: 325,
        reports_count: 9,
        verified_count: 7,
      },
      {
        uid: "meera_navrang",
        display_name: "Meera Shah",
        city: "Ahmedabad, IN",
        region: "South Asia",
        points: 240,
        reports_count: 7,
        verified_count: 5,
      },
      {
        uid: "kiran_cgroad",
        display_name: "Kiran Desai",
        city: "Ahmedabad, IN",
        region: "South Asia",
        points: 175,
        reports_count: 5,
        verified_count: 4,
      },
      {
        uid: "rohan_pilot",
        display_name: "Rohan Mehta",
        city: "Ahmedabad, IN",
        region: "South Asia",
        points: 110,
        reports_count: 4,
        verified_count: 2,
      },
    ];
    for (const c of pilotContributors) {
      this.contributors.set(c.uid, c);
    }

    for (const sp of SEEDED_PROBLEMS) {
      const roadMeta = ROADS.find((r) => r.name === sp.road);
      const roadClass =
        roadMeta?.class ??
        (sp.road.includes("Arterial") ? "arterial" : sp.road.includes("Collector") ? "collector" : "local");
      const isEmergency = sp.id === "P-000016" || sp.id === "P-000008";
      const cat = sp.id === "P-000008" ? "drainage_overflow" : sp.category;
      const routing = defaultDepartmentForCategory(cat, isEmergency);
      const slaHours = computeSlaHours(sp.severity, isEmergency);
      const costInr = estimateCostInr(cat, sp.severity, roadClass, sp.reopened_count, isEmergency);

      const p: StoredProblem = {
        id: sp.id,
        category: cat,
        damage_class: cat === "pothole" ? "pothole" : cat,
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
          road: { name: sp.road, class: roadClass, distance_m: 0 },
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
        verified_at: sp.status === DONE ? sp.last_seen + 36 * 3600 : null,
        verified_by: sp.status === DONE ? "verifier01" : null,
        verification_basis: sp.verification_basis,
        reopened_count: sp.reopened_count,
        road_name: sp.road,
        road_class: roadClass,
        department: routing.department,
        sla_hours: slaHours,
        estimated_cost_inr: costInr,
        estimated_asphalt_liters: Math.round((sp.severity === "critical" ? 36 : 18) * 10) / 10,
        is_emergency: isEmergency,
        suggested_action: routing.action,
        upvotes: sp.n_reporters,
      };
      this.problems.set(p.id, p);
      this.appendEvent(
        "pilot_seed",
        "problem_seeded",
        p.id,
        { status: p.status, priority: p.priority, department: p.department },
        sp.first_seen,
      );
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

  private async saveImage(jpeg: Buffer): Promise<string> {
    const h = sha256Hex(jpeg);
    const rel = `images/${h}.jpg`;
    if (!this.storage.hasObject(rel)) {
      await this.storage.putObject(rel, jpeg, "image/jpeg");
    }
    return rel;
  }

  loadImageBytes(rel: string): Buffer | null {
    return this.storage.getObject(rel);
  }

  hasProblemImage(pid: string, which: "before" | "after"): boolean {
    if (which === "before") {
      return Array.from(this.reports.values()).some((r) => r.problem_id === pid && Boolean(r.image_path));
    }
    return this.repairs.some((r) => r.problem_id === pid && Boolean(r.image_path));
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
    emergency?: boolean;
    note?: string;
    referenceScaleCm?: number | null;
  }) {
    const now = this.clock();
    const category = args.category || "pothole";
    if (!ALLOWED_CAT_SET.has(category)) {
      throw new ValidationError("category_not_supported_in_pilot", "category_not_supported_in_pilot");
    }
    const lat = this.parseNum(args.lat, "lat");
    const lon = this.parseNum(args.lon, "lon");
    const acc = this.parseNum(args.accuracyM ?? 10.0, "accuracy");
    if (!validCoord(lat, lon) || !(acc > 0 && acc <= 5000)) {
      throw new ValidationError("coordinates_invalid", "coordinates_invalid");
    }
    const captured =
      args.capturedAt == null || args.capturedAt === ""
        ? now
        : this.parseNum(args.capturedAt, "captured_at");
    if (captured > now + 300 || captured < now - 86400) {
      throw new ValidationError("timestamp_out_of_window", "timestamp_out_of_window");
    }
    this.limiter.check(args.user, now);

    const rid = this.nextId("R");
    const sha = sha256Hex(args.imageBytes);
    const emergencyFlag = Boolean(
      args.emergency ||
      category === "open_manhole" ||
      category === "fallen_tree" ||
      category === "road_collapse",
    );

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
        emergency: emergencyFlag,
        ai_label: null,
        ai_conf: null,
        ai_severity: null,
        ai_sev_score: null,
        ai_model: null,
        ai_department: null,
        ai_suggested_action: null,
        quality: quality ?? {},
        decision: "rejected",
        reasons,
      };
      this.saveReport(rid, rep);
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

    const stage1 = await this.clf.predict(img, args.referenceScaleCm);
    const jpeg = await normalizeForStorage(img);
    const ensemble = await assessWithCascade(stage1, jpeg, {
      note: args.note,
      categoryHint: category,
      emergencyHint: emergencyFlag,
    });
    const finalIsEmergency = Boolean(emergencyFlag || ensemble.is_emergency);
    const det = {
      ...stage1,
      label: finalIsEmergency && category !== "pothole" ? ("pothole" as const) : ensemble.final_label,
      category: ensemble.final_category,
      damage_class:
        stage1.damage_class !== "none" ? stage1.damage_class : finalIsEmergency ? category : "pothole",
      department: ensemble.final_department,
      suggested_action: ensemble.suggested_action,
      is_emergency: finalIsEmergency,
      confidence: ensemble.final_confidence,
      severity: finalIsEmergency ? ("critical" as const) : ensemble.final_severity,
      severity_score: finalIsEmergency
        ? Math.max(ensemble.final_severity_score, 0.92)
        : ensemble.final_severity_score,
      model_version: ensemble.model_chain.join(" -> "),
    };
    const path = await this.saveImage(jpeg);
    const dh = await dhash(img);
    const dhashHex = dh.toString(16).padStart(16, "0");

    if (det.label !== "pothole") {
      const decision: "rejected" | "needs_review" =
        det.confidence >= REJECT_CONF ? "rejected" : "needs_review";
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
        category: det.category,
        emergency: finalIsEmergency,
        ai_label: det.label,
        ai_conf: det.confidence,
        ai_severity: det.severity,
        ai_sev_score: det.severity_score,
        ai_model: det.model_version,
        ai_department: det.department,
        ai_suggested_action: det.suggested_action,
        quality,
        decision,
        reasons,
      };
      this.saveReport(rid, rep);
      this.appendEvent(args.user, `report_${decision}`, rid, {
        reasons,
        ai: det,
        stage2: ensemble.stage2.status,
      });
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

    const { pid, isNew, match } = this.attach(
      args.user,
      lat,
      lon,
      acc,
      now,
      det.category,
      dh,
      finalIsEmergency,
      det.department,
      det.suggested_action,
      det.damage_class,
      det.geometry?.estimated_asphalt_liters ?? 18,
    );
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
      category: det.category,
      emergency: finalIsEmergency,
      ai_label: det.label,
      ai_conf: det.confidence,
      ai_severity: det.severity,
      ai_sev_score: det.severity_score,
      ai_model: det.model_version,
      ai_department: det.department,
      ai_suggested_action: det.suggested_action,
      quality,
      decision: "accepted",
      reasons: [],
    };
    this.saveReport(rid, rep);
    const ptsAwarded = finalIsEmergency ? 40 : 25;
    this.awardPoints(args.user, ptsAwarded, 1, 0);

    this.appendEvent(args.user, "report_accepted", rid, {
      problem: pid,
      new_problem: isNew,
      match,
      category: det.category,
      department: det.department,
      is_emergency: finalIsEmergency,
      ai_conf: Math.round(det.confidence * 1000) / 1000,
      model_chain: ensemble.model_chain,
      note: args.note ? String(args.note).slice(0, 240) : undefined,
    });
    this.afterAttach(pid, args.user);
    return {
      report_id: rid,
      decision: "accepted" as const,
      reasons: [] as string[],
      problem_id: pid,
      new_problem: isNew,
      match,
      department: det.department,
      suggested_action: det.suggested_action,
      is_emergency: finalIsEmergency,
      sla_hours: this.getProblem(pid).sla_hours,
      civic_points_awarded: ptsAwarded,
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
    isEmergency = false,
    department?: string,
    suggestedAction?: string,
    damageClass = "pothole",
    asphaltLiters = 18,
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
      if (isEmergency) {
        best.is_emergency = true;
        best.department = "Emergency Response";
        best.sla_hours = 4;
      }
      if (damageClass && damageClass !== "none") {
        best.damage_class = damageClass;
      }
      best.estimated_asphalt_liters = Math.max(best.estimated_asphalt_liters, asphaltLiters);
      return { pid: best.id, isNew: false, match: bestM };
    }

    const pid = this.nextId("P");
    const pr = computePriority({
      lat,
      lon,
      severityScore: isEmergency ? 0.95 : 0.5,
      nReporters: 1,
      meanConfidence: 0.8,
      ageDays: 0,
      priorRepairsNearby: 0,
      fieldConfirmed: false,
    });
    const routing = defaultDepartmentForCategory(category, isEmergency);
    const sev = isEmergency ? "critical" : "medium";
    const slaHours = computeSlaHours(sev, isEmergency);

    const np: StoredProblem = {
      id: pid,
      category,
      damage_class: damageClass || category,
      lat,
      lon,
      status: OPEN,
      severity_score: isEmergency ? 0.95 : 0.5,
      severity: sev,
      priority: isEmergency ? Math.max(pr.score, 90) : pr.score,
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
      road_class: pr.road.class,
      department: department || routing.department,
      sla_hours: slaHours,
      estimated_cost_inr: estimateCostInr(category, sev, pr.road.class, 0, isEmergency),
      estimated_asphalt_liters: Math.round(asphaltLiters * 10) / 10,
      is_emergency: isEmergency,
      suggested_action: suggestedAction || routing.action,
      upvotes: 1,
    };
    this.problems.set(pid, np);
    this.appendEvent(reporter, "problem_opened", pid, { lat, lon, category, is_emergency: isEmergency });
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
    const { pid, isNew } = this.attach(
      r.reporter,
      r.lat,
      r.lon,
      r.acc_m,
      r.received_at,
      r.category,
      dh,
      r.emergency,
      r.ai_department ?? undefined,
      r.ai_suggested_action ?? undefined,
    );
    r.decision = "accepted";
    r.problem_id = pid;
    r.reasons = [];
    this.awardPoints(r.reporter, 25, 1, 0);
    this.appendEvent(admin, "review_approved", reportId, { problem: pid, new_problem: isNew });
    this.afterAttach(pid, admin);
    return { report_id: reportId, decision: "accepted", problem_id: pid };
  }

  escalateEmergency(problemId: string, actor: string, note = ""): StoredProblem {
    const p = this.getProblem(problemId);
    if (p.status === DONE) {
      throw new Conflict("cannot escalate a verified resolved problem", "already_resolved");
    }
    p.is_emergency = true;
    p.severity = "critical";
    p.severity_score = Math.max(p.severity_score, 0.96);
    p.department = "Emergency Response";
    p.sla_hours = 4;
    p.priority = Math.max(p.priority, 94);
    p.estimated_cost_inr = estimateCostInr(p.category, "critical", p.road_class, p.reopened_count, true);
    p.suggested_action =
      note.trim() ||
      "Immediate emergency barricade + rapid-response crew dispatch required under 4-hour SLA.";
    this.appendEvent(actor, "admin_audit_event", problemId, {
      action: "emergency_escalated",
      sla_hours: 4,
      department: p.department,
      note: note.slice(0, 200),
    });
    return p;
  }

  refreshProblem(pid: string): StoredProblem {
    const p = this.getProblem(pid);
    const reps = Array.from(this.reports.values()).filter(
      (r) => r.problem_id === pid && r.decision === "accepted",
    );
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

    const isEmergency = Boolean(p.is_emergency || reps.some((r) => r.emergency));
    const finalSeverity = isEmergency ? "critical" : levelForScore(sev);
    const bestDept = reps.find((r) => r.ai_department)?.ai_department || p.department;
    const bestAction = reps.find((r) => r.ai_suggested_action)?.ai_suggested_action || p.suggested_action;

    p.lat = lat;
    p.lon = lon;
    p.severity_score = sev;
    p.severity = finalSeverity;
    p.priority = isEmergency ? Math.max(pr.score, 90) : pr.score;
    p.priority_detail = pr;
    p.n_reports = reps.length;
    p.n_reporters = nRep;
    p.mean_conf = conf;
    p.first_seen = first;
    p.last_seen = last;
    p.trust = trust;
    p.trust_basis = basis;
    p.road_name = pr.road.name;
    p.road_class = pr.road.class;
    p.is_emergency = isEmergency;
    p.department = isEmergency ? "Emergency Response" : bestDept;
    p.sla_hours = computeSlaHours(finalSeverity, isEmergency);
    p.estimated_cost_inr = estimateCostInr(
      p.category,
      finalSeverity,
      pr.road.class,
      p.reopened_count,
      isEmergency,
    );
    p.suggested_action = bestAction;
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
        const corr = await gradientCorrespondenceSimilarity(bImg, img, 48, excl);
        sim = corr.combined_similarity;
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
    const path = await this.saveImage(await normalizeForStorage(img));

    if (this.repairs.length >= 2500) {
      this.repairs.shift();
    }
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
      const reporters = new Set(
        Array.from(this.reports.values())
          .filter((r) => r.problem_id === problemId && r.decision === "accepted")
          .map((r) => r.reporter),
      );
      for (const rep of reporters) {
        this.awardPoints(rep, 30, 0, 1);
      }
    } else {
      this.transition(p, REOPENED, verifier, "field_verifier_rejected_repair");
      p.reopened_count += 1;
      p.estimated_cost_inr = estimateCostInr(
        p.category,
        p.severity,
        p.road_class,
        p.reopened_count,
        p.is_emergency,
      );
    }
    return this.refreshProblem(problemId);
  }

  feedback(problemId: string, citizen: string, kind: unknown): StoredProblem {
    const p = this.getProblem(problemId);
    if (kind !== "fixed" && kind !== "not_fixed") {
      throw new ValidationError("kind_invalid", "kind_invalid");
    }
    if (p.status !== CLAIMED) {
      throw new Conflict(
        "feedback is accepted only while a repair is awaiting verification",
        "illegal_transition",
      );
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
      p.estimated_cost_inr = estimateCostInr(
        p.category,
        p.severity,
        p.road_class,
        p.reopened_count,
        p.is_emergency,
      );
    } else if (nFixed >= COMMUNITY_QUORUM && nFixed > nNot) {
      this.transition(p, DONE, citizen, "community_quorum_fixed");
      p.verified_at = this.clock();
      p.verified_by = "community";
      p.verification_basis = "community_quorum";
    }
    return this.refreshProblem(problemId);
  }

  upvoteProblem(
    problemId: string,
    voterKey: string,
  ): { problem: PublicProblemView; already_upvoted: boolean } {
    const p = this.getProblem(problemId);
    const set = this.upvoteVotes.get(problemId) ?? new Set<string>();
    if (set.has(voterKey)) {
      return { problem: this.publicView(p), already_upvoted: true };
    }
    set.add(voterKey);
    this.upvoteVotes.set(problemId, set);
    p.upvotes += 1;
    if (voterKey.startsWith("user:")) {
      this.awardPoints(voterKey.slice(5), 10, 0, 0);
    }
    this.appendEvent(voterKey, "problem_upvoted", problemId, { upvotes: p.upvotes });
    return { problem: this.publicView(p), already_upvoted: false };
  }

  wardAnalytics() {
    const now = this.clock();
    const corridorMap = new Map<
      string,
      {
        corridor: string;
        total: number;
        open: number;
        assigned: number;
        claimed: number;
        verified: number;
        reopened: number;
        high_priority_count: number;
        upvotes: number;
        priority_sum: number;
        sla_breached: number;
        repeat_failures: number;
        estimated_cost_inr: number;
      }
    >();
    const deptMap = new Map<
      string,
      {
        department: string;
        pending: number;
        resolved: number;
        emergency_count: number;
        sla_breached: number;
        estimated_budget_inr: number;
      }
    >();
    const heatmapPoints: Array<[number, number, number]> = [];
    let pendingCount = 0;
    let resolvedCount = 0;
    let slaBreachedCount = 0;
    let repeatFailuresTotal = 0;
    let totalBudgetInr = 0;

    for (const p of this.problems.values()) {
      const corridor = p.road_name || "Unknown corridor";
      let row = corridorMap.get(corridor);
      if (!row) {
        row = {
          corridor,
          total: 0,
          open: 0,
          assigned: 0,
          claimed: 0,
          verified: 0,
          reopened: 0,
          high_priority_count: 0,
          upvotes: 0,
          priority_sum: 0,
          sla_breached: 0,
          repeat_failures: 0,
          estimated_cost_inr: 0,
        };
        corridorMap.set(corridor, row);
      }

      const deadline = p.first_seen + p.sla_hours * 3600;
      const breached = p.status !== DONE && now > deadline;

      row.total += 1;
      row.priority_sum += p.priority;
      row.upvotes += p.upvotes;
      if (p.priority >= 60) row.high_priority_count += 1;
      if (p.reopened_count > 0) {
        row.repeat_failures += p.reopened_count;
        repeatFailuresTotal += p.reopened_count;
      }
      if (breached) {
        row.sla_breached += 1;
        slaBreachedCount += 1;
      }
      if (p.status !== DONE) {
        row.estimated_cost_inr += p.estimated_cost_inr;
        totalBudgetInr += p.estimated_cost_inr;
        pendingCount += 1;
      } else {
        resolvedCount += 1;
      }

      if (p.status === OPEN) row.open += 1;
      else if (p.status === ASSIGNED) row.assigned += 1;
      else if (p.status === CLAIMED) row.claimed += 1;
      else if (p.status === DONE) row.verified += 1;
      else if (p.status === REOPENED) row.reopened += 1;

      const dept = p.department || "Road Engineering";
      const dRow = deptMap.get(dept) ?? {
        department: dept,
        pending: 0,
        resolved: 0,
        emergency_count: 0,
        sla_breached: 0,
        estimated_budget_inr: 0,
      };
      if (p.status === DONE) {
        dRow.resolved += 1;
      } else {
        dRow.pending += 1;
        dRow.estimated_budget_inr += p.estimated_cost_inr;
      }
      if (p.is_emergency && p.status !== DONE) dRow.emergency_count += 1;
      if (breached) dRow.sla_breached += 1;
      deptMap.set(dept, dRow);

      if (p.status !== DONE) {
        heatmapPoints.push([round5(p.lat), round5(p.lon), Math.round((p.priority / 100) * 100) / 100]);
      }
    }

    const corridors = Array.from(corridorMap.values())
      .map((r) => ({
        corridor: r.corridor,
        city: this.city,
        country: "India",
        region: "South Asia",
        total: r.total,
        open: r.open,
        assigned: r.assigned,
        claimed: r.claimed,
        verified: r.verified,
        reopened: r.reopened,
        high_priority_count: r.high_priority_count,
        upvotes: r.upvotes,
        sla_breached: r.sla_breached,
        repeat_failures: r.repeat_failures,
        estimated_cost_inr: r.estimated_cost_inr,
        mean_priority: Math.round((r.priority_sum / Math.max(r.total, 1)) * 10) / 10,
      }))
      .sort((a, b) => b.mean_priority - a.mean_priority);

    const departments = Array.from(deptMap.values()).sort(
      (a, b) => b.pending - a.pending || b.estimated_budget_inr - a.estimated_budget_inr,
    );

    const globalCorridors = this.globalCorridorsTelemetry(null).map((gc) => ({
      id: gc.id,
      corridor: gc.name,
      city: gc.city,
      country: gc.country,
      region: gc.region,
      road_class: gc.road_class,
      lat: gc.lat,
      lon: gc.lon,
      bbox: gc.bbox,
      line: gc.line,
      is_pilot_node: gc.is_pilot_node,
      total: gc.verified_nearby_count,
      open: gc.is_pilot_node ? pendingCount : 0,
      assigned: gc.is_pilot_node
        ? Array.from(this.problems.values()).filter((p) => p.status === ASSIGNED).length
        : 0,
      claimed: gc.is_pilot_node
        ? Array.from(this.problems.values()).filter((p) => p.status === CLAIMED).length
        : 0,
      verified: gc.is_pilot_node ? resolvedCount : 0,
      sla_breached: gc.is_pilot_node ? slaBreachedCount : 0,
      estimated_cost_inr: gc.is_pilot_node ? totalBudgetInr : 0,
      risk_score: gc.risk_score,
      risk_band: gc.risk_band,
      predicted_window_days: gc.predicted_window_days,
      mean_priority: gc.is_pilot_node
        ? Math.round(
            (Array.from(this.problems.values()).reduce((acc, p) => acc + p.priority, 0) /
              Math.max(this.problems.size, 1)) *
              10,
          ) / 10
        : gc.risk_score,
    }));

    return {
      node_id: this.nodeId,
      city: this.city,
      global_corridors_count: GLOBAL_CORRIDORS.length,
      regions_count: new Set(GLOBAL_CORRIDORS.map((g) => g.region)).size,
      corridors,
      global_corridors: globalCorridors,
      departments,
      heatmap_points: heatmapPoints,
      active_total: heatmapPoints.length,
      pending_count: pendingCount,
      resolved_count: resolvedCount,
      sla_breached_count: slaBreachedCount,
      repeat_failures: repeatFailuresTotal,
      estimated_budget_inr: totalBudgetInr,
    };
  }

  transparencySummary() {
    const analytics = this.wardAnalytics();
    const total = this.problems.size;
    const resolutionRatePct = total > 0 ? Math.round((analytics.resolved_count / total) * 1000) / 10 : 0;

    let fixHoursSum = 0;
    let fixCount = 0;
    let emergencyOpenCount = 0;
    for (const p of this.problems.values()) {
      if (p.status === DONE && p.verified_at && p.verified_at >= p.first_seen) {
        fixHoursSum += (p.verified_at - p.first_seen) / 3600;
        fixCount += 1;
      }
      if (p.status !== DONE && p.is_emergency) {
        emergencyOpenCount += 1;
      }
    }

    const avgFixHours = fixCount > 0 ? Math.round((fixHoursSum / fixCount) * 10) / 10 : 36.0;
    const slaCompliancePct =
      total > 0 ? Math.round(((total - analytics.sla_breached_count) / total) * 1000) / 10 : 100;

    const wardLeaderboard = analytics.corridors
      .map((c) => ({
        ward: c.corridor,
        city: c.city,
        country: c.country,
        region: c.region,
        resolved: c.verified,
        total: c.total,
        resolution_rate_pct: c.total > 0 ? Math.round((c.verified / c.total) * 1000) / 10 : 0,
        pending: c.total - c.verified,
        estimated_cost_inr: c.estimated_cost_inr,
      }))
      .sort((a, b) => b.resolution_rate_pct - a.resolution_rate_pct || b.resolved - a.resolved);

    const globalCorridorBoard = analytics.global_corridors.map((gc) => ({
      id: gc.id,
      ward: gc.corridor,
      city: gc.city,
      country: gc.country,
      region: gc.region,
      resolved: gc.verified,
      pending: gc.open,
      total: gc.total,
      resolution_rate_pct: gc.total > 0 ? Math.round((gc.verified / gc.total) * 1000) / 10 : null,
      risk_score: gc.risk_score,
      is_pilot_node: gc.is_pilot_node,
    }));

    return {
      node_id: this.nodeId,
      city: this.city,
      global_corridors_monitored: GLOBAL_CORRIDORS.length,
      regions_covered: new Set(GLOBAL_CORRIDORS.map((g) => g.region)).size,
      total_mapped: total,
      resolved_count: analytics.resolved_count,
      pending_count: analytics.pending_count,
      emergency_open_count: emergencyOpenCount,
      resolution_rate_pct: resolutionRatePct,
      avg_fix_hours: avgFixHours,
      sla_compliance_pct: slaCompliancePct,
      total_estimated_budget_inr: analytics.estimated_budget_inr,
      repeat_failures_total: analytics.repeat_failures,
      ward_leaderboard: wardLeaderboard,
      global_corridor_board: globalCorridorBoard,
      departments: analytics.departments,
    };
  }

  predictiveHotspots(weather?: WeatherContext | null) {
    const riskFactorByMoisture: Record<string, number> = {
      monsoon_alert: 0.28,
      elevated: 0.14,
      dry: 0.04,
      unknown: 0.08,
    };
    const moistureRisk = weather?.road_moisture_risk ?? "unknown";
    const rainBoost = riskFactorByMoisture[moistureRisk] ?? 0.08;

    const predictedZones = ROADS.map((road, idx) => {
      const mid = road.line[Math.floor(road.line.length / 2)];
      const [importance, speed] = ROAD_CLASSES[road.class];
      const onRoad = Array.from(this.problems.values()).filter((p) => p.road_name === road.name);
      const reopenCount = onRoad.reduce((acc, p) => acc + p.reopened_count, 0);
      const densityFactor = Math.min(1, onRoad.length / 4);
      const trafficWear = 0.5 * importance + 0.5 * speed;
      const ageFactor = Math.min(1, 0.35 + idx * 0.08);
      const rawRisk =
        0.35 * densityFactor +
        0.25 * trafficWear +
        0.15 * Math.min(1, reopenCount / 2) +
        0.15 * ageFactor +
        rainBoost;
      const riskScore = Math.min(99, Math.max(18, Math.round(rawRisk * 100)));
      const riskBand = riskScore >= 70 ? "critical" : riskScore >= 50 ? "elevated" : "moderate";
      const drivers = [
        `Traffic load (${road.class})`,
        `${onRoad.length} prior defect(s)`,
        moistureRisk === "monsoon_alert"
          ? "Monsoon moisture fatigue"
          : moistureRisk === "elevated"
            ? "Elevated surface moisture"
            : "Surface wear progression",
      ];
      if (reopenCount > 0) drivers.unshift(`${reopenCount} repeat repair failure(s)`);

      return {
        corridor: road.name,
        city: this.city,
        country: "India",
        region: "South Asia",
        road_class: road.class,
        lat: round5(mid[0]),
        lon: round5(mid[1]),
        risk_score: riskScore,
        risk_band: riskBand,
        predicted_window_days: riskScore >= 70 ? 7 : riskScore >= 50 ? 14 : 30,
        recommended_preventive_budget_inr: Math.round((15000 + riskScore * 450) / 500) * 500,
        drivers,
      };
    }).sort((a, b) => b.risk_score - a.risk_score);

    const globalPredictedZones = this.globalCorridorsTelemetry(weather)
      .map((gc) => ({
        id: gc.id,
        corridor: gc.name,
        city: gc.city,
        country: gc.country,
        region: gc.region,
        road_class: gc.road_class,
        lat: gc.lat,
        lon: gc.lon,
        bbox: gc.bbox,
        is_pilot_node: gc.is_pilot_node,
        risk_score: gc.risk_score,
        risk_band: gc.risk_band,
        predicted_window_days: gc.predicted_window_days,
        verified_nearby_count: gc.verified_nearby_count,
        recommended_preventive_budget_inr: Math.round((18000 + gc.risk_score * 500) / 500) * 500,
        drivers: gc.drivers,
      }))
      .sort((a, b) => b.risk_score - a.risk_score);

    return {
      generated_at: new Date().toISOString(),
      moisture_risk: moistureRisk,
      monsoon_note:
        weather?.monsoon_priority_note ||
        "Combining historical defect clustering, traffic load class, repeat-failure history, and surface moisture.",
      predicted_zones: predictedZones,
      global_predicted_zones: globalPredictedZones,
    };
  }

  digitalTwinSegments(weather?: WeatherContext | null) {
    const predictions = this.predictiveHotspots(weather);
    const predMap = new Map(predictions.predicted_zones.map((z) => [z.corridor, z]));
    const now = this.clock();

    return ROADS.map((road) => {
      const onRoad = Array.from(this.problems.values()).filter((p) => p.road_name === road.name);
      const active = onRoad.filter((p) => p.status !== DONE);
      const emergencyCount = active.filter((p) => p.is_emergency).length;
      const slaBreached = active.filter((p) => now > p.first_seen + p.sla_hours * 3600).length;
      const penalty = active.reduce(
        (acc, p) => acc + (p.severity === "critical" ? 16 : p.severity === "high" ? 11 : 7),
        0,
      );
      const reopenPenalty = onRoad.reduce((acc, p) => acc + p.reopened_count * 9, 0);
      const pciScore = Math.max(12, Math.min(98, 96 - penalty - reopenPenalty));
      const pred = predMap.get(road.name);

      return {
        name: road.name,
        city: this.city,
        country: "India",
        region: "South Asia",
        road_class: road.class,
        line: road.line,
        pci_score: pciScore,
        condition_band: pciScore >= 75 ? "good" : pciScore >= 50 ? "fair" : "critical",
        active_defects: active.length,
        resolved_defects: onRoad.length - active.length,
        emergency_count: emergencyCount,
        sla_breached: slaBreached,
        next_30d_risk: pred?.risk_score ?? 40,
        estimated_repair_inr: active.reduce((acc, p) => acc + p.estimated_cost_inr, 0),
      };
    });
  }

  globalDigitalTwinSegments(weather?: WeatherContext | null) {
    const globalList = this.globalCorridorsTelemetry(weather);
    const activePilotProblems = Array.from(this.problems.values()).filter((p) => p.status !== DONE);
    const pilotResolved = this.problems.size - activePilotProblems.length;
    const now = this.clock();

    return globalList.map((gc) => {
      const isPilot = Boolean(gc.is_pilot_node);
      const emergencyCount = isPilot ? activePilotProblems.filter((p) => p.is_emergency).length : 0;
      const slaBreached = isPilot
        ? activePilotProblems.filter((p) => now > p.first_seen + p.sla_hours * 3600).length
        : 0;
      const pciScore = isPilot
        ? Math.max(24, Math.min(96, 94 - activePilotProblems.length * 4))
        : Math.max(38, Math.min(94, Math.round(98 - gc.risk_score * 0.65)));

      return {
        id: gc.id,
        name: gc.name,
        city: gc.city,
        country: gc.country,
        region: gc.region,
        road_class: gc.road_class,
        lat: gc.lat,
        lon: gc.lon,
        bbox: gc.bbox,
        line: gc.line,
        is_pilot_node: isPilot,
        pci_score: pciScore,
        condition_band: pciScore >= 75 ? "good" : pciScore >= 50 ? "fair" : "critical",
        active_defects: gc.active_nearby_count,
        resolved_defects: isPilot ? pilotResolved : 0,
        emergency_count: emergencyCount,
        sla_breached: slaBreached,
        next_30d_risk: gc.risk_score,
        estimated_repair_inr: isPilot
          ? activePilotProblems.reduce((acc, p) => acc + p.estimated_cost_inr, 0)
          : 0,
      };
    });
  }

  corridorTelemetry(args: {
    lat: number;
    lon: number;
    name: string;
    roadClass?: string;
    weather?: WeatherContext | null;
  }) {
    const roadClass = (
      args.roadClass && args.roadClass in ROAD_CLASSES ? args.roadClass : "local"
    ) as keyof typeof ROAD_CLASSES;
    const [importance, speed] = ROAD_CLASSES[roadClass];
    const riskFactorByMoisture: Record<string, number> = {
      monsoon_alert: 0.28,
      elevated: 0.14,
      dry: 0.04,
      unknown: 0.08,
    };
    const moistureRisk = args.weather?.road_moisture_risk ?? "unknown";
    const rainBoost = riskFactorByMoisture[moistureRisk] ?? 0.08;

    const nearbyProblems = Array.from(this.problems.values()).filter(
      (p) => haversineM(args.lat, args.lon, p.lat, p.lon) <= 500,
    );
    const activeNearby = nearbyProblems.filter((p) => p.status !== DONE);
    const verifiedNearby = nearbyProblems.filter((p) => p.trust === "CONFIRMED");
    const reopenCount = nearbyProblems.reduce((acc, p) => acc + p.reopened_count, 0);
    const densityFactor = Math.min(1, nearbyProblems.length / 4);
    const trafficWear = 0.5 * importance + 0.5 * speed;
    const rawRisk =
      0.35 * densityFactor +
      0.25 * trafficWear +
      0.15 * Math.min(1, reopenCount / 2) +
      0.15 * 0.4 +
      rainBoost;
    const riskScore = Math.min(99, Math.max(18, Math.round(rawRisk * 100)));
    const riskBand = riskScore >= 70 ? "critical" : riskScore >= 50 ? "elevated" : "moderate";

    const drivers = [
      `Verified OSM road class (${roadClass})`,
      `${verifiedNearby.length} verified node record(s) within 500m`,
      moistureRisk === "monsoon_alert"
        ? "Open-Meteo monsoon moisture alert"
        : moistureRisk === "elevated"
          ? "Open-Meteo elevated moisture outlook"
          : "Open-Meteo dry pavement telemetry",
    ];
    if (reopenCount > 0) drivers.unshift(`${reopenCount} repeat repair failure(s)`);

    return {
      corridor: args.name,
      road_class: roadClass,
      lat: round5(args.lat),
      lon: round5(args.lon),
      risk_score: riskScore,
      risk_band: riskBand,
      predicted_window_days: riskScore >= 70 ? 7 : riskScore >= 50 ? 14 : 30,
      moisture_risk: moistureRisk,
      verified_nearby_count: verifiedNearby.length,
      active_nearby_count: activeNearby.length,
      drivers,
      nearby_heatmap_points: activeNearby.map((p) => [
        round5(p.lat),
        round5(p.lon),
        Math.round((p.priority / 100) * 100) / 100,
      ]),
    };
  }

  globalCorridorsTelemetry(pilotWeather?: WeatherContext | null) {
    return GLOBAL_CORRIDORS.map((gc) => {
      const t = this.corridorTelemetry({
        lat: gc.lat,
        lon: gc.lon,
        name: `${gc.name}, ${gc.city}`,
        roadClass: gc.class,
        weather: gc.is_pilot_node ? pilotWeather : null,
      });
      const isPilot = Boolean(gc.is_pilot_node);
      const pilotActive = isPilot
        ? Array.from(this.problems.values()).filter((p) => p.status !== DONE).length
        : t.active_nearby_count;
      const pilotVerified = isPilot ? this.problems.size : t.verified_nearby_count;
      return {
        id: gc.id,
        name: gc.name,
        corridor: `${gc.name}, ${gc.city}`,
        city: gc.city,
        country: gc.country,
        region: gc.region,
        road_class: gc.class,
        lat: gc.lat,
        lon: gc.lon,
        bbox: gc.bbox,
        line: gc.line,
        is_pilot_node: isPilot,
        risk_score: t.risk_score,
        risk_band: t.risk_band,
        predicted_window_days: t.predicted_window_days,
        verified_nearby_count: pilotVerified,
        active_nearby_count: pilotActive,
        drivers: t.drivers,
      };
    });
  }

  leaderboard() {
    return Array.from(this.contributors.values())
      .map((c) => ({
        uid: c.uid,
        display_name: c.display_name,
        city: c.city || `${this.city}, IN`,
        region: c.region || "South Asia",
        points: c.points,
        badge: badgeForPoints(c.points),
        reports_count: c.reports_count,
        verified_count: c.verified_count,
      }))
      .sort((a, b) => b.points - a.points || b.verified_count - a.verified_count);
  }

  listProblems(
    status?: string | null,
    bbox?: number[] | null,
    minPriority?: number | null,
    limit = 500,
  ): StoredProblem[] {
    let rows = Array.from(this.problems.values());
    if (status) rows = rows.filter((p) => p.status === status);
    if (bbox) {
      rows = rows.filter(
        (p) => p.lat >= bbox[0] && p.lat <= bbox[2] && p.lon >= bbox[1] && p.lon <= bbox[3],
      );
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
        ai_department: r.ai_department,
        ai_suggested_action: r.ai_suggested_action,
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

  private nearestCorridorMeta(lat: number, lon: number) {
    let best = GLOBAL_CORRIDORS[0];
    let bestDist = Infinity;
    for (const gc of GLOBAL_CORRIDORS) {
      const d = haversineM(lat, lon, gc.lat, gc.lon);
      if (d < bestDist) {
        bestDist = d;
        best = gc;
      }
    }
    if (best && bestDist <= 50_000) {
      return {
        corridor_id: best.id,
        city: best.city,
        country: best.country,
        region: best.region,
      };
    }
    return {
      corridor_id: "GLB-AMD-01",
      city: this.city,
      country: "India",
      region: "South Asia",
    };
  }

  publicView(p: StoredProblem): PublicProblemView {
    const now = this.clock();
    const deadlineTs = p.first_seen + p.sla_hours * 3600;
    const meta = this.nearestCorridorMeta(p.lat, p.lon);
    return {
      id: p.id,
      category: p.category,
      damage_class: p.damage_class || p.category,
      lat: round5(p.lat),
      lon: round5(p.lon),
      status: p.status,
      stage_label: civicStageLabel(p),
      severity: p.severity,
      priority: p.priority,
      trust: p.trust,
      trust_basis: p.trust_basis,
      n_reporters: p.n_reporters,
      first_seen: p.first_seen,
      last_seen: p.last_seen,
      road: p.road_name,
      road_class: p.road_class,
      city: meta.city,
      country: meta.country,
      region: meta.region,
      corridor_id: meta.corridor_id,
      department: p.department,
      sla_hours: p.sla_hours,
      sla_deadline_ts: deadlineTs,
      sla_breached: p.status !== DONE && now > deadlineTs,
      estimated_cost_inr: p.estimated_cost_inr,
      estimated_asphalt_liters: p.estimated_asphalt_liters,
      is_emergency: p.is_emergency,
      suggested_action: p.suggested_action,
      verification_basis: p.verification_basis,
      reopened_count: p.reopened_count,
      upvotes: p.upvotes,
      has_before_image: this.hasProblemImage(p.id, "before"),
      has_after_image: this.hasProblemImage(p.id, "after"),
    };
  }

  ingestDashcamFrames(
    vehicleId: string,
    frames: Array<{
      frame_index: number;
      lat: number;
      lon: number;
      captured_at?: number;
      bbox?: [number, number, number, number];
      confidence: number;
      damage_class: string;
      severity_score: number;
      dhash_hex?: string;
    }>,
    actor: string,
  ) {
    const now = this.clock();
    const sorted = frames.slice().sort((a, b) => a.frame_index - b.frame_index);
    const activeTracks: Array<{
      track_id: string;
      problem_id: string;
      last_lat: number;
      last_lon: number;
      last_frame: number;
      last_bbox?: [number, number, number, number];
      frames_merged: number;
    }> = [];

    const iouBoxes = (
      a?: [number, number, number, number],
      b?: [number, number, number, number],
    ): number => {
      if (!a || !b) return 0;
      const x1 = Math.max(a[0], b[0]);
      const y1 = Math.max(a[1], b[1]);
      const x2 = Math.min(a[0] + a[2], b[0] + b[2]);
      const y2 = Math.min(a[1] + a[3], b[1] + b[3]);
      const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
      const union = a[2] * a[3] + b[2] * b[3] - inter;
      return union > 0 ? inter / union : 0;
    };

    for (const f of sorted) {
      if (!this.bbox.contains(f.lat, f.lon)) continue;
      // Match existing short-term dashcam ByteTrack/IoU track first
      const matchedTrack = activeTracks.find((tr) => {
        const d = haversineM(f.lat, f.lon, tr.last_lat, tr.last_lon);
        const frameGap = Math.abs(f.frame_index - tr.last_frame);
        const boxIou = iouBoxes(f.bbox, tr.last_bbox);
        return frameGap <= 5 && (d <= 22 || boxIou >= 0.25);
      });

      if (matchedTrack) {
        matchedTrack.last_lat = f.lat;
        matchedTrack.last_lon = f.lon;
        matchedTrack.last_frame = f.frame_index;
        matchedTrack.last_bbox = f.bbox;
        matchedTrack.frames_merged += 1;
        continue;
      }

      const dh = f.dhash_hex
        ? BigInt(
            "0x" +
              f.dhash_hex
                .replace(/[^0-9a-f]/gi, "")
                .padEnd(16, "0")
                .slice(0, 16),
          )
        : 0n;
      const { pid } = this.attach(
        `dashcam:${vehicleId}:${actor}`,
        f.lat,
        f.lon,
        12.0,
        f.captured_at ?? now,
        "pothole",
        dh,
        f.damage_class === "open_manhole",
        undefined,
        undefined,
        f.damage_class,
      );
      const p = this.getProblem(pid);
      p.n_reports += 1;
      p.n_reporters = Math.max(p.n_reporters, 1);
      p.severity_score = Math.max(p.severity_score, f.severity_score);
      p.severity = levelForScore(p.severity_score);
      activeTracks.push({
        track_id: `TRK-${vehicleId}-${f.frame_index}`,
        problem_id: pid,
        last_lat: f.lat,
        last_lon: f.lon,
        last_frame: f.frame_index,
        last_bbox: f.bbox,
        frames_merged: 1,
      });
    }

    this.appendEvent(actor, "dashcam_batch_ingested", vehicleId, {
      frames_received: sorted.length,
      deduplicated_tracks: activeTracks.length,
    });

    return {
      vehicle_id: vehicleId,
      frames_received: sorted.length,
      deduplicated_observations: activeTracks.length,
      compression_ratio:
        sorted.length > 0 ? Math.round((1 - activeTracks.length / sorted.length) * 1000) / 1000 : 0,
      tracks: activeTracks,
    };
  }

  equityAndCalibrationAnalytics() {
    const byRoadClass = new Map<
      string,
      { road_class: string; total: number; resolved: number; reopenings: number; fix_hours: number[] }
    >();
    const samples: Array<{
      factors: Record<string, number>;
      reopenedCount: number;
      resolved: boolean;
      fixHours: number | null;
    }> = [];

    for (const p of this.problems.values()) {
      const rc = p.road_class || "local";
      const row = byRoadClass.get(rc) ?? {
        road_class: rc,
        total: 0,
        resolved: 0,
        reopenings: 0,
        fix_hours: [],
      };
      row.total += 1;
      row.reopenings += p.reopened_count;
      let fixH: number | null = null;
      if (p.status === DONE) {
        row.resolved += 1;
        if (p.verified_at && p.verified_at >= p.first_seen) {
          fixH = Math.round(((p.verified_at - p.first_seen) / 3600) * 10) / 10;
          row.fix_hours.push(fixH);
        }
      }
      byRoadClass.set(rc, row);
      if (p.priority_detail?.factors) {
        samples.push({
          factors: p.priority_detail.factors,
          reopenedCount: p.reopened_count,
          resolved: p.status === DONE,
          fixHours: fixH,
        });
      }
    }

    const median = (arr: number[]): number | null => {
      if (arr.length === 0) return null;
      const s = arr.slice().sort((a, b) => a - b);
      const mid = Math.floor(s.length / 2);
      return s.length % 2 === 1 ? s[mid] : Math.round(((s[mid - 1] + s[mid]) / 2) * 10) / 10;
    };

    const classBreakdown = Array.from(byRoadClass.values()).map((r) => ({
      road_class: r.road_class,
      total: r.total,
      resolved: r.resolved,
      resolution_rate_pct: r.total > 0 ? Math.round((r.resolved / r.total) * 1000) / 10 : 0,
      reopenings: r.reopenings,
      median_fix_hours: median(r.fix_hours),
      mean_fix_hours:
        r.fix_hours.length > 0
          ? Math.round((r.fix_hours.reduce((a, b) => a + b, 0) / r.fix_hours.length) * 10) / 10
          : null,
    }));

    const arterialRes = classBreakdown.find((x) => x.road_class === "arterial")?.resolution_rate_pct ?? 0;
    const localRates = classBreakdown
      .filter((x) => x.road_class === "local" || x.road_class === "lane")
      .map((x) => x.resolution_rate_pct);
    const localRes =
      localRates.length > 0 ? localRates.reduce((a, b) => a + b, 0) / localRates.length : arterialRes;
    const equityGapPct = Math.round((arterialRes - localRes) * 10) / 10;

    return {
      node_id: this.nodeId,
      city: this.city,
      equity_gap_pct: equityGapPct,
      equity_status:
        equityGapPct > 15
          ? "arterial_skew_detected — allocate mobile patching crew to local/lane corridors"
          : "balanced_service_delivery",
      road_class_breakdown: classBreakdown,
      priority_calibration: calibratePriorityWeights(samples),
    };
  }

  problemsCsv(status?: string | null): string {
    const csvCell = (val: unknown) => {
      const s = String(val ?? "");
      if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
      return s;
    };
    const headers = [
      "id",
      "category",
      "damage_class",
      "status",
      "severity",
      "priority",
      "road",
      "road_class",
      "department",
      "lat",
      "lon",
      "sla_hours",
      "estimated_cost_inr",
      "estimated_asphalt_liters",
      "upvotes",
      "trust",
    ];
    const rows = this.listProblems(status).map((p) => {
      const v = this.publicView(p);
      return [
        v.id,
        v.category,
        v.damage_class,
        v.status,
        v.severity,
        v.priority,
        v.road,
        v.road_class,
        v.department,
        v.lat,
        v.lon,
        v.sla_hours,
        v.estimated_cost_inr,
        v.estimated_asphalt_liters,
        v.upvotes,
        v.trust,
      ]
        .map(csvCell)
        .join(",");
    });
    return [headers.join(","), ...rows].join("\n") + "\n";
  }

  listFederationPeers(): FederationPeer[] {
    return Array.from(this.peers.values());
  }

  registerFederationPeer(
    peer: { node_id: string; city: string; endpoint_url: string; public_key_pem?: string },
    actor: string,
  ): FederationPeer {
    const rec: FederationPeer = {
      node_id: peer.node_id,
      city: peer.city,
      endpoint_url: peer.endpoint_url,
      public_key_pem: peer.public_key_pem ?? null,
      status: "registered",
      last_seen: new Date().toISOString(),
    };
    this.peers.set(peer.node_id, rec);
    this.appendEvent(actor, "admin_audit_event", peer.node_id, {
      action: "federation_peer_registered",
      city: peer.city,
      endpoint_url: peer.endpoint_url,
    });
    return rec;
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
