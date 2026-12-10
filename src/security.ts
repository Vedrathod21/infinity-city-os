import crypto from "node:crypto";
import { AuthError, Forbidden, RateLimited } from "./errors.ts";

export const ROLES = ["citizen", "crew", "verifier", "admin"] as const;
export type Role = (typeof ROLES)[number];

export interface Identity {
  user: string;
  role: Role;
}

function b64Url(buf: Buffer): string {
  return buf.toString("base64url");
}

function unb64Url(str: string): Buffer {
  return Buffer.from(str, "base64url");
}

export function makeToken(
  secret: Buffer,
  user: string,
  role: string,
  ttlS = 86400,
  now?: number,
): string {
  if (!ROLES.includes(role as Role)) {
    throw new Error("unknown role");
  }
  const ts = now ?? Date.now() / 1000;
  const payload = b64Url(
    Buffer.from(JSON.stringify({ u: user, r: role, exp: Math.trunc(ts + ttlS) })),
  );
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
  return { user: data.u, role: data.r as Role };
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

  constructor(maxEvents = 20, windowS = 3600.0) {
    this.maxEvents = maxEvents;
    this.windowS = windowS;
  }

  check(key: string, now: number): void {
    const q = this.events.get(key) ?? [];
    while (q.length > 0 && q[0] <= now - this.windowS) {
      q.shift();
    }
    if (q.length >= this.maxEvents) {
      throw new RateLimited(
        `limit of ${this.maxEvents} submissions per ${Math.trunc(this.windowS)}s reached`,
      );
    }
    q.push(now);
    this.events.set(key, q);
  }
}
