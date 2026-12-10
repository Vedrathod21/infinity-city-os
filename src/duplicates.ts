import { hashSimilarity } from "./imaging.ts";

export const BASE_RADIUS_M = 25.0;
export const MAX_ACC_CREDIT_M = 30.0;
export const W_GEO = 0.55;
export const W_IMG = 0.45;
export const THRESHOLD = 0.5;

export function searchRadius(accA: number, accB: number): number {
  return BASE_RADIUS_M + 0.5 * Math.min(accA, MAX_ACC_CREDIT_M) + 0.5 * Math.min(accB, MAX_ACC_CREDIT_M);
}

export interface MatchScore {
  score: number;
  geo: number;
  image: number | null;
  distance_m: number;
  is_duplicate: boolean;
}

function roundTo(val: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

export function matchScore(
  distanceM: number,
  accA: number,
  accB: number,
  hashA: bigint | null,
  hashBList: bigint[],
): MatchScore {
  const radius = searchRadius(accA, accB);
  const geo = Math.max(0.0, 1.0 - distanceM / radius);
  let img: number | null = null;
  if (hashA !== null && hashBList.length > 0) {
    const sim = Math.max(...hashBList.map((h) => hashSimilarity(hashA, h)));
    img = Math.max(0.0, Math.min(1.0, (sim - 0.5) * 2.0));
  }
  const score = W_GEO * geo + W_IMG * (img ?? 0.0);
  return {
    score: roundTo(score, 4),
    geo: roundTo(geo, 4),
    image: img === null ? null : roundTo(img, 4),
    distance_m: roundTo(distanceM, 2),
    is_duplicate: geo > 0.0 && score >= THRESHOLD,
  };
}
