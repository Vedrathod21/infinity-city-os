import crypto from "node:crypto";
import sharp from "sharp";
import { ValidationError } from "./errors.ts";

export const MAX_BYTES = 12 * 1024 * 1024;
export const MAX_SIDE = 8000;
export const MIN_SIDE = 160;

export interface DecodedImage {
  raw: Buffer;
  width: number;
  height: number;
}

export interface QualityReport {
  ok: boolean;
  reasons: string[];
  width: number;
  height: number;
  sharpness: number;
  brightness: number;
  contrast: number;
}

export function sha256Hex(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export type SupportedImageFormat = "jpeg" | "png" | "webp";

export function detectImageFormat(data: Buffer): SupportedImageFormat | null {
  if (!data || data.length < 12) return null;
  // JPEG: FF D8 FF
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return "png";
  }
  // WebP: RIFF....WEBP
  if (
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "webp";
  }
  return null;
}

export async function decodeImage(data: Buffer): Promise<DecodedImage> {
  if (!data || data.length === 0 || data.length > MAX_BYTES) {
    throw new ValidationError("image_size_invalid", "image_size_invalid");
  }
  const fmt = detectImageFormat(data);
  if (!fmt) {
    throw new ValidationError("Only JPEG, PNG, and WebP images are accepted.", "image_type_unsupported");
  }
  try {
    const meta = await sharp(data).metadata();
    if (!meta.format || !["jpeg", "png", "webp"].includes(meta.format)) {
      throw new ValidationError("Only JPEG, PNG, and WebP images are accepted.", "image_type_unsupported");
    }
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (width <= 0 || height <= 0) {
      throw new ValidationError("image_undecodable", "image_undecodable");
    }
    if (Math.max(width, height) > MAX_SIDE) {
      throw new ValidationError("image_too_large", "image_too_large");
    }
    return { raw: data, width, height };
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError("image_undecodable", "image_undecodable");
  }
}

export async function normalizeForStorage(img: DecodedImage, maxSide = 1280): Promise<Buffer> {
  try {
    // Auto-orient via .rotate() while omitting .keepMetadata(), stripping EXIF GPS/device tags for privacy.
    return await sharp(img.raw)
      .rotate()
      .resize(maxSide, maxSide, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
  } catch {
    throw new ValidationError("image_encode_failed", "image_encode_failed");
  }
}

function roundTo(val: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

export async function qualityReport(img: DecodedImage): Promise<QualityReport> {
  const { data: g, info } = await sharp(img.raw)
    .grayscale()
    .resize(320, null, { fit: "inside" })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const w = info.width;
  const h = info.height;
  const n = w * h;

  let sum = 0;
  for (let i = 0; i < n; i++) sum += g[i];
  const bright = sum / Math.max(n, 1);

  let varSum = 0;
  for (let i = 0; i < n; i++) {
    const d = g[i] - bright;
    varSum += d * d;
  }
  const contrast = Math.sqrt(varSum / Math.max(n, 1));

  // Discrete 3x3 Laplacian variance
  let lapSum = 0;
  let lapSqSum = 0;
  let lapCount = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      const lap = g[idx - w] + g[idx + w] + g[idx - 1] + g[idx + 1] - 4 * g[idx];
      lapSum += lap;
      lapSqSum += lap * lap;
      lapCount++;
    }
  }
  const lapMean = lapCount > 0 ? lapSum / lapCount : 0;
  const blur = lapCount > 0 ? lapSqSum / lapCount - lapMean * lapMean : 0;

  const reasons: string[] = [];
  if (Math.min(img.height, img.width) < MIN_SIDE) reasons.push("resolution_too_low");
  if (blur < 25.0) reasons.push("image_too_blurry");
  if (bright < 30.0) reasons.push("image_too_dark");
  if (bright > 230.0) reasons.push("image_overexposed");
  if (contrast < 4.0) reasons.push("image_has_no_detail");

  return {
    ok: reasons.length === 0,
    reasons,
    width: img.width,
    height: img.height,
    sharpness: roundTo(blur, 2),
    brightness: roundTo(bright, 2),
    contrast: roundTo(contrast, 2),
  };
}

export async function dhash(img: DecodedImage, size = 8): Promise<bigint> {
  const { data } = await sharp(img.raw)
    .grayscale()
    .blur(1.0)
    .resize(size + 1, size, { fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true });

  let v = 0n;
  for (let y = 0; y < size; y++) {
    const row = y * (size + 1);
    for (let x = 0; x < size; x++) {
      const bit = data[row + x + 1] > data[row + x] ? 1n : 0n;
      v = (v << 1n) | bit;
    }
  }
  return v;
}

export function hamming(a: bigint, b: bigint): number {
  let x = a ^ b;
  let count = 0;
  while (x > 0n) {
    count += Number(x & 1n);
    x >>= 1n;
  }
  return count;
}

export function hashSimilarity(a: bigint, b: bigint): number {
  return 1.0 - hamming(a, b) / 64.0;
}

export async function sceneSimilarity(
  a: DecodedImage,
  b: DecodedImage,
  size = 48,
  exclude?: Array<[number, number, number, number]>,
  minValid = 0.25,
): Promise<number | null> {
  const mask = new Uint8Array(size * size).fill(1);
  for (const [x, y, w, h] of exclude ?? []) {
    const x0 = Math.max(0, Math.floor((x - 0.15 * w) * size));
    const x1 = Math.min(size, Math.ceil((x + 1.15 * w) * size));
    const y0 = Math.max(0, Math.floor((y - 0.15 * h) * size));
    const y1 = Math.min(size, Math.ceil((y + 1.15 * h) * size));
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) {
        mask[yy * size + xx] = 0;
      }
    }
  }

  let validCount = 0;
  for (let i = 0; i < mask.length; i++) validCount += mask[i];
  if (validCount / mask.length < minValid) {
    return null;
  }

  const prep = async (img: DecodedImage): Promise<Buffer> => {
    return sharp(img.raw).grayscale().resize(size, size, { fit: "fill" }).blur(0.8).raw().toBuffer();
  };

  const [paRaw, pbRaw] = await Promise.all([prep(a), prep(b)]);
  const pa: number[] = [];
  const pb: number[] = [];
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) {
      pa.push(paRaw[i]);
      pb.push(pbRaw[i]);
      sumA += paRaw[i];
      sumB += pbRaw[i];
    }
  }
  const meanA = sumA / pa.length;
  const meanB = sumB / pb.length;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < pa.length; i++) {
    const da = pa[i] - meanA;
    const db = pb[i] - meanB;
    dot += da * db;
    normA += da * da;
    normB += db * db;
  }
  const den = Math.sqrt(normA) * Math.sqrt(normB);
  if (den < 1e-6) return 0.0;
  return dot / den;
}

export async function gradientCorrespondenceSimilarity(
  a: DecodedImage,
  b: DecodedImage,
  size = 48,
  exclude?: Array<[number, number, number, number]>,
): Promise<{
  combined_similarity: number | null;
  pixel_similarity: number | null;
  gradient_similarity: number | null;
}> {
  const pixelSim = await sceneSimilarity(a, b, size, exclude);
  if (pixelSim === null) {
    return { combined_similarity: null, pixel_similarity: null, gradient_similarity: null };
  }

  const prep = async (img: DecodedImage): Promise<Buffer> =>
    sharp(img.raw).grayscale().resize(size, size, { fit: "fill" }).blur(0.6).raw().toBuffer();

  const [ga, gb] = await Promise.all([prep(a), prep(b)]);

  // Build 4x4 grid of 8-bin gradient orientation descriptors outside excluded defect boxes
  const cells = 4;
  const bins = 8;
  const cellW = Math.floor(size / cells);
  const descA = new Float64Array(cells * cells * bins);
  const descB = new Float64Array(cells * cells * bins);

  const mask = new Uint8Array(size * size).fill(1);
  for (const [x, y, w, h] of exclude ?? []) {
    const x0 = Math.max(0, Math.floor((x - 0.1 * w) * size));
    const x1 = Math.min(size, Math.ceil((x + 1.1 * w) * size));
    const y0 = Math.max(0, Math.floor((y - 0.1 * h) * size));
    const y1 = Math.min(size, Math.ceil((y + 1.1 * h) * size));
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) mask[yy * size + xx] = 0;
    }
  }

  const accum = (buf: Buffer, desc: Float64Array) => {
    for (let y = 1; y < size - 1; y++) {
      for (let x = 1; x < size - 1; x++) {
        const idx = y * size + x;
        if (!mask[idx]) continue;
        const gx = buf[idx + 1] - buf[idx - 1];
        const gy = buf[idx + size] - buf[idx - size];
        const mag = Math.hypot(gx, gy);
        if (mag < 2) continue;
        const angle = (Math.atan2(gy, gx) + Math.PI) / (2 * Math.PI); // [0, 1)
        const bin = Math.min(bins - 1, Math.floor(angle * bins));
        const cx = Math.min(cells - 1, Math.floor(x / cellW));
        const cy = Math.min(cells - 1, Math.floor(y / cellW));
        desc[(cy * cells + cx) * bins + bin] += mag;
      }
    }
  };

  accum(ga, descA);
  accum(gb, descB);

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < descA.length; i++) {
    dot += descA[i] * descB[i];
    normA += descA[i] * descA[i];
    normB += descB[i] * descB[i];
  }
  const gradSim = normA > 1e-6 && normB > 1e-6 ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : pixelSim;
  const combined = Math.round((0.55 * pixelSim + 0.45 * gradSim) * 10000) / 10000;
  return {
    combined_similarity: combined,
    pixel_similarity: Math.round(pixelSim * 10000) / 10000,
    gradient_similarity: Math.round(gradSim * 10000) / 10000,
  };
}
