import sharp from "sharp";
import type { DecodedImage } from "./imaging.ts";
import { MODEL_WEIGHTS } from "./modelWeights.ts";

export const FEATURE_NAMES = [
  "area_ratio",
  "solidity",
  "circularity",
  "edge_sharpness",
  "depth",
  "inner_texture",
  "rim_delta",
  "fill_extent",
] as const;

export const MIN_AREA_RATIO = 0.004;

export type DefectClass =
  | "pothole"
  | "alligator_crack"
  | "longitudinal_crack"
  | "transverse_crack"
  | "rutting_patch"
  | "open_manhole"
  | "weathering"
  | "none";

export interface DefectGeometryEstimate {
  estimated_width_cm: number;
  estimated_depth_cm: number;
  estimated_area_m2: number;
  estimated_asphalt_liters: number;
  reference_scale_detected: boolean;
}

export interface Detection {
  label: "pothole" | "no_pothole";
  damage_class: DefectClass;
  confidence: number;
  severity: "none" | "low" | "medium" | "high" | "critical";
  severity_score: number;
  bbox: [number, number, number, number] | null;
  geometry: DefectGeometryEstimate | null;
  model_version: string;
  features: Record<string, number | string>;
}

export function levelForScore(score: number): "low" | "medium" | "high" | "critical" {
  if (score < 0.2) return "low";
  if (score < 0.45) return "medium";
  if (score < 0.7) return "high";
  return "critical";
}

export function severityFrom(
  areaRatio: number,
  depth: number,
): [number, "low" | "medium" | "high" | "critical"] {
  const score = 0.6 * Math.min(1.0, areaRatio / 0.25) + 0.4 * Math.min(1.0, depth / 60.0);
  return [score, levelForScore(score)];
}

export function estimateDefectGeometry(
  areaRatio: number,
  depthMetric: number,
  referenceScaleCm?: number | null,
): DefectGeometryEstimate {
  // Standard 1.2m camera-to-pavement capture assumptions calibrated against reference scale when provided
  const fovAreaM2 =
    referenceScaleCm && referenceScaleCm > 0 ? Math.min(4.0, (referenceScaleCm / 15) * 1.44) : 1.44;
  const areaM2 = Math.max(0.01, areaRatio * fovAreaM2);
  const equivDiameterCm = Math.round(Math.sqrt((4 * areaM2) / Math.PI) * 100);
  const depthCm = Math.round(Math.max(1.5, Math.min(18.0, (depthMetric / 55.0) * 10.5)) * 10) / 10;
  const volumeLiters = Math.round(areaM2 * (depthCm / 100) * 1000 * 1.15 * 10) / 10;
  return {
    estimated_width_cm: equivDiameterCm,
    estimated_depth_cm: depthCm,
    estimated_area_m2: Math.round(areaM2 * 1000) / 1000,
    estimated_asphalt_liters: volumeLiters,
    reference_scale_detected: Boolean(referenceScaleCm && referenceScaleCm > 0),
  };
}

export function bboxFraction(
  bbox: [number, number, number, number] | null,
  width: number,
  height: number,
): [number, number, number, number] | null {
  if (!bbox) return null;
  const hw = Math.max(1, Math.round((height * 320.0) / width));
  const [x, y, w, h] = bbox;
  return [x / 320.0, y / hw, w / 320.0, h / hw];
}

function morphOp(mask: Uint8Array, w: number, h: number, kRadius: number, erode: boolean): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let val = erode ? 1 : 0;
      for (let dy = -kRadius; dy <= kRadius; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) {
          if (erode) {
            val = 0;
            break;
          }
          continue;
        }
        for (let dx = -kRadius; dx <= kRadius; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) {
            if (erode) {
              val = 0;
              break;
            }
            continue;
          }
          const m = mask[yy * w + xx];
          if (erode && m === 0) {
            val = 0;
            break;
          }
          if (!erode && m === 1) {
            val = 1;
            break;
          }
        }
        if ((erode && val === 0) || (!erode && val === 1)) break;
      }
      out[y * w + x] = val;
    }
  }
  return out;
}

export function classifyMorphologyClass(params: {
  areaRatio: number;
  depth: number;
  circularity: number;
  fillExtent: number;
  aspectRatio: number;
  componentCount: number;
}): DefectClass {
  const { areaRatio, depth, circularity, fillExtent, aspectRatio, componentCount } = params;
  if (depth >= 58 && circularity >= 0.45 && fillExtent >= 0.58) {
    return "open_manhole";
  }
  if (aspectRatio >= 2.8 && fillExtent < 0.45) {
    return "longitudinal_crack";
  }
  if (aspectRatio <= 0.36 && fillExtent < 0.45) {
    return "transverse_crack";
  }
  if (componentCount >= 4 && fillExtent < 0.5 && areaRatio >= 0.02) {
    return "alligator_crack";
  }
  if (areaRatio >= 0.14 && depth < 32 && fillExtent >= 0.65) {
    return "rutting_patch";
  }
  if (depth < 24 && circularity < 0.25) {
    return "weathering";
  }
  return "pothole";
}

export async function extractFeatures(img: DecodedImage): Promise<{
  vec: number[];
  areaRatio: number;
  depth: number;
  bbox: [number, number, number, number] | null;
  componentCount: number;
  aspectRatio: number;
  circularity: number;
  fillExtent: number;
  referenceCardCue: boolean;
}> {
  const { data: gs, info } = await sharp(img.raw)
    .grayscale()
    .resize(320, null, { fit: "inside" })
    .blur(1.0)
    .raw()
    .toBuffer({ resolveWithObject: true });

  const w = info.width;
  const h = info.height;
  const n = w * h;

  const sorted = Uint8Array.from(gs).sort();
  const bg = sorted[Math.floor(n / 2)];

  const rawMask = new Uint8Array(n);
  let brightPatchPixels = 0;
  for (let i = 0; i < n; i++) {
    rawMask[i] = bg - gs[i] > 22 ? 1 : 0;
    if (gs[i] - bg > 62) brightPatchPixels++;
  }
  const brightRatio = brightPatchPixels / Math.max(n, 1);
  // Small bright white scale card or coin marker heuristic (0.4% to 4% frame area)
  const referenceCardCue = brightRatio >= 0.004 && brightRatio <= 0.045;

  // Morph open (3x3) then close (5x5)
  const opened = morphOp(morphOp(rawMask, w, h, 1, true), w, h, 1, false);
  const mask = morphOp(morphOp(opened, w, h, 2, false), w, h, 2, true);

  // Connected components (8-connected)
  const labels = new Int32Array(n);
  let curLabel = 0;
  let significantComponents = 0;
  let bestLabel = 0;
  let bestArea = 0;
  let bestBounds: [number, number, number, number] = [0, 0, 0, 0];
  const queue = new Int32Array(n);

  for (let i = 0; i < n; i++) {
    if (mask[i] === 1 && labels[i] === 0) {
      curLabel++;
      let head = 0;
      let tail = 0;
      queue[tail++] = i;
      labels[i] = curLabel;
      let minX = i % w;
      let maxX = minX;
      let minY = Math.floor(i / w);
      let maxY = minY;
      while (head < tail) {
        const idx = queue[head++];
        const cx = idx % w;
        const cy = Math.floor(idx / w);
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx;
            if (nx < 0 || nx >= w) continue;
            const ni = ny * w + nx;
            if (mask[ni] === 1 && labels[ni] === 0) {
              labels[ni] = curLabel;
              queue[tail++] = ni;
            }
          }
        }
      }
      if (tail / n >= MIN_AREA_RATIO * 0.5) {
        significantComponents++;
      }
      if (tail > bestArea) {
        bestArea = tail;
        bestLabel = curLabel;
        bestBounds = [minX, minY, maxX - minX + 1, maxY - minY + 1];
      }
    }
  }

  const zero = new Array(FEATURE_NAMES.length).fill(0);
  if (bestLabel === 0) {
    return {
      vec: zero,
      areaRatio: 0,
      depth: 0,
      bbox: null,
      componentCount: 0,
      aspectRatio: 1,
      circularity: 0,
      fillExtent: 0,
      referenceCardCue,
    };
  }

  const areaRatio = bestArea / n;
  const [, , bw, bh] = bestBounds;
  const aspectRatio = bh > 0 ? bw / bh : 1;
  if (areaRatio < MIN_AREA_RATIO) {
    return {
      vec: zero,
      areaRatio,
      depth: 0,
      bbox: bestBounds,
      componentCount: significantComponents,
      aspectRatio,
      circularity: 0,
      fillExtent: 0,
      referenceCardCue,
    };
  }

  const comp = new Uint8Array(n);
  let diffSum = 0;
  let gsSum = 0;
  for (let i = 0; i < n; i++) {
    if (labels[i] === bestLabel) {
      comp[i] = 1;
      diffSum += bg - gs[i];
      gsSum += gs[i];
    }
  }
  const depth = diffSum / bestArea;
  const gsMean = gsSum / bestArea;
  let gsVar = 0;
  for (let i = 0; i < n; i++) {
    if (comp[i] === 1) {
      const d = gs[i] - gsMean;
      gsVar += d * d;
    }
  }
  const innerTex = Math.sqrt(gsVar / bestArea);

  // Perimeter & edge sharpness
  let perimeter = 0;
  let gradSum = 0;
  let edgeCount = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      if (comp[idx] === 1) {
        const isBoundary =
          comp[idx - 1] === 0 || comp[idx + 1] === 0 || comp[idx - w] === 0 || comp[idx + w] === 0;
        if (isBoundary) {
          perimeter++;
          const gx =
            -gs[idx - w - 1] +
            gs[idx - w + 1] -
            2 * gs[idx - 1] +
            2 * gs[idx + 1] -
            gs[idx + w - 1] +
            gs[idx + w + 1];
          const gy =
            -gs[idx - w - 1] -
            2 * gs[idx - w] -
            gs[idx - w + 1] +
            gs[idx + w - 1] +
            2 * gs[idx + w] +
            gs[idx + w + 1];
          gradSum += Math.hypot(gx, gy);
          edgeCount++;
        }
      }
    }
  }
  const per = Math.max(perimeter, 1);
  const circularity = Math.min(1.0, (4 * Math.PI * bestArea) / (per * per));
  const fillExtent = bestArea / Math.max(bw * bh, 1);
  const solidity = Math.min(1.0, fillExtent * 1.18);
  const edgeSharp = (edgeCount > 0 ? gradSum / edgeCount : 0) / (depth + 1.0);

  // Ring dilation (9x9 => radius 4)
  const dilated = morphOp(comp, w, h, 4, false);
  let ringSum = 0;
  let ringCount = 0;
  for (let i = 0; i < n; i++) {
    if (dilated[i] === 1 && comp[i] === 0) {
      ringSum += gs[i] - bg;
      ringCount++;
    }
  }
  const rimDelta = ringCount > 0 ? ringSum / ringCount : 0.0;

  const vec = [
    Math.min(areaRatio, 0.6),
    solidity,
    circularity,
    Math.min(edgeSharp, 3.0),
    depth / 50.0,
    innerTex / 20.0,
    rimDelta / 10.0,
    fillExtent,
  ];
  return {
    vec,
    areaRatio,
    depth,
    bbox: bestBounds,
    componentCount: significantComponents,
    aspectRatio,
    circularity,
    fillExtent,
    referenceCardCue,
  };
}

export class PotholeClassifier {
  public readonly modelVersion = MODEL_WEIGHTS.model_version;

  predictProba(vec: number[]): number {
    let z = MODEL_WEIGHTS.intercept;
    for (let i = 0; i < vec.length; i++) {
      z += ((vec[i] - MODEL_WEIGHTS.mean[i]) / MODEL_WEIGHTS.std[i]) * MODEL_WEIGHTS.coef[i];
    }
    const clamped = Math.max(-40.0, Math.min(40.0, z));
    return 1.0 / (1.0 + Math.exp(-clamped));
  }

  async predict(img: DecodedImage, referenceScaleCm?: number | null): Promise<Detection> {
    const {
      vec,
      areaRatio,
      depth,
      bbox,
      componentCount,
      aspectRatio,
      circularity,
      fillExtent,
      referenceCardCue,
    } = await extractFeatures(img);
    const feats: Record<string, number | string> = {
      component_count: componentCount,
      aspect_ratio: Math.round(aspectRatio * 100) / 100,
    };
    for (let i = 0; i < FEATURE_NAMES.length; i++) {
      feats[FEATURE_NAMES[i]] = Math.round(vec[i] * 10000) / 10000;
    }
    if (!vec.some((v) => v !== 0)) {
      return {
        label: "no_pothole",
        damage_class: "none",
        confidence: 0.9,
        severity: "none",
        severity_score: 0.0,
        bbox,
        geometry: null,
        model_version: this.modelVersion,
        features: { rule: "no_significant_dark_region", ...feats },
      };
    }
    const p = this.predictProba(vec);
    if (p >= MODEL_WEIGHTS.threshold) {
      const [score, lvl] = severityFrom(areaRatio, depth);
      const damageClass = classifyMorphologyClass({
        areaRatio,
        depth,
        circularity,
        fillExtent,
        aspectRatio,
        componentCount,
      });
      const geom = estimateDefectGeometry(
        areaRatio,
        depth,
        referenceScaleCm ?? (referenceCardCue ? 15 : null),
      );
      return {
        label: "pothole",
        damage_class: damageClass,
        confidence: p,
        severity: lvl,
        severity_score: score,
        bbox,
        geometry: geom,
        model_version: this.modelVersion,
        features: feats,
      };
    }
    return {
      label: "no_pothole",
      damage_class: "none",
      confidence: 1.0 - p,
      severity: "none",
      severity_score: 0.0,
      bbox,
      geometry: null,
      model_version: this.modelVersion,
      features: feats,
    };
  }
}
