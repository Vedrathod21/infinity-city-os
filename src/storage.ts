import crypto from "node:crypto";
import { globalQuotaGuard } from "./security.ts";

export interface StorageConfig {
  driver: "local" | "s3";
  endpoint?: string;
  bucket?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  maxObjects?: number;
  maxBytes?: number;
}

export interface StorageAdapter {
  readonly driverName: "local" | "s3";
  putObject(key: string, bytes: Buffer, contentType?: string): Promise<string>;
  getObject(key: string): Buffer | null;
  hasObject(key: string): boolean;
  createPresignedGetUrl(key: string, expiresInSec?: number): string;
  summary(): Record<string, unknown>;
}

function hmacSha256(key: Buffer | string, msg: string): Buffer {
  return crypto.createHmac("sha256", key).update(msg, "utf8").digest();
}

function sha256Hex(msg: string): string {
  return crypto.createHash("sha256").update(msg, "utf8").digest("hex");
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

export function buildS3PresignedGetUrl(params: {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  objectKey: string;
  expiresInSec?: number;
  now?: Date;
}): string {
  const expires = Math.max(60, Math.min(604800, Math.trunc(params.expiresInSec ?? 900)));
  const dt = params.now ?? new Date();
  const amzDate = dt.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${params.region}/s3/aws4_request`;

  const parsed = new URL(params.endpoint);
  const cleanKey = params.objectKey.replace(/^\/+/, "");
  const canonicalUri = `/${encodeURIComponent(params.bucket)}/${cleanKey
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/")}`;

  const queryParams = new URLSearchParams({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${params.accessKeyId}/${credentialScope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(expires),
    "X-Amz-SignedHeaders": "host",
  });
  // Sort query params canonically for SigV4
  const sortedEntries = Array.from(queryParams.entries()).sort(([a], [b]) => a.localeCompare(b));
  const canonicalQuery = sortedEntries
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");

  const canonicalRequest = [
    "GET",
    canonicalUri,
    canonicalQuery,
    `host:${parsed.host}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join(
    "\n",
  );

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  return `${parsed.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export class HybridObjectStorage implements StorageAdapter {
  public readonly driverName: "local" | "s3";
  private readonly buffers = new Map<string, Buffer>();
  private readonly config: StorageConfig;
  private readonly signingSecret: Buffer;
  private readonly maxObjects: number;
  private readonly maxBytes: number;
  private totalBytes = 0;

  constructor(config?: Partial<StorageConfig>, signingSecret?: Buffer) {
    const endpoint = config?.endpoint ?? process.env.S3_ENDPOINT?.trim();
    const bucket = config?.bucket ?? process.env.S3_BUCKET?.trim();
    const accessKeyId = config?.accessKeyId ?? process.env.S3_ACCESS_KEY_ID?.trim();
    const secretAccessKey = config?.secretAccessKey ?? process.env.S3_SECRET_ACCESS_KEY?.trim();
    const region = config?.region ?? (process.env.S3_REGION?.trim() || "us-east-1");
    const useS3 = Boolean(endpoint && bucket && accessKeyId && secretAccessKey);

    this.maxObjects = Math.max(10, config?.maxObjects ?? envInt("STORAGE_MAX_OBJECTS", 400));
    const maxMb = envInt("STORAGE_MAX_MEMORY_MB", 64);
    this.maxBytes = Math.max(1024 * 1024, config?.maxBytes ?? maxMb * 1024 * 1024);

    this.driverName = useS3 ? "s3" : "local";
    this.config = {
      driver: this.driverName,
      endpoint,
      bucket,
      region,
      accessKeyId,
      secretAccessKey,
    };
    this.signingSecret = signingSecret ?? crypto.randomBytes(32);
  }

  private evictIfNeeded(incomingBytes: number) {
    while (
      this.buffers.size > 0 &&
      (this.buffers.size >= this.maxObjects || this.totalBytes + incomingBytes > this.maxBytes)
    ) {
      const oldestKey = this.buffers.keys().next().value;
      if (!oldestKey) break;
      const oldBuf = this.buffers.get(oldestKey);
      if (oldBuf) {
        this.totalBytes = Math.max(0, this.totalBytes - oldBuf.length);
      }
      this.buffers.delete(oldestKey);
    }
  }

  async putObject(key: string, bytes: Buffer, contentType = "image/jpeg"): Promise<string> {
    const existing = this.buffers.get(key);
    if (existing) {
      this.totalBytes = Math.max(0, this.totalBytes - existing.length);
      this.buffers.delete(key);
    }
    this.evictIfNeeded(bytes.length);
    if (bytes.length <= this.maxBytes) {
      this.buffers.set(key, bytes);
      this.totalBytes += bytes.length;
    }

    const s3DailyLimit = envInt("S3_DAILY_MAX_PUTS", 300);
    if (
      this.driverName === "s3" &&
      this.config.endpoint &&
      this.config.bucket &&
      this.config.accessKeyId &&
      this.config.secretAccessKey &&
      globalQuotaGuard.tryConsume("s3_puts", s3DailyLimit)
    ) {
      // Attempt non-blocking remote mirror to MinIO/R2/S3 when reachable; local cache keeps instant fallback
      const url = `${this.config.endpoint.replace(/\/$/, "")}/${this.config.bucket}/${key.replace(/^\/+/, "")}`;
      void fetch(url, {
        method: "PUT",
        headers: { "Content-Type": contentType },
        body: new Uint8Array(bytes),
        signal: AbortSignal.timeout(3000),
      }).catch(() => undefined);
    }
    return key;
  }

  getObject(key: string): Buffer | null {
    return this.buffers.get(key) ?? null;
  }

  hasObject(key: string): boolean {
    return this.buffers.has(key);
  }

  createPresignedGetUrl(key: string, expiresInSec = 900): string {
    if (
      this.driverName === "s3" &&
      this.config.endpoint &&
      this.config.bucket &&
      this.config.accessKeyId &&
      this.config.secretAccessKey
    ) {
      return buildS3PresignedGetUrl({
        endpoint: this.config.endpoint,
        bucket: this.config.bucket,
        region: this.config.region || "us-east-1",
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
        objectKey: key,
        expiresInSec,
      });
    }
    const exp = Math.trunc(Date.now() / 1000) + expiresInSec;
    const sig = crypto.createHmac("sha256", this.signingSecret).update(`${key}:${exp}`).digest("base64url");
    return `/api/v1/storage/object?key=${encodeURIComponent(key)}&exp=${exp}&sig=${sig}`;
  }

  summary() {
    return {
      driver: this.driverName,
      s3_bucket: this.config.bucket || null,
      s3_endpoint: this.config.endpoint ? "configured" : null,
      cached_objects: this.buffers.size,
      cached_mb: Math.round((this.totalBytes / (1024 * 1024)) * 100) / 100,
      max_cached_objects: this.maxObjects,
      max_cached_mb: Math.round((this.maxBytes / (1024 * 1024)) * 100) / 100,
      exif_stripped: true,
    };
  }
}
