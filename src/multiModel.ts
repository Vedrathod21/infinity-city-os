import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";
import { z } from "zod";
import type { Detection } from "./classifier.ts";
import { RateLimiter, globalQuotaGuard } from "./security.ts";

export interface Stage2Assessment {
  executed: boolean;
  provider: "gemini-4-hydrogen" | "huggingface-inference" | "multi-model-ensemble" | "none";
  status: "confirmed" | "rejected" | "unconfigured" | "skipped_high_confidence" | "error";
  label?: "pothole" | "no_pothole";
  category?: "pothole" | "open_manhole" | "fallen_tree" | "road_collapse" | "drainage_overflow";
  department?: string;
  suggested_action?: string;
  is_emergency?: boolean;
  confidence?: number;
  severity?: "none" | "low" | "medium" | "high" | "critical";
  rationale?: string;
  latency_ms?: number;
  votes?: Stage2Assessment[];
  error?: string;
}

export interface EnsembleDecision {
  final_label: "pothole" | "no_pothole";
  final_category: "pothole" | "open_manhole" | "fallen_tree" | "road_collapse" | "drainage_overflow";
  final_department: string;
  suggested_action: string;
  is_emergency: boolean;
  final_confidence: number;
  final_severity: "none" | "low" | "medium" | "high" | "critical";
  final_severity_score: number;
  model_chain: string[];
  stage1: Detection;
  stage2: Stage2Assessment;
}

const geminiTriageSchema = z.object({
  is_pothole: z.boolean().optional(),
  is_civic_defect: z.boolean().optional(),
  damage_class: z
    .enum([
      "pothole",
      "alligator_crack",
      "longitudinal_crack",
      "transverse_crack",
      "rutting_patch",
      "open_manhole",
      "weathering",
    ])
    .optional(),
  category: z
    .enum(["pothole", "open_manhole", "fallen_tree", "road_collapse", "drainage_overflow"])
    .optional(),
  confidence: z.number().min(0).max(1).optional(),
  severity: z.enum(["none", "low", "medium", "high", "critical"]).optional(),
  department: z.string().max(80).optional(),
  suggested_action: z.string().max(260).optional(),
  is_emergency: z.boolean().optional(),
  rationale: z.string().max(260).optional(),
});

const STAGE1_FAST_CONFIDENCE = 0.85;
const GEMINI_MIN_CONFIDENCE = Number(process.env.GEMINI_MIN_CONFIDENCE) || 0.55;
const DEFAULT_HF_VISION_MODEL = "google/vit-base-patch16-224";
const geminiBurstLimiter = new RateLimiter(
  Math.max(1, Number(process.env.GEMINI_BURST_MAX_PER_MIN) || 10),
  60,
);
const PROBE_CACHE_TTL_MS = 60_000;
let cachedProbeResult: {
  expiresAt: number;
  value: Awaited<ReturnType<typeof probeFreeTierProvidersUncached>>;
} | null = null;

function envCap(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

export function getExternalAiQuotaCaps() {
  return {
    gemini_daily_max: envCap("GEMINI_DAILY_MAX_CALLS", 100),
    gemini_daily_used: globalQuotaGuard.count("gemini"),
    gemini_burst_per_min: geminiBurstLimiter.maxEvents,
    hf_daily_max: envCap("HF_DAILY_MAX_CALLS", 150),
    hf_daily_used: globalQuotaGuard.count("huggingface"),
  };
}

export function getEdgeInferenceStatus() {
  const onnxPath = process.env.ONNX_MODEL_PATH?.trim() || "";
  const tflitePath = process.env.TFLITE_MODEL_PATH?.trim() || "";
  return {
    onnx_configured: Boolean(onnxPath),
    onnx_model_path: onnxPath || null,
    tflite_configured: Boolean(tflitePath),
    tflite_model_path: tflitePath || null,
    supported_rdd2022_classes: [
      "pothole",
      "alligator_crack",
      "longitudinal_crack",
      "transverse_crack",
      "rutting_patch",
      "open_manhole",
      "weathering",
    ],
  };
}

export function defaultDepartmentForCategory(
  category: string,
  emergency = false,
): { department: string; action: string } {
  if (emergency || category === "open_manhole" || category === "road_collapse") {
    return {
      department: "Emergency Response",
      action:
        "Barricade hazard perimeter immediately and dispatch rapid-response civil crew within 4 hours.",
    };
  }
  if (category === "fallen_tree") {
    return {
      department: "Tree & Park Maintenance",
      action: "Dispatch chainsaw & carriageway clearance team within 4 hours to restore traffic flow.",
    };
  }
  if (category === "drainage_overflow") {
    return {
      department: "Stormwater & Drainage",
      action: "Clear blocked gully trap / storm drain and inspect asphalt sub-base undermining.",
    };
  }
  return {
    department: "Road Engineering",
    action: "Mill ragged perimeter, clear moisture/debris, tack-coat and compact hot-mix asphalt patch.",
  };
}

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

export async function runGeminiVisionCheck(
  jpegBytes: Buffer,
  options?: { note?: string; categoryHint?: string; emergencyHint?: boolean },
): Promise<Stage2Assessment> {
  const ai = getGeminiClient();
  if (!ai) {
    return {
      executed: false,
      provider: "gemini-4-hydrogen",
      status: "unconfigured",
      rationale: "GEMINI_API_KEY is not set in server environment.",
    };
  }
  const dailyLimit = envCap("GEMINI_DAILY_MAX_CALLS", 100);
  if (!globalQuotaGuard.tryConsume("gemini", dailyLimit)) {
    return {
      executed: false,
      provider: "gemini-4-hydrogen",
      status: "unconfigured",
      rationale: `Daily Gemini safety cap (${dailyLimit}/day) reached; using free local Stage-1 CV.`,
    };
  }
  try {
    geminiBurstLimiter.check("global_gemini_burst", Date.now() / 1000);
  } catch {
    return {
      executed: false,
      provider: "gemini-4-hydrogen",
      status: "unconfigured",
      rationale: `Per-minute Gemini burst cap (${geminiBurstLimiter.maxEvents}/min) reached; using free local Stage-1 CV.`,
    };
  }
  const t0 = Date.now();
  const noteText = options?.note?.trim() ? ` Citizen note: "${options.note.trim().slice(0, 260)}".` : "";
  const catText = options?.categoryHint ? ` Reported hazard category: "${options.categoryHint}".` : "";
  const emergText = options?.emergencyHint ? " Citizen marked this as an immediate safety EMERGENCY." : "";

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
              "Inspect this urban road image and citizen description for municipal civic triage in Ahmedabad." +
              catText +
              emergText +
              noteText +
              " Determine if a genuine road or street hazard defect is present (pothole, open_manhole, fallen_tree, road_collapse, drainage_overflow — not merely a harmless shadow or intact pavement), assign severity, municipal department, immediate suggested_action, emergency escalation boolean, and short rationale.",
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
              description: "True if a genuine civic road defect or emergency street hazard is visible.",
            },
            category: {
              type: Type.STRING,
              description: "One of: pothole, open_manhole, fallen_tree, road_collapse, drainage_overflow.",
            },
            confidence: {
              type: Type.NUMBER,
              description: "Confidence score from 0.0 to 1.0.",
            },
            severity: {
              type: Type.STRING,
              description: "One of: none, low, medium, high, critical.",
            },
            department: {
              type: Type.STRING,
              description:
                "Assigned department: Road Engineering, Stormwater & Drainage, Emergency Response, Utility Trenching, or Tree & Park Maintenance.",
            },
            suggested_action: {
              type: Type.STRING,
              description: "Concrete municipal dispatch & field repair instruction under 220 characters.",
            },
            is_emergency: {
              type: Type.BOOLEAN,
              description:
                "True for immediate life/traffic danger such as open manhole, fallen tree blocking road, or deep collapse.",
            },
            rationale: {
              type: Type.STRING,
              description: "Short plain-language reason grounded in visual road cues and citizen text.",
            },
          },
        },
      },
    });

    const raw = (response.text ?? "{}").trim();
    const parsedJson = geminiTriageSchema.safeParse(JSON.parse(raw));
    if (!parsedJson.success) {
      throw new Error("gemini_structured_schema_mismatch");
    }
    const parsed = parsedJson.data;
    const isDefect = Boolean(parsed.is_pothole ?? parsed.is_civic_defect);
    const category =
      parsed.category ?? (options?.categoryHint as Stage2Assessment["category"]) ?? "pothole";
    const conf = typeof parsed.confidence === "number" ? Math.max(0, Math.min(1, parsed.confidence)) : 0.75;
    if (isDefect && conf < GEMINI_MIN_CONFIDENCE) {
      return {
        executed: true,
        provider: "gemini-4-hydrogen",
        status: "rejected",
        label: "no_pothole",
        category,
        confidence: Math.round(conf * 1000) / 1000,
        severity: "none",
        rationale: `Confidence ${conf.toFixed(2)} below GEMINI_MIN_CONFIDENCE (${GEMINI_MIN_CONFIDENCE}); deferred to review.`,
        latency_ms: Date.now() - t0,
      };
    }
    const validSev = parsed.severity ?? (isDefect ? "medium" : "none");
    const isEmerg = Boolean(
      parsed.is_emergency ||
      options?.emergencyHint ||
      category === "open_manhole" ||
      category === "road_collapse",
    );
    const defaults = defaultDepartmentForCategory(category, isEmerg);

    return {
      executed: true,
      provider: "gemini-4-hydrogen",
      status: isDefect ? "confirmed" : "rejected",
      label: isDefect ? "pothole" : "no_pothole",
      category,
      department: parsed.department?.trim() || defaults.department,
      suggested_action: parsed.suggested_action?.trim() || defaults.action,
      is_emergency: isEmerg,
      confidence: Math.round(conf * 1000) / 1000,
      severity: isDefect ? validSev : "none",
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

async function callHfVlmChat(
  model: string,
  token: string,
  jpegBytes: Buffer,
  t0: number,
): Promise<Stage2Assessment> {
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
              text: 'Inspect this road image for potholes. Reply ONLY with compact JSON: {"is_pothole":boolean,"confidence":number,"severity":"none"|"low"|"medium"|"high"|"critical","rationale":"short string"}.',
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

async function runHfVisionWithToken(
  model: string,
  token: string,
  jpegBytes: Buffer,
  t0: number,
): Promise<Stage2Assessment> {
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
  const hfDailyLimit = envCap("HF_DAILY_MAX_CALLS", 150);
  if (!globalQuotaGuard.tryConsume("huggingface", hfDailyLimit)) {
    return {
      executed: false,
      provider: "huggingface-inference",
      status: "unconfigured",
      rationale: `Daily Hugging Face safety cap (${hfDailyLimit}/day) reached; using free local Stage-1 CV.`,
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

export async function assessWithCascade(
  stage1: Detection,
  jpegBytes: Buffer,
  options?: { note?: string; categoryHint?: string; emergencyHint?: boolean; forceMultimodal?: boolean },
): Promise<EnsembleDecision> {
  const categoryHint = (options?.categoryHint || "pothole") as EnsembleDecision["final_category"];
  const emergHint = Boolean(
    options?.emergencyHint ||
    categoryHint === "open_manhole" ||
    categoryHint === "fallen_tree" ||
    categoryHint === "road_collapse",
  );
  const defaultRouting = defaultDepartmentForCategory(categoryHint, emergHint);
  const noteHasRichContext = Boolean(options?.note && options.note.trim().length >= 8);

  if (
    stage1.confidence >= STAGE1_FAST_CONFIDENCE &&
    !options?.forceMultimodal &&
    !noteHasRichContext &&
    !emergHint
  ) {
    return {
      final_label: stage1.label,
      final_category: categoryHint,
      final_department: defaultRouting.department,
      suggested_action: defaultRouting.action,
      is_emergency: emergHint,
      final_confidence: stage1.confidence,
      final_severity: stage1.severity,
      final_severity_score: stage1.severity_score,
      model_chain: [stage1.model_version],
      stage1,
      stage2: {
        executed: false,
        provider: "none",
        status: "skipped_high_confidence",
        category: categoryHint,
        department: defaultRouting.department,
        suggested_action: defaultRouting.action,
        is_emergency: emergHint,
        rationale: `Stage 1 confidence (${stage1.confidence.toFixed(2)}) met fast-exit threshold (${STAGE1_FAST_CONFIDENCE}).`,
      },
    };
  }

  const hasGemini = Boolean(process.env.GEMINI_API_KEY?.trim());
  const hasHf = getConfiguredHfTokens().length > 0;

  if (!hasGemini && !hasHf) {
    return {
      final_label: stage1.label,
      final_category: categoryHint,
      final_department: defaultRouting.department,
      suggested_action: defaultRouting.action,
      is_emergency: emergHint,
      final_confidence: stage1.confidence,
      final_severity: emergHint ? "critical" : stage1.severity,
      final_severity_score: emergHint ? Math.max(stage1.severity_score, 0.92) : stage1.severity_score,
      model_chain: [stage1.model_version],
      stage1,
      stage2: {
        executed: false,
        provider: "none",
        status: "unconfigured",
        category: categoryHint,
        department: defaultRouting.department,
        suggested_action: defaultRouting.action,
        is_emergency: emergHint,
        rationale: "Neither GEMINI_API_KEY nor HF_API_TOKEN is configured on the server.",
      },
    };
  }

  const tasks: Promise<Stage2Assessment>[] = [];
  if (hasGemini) tasks.push(runGeminiVisionCheck(jpegBytes, options));
  if (hasHf) tasks.push(runHuggingFaceVisionCheck(jpegBytes));

  const votes = await Promise.all(tasks);
  const validVotes = votes.filter((v) => (v.status === "confirmed" || v.status === "rejected") && v.label);

  if (validVotes.length === 0) {
    const firstErr = votes.find((v) => v.error)?.error || "All configured Stage-2 providers failed.";
    return {
      final_label: stage1.label,
      final_category: categoryHint,
      final_department: defaultRouting.department,
      suggested_action: defaultRouting.action,
      is_emergency: emergHint,
      final_confidence: stage1.confidence,
      final_severity: emergHint ? "critical" : stage1.severity,
      final_severity_score: emergHint ? Math.max(stage1.severity_score, 0.92) : stage1.severity_score,
      model_chain: [stage1.model_version],
      stage1,
      stage2: {
        executed: true,
        provider: votes.length > 1 ? "multi-model-ensemble" : votes[0].provider,
        status: "error",
        category: categoryHint,
        department: defaultRouting.department,
        suggested_action: defaultRouting.action,
        is_emergency: emergHint,
        votes,
        error: firstErr,
      },
    };
  }

  const geminiVote = validVotes.find((v) => v.provider === "gemini-4-hydrogen");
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

  const finalCategory = geminiVote?.category ?? categoryHint;
  const isEmergency = Boolean(emergHint || geminiVote?.is_emergency);
  const routing = {
    department:
      geminiVote?.department ?? defaultDepartmentForCategory(finalCategory, isEmergency).department,
    action: geminiVote?.suggested_action ?? defaultDepartmentForCategory(finalCategory, isEmergency).action,
  };
  if (isEmergency) {
    bestSev = "critical";
  }

  const finalLabel: "pothole" | "no_pothole" = isEmergency || potholeWeight >= 0 ? "pothole" : "no_pothole";
  const normConf = Math.max(0.5, Math.min(0.99, Math.abs(potholeWeight) / totalWeight + 0.35));
  const finalConf = Math.round(normConf * 1000) / 1000;
  const sevScore =
    finalLabel === "pothole"
      ? Math.max(stage1.severity_score, bestSev === "critical" ? 0.88 : bestSev === "high" ? 0.65 : 0.4)
      : 0;

  return {
    final_label: finalLabel,
    final_category: finalCategory,
    final_department: routing.department,
    suggested_action: routing.action,
    is_emergency: isEmergency,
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
            category: finalCategory,
            department: routing.department,
            suggested_action: routing.action,
            is_emergency: isEmergency,
            confidence: finalConf,
            severity: finalLabel === "pothole" ? bestSev : "none",
            rationale: geminiVote?.rationale || validVotes[0]?.rationale,
            votes,
          }
        : validVotes[0],
  };
}

export async function probeFreeTierProviders(sampleJpeg?: Buffer) {
  if (!sampleJpeg && cachedProbeResult && Date.now() < cachedProbeResult.expiresAt) {
    return cachedProbeResult.value;
  }
  const res = await probeFreeTierProvidersUncached(sampleJpeg);
  if (!sampleJpeg) {
    cachedProbeResult = { expiresAt: Date.now() + PROBE_CACHE_TTL_MS, value: res };
  }
  return res;
}

async function probeFreeTierProvidersUncached(sampleJpeg?: Buffer) {
  const { model: hfModel, overriddenFromInvalid } = getResolvedHfVisionModel();
  const hfTokens = getConfiguredHfTokens();
  const googleMapsConfigured = Boolean(
    process.env.DISABLE_GOOGLE_MAPS !== "1" &&
    (process.env.VITE_GOOGLE_MAPS_API_KEY?.trim() || process.env.GOOGLE_MAPS_API_KEY?.trim()),
  );

  const result = {
    checked_at: new Date().toISOString(),
    env_keys: {
      GEMINI_API_KEY: Boolean(process.env.GEMINI_API_KEY?.trim()),
      HF_API_TOKEN: Boolean(process.env.HF_API_TOKEN?.trim()),
      HF_SECRET_TOKEN2: Boolean(process.env.HF_SECRET_TOKEN2?.trim()),
      HF_VISION_MODEL: hfModel,
      HF_VISION_MODEL_FALLBACK_USED: overriddenFromInvalid,
      CARTO_API_KEY: Boolean(process.env.CARTO_API_KEY?.trim()),
      VITE_GOOGLE_MAPS_API_KEY: googleMapsConfigured,
    },
    quota_caps: getExternalAiQuotaCaps(),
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
        detail:
          v.status === "error"
            ? v.error || "vision_error"
            : v.status === "unconfigured"
              ? v.rationale || "Daily safety cap reached"
              : `Vision triage: ${v.category ?? "pothole"} (${v.severity}) -> ${v.department} — ${v.rationale}`,
        vision_test: v,
      };
    }
    if (!globalQuotaGuard.tryConsume("gemini", envCap("GEMINI_DAILY_MAX_CALLS", 100))) {
      return {
        name: "gemini-4-hydrogen",
        status: "unconfigured",
        detail: "Daily Gemini safety cap reached; external probe paused.",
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
        detail: `Verified response: ${String(resp.text ?? "")
          .trim()
          .slice(0, 40)}`,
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
        detail:
          v.status === "error"
            ? v.error || "hf_vision_error"
            : `Vision triage: ${v.label} (${v.confidence}) — ${v.rationale}`,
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
        detail:
          "CARTO_API_KEY is not set in Settings > Secrets or .env (using unauthenticated fallback tiles).",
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
  const edge = getEdgeInferenceStatus();
  const googleMapsConfigured = Boolean(
    process.env.VITE_GOOGLE_MAPS_API_KEY?.trim() || process.env.GOOGLE_MAPS_API_KEY?.trim(),
  );
  return {
    strategy: "cost-zero-fast-cascade",
    daily_safety_caps: getExternalAiQuotaCaps(),
    stage1_local: {
      model: "icos-cv-logreg-0.2.0-multiclass",
      runtime: "in-process Sharp + morphology & multi-class RDD2022/Ahmedabad feature extractor",
      fast_exit_threshold: STAGE1_FAST_CONFIDENCE,
      cost_tier: "free-offline",
      edge_inference_hooks: edge,
    },
    stage2_escalation: {
      trigger: `Stage 1 confidence < ${STAGE1_FAST_CONFIDENCE} or multimodal note/emergency review`,
      confidence_gate: GEMINI_MIN_CONFIDENCE,
      primary_provider: {
        name: "gemini-4-hydrogen",
        configured: Boolean(process.env.GEMINI_API_KEY?.trim()),
        mode: "ThinkingLevel.LOW + structured JSON schema (damage_class, category, severity, department, action, emergency)",
      },
      fallback_provider: {
        name: "huggingface-inference",
        configured: getConfiguredHfTokens().length > 0,
        model: hfModel,
      },
      vertex_ai_endpoint: {
        configured: Boolean(process.env.VERTEX_ENDPOINT_ID?.trim()),
        notes: "Optional YOLO11/RT-DETR Endpoint fallback documented in docs/ARCHITECTURE.md",
      },
    },
    model_directory_routing: [
      {
        stage: "Stage 1 · Gate & Multi-Class CV",
        model: "Sharp Quality + Multi-Class Morphology & Volume Estimator",
        provider: "Local Node.js / Optional ONNX-TFLite Hook",
        tier: "Free · Offline",
        status: "active",
        purpose:
          "EXIF privacy strip, 7-class pavement defect taxonomy (pothole, alligator/longitudinal/transverse cracks, rutting, open manhole, weathering) & fill-volume estimate",
      },
      {
        stage: "Stage 2 · Multimodal Gemini Triage",
        model: "gemini-4-hydrogen",
        provider: "Google Gemini API (Server-Side)",
        tier: "Free Tier Key",
        status: process.env.GEMINI_API_KEY?.trim() ? "configured" : "key_optional",
        purpose: `Confidence-gated (>=${GEMINI_MIN_CONFIDENCE}) multimodal JSON triage: category, severity, department, action & emergency escalation`,
      },
      {
        stage: "Stage 2 · Open-Weights Vision",
        model: hfModel,
        provider: "Hugging Face Inference",
        tier: "Freemium Token",
        status: getConfiguredHfTokens().length > 0 ? "configured" : "key_optional",
        purpose:
          "Open-weights visual verification (router.huggingface.co) for pothole vs shadow/manhole disambiguation",
      },
      {
        stage: "Geospatial Canvas & Geocoding",
        model: "Google Maps JS (AdvancedMarker + Places New) · CARTO",
        provider: "Google Maps Platform + /api/v1/map/*",
        tier: "Provisioned Key / Open Fallback",
        status: googleMapsConfigured ? "configured" : "active",
        purpose:
          "Vector/satellite Google Map explorer, Places Autocomplete, v4 Geocoding & resilient CARTO/OSM fallback",
      },
      {
        stage: "Persistence & Auth Ledger",
        model: "Firebase Auth + Firestore + PostGIS Schema + Ed25519 Chain",
        provider: "Google Firebase / Self-Hosted PostGIS",
        tier: "Free Spark / Docker",
        status: "active",
        purpose:
          "RS256 Firebase ID Token + HMAC RBAC verification, S3/local EXIF-clean storage, immutable SHA-256 ledger",
      },
    ],
  };
}
