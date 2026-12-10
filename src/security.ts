import crypto from "node:crypto";
import { AuthError, Forbidden, RateLimited } from "./errors.ts";

export const ROLES = ["citizen", "crew", "verifier", "admin"] as const;
export type Role = (typeof ROLES)[number];

export interface Identity {
  user: string;
  role: Role;
  auth_provider?: "hmac" | "firebase";
}

function b64Url(buf: Buffer): string {
  return buf.toString("base64url");
}

function unb64Url(str: string): Buffer {
  return Buffer.from(str, "base64url");
}

export function makeToken(secret: Buffer, user: string, role: string, ttlS = 86400, now?: number): string {
  if (!ROLES.includes(role as Role)) {
    throw new Error("unknown role");
  }
  const ts = now ?? Date.now() / 1000;
  const payload = b64Url(Buffer.from(JSON.stringify({ u: user, r: role, exp: Math.trunc(ts + ttlS) })));
  const sig = b64Url(crypto.createHmac("sha256", secret).update(payload).digest());
  return `${payload}.${sig}`;
}

export function verifyToken(secret: Buffer, token: string, now?: number): Identity {
  const parts = token.split(".");
  if (parts.length !== 2) {
    throw new AuthError("malformed_token");
  }
  const [payload, sig] = parts;
  const good = b64Url(crypto.createHmac("sha256", secret).update(payload).digest());
  const sigBuf = Buffer.from(sig);
  const goodBuf = Buffer.from(good);
  if (sigBuf.length !== goodBuf.length || !crypto.timingSafeEqual(sigBuf, goodBuf)) {
    throw new AuthError("bad_signature");
  }

  let data: { u?: unknown; r?: unknown; exp?: unknown };
  try {
    data = JSON.parse(unb64Url(payload).toString("utf-8"));
  } catch {
    throw new AuthError("malformed_token");
  }

  const ts = now ?? Date.now() / 1000;
  if (typeof data.exp !== "number" || data.exp < ts) {
    throw new AuthError("token_expired");
  }
  if (typeof data.r !== "string" || !ROLES.includes(data.r as Role)) {
    throw new AuthError("bad_role");
  }
  if (typeof data.u !== "string") {
    throw new AuthError("malformed_token");
  }
  return { user: data.u, role: data.r as Role, auth_provider: "hmac" };
}

let cachedFirebaseCerts: { expiresAt: number; certs: Record<string, string> } | null = null;

async function fetchGoogleFirebaseCerts(): Promise<Record<string, string>> {
  if (cachedFirebaseCerts && Date.now() < cachedFirebaseCerts.expiresAt) {
    return cachedFirebaseCerts.certs;
  }
  const url = "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
  const resp = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!resp.ok) {
    throw new AuthError("firebase_certs_unavailable");
  }
  const cc = resp.headers.get("cache-control") || "";
  const maxAgeMatch = cc.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? Math.min(Number(maxAgeMatch[1]) * 1000, 3600_000) : 300_000;
  const certs = (await resp.json()) as Record<string, string>;
  cachedFirebaseCerts = { expiresAt: Date.now() + ttlMs, certs };
  return certs;
}

export function verifySignedJwtWithCerts(
  jwtToken: string,
  certs: Record<string, string>,
  expectedProjectId: string,
  nowSec?: number,
): Identity {
  const parts = jwtToken.split(".");
  if (parts.length !== 3) {
    throw new AuthError("malformed_firebase_jwt");
  }
  const [headerB64, payloadB64, sigB64] = parts;
  let header: { alg?: string; kid?: string };
  let claims: {
    aud?: string;
    iss?: string;
    sub?: string;
    exp?: number;
    iat?: number;
    email?: string;
    role?: string;
  };
  try {
    header = JSON.parse(unb64Url(headerB64).toString("utf8"));
    claims = JSON.parse(unb64Url(payloadB64).toString("utf8"));
  } catch {
    throw new AuthError("malformed_firebase_jwt");
  }

  if (header.alg !== "RS256" || !header.kid || !certs[header.kid]) {
    throw new AuthError("firebase_key_mismatch");
  }
  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const validSig = verifier.verify(certs[header.kid], unb64Url(sigB64));
  if (!validSig) {
    throw new AuthError("firebase_bad_signature");
  }

  const ts = nowSec ?? Math.trunc(Date.now() / 1000);
  if (claims.aud !== expectedProjectId) {
    throw new AuthError("firebase_invalid_audience");
  }
  if (claims.iss !== `https://securetoken.google.com/${expectedProjectId}`) {
    throw new AuthError("firebase_invalid_issuer");
  }
  if (typeof claims.exp !== "number" || claims.exp <= ts) {
    throw new AuthError("firebase_token_expired");
  }
  if (typeof claims.sub !== "string" || claims.sub.length === 0) {
    throw new AuthError("firebase_missing_subject");
  }
  const claimRole = claims.role && ROLES.includes(claims.role as Role) ? (claims.role as Role) : "citizen";
  return {
    user: claims.sub,
    role: claimRole,
    auth_provider: "firebase",
  };
}

export async function verifyAnyBearerToken(
  secret: Buffer,
  token: string,
  firebaseProjectId: string | null,
  nowSec?: number,
): Promise<Identity> {
  const parts = token.split(".");
  if (parts.length === 2) {
    return verifyToken(secret, token, nowSec);
  }
  if (parts.length === 3 && firebaseProjectId) {
    const certs = await fetchGoogleFirebaseCerts();
    return verifySignedJwtWithCerts(token, certs, firebaseProjectId, nowSec);
  }
  throw new AuthError("malformed_token");
}

export function sybilAttestationHash(user: string, deviceId: string, ip: string): string {
  return crypto
    .createHash("sha256")
    .update(`${user}|${deviceId || "web"}|${ip}`)
    .digest("hex")
    .slice(0, 20);
}

export function requireRole(identity: Identity, ...allowed: Role[]): void {
  if (!allowed.includes(identity.role)) {
    throw new Forbidden(`role '${identity.role}' may not perform this action`);
  }
}

export class RateLimiter {
  private events = new Map<string, number[]>();
  public readonly maxEvents: number;
  public readonly windowS: number;
  private readonly maxKeys: number;

  constructor(maxEvents = 20, windowS = 3600.0, maxKeys = 10000) {
    this.maxEvents = maxEvents;
    this.windowS = windowS;
    this.maxKeys = maxKeys;
  }

  check(key: string, now: number): void {
    const q = this.prune(key, now);
    if (q.length >= this.maxEvents) {
      throw new RateLimited(
        `limit of ${this.maxEvents} submissions per ${Math.trunc(this.windowS)}s reached`,
      );
    }
    q.push(now);
    this.events.set(key, q);
  }

  remaining(key: string, now: number): number {
    const q = this.prune(key, now);
    return Math.max(0, this.maxEvents - q.length);
  }

  retryAfterSeconds(key: string, now: number): number {
    const q = this.prune(key, now);
    if (q.length < this.maxEvents || q.length === 0) return 0;
    return Math.max(1, Math.ceil(q[0] + this.windowS - now));
  }

  private prune(key: string, now: number): number[] {
    if (!this.events.has(key) && this.events.size >= this.maxKeys) {
      const oldestKey = this.events.keys().next().value;
      if (oldestKey !== undefined) {
        this.events.delete(oldestKey);
      }
    }
    const q = this.events.get(key) ?? [];
    while (q.length > 0 && q[0] <= now - this.windowS) {
      q.shift();
    }
    if (q.length === 0) {
      this.events.delete(key);
    } else {
      this.events.delete(key);
      this.events.set(key, q);
    }
    return q;
  }
}

export class DailyBudgetLimiter {
  private dayKey = "";
  private counts = new Map<string, number>();

  private syncDay() {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.dayKey) {
      this.dayKey = today;
      this.counts.clear();
    }
  }

  tryConsume(bucket: string, dailyLimit: number): boolean {
    this.syncDay();
    const limit = Math.max(0, Math.trunc(dailyLimit));
    if (limit === 0) return false;
    const used = this.counts.get(bucket) ?? 0;
    if (used >= limit) {
      return false;
    }
    this.counts.set(bucket, used + 1);
    return true;
  }

  count(bucket: string): number {
    this.syncDay();
    return this.counts.get(bucket) ?? 0;
  }

  remaining(bucket: string, dailyLimit: number): number {
    this.syncDay();
    const limit = Math.max(0, Math.trunc(dailyLimit));
    return Math.max(0, limit - (this.counts.get(bucket) ?? 0));
  }

  snapshot(): { utc_day: string; counts: Record<string, number> } {
    this.syncDay();
    return {
      utc_day: this.dayKey,
      counts: Object.fromEntries(this.counts.entries()),
    };
  }

  resetForTest(): void {
    this.dayKey = "";
    this.counts.clear();
  }
}

export const globalQuotaGuard = new DailyBudgetLimiter();
