import { GLOBAL_CORRIDORS, PILOT_AREA, POIS, ROADS, nearestRoad } from "./cityData.ts";
import { ValidationError } from "./errors.ts";
import { haversineM, validCoord } from "./geo.ts";
import { getResolvedHfVisionModel } from "./multiModel.ts";

const AHMEDABAD_CENTER = { lat: 23.0225, lon: 72.5714 };
const WEATHER_TTL_MS = 15 * 60 * 1000;
const NOMINATIM_MIN_INTERVAL_MS = 1100;
const NOMINATIM_USER_AGENT = "InfinityCityOS/0.1 (Cloud Dynasty Civic Prototype)";

export interface WeatherContext {
  source: "open-meteo-live" | "open-meteo-cached" | "unavailable";
  fetched_at: string;
  city: string;
  temperature_c: number | null;
  precipitation_mm: number | null;
  rain_mm: number | null;
  precipitation_probability_pct: number | null;
  weather_code: number | null;
  road_moisture_risk: "dry" | "elevated" | "monsoon_alert" | "unknown";
  monsoon_priority_note: string;
  error?: string;
}

export interface GeocodeResult {
  lat: number;
  lon: number;
  road: string;
  neighbourhood: string | null;
  display_name: string | null;
  source: "google-geocoding-v4" | "osm-nominatim-live" | "osm-nominatim-cached" | "local-pilot-fallback";
  quota_exceeded?: boolean;
  fallback_reason?: string;
}

const weatherCache = new Map<string, { expiresAt: number; value: WeatherContext }>();
const geocodeCache = new Map<string, GeocodeResult>();
let lastNominatimRequestAt = 0;
let nominatimQueue: Promise<unknown> = Promise.resolve();

export function getGoogleMapsApiKey(): string | null {
  const key = process.env.VITE_GOOGLE_MAPS_API_KEY?.trim() || process.env.GOOGLE_MAPS_API_KEY?.trim();
  return key || null;
}

function classifyMoistureRisk(
  precipMm: number | null,
  rainMm: number | null,
  probPct: number | null,
): { risk: WeatherContext["road_moisture_risk"]; note: string } {
  if (precipMm === null && rainMm === null && probPct === null) {
    return { risk: "unknown", note: "Weather telemetry unavailable; using dry baseline weights." };
  }
  const activeRain = Math.max(precipMm ?? 0, rainMm ?? 0);
  const prob = probPct ?? 0;
  if (activeRain >= 2.0 || prob >= 70) {
    return {
      risk: "monsoon_alert",
      note: "Active rain or high rainfall probability increases pothole edge spalling and hidden water-filled hazards.",
    };
  }
  if (activeRain > 0 || prob >= 35) {
    return {
      risk: "elevated",
      note: "Moderate precipitation outlook; inspect drainage-adjacent defects sooner.",
    };
  }
  return {
    risk: "dry",
    note: "Dry surface conditions suitable for standard hot-mix asphalt patching.",
  };
}

function resolveWeatherCity(lat: number, lon: number, label?: string): string {
  const cleaned = label?.trim();
  if (cleaned) return cleaned;
  if (
    PILOT_AREA.contains(lat, lon) ||
    haversineM(lat, lon, AHMEDABAD_CENTER.lat, AHMEDABAD_CENTER.lon) < 25_000
  ) {
    return "Ahmedabad";
  }
  let bestCity: string | null = null;
  let bestDist = 45_000;
  for (const corr of GLOBAL_CORRIDORS) {
    const d = haversineM(lat, lon, corr.lat, corr.lon);
    if (d < bestDist) {
      bestDist = d;
      bestCity = corr.city;
    }
  }
  return bestCity || `${lat.toFixed(3)}, ${lon.toFixed(3)}`;
}

export async function getWeatherAt(lat: number, lon: number, label?: string): Promise<WeatherContext> {
  if (!validCoord(lat, lon)) {
    throw new ValidationError("coordinates_invalid", "coordinates_invalid");
  }
  const now = Date.now();
  const city = resolveWeatherCity(lat, lon, label);
  const cacheKey = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const cached = weatherCache.get(cacheKey);
  if (cached && now < cached.expiresAt) {
    return { ...cached.value, city, source: "open-meteo-cached" };
  }

  const url =
    `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${encodeURIComponent(lat.toFixed(4))}&longitude=${encodeURIComponent(lon.toFixed(4))}` +
    `&current=temperature_2m,precipitation,rain,weather_code` +
    `&hourly=precipitation_probability&forecast_days=1&timezone=auto`;

  try {
    const resp = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": NOMINATIM_USER_AGENT },
      signal: AbortSignal.timeout(2500),
    });
    if (!resp.ok) {
      throw new Error(`Open-Meteo HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as {
      current?: {
        temperature_2m?: number;
        precipitation?: number;
        rain?: number;
        weather_code?: number;
      };
      hourly?: {
        precipitation_probability?: number[];
      };
    };

    const temp = typeof data.current?.temperature_2m === "number" ? data.current.temperature_2m : null;
    const precip = typeof data.current?.precipitation === "number" ? data.current.precipitation : null;
    const rain = typeof data.current?.rain === "number" ? data.current.rain : null;
    const wcode = typeof data.current?.weather_code === "number" ? data.current.weather_code : null;
    const probs = Array.isArray(data.hourly?.precipitation_probability)
      ? data.hourly.precipitation_probability.slice(0, 6).filter((x): x is number => typeof x === "number")
      : [];
    const maxProb = probs.length > 0 ? Math.max(...probs) : null;
    const moisture = classifyMoistureRisk(precip, rain, maxProb);

    const value: WeatherContext = {
      source: "open-meteo-live",
      fetched_at: new Date(now).toISOString(),
      city,
      temperature_c: temp,
      precipitation_mm: precip,
      rain_mm: rain,
      precipitation_probability_pct: maxProb,
      weather_code: wcode,
      road_moisture_risk: moisture.risk,
      monsoon_priority_note: moisture.note,
    };
    if (weatherCache.size >= 128) {
      const oldestKey = weatherCache.keys().next().value;
      if (oldestKey !== undefined) weatherCache.delete(oldestKey);
    }
    weatherCache.set(cacheKey, { expiresAt: now + WEATHER_TTL_MS, value });
    return value;
  } catch (err) {
    if (cached) {
      return {
        ...cached.value,
        city,
        source: "open-meteo-cached",
        error: err instanceof Error ? err.message : "upstream_error",
      };
    }
    return {
      source: "unavailable",
      fetched_at: new Date(now).toISOString(),
      city,
      temperature_c: null,
      precipitation_mm: null,
      rain_mm: null,
      precipitation_probability_pct: null,
      weather_code: null,
      road_moisture_risk: "unknown",
      monsoon_priority_note: "Live Open-Meteo weather unavailable; priority uses static road weights.",
      error: err instanceof Error ? err.message : "fetch_failed",
    };
  }
}

export async function getAhmedabadWeather(): Promise<WeatherContext> {
  return getWeatherAt(AHMEDABAD_CENTER.lat, AHMEDABAD_CENTER.lon, "Ahmedabad");
}

async function tryGoogleReverseGeocode(
  lat: number,
  lon: number,
  localRoadName: string,
  apiKey: string,
): Promise<{ result?: GeocodeResult; quotaExceeded?: boolean }> {
  const url = new URL("https://geocode.googleapis.com/v4/geocode/location");
  url.searchParams.append("location.latitude", lat.toFixed(6));
  url.searchParams.append("location.longitude", lon.toFixed(6));
  url.searchParams.append("languageCode", "en");

  try {
    const resp = await fetch(url.toString(), {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": "results.placeId,results.formattedAddress,results.addressComponents",
        "X-Goog-Maps-Solution-ID": "gmp_mcp_codeassist_v1_aistudio",
      },
      signal: AbortSignal.timeout(4000),
    });

    if (resp.status === 429) {
      return { quotaExceeded: true };
    }
    if (!resp.ok) {
      const payload = (await resp.json().catch(() => null)) as { error?: { status?: string } } | null;
      if (payload?.error?.status === "RESOURCE_EXHAUSTED") {
        return { quotaExceeded: true };
      }
      return {};
    }
    const data = (await resp.json()) as {
      results?: Array<{
        formattedAddress?: string;
        addressComponents?: Array<{
          longText?: string;
          types?: string[];
        }>;
      }>;
    };
    const first = data.results?.[0];
    if (!first) return {};
    const comps = first.addressComponents || [];
    const route = comps.find((c) => c.types?.includes("route"))?.longText;
    const hood =
      comps.find((c) => c.types?.includes("sublocality_level_1") || c.types?.includes("neighborhood"))
        ?.longText || null;

    return {
      result: {
        lat,
        lon,
        road: route || localRoadName,
        neighbourhood: hood,
        display_name: first.formattedAddress || null,
        source: "google-geocoding-v4",
      },
    };
  } catch {
    return {};
  }
}

export async function reverseGeocodeCivic(lat: number, lon: number): Promise<GeocodeResult> {
  if (!validCoord(lat, lon)) {
    throw new ValidationError("coordinates_invalid", "coordinates_invalid");
  }
  const [localRoad] = nearestRoad(lat, lon);
  const inPilot = PILOT_AREA.contains(lat, lon);
  let fallbackRoad = localRoad.name;
  let fallbackNeighbourhood: string | null = inPilot ? "Navrangpura, Ahmedabad" : null;

  if (!inPilot) {
    let bestCorr = GLOBAL_CORRIDORS[0];
    let bestDist = Infinity;
    for (const corr of GLOBAL_CORRIDORS) {
      const d = haversineM(lat, lon, corr.lat, corr.lon);
      if (d < bestDist) {
        bestDist = d;
        bestCorr = corr;
      }
    }
    if (bestDist <= 30_000) {
      fallbackRoad = bestCorr.name;
      fallbackNeighbourhood = `${bestCorr.city}, ${bestCorr.country}`;
    } else {
      fallbackRoad = `Corridor @ ${lat.toFixed(4)}, ${lon.toFixed(4)}`;
    }
  }

  const key = `${lat.toFixed(4)},${lon.toFixed(4)}`;
  const hit = geocodeCache.get(key);
  if (hit) {
    return { ...hit, source: "osm-nominatim-cached" };
  }

  let googleQuotaExceeded = false;
  const gmapsKey = getGoogleMapsApiKey();
  const googleGeoOptIn = process.env.GOOGLE_GEOCODING_ENABLED === "1";
  if (gmapsKey && googleGeoOptIn && inPilot) {
    const gm = await tryGoogleReverseGeocode(lat, lon, localRoad.name, gmapsKey);
    if (gm.quotaExceeded) {
      googleQuotaExceeded = true;
    } else if (gm.result) {
      geocodeCache.set(key, gm.result);
      return gm.result;
    }
  }

  const task = nominatimQueue.then(async (): Promise<GeocodeResult> => {
    const elapsed = Date.now() - lastNominatimRequestAt;
    if (elapsed < NOMINATIM_MIN_INTERVAL_MS) {
      await new Promise((r) => setTimeout(r, NOMINATIM_MIN_INTERVAL_MS - elapsed));
    }
    lastNominatimRequestAt = Date.now();

    const url =
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2` +
      `&lat=${encodeURIComponent(lat.toFixed(6))}&lon=${encodeURIComponent(lon.toFixed(6))}&zoom=18&addressdetails=1`;

    try {
      const resp = await fetch(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": NOMINATIM_USER_AGENT,
        },
        signal: AbortSignal.timeout(2500),
      });
      if (!resp.ok) {
        throw new Error(`Nominatim HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as {
        display_name?: string;
        address?: {
          road?: string;
          pedestrian?: string;
          suburb?: string;
          neighbourhood?: string;
          city_district?: string;
          city?: string;
          town?: string;
          country?: string;
        };
      };
      const addr = data.address ?? {};
      const road = addr.road || addr.pedestrian || fallbackRoad;
      const neighbourhood =
        addr.neighbourhood ||
        addr.suburb ||
        addr.city_district ||
        addr.city ||
        addr.town ||
        fallbackNeighbourhood;
      const res: GeocodeResult = {
        lat,
        lon,
        road,
        neighbourhood,
        display_name: data.display_name ?? null,
        source: "osm-nominatim-live",
        quota_exceeded: googleQuotaExceeded || undefined,
      };
      geocodeCache.set(key, res);
      return res;
    } catch (err) {
      return {
        lat,
        lon,
        road: fallbackRoad,
        neighbourhood: fallbackNeighbourhood,
        display_name: null,
        source: "local-pilot-fallback",
        quota_exceeded: googleQuotaExceeded || undefined,
        fallback_reason: err instanceof Error ? err.message : "nominatim_unavailable",
      };
    }
  });

  nominatimQueue = task.catch(() => undefined);
  return task;
}

export interface SearchPlaceResult {
  name: string;
  lat: number;
  lon: number;
  type: string;
  source: "osm-nominatim-live" | "osm-nominatim-cached" | "local-pilot-fallback";
}

const searchCache = new Map<string, SearchPlaceResult[]>();

export async function searchCivicPlaces(rawQuery: string): Promise<SearchPlaceResult[]> {
  const q = rawQuery.trim();
  if (q.length < 2 || q.length > 100) {
    throw new ValidationError("query_invalid", "Search query must be 2 to 100 characters.");
  }
  const cacheKey = q.toLowerCase();
  const cached = searchCache.get(cacheKey);
  if (cached) {
    return cached.map((item) => ({ ...item, source: "osm-nominatim-cached" as const }));
  }

  const localMatches: SearchPlaceResult[] = [];
  for (const corr of GLOBAL_CORRIDORS) {
    if (
      corr.name.toLowerCase().includes(cacheKey) ||
      corr.city.toLowerCase().includes(cacheKey) ||
      corr.country.toLowerCase().includes(cacheKey) ||
      corr.region.toLowerCase().includes(cacheKey)
    ) {
      localMatches.push({
        name: `${corr.name} — ${corr.city}, ${corr.country}`,
        lat: corr.lat,
        lon: corr.lon,
        type: `${corr.class} corridor`,
        source: "local-pilot-fallback",
      });
    }
  }
  for (const poi of POIS) {
    if (poi.name.toLowerCase().includes(cacheKey) || poi.kind.toLowerCase().includes(cacheKey)) {
      localMatches.push({
        name: poi.name,
        lat: poi.lat,
        lon: poi.lon,
        type: poi.kind,
        source: "local-pilot-fallback",
      });
    }
  }
  for (const r of ROADS) {
    if (r.name.toLowerCase().includes(cacheKey) && r.line.length > 0) {
      const mid = r.line[Math.floor(r.line.length / 2)];
      localMatches.push({
        name: r.name,
        lat: mid[0],
        lon: mid[1],
        type: `${r.class} road`,
        source: "local-pilot-fallback",
      });
    }
  }

  const task = nominatimQueue.then(async (): Promise<SearchPlaceResult[]> => {
    const elapsed = Date.now() - lastNominatimRequestAt;
    if (elapsed < NOMINATIM_MIN_INTERVAL_MS) {
      await new Promise((r) => setTimeout(r, NOMINATIM_MIN_INTERVAL_MS - elapsed));
    }
    lastNominatimRequestAt = Date.now();

    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&q=${encodeURIComponent(q)}`;
    try {
      const resp = await fetch(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": NOMINATIM_USER_AGENT,
        },
        signal: AbortSignal.timeout(2500),
      });
      if (!resp.ok) {
        throw new Error(`Nominatim HTTP ${resp.status}`);
      }
      const rows = (await resp.json()) as Array<{
        display_name?: string;
        lat?: string;
        lon?: string;
        type?: string;
      }>;
      const mapped: SearchPlaceResult[] = rows
        .map((row) => ({
          name: String(row.display_name ?? "")
            .split(",")
            .slice(0, 3)
            .join(","),
          lat: Number(row.lat),
          lon: Number(row.lon),
          type: String(row.type ?? "place"),
          source: "osm-nominatim-live" as const,
        }))
        .filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lon) && x.name.length > 0);

      const merged = [...localMatches, ...mapped];
      if (merged.length > 0) {
        searchCache.set(cacheKey, merged);
      }
      return merged.slice(0, 6);
    } catch {
      return localMatches.slice(0, 6);
    }
  });

  nominatimQueue = task.catch(() => undefined);
  return task;
}

export function getFreeApiCatalogStatus() {
  return {
    free_zero_key_apis: [
      {
        name: "Open-Meteo Forecast",
        tier: "free",
        auth_type: "none",
        endpoint: "https://api.open-meteo.com/v1/forecast",
        role: "Live Ahmedabad precipitation and monsoon surface-risk context",
        cached_ttl_seconds: WEATHER_TTL_MS / 1000,
      },
      {
        name: "OpenStreetMap Nominatim",
        tier: "free",
        auth_type: "none",
        endpoint: "https://nominatim.openstreetmap.org/reverse",
        role: "Reverse geocoding street names for citizen reports (1 req/s rate-limited)",
        rate_limit: "1 req/1.1s + grid cache",
      },
    ],
    optional_freemium_providers: [
      {
        name: "Google Gemini API (gemini-4-hydrogen)",
        env_var: "GEMINI_API_KEY",
        configured: Boolean(process.env.GEMINI_API_KEY),
        role: "Stage-2 multimodal JSON triage: category, severity, department, action, emergency escalation",
      },
      {
        name: "Google Maps Platform (Maps JS, Places New, Geocoding v4)",
        env_var: "VITE_GOOGLE_MAPS_API_KEY",
        configured: Boolean(getGoogleMapsApiKey()),
        role: "Interactive Google Map Explorer, Advanced Markers, Place Autocomplete & v4 Reverse Geocoding",
      },
      {
        name: "Hugging Face Inference",
        env_var: "HF_SECRET_TOKEN2 / HF_API_TOKEN",
        configured: Boolean(process.env.HF_SECRET_TOKEN2?.trim() || process.env.HF_API_TOKEN?.trim()),
        model: getResolvedHfVisionModel().model,
        role: "Open-weights Stage-2 image classification fallback",
      },
      {
        name: "CARTO Basemaps (Dark Atlas, Voyager & Vector Style)",
        env_var: "CARTO_API_KEY",
        configured: Boolean(process.env.CARTO_API_KEY?.trim()),
        role: "Authenticated CARTO raster/vector map tiles (5,000,000 free requests/month via /api/v1/map/* proxy)",
      },
    ],
  };
}
