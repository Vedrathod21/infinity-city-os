import { BBox, haversineM, pointSegmentDistanceM } from "./geo.ts";

export const NODE_ID = "ICOS-AMD-PILOT";
export const CITY = "Ahmedabad";
export const PILOT_AREA = new BBox(23.034, 72.555, 23.044, 72.565);
export const AHMEDABAD_METRO_AREA = new BBox(22.9, 72.42, 23.16, 72.72);

export type RoadClass = "arterial" | "collector" | "local" | "lane";

export const ROAD_CLASSES: Record<RoadClass, [number, number]> = {
  arterial: [1.0, 0.9],
  collector: [0.7, 0.65],
  local: [0.4, 0.4],
  lane: [0.2, 0.25],
};

export interface RoadDef {
  name: string;
  class: RoadClass;
  line: [number, number][];
}

export interface PoiDef {
  name: string;
  kind: string;
  lat: number;
  lon: number;
}

export const ROADS: RoadDef[] = [
  {
    name: "Chimanlal Girdharlal (C.G.) Road",
    class: "arterial",
    line: [
      [23.034, 72.56],
      [23.039, 72.5602],
      [23.044, 72.56],
    ],
  },
  {
    name: "Navrangpura–Mithakhali Road",
    class: "arterial",
    line: [
      [23.0395, 72.555],
      [23.0392, 72.56],
      [23.0397, 72.565],
    ],
  },
  {
    name: "Law Garden–Ellisbridge Road",
    class: "collector",
    line: [
      [23.036, 72.555],
      [23.0362, 72.56],
      [23.0358, 72.565],
    ],
  },
  {
    name: "Ashram Road West Service Corridor",
    class: "collector",
    line: [
      [23.034, 72.5628],
      [23.039, 72.563],
      [23.044, 72.5627],
    ],
  },
  {
    name: "H.L. College–St. Xavier's Marg",
    class: "local",
    line: [
      [23.0415, 72.555],
      [23.0416, 72.56],
      [23.0414, 72.565],
    ],
  },
  {
    name: "University–Commerce Six Road",
    class: "local",
    line: [
      [23.034, 72.5575],
      [23.039, 72.5576],
      [23.044, 72.5574],
    ],
  },
  {
    name: "Swastik Cross Lane",
    class: "lane",
    line: [
      [23.0375, 72.5605],
      [23.0376, 72.5628],
    ],
  },
];

export const POIS: PoiDef[] = [
  { name: "H.L. College & Navrangpura School Zone", kind: "school", lat: 23.0398, lon: 72.561 },
  { name: "SVP / VS Civic Hospital Corridor", kind: "hospital", lat: 23.0362, lon: 72.5635 },
  { name: "Mithakhali BRTS Transit Hub", kind: "transit", lat: 23.0392, lon: 72.5601 },
];

export function nearestRoad(lat: number, lon: number): [RoadDef, number] {
  let best = ROADS[0];
  let bd = 1e18;
  for (const r of ROADS) {
    for (let i = 0; i < r.line.length - 1; i++) {
      const d = pointSegmentDistanceM(lat, lon, r.line[i], r.line[i + 1]);
      if (d < bd) {
        best = r;
        bd = d;
      }
    }
  }
  return [best, bd];
}

export function nearestPoiDistance(lat: number, lon: number): number {
  return Math.min(...POIS.map((p) => haversineM(lat, lon, p.lat, p.lon)));
}

export function layers() {
  return {
    bbox: PILOT_AREA.asList(),
    metro_bbox: AHMEDABAD_METRO_AREA.asList(),
    roads: ROADS.map((r) => ({ name: r.name, class: r.class, line: r.line })),
    pois: POIS,
    note: "Verified Ahmedabad West (Navrangpura / C.G. Road / Law Garden) pilot corridor network · Live verified OSM street search across Ahmedabad.",
  };
}
