export const EARTH_R = 6371008.8; // metres

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

function toDeg(rad: number): number {
  return (rad * 180) / Math.PI;
}

export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const p1 = toRad(lat1);
  const p2 = toRad(lat2);
  const dphi = p2 - p1;
  const dl = toRad(lon2 - lon1);
  const a = Math.sin(dphi / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1.0, Math.sqrt(a)));
}

export function toLocalXY(lat: number, lon: number, lat0: number, lon0: number): [number, number] {
  const x = toRad(lon - lon0) * EARTH_R * Math.cos(toRad(lat0));
  const y = toRad(lat - lat0) * EARTH_R;
  return [x, y];
}

export function fromLocalXY(x: number, y: number, lat0: number, lon0: number): [number, number] {
  const lat = lat0 + toDeg(y / EARTH_R);
  const lon = lon0 + toDeg(x / (EARTH_R * Math.cos(toRad(lat0))));
  return [lat, lon];
}

export function validCoord(lat: number, lon: number): boolean {
  return (
    typeof lat === "number" &&
    typeof lon === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90.0 &&
    lat <= 90.0 &&
    lon >= -180.0 &&
    lon <= 180.0 &&
    !(lat === 0.0 && lon === 0.0)
  );
}

export class BBox {
  public readonly minLat: number;
  public readonly minLon: number;
  public readonly maxLat: number;
  public readonly maxLon: number;

  constructor(minLat: number, minLon: number, maxLat: number, maxLon: number) {
    this.minLat = minLat;
    this.minLon = minLon;
    this.maxLat = maxLat;
    this.maxLon = maxLon;
  }

  contains(lat: number, lon: number): boolean {
    return lat >= this.minLat && lat <= this.maxLat && lon >= this.minLon && lon <= this.maxLon;
  }

  get center(): [number, number] {
    return [(this.minLat + this.maxLat) / 2, (this.minLon + this.maxLon) / 2];
  }

  asList(): [number, number, number, number] {
    return [this.minLat, this.minLon, this.maxLat, this.maxLon];
  }
}

export function pointSegmentDistanceM(
  lat: number,
  lon: number,
  a: [number, number],
  b: [number, number],
): number {
  const [px, py] = toLocalXY(lat, lon, lat, lon);
  const [ax, ay] = toLocalXY(a[0], a[1], lat, lon);
  const [bx, by] = toLocalXY(b[0], b[1], lat, lon);
  const dx = bx - ax;
  const dy = by - ay;
  const seg2 = dx * dx + dy * dy;
  if (seg2 === 0) {
    return Math.hypot(ax - px, ay - py);
  }
  const t = Math.max(0.0, Math.min(1.0, ((px - ax) * dx + (py - ay) * dy) / seg2));
  return Math.hypot(ax + t * dx - px, ay + t * dy - py);
}
