import crypto from "node:crypto";
import type { PublicProblemView } from "./service.ts";

export function toOpen311(nodeId: string, pub: PublicProblemView) {
  const iso = (t: number) => new Date(t * 1000).toISOString();
  return {
    service_request_id: `${nodeId}:${pub.id}`,
    status: pub.status === "VERIFIED_COMPLETE" ? "closed" : "open",
    service_code: "road_pothole",
    service_name: "Pothole",
    description: `Pothole (${pub.severity} severity, priority ${pub.priority}) - trust: ${pub.trust}`,
    lat: pub.lat,
    long: pub.lon,
    requested_datetime: iso(pub.first_seen),
    updated_datetime: iso(pub.last_seen),
    agency_responsible: null,
  };
}

export interface FederationPayload {
  schema: "icos.federation.v1";
  node_id: string;
  city: string;
  exported_at: string;
  audit_head: string;
  audit_length: number;
  problems: PublicProblemView[];
}

export interface SignedFederationBundle {
  payload: FederationPayload;
  algorithm: "ed25519";
  key_id: string;
  public_key_pem: string;
  signature_base64: string;
}

export class FederationSigner {
  private readonly publicKeyPem: string;
  private readonly privateKeyPem: string;
  public readonly keyId: string;

  constructor() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    this.publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    this.privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    this.keyId = crypto
      .createHash("sha256")
      .update(this.publicKeyPem)
      .digest("hex")
      .slice(0, 16);
  }

  signBundle(payload: FederationPayload): SignedFederationBundle {
    const canonical = canonicalJson(payload);
    const sig = crypto.sign(null, Buffer.from(canonical, "utf8"), this.privateKeyPem);
    return {
      payload,
      algorithm: "ed25519",
      key_id: this.keyId,
      public_key_pem: this.publicKeyPem,
      signature_base64: sig.toString("base64"),
    };
  }
}

export function verifyFederationBundle(bundle: SignedFederationBundle): {
  valid: boolean;
  key_id: string;
  node_id: string;
  problem_count: number;
  reason?: string;
} {
  try {
    if (
      !bundle ||
      bundle.algorithm !== "ed25519" ||
      typeof bundle.public_key_pem !== "string" ||
      typeof bundle.signature_base64 !== "string" ||
      !bundle.payload
    ) {
      return {
        valid: false,
        key_id: "",
        node_id: "",
        problem_count: 0,
        reason: "invalid_bundle_structure",
      };
    }

    const canonical = canonicalJson(bundle.payload);
    const sigBuf = Buffer.from(bundle.signature_base64, "base64");
    const valid = crypto.verify(null, Buffer.from(canonical, "utf8"), bundle.public_key_pem, sigBuf);
    const computedKeyId = crypto
      .createHash("sha256")
      .update(bundle.public_key_pem)
      .digest("hex")
      .slice(0, 16);

    return {
      valid,
      key_id: computedKeyId,
      node_id: String(bundle.payload.node_id ?? ""),
      problem_count: Array.isArray(bundle.payload.problems) ? bundle.payload.problems.length : 0,
      reason: valid ? undefined : "signature_mismatch",
    };
  } catch (err) {
    return {
      valid: false,
      key_id: "",
      node_id: String(bundle?.payload?.node_id ?? ""),
      problem_count: 0,
      reason: err instanceof Error ? err.message : "verification_error",
    };
  }
}

function canonicalJson(val: unknown): string {
  if (val === null || typeof val !== "object") {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return "[" + val.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}
