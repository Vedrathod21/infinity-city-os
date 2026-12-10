import { ROAD_CLASSES, nearestPoiDistance, nearestRoad } from "./cityData.ts";

export const WEIGHTS = {
  severity: 0.3,
  road_importance: 0.15,
  safety_risk: 0.2,
  recurrence: 0.1,
  evidence: 0.1,
  age: 0.15,
} as const;

export const POI_NEAR_M = 150.0;
export const POI_FAR_M = 300.0;
export const AGE_FULL_DAYS = 45.0;
export const HIGH_PRIORITY = 60.0;
export const MEDIUM_PRIORITY = 35.0;

export interface PriorityInputs {
  lat: number;
  lon: number;
  severityScore: number;
  nReporters: number;
  meanConfidence: number;
  ageDays: number;
  priorRepairsNearby: number;
  fieldConfirmed?: boolean;
}

export interface PriorityDetail {
  score: number;
  band: "high" | "medium" | "low";
  factors: Record<string, number>;
  contributions: Record<string, number>;
  road: { name: string; class: string; distance_m: number };
  poi_distance_m: number;
  explanation: string[];
  weights_status: string;
}

export function evidenceStrength(nReporters: number, meanConf: number, fieldConfirmed: boolean): number {
  if (fieldConfirmed) return 1.0;
  return (1.0 - 0.5 ** Math.max(nReporters, 0)) * Math.max(0.0, Math.min(1.0, meanConf));
}

function roundTo(val: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

export function computePriority(inp: PriorityInputs): PriorityDetail {
  const [road, roadD] = nearestRoad(inp.lat, inp.lon);
  const [importance, speed] = ROAD_CLASSES[road.class];
  const poiD = nearestPoiDistance(inp.lat, inp.lon);
  let poi = 0.0;
  if (poiD <= POI_NEAR_M) {
    poi = 1.0;
  } else if (poiD < POI_FAR_M) {
    poi = (POI_FAR_M - poiD) / (POI_FAR_M - POI_NEAR_M);
  }

  const factors: Record<keyof typeof WEIGHTS, number> = {
    severity: Math.max(0.0, Math.min(1.0, inp.severityScore)),
    road_importance: importance,
    safety_risk: Math.min(1.0, 0.75 * speed + 0.25 * poi),
    recurrence: Math.min(1.0, inp.priorRepairsNearby / 3.0),
    evidence: evidenceStrength(inp.nReporters, inp.meanConfidence, Boolean(inp.fieldConfirmed)),
    age: Math.min(1.0, Math.max(0.0, inp.ageDays) / AGE_FULL_DAYS),
  };

  const contrib: Record<string, number> = {};
  const roundedFactors: Record<string, number> = {};
  let scoreSum = 0;

  for (const k of Object.keys(WEIGHTS) as (keyof typeof WEIGHTS)[]) {
    const c = roundTo(100.0 * WEIGHTS[k] * factors[k], 2);
    contrib[k] = c;
    roundedFactors[k] = roundTo(factors[k], 3);
    scoreSum += c;
  }

  const score = roundTo(scoreSum, 2);
  const band: "high" | "medium" | "low" =
    score >= HIGH_PRIORITY ? "high" : score >= MEDIUM_PRIORITY ? "medium" : "low";
  const ranked = Object.entries(contrib).sort((a, b) => b[1] - a[1]);

  return {
    score,
    band,
    factors: roundedFactors,
    contributions: contrib,
    road: { name: road.name, class: road.class, distance_m: roundTo(roadD, 1) },
    poi_distance_m: roundTo(poiD, 1),
    explanation: ranked.filter(([, v]) => v > 0).slice(0, 4).map(([k, v]) => `${k}: +${v}`),
    weights_status: "initial-untuned",
  };
}
