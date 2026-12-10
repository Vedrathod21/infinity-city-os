import { z } from "zod";
import { ValidationError } from "./errors.ts";
import { ROLES } from "./security.ts";

const finiteNumberLike = z.preprocess((val) => {
  if (typeof val === "number") return val;
  if (typeof val === "string" && val.trim() !== "") return Number(val);
  return Number.NaN;
}, z.number().finite());

const optionalFiniteNumberLike = z.preprocess((val) => {
  if (val === undefined || val === null || val === "") return undefined;
  if (typeof val === "number") return val;
  if (typeof val === "string") return Number(val);
  return Number.NaN;
}, z.number().finite().optional());

const booleanLike = z.preprocess((val) => {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const low = val.trim().toLowerCase();
    if (low === "true" || low === "1" || low === "yes" || low === "on") return true;
    if (low === "false" || low === "0" || low === "no" || low === "") return false;
  }
  return false;
}, z.boolean());

export const VALID_STATUSES = [
  "OPEN",
  "ASSIGNED",
  "REPAIR_CLAIMED",
  "VERIFIED_COMPLETE",
  "REOPENED",
] as const;

export const VALID_CATEGORIES = [
  "pothole",
  "open_manhole",
  "fallen_tree",
  "road_collapse",
  "drainage_overflow",
] as const;

export const devTokenSchema = z.object({
  user: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, "user_invalid")
    .optional(),
  role: z.enum(ROLES).optional().default("citizen"),
});

export const reportBodySchema = z.object({
  device_id: z.string().trim().max(80).optional().default(""),
  lat: finiteNumberLike.refine((v) => v >= -90 && v <= 90, "lat_out_of_range"),
  lon: finiteNumberLike.refine((v) => v >= -180 && v <= 180, "lon_out_of_range"),
  accuracy_m: finiteNumberLike
    .refine((v) => v > 0 && v <= 5000, "accuracy_out_of_range")
    .optional()
    .default(10),
  captured_at: optionalFiniteNumberLike,
  category: z.enum(VALID_CATEGORIES).optional().default("pothole"),
  emergency: booleanLike.optional().default(false),
  note: z.string().trim().max(500).optional().default(""),
  reference_scale_cm: optionalFiniteNumberLike,
  turnstile_token: z.string().trim().max(2048).optional(),
});

export const triagePreviewSchema = z.object({
  category: z.enum(VALID_CATEGORIES).optional().default("pothole"),
  emergency: booleanLike.optional().default(false),
  note: z.string().trim().max(500).optional().default(""),
});

export const assignBodySchema = z.object({
  crew: z.string().trim().min(1, "crew_required").max(64),
});

export const verifyBodySchema = z.object({
  outcome: z.enum(["fixed", "not_fixed"]),
});

export const feedbackBodySchema = z.object({
  kind: z.enum(["fixed", "not_fixed"]),
});

export const upvoteBodySchema = z.object({
  client_id: z
    .string()
    .trim()
    .min(3)
    .max(80)
    .regex(/^[a-zA-Z0-9._:-]+$/, "client_id_invalid")
    .optional(),
});

export const dashcamFrameSchema = z.object({
  frame_index: finiteNumberLike,
  lat: finiteNumberLike.refine((v) => v >= -90 && v <= 90, "lat_out_of_range"),
  lon: finiteNumberLike.refine((v) => v >= -180 && v <= 180, "lon_out_of_range"),
  captured_at: optionalFiniteNumberLike,
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  confidence: z.number().min(0).max(1).optional().default(0.82),
  damage_class: z.string().trim().max(40).optional().default("pothole"),
  severity_score: z.number().min(0).max(1).optional().default(0.55),
  dhash_hex: z.string().trim().max(32).optional(),
});

export const dashcamIngestSchema = z.object({
  vehicle_id: z.string().trim().min(2).max(64),
  frames: z.array(dashcamFrameSchema).min(1).max(60),
});

export const federationPeerSchema = z.object({
  node_id: z.string().trim().min(2).max(64),
  city: z.string().trim().min(2).max(80),
  endpoint_url: z.string().url().max(240),
  public_key_pem: z.string().trim().min(40).max(2048).optional(),
});

export function parseWithSchema<T>(schema: z.ZodType<T>, input: unknown, fallbackCode: string): T {
  const res = schema.safeParse(input);
  if (!res.success) {
    const first = res.error.issues[0];
    const msg = first?.message || fallbackCode;
    throw new ValidationError(msg, fallbackCode);
  }
  return res.data;
}

export async function verifyTurnstileIfConfigured(
  token: string | undefined,
  remoteIp: string | undefined,
): Promise<{ ok: boolean; mode: "not_configured" | "verified" }> {
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) {
    return { ok: true, mode: "not_configured" };
  }
  if (!token) {
    throw new ValidationError("Human verification token required.", "captcha_required");
  }
  const form = new URLSearchParams();
  form.set("secret", secret);
  form.set("response", token);
  if (remoteIp) form.set("remoteip", remoteIp);

  const resp = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(5000),
  });
  if (!resp.ok) {
    throw new ValidationError("Unable to verify Turnstile challenge.", "captcha_service_error");
  }
  const data = (await resp.json()) as { success?: boolean };
  if (!data.success) {
    throw new ValidationError("Turnstile verification failed.", "captcha_failed");
  }
  return { ok: true, mode: "verified" };
}
