import { AHMEDABAD_METRO_AREA, GLOBAL_CORRIDORS, POIS, ROADS, nearestRoad } from "./cityData.ts";
import type { RoadClass } from "./cityData.ts";
import { ValidationError } from "./errors.ts";
import { validCoord } from "./geo.ts";
import { getResolvedHfVisionModel } from "./multiModel.ts";
import { globalQuotaGuard } from "./security.ts";

const AHMEDABAD_CENTER = { lat: 23.0225, lon: 72.5714 };
const WEATHER_TTL_MS = 15 * 60 * 1000;
const NOMINATIM_MIN_INTERVAL_MS = 1100;
const NOMINATIM_USER_AGENT = "InfinityCityOS/0.1 (Cloud Dynasty Civic Prototype)";
const MAX_WEATHER_CACHE = 400;
const MAX_GEOCODE_CACHE = 2000;
const MAX_SEARCH_CACHE = 1000;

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

function setBoundedCache<T>(map: Map<string, T>, key: string, value: T, maxSize: number) {
  if (!map.has(key) && map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function getGoogleMapsApiKey(): string | null {
  if (process.env.DISABLE_GOOGLE_MAPS === "1") return null;
  const key = process.env.VITE_GOOGLE_MAPS_API_KEY?.trim() || process.env.GOOGLE_MAPS_API_KEY?.trim();
  if (!key || !/^AIza[0-9A-Za-z_-]{20,}$/.test(key)) return null;
  return key;
}

export function getGoogleGeocodeDailyLimit(): number {
  const raw = process.env.GOOGLE_MAPS_DAILY_GEOCODE_MAX?.trim();
  if (!raw) return 200;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 200;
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

export async function getWeatherAt(
  lat = AHMEDABAD_CENTER.lat,
  lon = AHMEDABAD_CENTER.lon,
  cityLabel?: string,
): Promise<WeatherContext> {
  if (!validCoord(lat, lon)) {
    throw new ValidationError("coordinates_invalid", "coordinates_invalid");
  }
  const now = Date.now();
  const key = `${lat.toFixed(1)},${lon.toFixed(1)}`;
  const hit = weatherCache.get(key);
  if (hit && now < hit.expiresAt) {
    return { ...hit.value, city: cityLabel || hit.value.city, source: "open-meteo-cached" };
  }

  const label =
    cityLabel ||
    (AHMEDABAD_METRO_AREA.contains(lat, lon) ? "Ahmedabad" : `${lat.toFixed(2)}, ${lon.toFixed(2)}`);
  const url =
    `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${encodeURIComponent(lat.toFixed(4))}&longitude=${encodeURIComponent(lon.toFixed(4))}` +
    `&current=temperature_2m,precipitation,rain,weather_code` +
    `&hourly=precipitation_probability&forecast_days=1&timezone=auto`;

  try {
    const resp = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": NOMINATIM_USER_AGENT },
      signal: AbortSignal.timeout(4000),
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
      city: label,
      temperature_c: temp,
      precipitation_mm: precip,
      rain_mm: rain,
      precipitation_probability_pct: maxProb,
      weather_code: wcode,
      road_moisture_risk: moisture.risk,
      monsoon_priority_note: moisture.note,
    };
    setBoundedCache(weatherCache, key, { expiresAt: now + WEATHER_TTL_MS, value }, MAX_WEATHER_CACHE);
    return value;
  } catch (err) {
    if (hit) {
      return {
        ...hit.value,
        city: label,
        source: "open-meteo-cached",
        error: err instanceof Error ? err.message : "upstream_error",
      };
    }
    return {
      source: "unavailable",
      fetched_at: new Date(now).toISOString(),
      city: label,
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
  const inAhmedabad = AHMEDABAD_METRO_AREA.contains(lat, lon);
  const [localRoad] = nearestRoad(lat, lon);
  const fallbackRoadName = inAhmedabad ? localRoad.name : `Corridor (${lat.toFixed(4)}, ${lon.toFixed(4)})`;
  const key = `${lat.toFixed(4)},${lon.toFixed(4)}`;
  const hit = geocodeCache.get(key);
  if (hit) {
    return { ...hit, source: "osm-nominatim-cached" };
  }

  let googleQuotaExceeded = false;
  const gmapsKey = getGoogleMapsApiKey();
  if (gmapsKey) {
    if (!globalQuotaGuard.tryConsume("google_geocode", getGoogleGeocodeDailyLimit())) {
      googleQuotaExceeded = true;
    } else {
      const gm = await tryGoogleReverseGeocode(lat, lon, fallbackRoadName, gmapsKey);
      if (gm.quotaExceeded) {
        googleQuotaExceeded = true;
      } else if (gm.result) {
        setBoundedCache(geocodeCache, key, gm.result, MAX_GEOCODE_CACHE);
        return gm.result;
      }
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
        signal: AbortSignal.timeout(4000),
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
      const road = addr.road || addr.pedestrian || addr.city || addr.town || fallbackRoadName;
      const neighbourhood =
        addr.neighbourhood || addr.suburb || addr.city_district || addr.city || addr.country || null;
      const res: GeocodeResult = {
        lat,
        lon,
        road,
        neighbourhood,
        display_name: data.display_name ?? null,
        source: "osm-nominatim-live",
        quota_exceeded: googleQuotaExceeded || undefined,
      };
      setBoundedCache(geocodeCache, key, res, MAX_GEOCODE_CACHE);
      return res;
    } catch (err) {
      return {
        lat,
        lon,
        road: fallbackRoadName,
        neighbourhood: null,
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
  road_class?: RoadClass;
  bbox?: [number, number, number, number];
  corridor_lines?: [number, number][][];
  osm_ref?: string | null;
  source: "osm-nominatim-live" | "osm-nominatim-cached" | "local-pilot-verified";
}

const searchCache = new Map<string, SearchPlaceResult[]>();

function inferOsmRoadClass(osmType: string): RoadClass {
  const t = osmType.toLowerCase();
  if (/(motorway|trunk|primary|arterial)/.test(t)) return "arterial";
  if (/(secondary|collector)/.test(t)) return "collector";
  if (/(service|living_street|pedestrian|footway|lane)/.test(t)) return "lane";
  return "local";
}

function extractCorridorLinesFromGeoJson(geojson?: {
  type?: string;
  coordinates?: unknown;
}): [number, number][][] {
  if (!geojson || !geojson.type || !geojson.coordinates) return [];
  const toLatLonPairs = (arr: unknown): [number, number][] => {
    if (!Array.isArray(arr)) return [];
    const out: [number, number][] = [];
    for (const pt of arr) {
      if (Array.isArray(pt) && pt.length >= 2 && typeof pt[0] === "number" && typeof pt[1] === "number") {
        out.push([pt[1], pt[0]]);
      }
    }
    return out;
  };
  if (geojson.type === "LineString") {
    const line = toLatLonPairs(geojson.coordinates);
    return line.length >= 2 ? [line] : [];
  }
  if (geojson.type === "MultiLineString" && Array.isArray(geojson.coordinates)) {
    return geojson.coordinates
      .map((part) => toLatLonPairs(part))
      .filter((line) => line.length >= 2)
      .slice(0, 12);
  }
  if (geojson.type === "Polygon" && Array.isArray(geojson.coordinates) && geojson.coordinates[0]) {
    const ring = toLatLonPairs(geojson.coordinates[0]);
    return ring.length >= 3 ? [ring] : [];
  }
  if (
    geojson.type === "MultiPolygon" &&
    Array.isArray(geojson.coordinates) &&
    Array.isArray(geojson.coordinates[0]) &&
    geojson.coordinates[0][0]
  ) {
    const ring = toLatLonPairs(geojson.coordinates[0][0]);
    return ring.length >= 3 ? [ring] : [];
  }
  return [];
}

function lineBounds(lines: [number, number][][]): [number, number, number, number] | undefined {
  let minLat = 90;
  let maxLat = -90;
  let minLon = 180;
  let maxLon = -180;
  let count = 0;
  for (const line of lines) {
    for (const [lat, lon] of line) {
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      count++;
    }
  }
  if (count === 0) return undefined;
  return [minLat, minLon, maxLat, maxLon];
}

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
  for (const gc of GLOBAL_CORRIDORS) {
    if (
      gc.name.toLowerCase().includes(cacheKey) ||
      gc.city.toLowerCase().includes(cacheKey) ||
      gc.country.toLowerCase().includes(cacheKey)
    ) {
      localMatches.push({
        name: `${gc.name}, ${gc.city}, ${gc.country}`,
        lat: gc.lat,
        lon: gc.lon,
        type: `${gc.class} global corridor`,
        road_class: gc.class,
        bbox: gc.bbox,
        corridor_lines: [gc.line],
        source: "local-pilot-verified",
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
        road_class: r.class,
        bbox: lineBounds([r.line]),
        corridor_lines: [r.line],
        source: "local-pilot-verified",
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
        road_class: "collector",
        bbox: [poi.lat - 0.002, poi.lon - 0.002, poi.lat + 0.002, poi.lon + 0.002],
        source: "local-pilot-verified",
      });
    }
  }

  const task = nominatimQueue.then(async (): Promise<SearchPlaceResult[]> => {
    const elapsed = Date.now() - lastNominatimRequestAt;
    if (elapsed < NOMINATIM_MIN_INTERVAL_MS) {
      await new Promise((r) => setTimeout(r, NOMINATIM_MIN_INTERVAL_MS - elapsed));
    }
    lastNominatimRequestAt = Date.now();

    const url =
      `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&polygon_geojson=1&addressdetails=1` +
      `&q=${encodeURIComponent(q)}`;
    try {
      const resp = await fetch(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": NOMINATIM_USER_AGENT,
        },
        signal: AbortSignal.timeout(4500),
      });
      if (!resp.ok) {
        throw new Error(`Nominatim HTTP ${resp.status}`);
      }
      const rows = (await resp.json()) as Array<{
        display_name?: string;
        lat?: string;
        lon?: string;
        type?: string;
        osm_type?: string;
        osm_id?: number;
        boundingbox?: [string, string, string, string];
        geojson?: { type?: string; coordinates?: unknown };
      }>;
      const mapped: SearchPlaceResult[] = rows
        .map((row) => {
          const lat = Number(row.lat);
          const lon = Number(row.lon);
          const lines = extractCorridorLinesFromGeoJson(row.geojson);
          let bbox: [number, number, number, number] | undefined;
          if (Array.isArray(row.boundingbox) && row.boundingbox.length === 4) {
            const s = Number(row.boundingbox[0]);
            const n = Number(row.boundingbox[1]);
            const w = Number(row.boundingbox[2]);
            const e = Number(row.boundingbox[3]);
            if ([s, n, w, e].every(Number.isFinite)) {
              bbox = [s, w, n, e];
            }
          }
          if (!bbox && lines.length > 0) {
            bbox = lineBounds(lines);
          }
          const osmTypeStr = String(row.type ?? "road");
          const parts = String(row.display_name ?? "")
            .split(",")
            .map((p) => p.trim())
            .filter(Boolean);
          const shortDisplay =
            parts.length > 3
              ? `${parts.slice(0, 2).join(", ")}, ${parts[parts.length - 1]}`
              : parts.join(", ");
          return {
            name: shortDisplay,
            lat,
            lon,
            type: osmTypeStr,
            road_class: inferOsmRoadClass(osmTypeStr),
            bbox,
            corridor_lines: lines.length > 0 ? lines : undefined,
            osm_ref: row.osm_type && row.osm_id ? `${row.osm_type}/${row.osm_id}` : null,
            source: "osm-nominatim-live" as const,
          };
        })
        .filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lon) && x.name.length > 0);

      const seen = new Set(localMatches.map((m) => m.name.toLowerCase()));
      const combined = [...localMatches];
      for (const item of mapped) {
        if (!seen.has(item.name.toLowerCase())) {
          combined.push(item);
          seen.add(item.name.toLowerCase());
        }
      }
      if (combined.length > 0) {
        setBoundedCache(searchCache, cacheKey, combined, MAX_SEARCH_CACHE);
      }
      return combined.slice(0, 8);
    } catch {
      return localMatches.slice(0, 8);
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
        role: "Live global precipitation and monsoon/moisture surface-risk context",
        cached_ttl_seconds: WEATHER_TTL_MS / 1000,
      },
      {
        name: "OpenStreetMap Nominatim",
        tier: "free",
        auth_type: "none",
        endpoint: "https://nominatim.openstreetmap.org/reverse",
        role: "Global street search and reverse geocoding (1 req/s rate-limited)",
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
