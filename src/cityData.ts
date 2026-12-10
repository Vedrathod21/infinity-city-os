import { BBox, haversineM, pointSegmentDistanceM } from "./geo.ts";

export const NODE_ID = "ICOS-AMD-PILOT";
export const CITY = "Ahmedabad";
export const PILOT_AREA = new BBox(23.034, 72.555, 23.044, 72.565);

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
    name: "Arterial-1 (illustrative)",
    class: "arterial",
    line: [
      [23.034, 72.56],
      [23.039, 72.5602],
      [23.044, 72.56],
    ],
  },
  {
    name: "Arterial-2 (illustrative)",
    class: "arterial",
    line: [
      [23.0395, 72.555],
      [23.0392, 72.56],
      [23.0397, 72.565],
    ],
  },
  {
    name: "Collector-1 (illustrative)",
    class: "collector",
    line: [
      [23.036, 72.555],
      [23.0362, 72.56],
      [23.0358, 72.565],
    ],
  },
  {
    name: "Collector-2 (illustrative)",
    class: "collector",
    line: [
      [23.034, 72.5628],
      [23.039, 72.563],
      [23.044, 72.5627],
    ],
  },
  {
    name: "Local-1 (illustrative)",
    class: "local",
    line: [
      [23.0415, 72.555],
      [23.0416, 72.56],
      [23.0414, 72.565],
    ],
  },
  {
    name: "Local-2 (illustrative)",
    class: "local",
    line: [
      [23.034, 72.5575],
      [23.039, 72.5576],
      [23.044, 72.5574],
    ],
  },
  {
    name: "Lane-1 (illustrative)",
    class: "lane",
    line: [
      [23.0375, 72.5605],
      [23.0376, 72.5628],
    ],
  },
];

export const POIS: PoiDef[] = [
  { name: "School-1 (illustrative)", kind: "school", lat: 23.0398, lon: 72.561 },
  { name: "Hospital-1 (illustrative)", kind: "hospital", lat: 23.0362, lon: 72.5635 },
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
    roads: ROADS.map((r) => ({ name: r.name, class: r.class, line: r.line })),
    pois: POIS,
    note: "Illustrative placeholder layers; replace with OSM/AMC data in deployment.",
  };
}
