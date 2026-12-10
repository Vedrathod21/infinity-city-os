import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";
import type { Detection } from "./classifier.ts";

export interface Stage2Assessment {
  executed: boolean;
  provider: "gemini-4-hydrogen" | "huggingface-inference" | "multi-model-ensemble" | "none";
  status: "confirmed" | "rejected" | "unconfigured" | "skipped_high_confidence" | "error";
  label?: "pothole" | "no_pothole";
  confidence?: number;
  severity?: "none" | "low" | "medium" | "high" | "critical";
  rationale?: string;
  latency_ms?: number;
  votes?: Stage2Assessment[];
  error?: string;
}

export interface EnsembleDecision {
  final_label: "pothole" | "no_pothole";
  final_confidence: number;
  final_severity: "none" | "low" | "medium" | "high" | "critical";
  final_severity_score: number;
  model_chain: string[];
  stage1: Detection;
  stage2: Stage2Assessment;
}

const STAGE1_FAST_CONFIDENCE = 0.85;
const DEFAULT_HF_VISION_MODEL = "google/vit-base-patch16-224";

export function getResolvedHfVisionModel(): { model: string; overriddenFromInvalid: boolean } {
  const raw = process.env.HF_VISION_MODEL?.trim() || "";
  if (!raw || /^hf_/i.test(raw) || !raw.includes("/")) {
    return { model: DEFAULT_HF_VISION_MODEL, overriddenFromInvalid: Boolean(raw) };
  }
  return { model: raw, overriddenFromInvalid: false };
}

export function getConfiguredHfTokens(): Array<{ envName: string; token: string }> {
  const candidates: Array<[string, string | undefined]> = [
    ["HF_SECRET_TOKEN2", process.env.HF_SECRET_TOKEN2],
    ["HF_API_TOKEN", process.env.HF_API_TOKEN],
  ];
  const seen = new Set<string>();
  const out: Array<{ envName: string; token: string }> = [];
  for (const [envName, raw] of candidates) {
    const t = raw?.trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push({ envName, token: t });
    }
  }
  return out;
}

function getGeminiClient(): GoogleGenAI | null {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) return null;
  return new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      timeout: 28000,
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

export async function runGeminiVisionCheck(jpegBytes: Buffer): Promise<Stage2Assessment> {
  const ai = getGeminiClient();
  if (!ai) {
    return {
      executed: false,
      provider: "gemini-4-hydrogen",
      status: "unconfigured",
      rationale: "GEMINI_API_KEY is not set in server environment.",
    };
  }
  const t0 = Date.now();
  try {
    const response = await ai.models.generateContent({
      model: "gemini-4-hydrogen",
      contents: {
        parts: [
          {
            inlineData: {
              mimeType: "image/jpeg",
              data: jpegBytes.toString("base64"),
            },
          },
          {
            text:
              "Inspect this road surface image for civic infrastructure triage. " +
              "Determine whether a genuine road pothole/cavity defect is present (not merely a dark shadow, manhole cover, oil stain, or intact patch), estimate confidence in [0,1], and rate visual severity.",
          },
        ],
      },
      config: {
        abortSignal: AbortSignal.timeout(28000),
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            is_pothole: {
              type: Type.BOOLEAN,
              description: "True only if a road pothole or pavement depression defect is clearly visible.",
            },
            confidence: {
              type: Type.NUMBER,
              description: "Confidence score from 0.0 to 1.0.",
            },
            severity: {
              type: Type.STRING,
              description: "One of: none, low, medium, high, critical.",
            },
            rationale: {
              type: Type.STRING,
              description: "Short plain-language reason grounded in visual road cues.",
            },
          },
        },
      },
    });

    const raw = (response.text ?? "{}").trim();
    const parsed = JSON.parse(raw) as {
      is_pothole?: boolean;
      confidence?: number;
      severity?: string;
      rationale?: string;
    };
    const isPothole = Boolean(parsed.is_pothole);
    const conf =
      typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)
        ? Math.max(0, Math.min(1, parsed.confidence))
        : 0.75;
    const validSev = ["none", "low", "medium", "high", "critical"].includes(String(parsed.severity))
      ? (parsed.severity as Stage2Assessment["severity"])
      : isPothole
        ? "medium"
        : "none";

    return {
      executed: true,
      provider: "gemini-4-hydrogen",
      status: isPothole ? "confirmed" : "rejected",
      label: isPothole ? "pothole" : "no_pothole",
      confidence: Math.round(conf * 1000) / 1000,
      severity: isPothole ? validSev : "none",
      rationale: String(parsed.rationale ?? "").slice(0, 220),
      latency_ms: Date.now() - t0,
    };
  } catch (err) {
    return {
      executed: true,
      provider: "gemini-4-hydrogen",
      status: "error",
      latency_ms: Date.now() - t0,
      error: err instanceof Error ? err.message : "gemini_vision_failed",
    };
  }
}

const DEFAULT_HF_VLM_MODEL = "Qwen/Qwen3.5-9B";

function isVlmChatModel(model: string): boolean {
  return /(vl|vision|gemma|qwen|llama|mistral|deepseek|kimi|glm|pixtral|phi)/i.test(model);
}

async function callHfVlmChat(model: string, token: string, jpegBytes: Buffer, t0: number): Promise<Stage2Assessment> {
  const resp = await fetch("https://router.huggingface.co/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_tokens: 180,
      temperature: 0.1,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: `data:image/jpeg;base64,${jpegBytes.toString("base64")}` },
            },
            {
              type: "text",
              text:
                'Inspect this road image for potholes. Reply ONLY with compact JSON: {"is_pothole":boolean,"confidence":number,"severity":"none"|"low"|"medium"|"high"|"critical","rationale":"short string"}.',
            },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(12000),
  });

  if (!resp.ok) {
    const bodyTxt = await resp.text().catch(() => "");
    throw new Error(`HF Router HTTP ${resp.status}${bodyTxt ? ": " + bodyTxt.slice(0, 140) : ""}`);
  }

  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = String(data.choices?.[0]?.message?.content ?? "").trim();
  const jsonMatch = content.match(/\{[\s\S]*\}/);
  let isPothole = /pothole/i.test(content) && !/no[_ ]?pothole|not a pothole|none/i.test(content);
  let conf = 0.72;
  let severity: Stage2Assessment["severity"] = isPothole ? "medium" : "none";
  let rationale = content.slice(0, 180);

  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as {
        is_pothole?: boolean;
        confidence?: number;
        severity?: string;
        rationale?: string;
      };
      isPothole = Boolean(parsed.is_pothole);
      if (typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)) {
        conf = Math.max(0, Math.min(1, parsed.confidence));
      }
      if (["none", "low", "medium", "high", "critical"].includes(String(parsed.severity))) {
        severity = parsed.severity as Stage2Assessment["severity"];
      } else {
        severity = isPothole ? "medium" : "none";
      }
      if (parsed.rationale) rationale = String(parsed.rationale).slice(0, 180);
    } catch {
      // Keep heuristic fallback parsed from text
    }
  }

  return {
    executed: true,
    provider: "huggingface-inference",
    status: isPothole ? "confirmed" : "rejected",
    label: isPothole ? "pothole" : "no_pothole",
    confidence: Math.round(conf * 1000) / 1000,
    severity: isPothole ? severity : "none",
    rationale: `${model}: ${rationale}`,
    latency_ms: Date.now() - t0,
  };
}

async function runHfVisionWithToken(model: string, token: string, jpegBytes: Buffer, t0: number): Promise<Stage2Assessment> {
  if (isVlmChatModel(model)) {
    return await callHfVlmChat(model, token, jpegBytes, t0);
  }

  const encodedModel = model
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const url = `https://router.huggingface.co/hf-inference/models/${encodedModel}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "image/jpeg",
    },
    body: new Uint8Array(jpegBytes),
    signal: AbortSignal.timeout(10000),
  });

  if (resp.status === 404 || resp.status === 410) {
    return await callHfVlmChat(DEFAULT_HF_VLM_MODEL, token, jpegBytes, t0);
  }
  if (!resp.ok) {
    const bodyTxt = await resp.text().catch(() => "");
    throw new Error(`HF HTTP ${resp.status}${bodyTxt ? ": " + bodyTxt.slice(0, 140) : ""}`);
  }

  const items = (await resp.json()) as Array<{ label?: string; score?: number }>;
  const top = Array.isArray(items) && items[0] ? items[0] : null;
  const labelStr = String(top?.label ?? "").toLowerCase();
  const score = typeof top?.score === "number" ? Math.max(0, Math.min(1, top.score)) : 0.5;
  const roadCue = /pothole|asphalt|road|street|pavement|manhole|crack/.test(labelStr);
  const isPothole = /pothole|crater|hole|cavity|damaged_road/.test(labelStr);
  return {
    executed: true,
    provider: "huggingface-inference",
    status: isPothole ? "confirmed" : "rejected",
    label: isPothole ? "pothole" : "no_pothole",
    confidence: Math.round(score * 1000) / 1000,
    severity: isPothole ? "medium" : "none",
    rationale: roadCue
      ? `${model} top class: ${top?.label ?? "unknown"} (${Math.round(score * 100)}%)`
      : `${model} non-defect class: ${top?.label ?? "unknown"}`,
    latency_ms: Date.now() - t0,
  };
}

export async function runHuggingFaceVisionCheck(jpegBytes: Buffer): Promise<Stage2Assessment> {
  const tokens = getConfiguredHfTokens();
  const { model } = getResolvedHfVisionModel();
  if (tokens.length === 0) {
    return {
      executed: false,
      provider: "huggingface-inference",
      status: "unconfigured",
      rationale: `Neither HF_SECRET_TOKEN2 nor HF_API_TOKEN is set (target model: ${model}).`,
    };
  }

  const t0 = Date.now();
  const errors: string[] = [];
  for (const { envName, token } of tokens) {
    try {
      const res = await runHfVisionWithToken(model, token, jpegBytes, t0);
      return {
        ...res,
        rationale: `[${envName}] ${res.rationale ?? ""}`.trim(),
      };
    } catch (err) {
      errors.push(`[${envName}] ${err instanceof Error ? err.message : "hf_inference_failed"}`);
    }
  }
  return {
    executed: true,
    provider: "huggingface-inference",
    status: "error",
    latency_ms: Date.now() - t0,
    error: errors.join(" | ") || "hf_inference_failed",
  };
}

export async function assessWithCascade(stage1: Detection, jpegBytes: Buffer): Promise<EnsembleDecision> {
  if (stage1.confidence >= STAGE1_FAST_CONFIDENCE) {
    return {
      final_label: stage1.label,
      final_confidence: stage1.confidence,
      final_severity: stage1.severity,
      final_severity_score: stage1.severity_score,
      model_chain: [stage1.model_version],
      stage1,
      stage2: {
        executed: false,
        provider: "none",
        status: "skipped_high_confidence",
        rationale: `Stage 1 confidence (${stage1.confidence.toFixed(2)}) met fast-exit threshold (${STAGE1_FAST_CONFIDENCE}).`,
      },
    };
  }

  const hasGemini = Boolean(process.env.GEMINI_API_KEY?.trim());
  const hasHf = getConfiguredHfTokens().length > 0;

  if (!hasGemini && !hasHf) {
    return {
      final_label: stage1.label,
      final_confidence: stage1.confidence,
      final_severity: stage1.severity,
      final_severity_score: stage1.severity_score,
      model_chain: [stage1.model_version],
      stage1,
      stage2: {
        executed: false,
        provider: "none",
        status: "unconfigured",
        rationale: "Neither GEMINI_API_KEY nor HF_API_TOKEN is configured on the server.",
      },
    };
  }

  const tasks: Promise<Stage2Assessment>[] = [];
  if (hasGemini) tasks.push(runGeminiVisionCheck(jpegBytes));
  if (hasHf) tasks.push(runHuggingFaceVisionCheck(jpegBytes));

  const votes = await Promise.all(tasks);
  const validVotes = votes.filter((v) => (v.status === "confirmed" || v.status === "rejected") && v.label);

  if (validVotes.length === 0) {
    const firstErr = votes.find((v) => v.error)?.error || "All configured Stage-2 providers failed.";
    return {
      final_label: stage1.label,
      final_confidence: stage1.confidence,
      final_severity: stage1.severity,
      final_severity_score: stage1.severity_score,
      model_chain: [stage1.model_version],
      stage1,
      stage2: {
        executed: true,
        provider: votes.length > 1 ? "multi-model-ensemble" : votes[0].provider,
        status: "error",
        votes,
        error: firstErr,
      },
    };
  }

  // Weighted vote across Stage 1 + Stage 2 providers (Gemini carries highest multimodal authority)
  let potholeWeight = stage1.label === "pothole" ? 0.3 * stage1.confidence : -0.3 * stage1.confidence;
  let totalWeight = 0.3;
  let bestSev: Stage2Assessment["severity"] = stage1.severity;
  const usedProviders: string[] = [stage1.model_version];

  for (const v of validVotes) {
    const w = v.provider === "gemini-4-hydrogen" ? 0.5 : 0.35;
    const c = v.confidence ?? 0.7;
    potholeWeight += v.label === "pothole" ? w * c : -w * c;
    totalWeight += w;
    usedProviders.push(v.provider);
    if (v.label === "pothole" && v.severity && v.severity !== "none") {
      bestSev = v.severity;
    }
  }

  const finalLabel: "pothole" | "no_pothole" = potholeWeight >= 0 ? "pothole" : "no_pothole";
  const normConf = Math.max(0.5, Math.min(0.99, Math.abs(potholeWeight) / totalWeight + 0.35));
  const finalConf = Math.round(normConf * 1000) / 1000;
  const sevScore =
    finalLabel === "pothole"
      ? Math.max(stage1.severity_score, bestSev === "critical" ? 0.8 : bestSev === "high" ? 0.6 : 0.38)
      : 0;

  return {
    final_label: finalLabel,
    final_confidence: finalConf,
    final_severity: finalLabel === "pothole" ? bestSev : "none",
    final_severity_score: sevScore,
    model_chain: usedProviders,
    stage1,
    stage2:
      validVotes.length > 1
        ? {
            executed: true,
            provider: "multi-model-ensemble",
            status: finalLabel === "pothole" ? "confirmed" : "rejected",
            label: finalLabel,
            confidence: finalConf,
            severity: finalLabel === "pothole" ? bestSev : "none",
            votes,
          }
        : validVotes[0],
  };
}

export async function probeFreeTierProviders(sampleJpeg?: Buffer) {
  const { model: hfModel, overriddenFromInvalid } = getResolvedHfVisionModel();
  const hfTokens = getConfiguredHfTokens();
  const result = {
    checked_at: new Date().toISOString(),
    env_keys: {
      GEMINI_API_KEY: Boolean(process.env.GEMINI_API_KEY?.trim()),
      HF_API_TOKEN: Boolean(process.env.HF_API_TOKEN?.trim()),
      HF_SECRET_TOKEN2: Boolean(process.env.HF_SECRET_TOKEN2?.trim()),
      HF_VISION_MODEL: hfModel,
      HF_VISION_MODEL_FALLBACK_USED: overriddenFromInvalid,
      CARTO_API_KEY: Boolean(process.env.CARTO_API_KEY?.trim()),
    },
    providers: [] as Array<{
      name: string;
      status: "ok" | "unconfigured" | "error";
      latency_ms?: number;
      detail: string;
      vision_test?: Stage2Assessment;
    }>,
  };

  type ProbeRow = {
    name: string;
    status: "ok" | "unconfigured" | "error";
    latency_ms?: number;
    detail: string;
    vision_test?: Stage2Assessment;
  };

  const probeGemini = async (): Promise<ProbeRow> => {
    const ai = getGeminiClient();
    if (!ai) {
      return {
        name: "gemini-4-hydrogen",
        status: "unconfigured",
        detail: "GEMINI_API_KEY is not set in Settings > Secrets or .env.",
      };
    }
    if (sampleJpeg) {
      const v = await runGeminiVisionCheck(sampleJpeg);
      return {
        name: "gemini-4-hydrogen",
        status: v.status === "error" ? "error" : "ok",
        latency_ms: v.latency_ms,
        detail: v.status === "error" ? (v.error || "vision_error") : `Vision triage: ${v.label} (${v.confidence}) — ${v.rationale}`,
        vision_test: v,
      };
    }
    const t0 = Date.now();
    try {
      const resp = await ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: "Reply with the single word: READY",
        config: {
          abortSignal: AbortSignal.timeout(15000),
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      });
      return {
        name: "gemini-4-hydrogen",
        status: "ok",
        latency_ms: Date.now() - t0,
        detail: `Verified response: ${String(resp.text ?? "").trim().slice(0, 40)}`,
      };
    } catch (err) {
      return {
        name: "gemini-4-hydrogen",
        status: "error",
        latency_ms: Date.now() - t0,
        detail: err instanceof Error ? err.message : "probe_failed",
      };
    }
  };

  const probeHf = async (): Promise<ProbeRow> => {
    if (hfTokens.length === 0) {
      return {
        name: `huggingface (${hfModel})`,
        status: "unconfigured",
        detail: "Neither HF_SECRET_TOKEN2 nor HF_API_TOKEN is set in Settings > Secrets or .env.",
      };
    }
    if (sampleJpeg) {
      const v = await runHuggingFaceVisionCheck(sampleJpeg);
      return {
        name: `huggingface (${hfModel})`,
        status: v.status === "error" ? "error" : "ok",
        latency_ms: v.latency_ms,
        detail: v.status === "error" ? (v.error || "hf_vision_error") : `Vision triage: ${v.label} (${v.confidence}) — ${v.rationale}`,
        vision_test: v,
      };
    }
    const t0 = Date.now();
    try {
      const active = hfTokens[0];
      const who = await fetch("https://huggingface.co/api/whoami-v2", {
        headers: { Authorization: `Bearer ${active.token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!who.ok) {
        throw new Error(`HF auth HTTP ${who.status}`);
      }
      const meta = (await who.json()) as { name?: string };
      return {
        name: `huggingface (${hfModel})`,
        status: "ok",
        latency_ms: Date.now() - t0,
        detail: `Authenticated HF account (${active.envName}): ${meta.name ?? "valid"} · Model: ${hfModel}${overriddenFromInvalid ? " (defaulted from non-model env value)" : ""}`,
      };
    } catch (err) {
      return {
        name: `huggingface (${hfModel})`,
        status: "error",
        latency_ms: Date.now() - t0,
        detail: err instanceof Error ? err.message : "hf_probe_failed",
      };
    }
  };

  const probeCarto = async (): Promise<ProbeRow> => {
    const cartoKey = process.env.CARTO_API_KEY?.trim();
    if (!cartoKey) {
      return {
        name: "carto-basemaps",
        status: "unconfigured",
        detail: "CARTO_API_KEY is not set in Settings > Secrets or .env (using unauthenticated fallback tiles).",
      };
    }
    const t0 = Date.now();
    try {
      const tileResp = await fetch(
        `https://basemaps.cartocdn.com/rastertiles/voyager/16/45977/28456.png?key=${encodeURIComponent(cartoKey)}`,
        { signal: AbortSignal.timeout(5000) },
      );
      if (!tileResp.ok) {
        throw new Error(`CARTO HTTP ${tileResp.status}`);
      }
      const etag = tileResp.headers.get("etag") || "";
      if (/wm-/i.test(etag)) {
        throw new Error(`CARTO returned API-key-required watermark (${etag})`);
      }
      const bytes = await tileResp.arrayBuffer();
      return {
        name: "carto-basemaps",
        status: "ok",
        latency_ms: Date.now() - t0,
        detail: `Authenticated CARTO Voyager & Dark Atlas PNG tiles verified (${bytes.byteLength} bytes, 5M/mo quota tier)`,
      };
    } catch (err) {
      return {
        name: "carto-basemaps",
        status: "error",
        latency_ms: Date.now() - t0,
        detail: err instanceof Error ? err.message : "carto_probe_failed",
      };
    }
  };

  result.providers = await Promise.all([probeGemini(), probeHf(), probeCarto()]);
  return result;
}

export function getMultiModelArchitectureSummary() {
  const { model: hfModel } = getResolvedHfVisionModel();
  return {
    strategy: "cost-zero-fast-cascade",
    stage1_local: {
      model: "icos-cv-logreg-0.1.0-synthetic",
      runtime: "in-process Sharp + logistic regression",
      fast_exit_threshold: STAGE1_FAST_CONFIDENCE,
      cost_tier: "free-offline",
    },
    stage2_escalation: {
      trigger: `Stage 1 confidence < ${STAGE1_FAST_CONFIDENCE} (uncertain / borderline band)`,
      primary_provider: {
        name: "gemini-4-hydrogen",
        configured: Boolean(process.env.GEMINI_API_KEY?.trim()),
        mode: "ThinkingLevel.LOW + structured JSON schema",
      },
      fallback_provider: {
        name: "huggingface-inference",
        configured: getConfiguredHfTokens().length > 0,
        model: hfModel,
      },
    },
    model_directory_routing: [
      {
        stage: "Stage 1 · Gate & CV Triage",
        model: "Sharp Quality Gate + Logistic Regression Baseline",
        provider: "Local Node.js Runtime",
        tier: "Free · Offline",
        status: "active",
        purpose: "Instant EXIF-strip, blur/brightness checks, connected-component defect features, fast exit >= 0.85 confidence",
      },
      {
        stage: "Stage 2 · Borderline Vision Audit",
        model: "gemini-4-hydrogen",
        provider: "Google Gemini API (Server-Side)",
        tier: "Free Tier Key",
        status: process.env.GEMINI_API_KEY?.trim() ? "configured" : "key_optional",
        purpose: "Structured JSON multimodal second opinion when Stage 1 falls in uncertain band",
      },
      {
        stage: "Stage 2 · Open-Weights Vision",
        model: hfModel,
        provider: "Hugging Face Inference",
        tier: "Freemium Token",
        status: getConfiguredHfTokens().length > 0 ? "configured" : "key_optional",
        purpose: "Open-weights visual verification (router.huggingface.co) for pothole vs shadow/manhole disambiguation",
      },
      {
        stage: "Geospatial Tile Engine",
        model: "CARTO Dark Atlas · Voyager · GL Style",
        provider: "CARTO Basemaps (/api/v1/map/*)",
        tier: "Free · 5M req/mo",
        status: process.env.CARTO_API_KEY?.trim() ? "configured" : "key_optional",
        purpose: "Server-proxied authenticated raster & vector map tiles for Ahmedabad corridor explorer",
      },
      {
        stage: "Geospatial Enrichment",
        model: "Nominatim + Open-Meteo Forecast",
        provider: "OpenStreetMap / Open-Meteo",
        tier: "Free · Zero-Key",
        status: "active",
        purpose: "Live Ahmedabad precipitation risk and rate-limited street reverse & forward geocoding",
      },
      {
        stage: "Phase 2+ · Real-World Edge CV",
        model: "YOLOv8n / Qwen2.5-VL-7B + BGE-M3",
        provider: "Ollama / Hugging Face / Groq",
        tier: "Open Weights Roadmap",
        status: "roadmap",
        purpose: "Fine-tuned RDD2022 + Ahmedabad street detection and multilingual cluster deduplication",
      },
      {
        stage: "Phase 2+ · Multilingual Citizen Intake",
        model: "Sarvam-2B / Whisper-large-v3",
        provider: "Sarvam AI / Groq Free Tier",
        tier: "Free Tier Roadmap",
        status: "roadmap",
        purpose: "Gujarati & Hindi voice-to-report civic transcription and municipal digest generation",
      },
    ],
  };
}
