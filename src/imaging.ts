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

export async function decodeImage(data: Buffer): Promise<DecodedImage> {
  if (!data || data.length === 0 || data.length > MAX_BYTES) {
    throw new ValidationError("image_size_invalid", "image_size_invalid");
  }
  try {
    const meta = await sharp(data).metadata();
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
      const lap =
        g[idx - w] +
        g[idx + w] +
        g[idx - 1] +
        g[idx + 1] -
        4 * g[idx];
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
    return sharp(img.raw)
      .grayscale()
      .resize(size, size, { fit: "fill" })
      .blur(0.8)
      .raw()
      .toBuffer();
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
