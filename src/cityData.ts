import { BBox, haversineM, pointSegmentDistanceM } from "./geo.ts";

export const NODE_ID = "ICOS-AMD-PILOT";
export const CITY = "Ahmedabad";
export const PILOT_AREA = new BBox(23.034, 72.555, 23.044, 72.565);
export const AHMEDABAD_METRO_AREA = new BBox(22.9, 72.42, 23.16, 72.72);
export const GLOBAL_AREA = new BBox(-48, -145, 62, 165);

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

export interface GlobalCorridorDef {
  id: string;
  name: string;
  city: string;
  country: string;
  region: string;
  class: RoadClass;
  lat: number;
  lon: number;
  bbox: [number, number, number, number];
  line: [number, number][];
  is_pilot_node?: boolean;
}

export const GLOBAL_CORRIDORS: GlobalCorridorDef[] = [
  {
    id: "GLB-AMD-01",
    name: "C.G. Road & Navrangpura Pilot Network",
    city: "Ahmedabad",
    country: "India",
    region: "South Asia",
    class: "arterial",
    lat: 23.039,
    lon: 72.56,
    bbox: [23.034, 72.555, 23.044, 72.565],
    line: [
      [23.034, 72.56],
      [23.039, 72.5602],
      [23.044, 72.56],
    ],
    is_pilot_node: true,
  },
  {
    id: "GLB-BOM-02",
    name: "Marine Drive (NSC Bose Rd)",
    city: "Mumbai",
    country: "India",
    region: "South Asia",
    class: "arterial",
    lat: 18.9438,
    lon: 72.8232,
    bbox: [18.926, 72.815, 18.956, 72.826],
    line: [
      [18.928, 72.821],
      [18.9438, 72.8232],
      [18.954, 72.816],
    ],
  },
  {
    id: "GLB-DEL-03",
    name: "Janpath & Connaught Circus",
    city: "New Delhi",
    country: "India",
    region: "South Asia",
    class: "arterial",
    lat: 28.6315,
    lon: 77.2167,
    bbox: [28.62, 77.212, 28.638, 77.224],
    line: [
      [28.622, 77.218],
      [28.6315, 77.2167],
      [28.636, 77.219],
    ],
  },
  {
    id: "GLB-LON-04",
    name: "Victoria Embankment (A3211)",
    city: "London",
    country: "United Kingdom",
    region: "Europe",
    class: "arterial",
    lat: 51.5074,
    lon: -0.1225,
    bbox: [51.5, -0.128, 51.514, -0.112],
    line: [
      [51.5015, -0.1242],
      [51.5074, -0.1225],
      [51.5112, -0.1145],
    ],
  },
  {
    id: "GLB-PAR-05",
    name: "Avenue des Champs-Élysées",
    city: "Paris",
    country: "France",
    region: "Europe",
    class: "arterial",
    lat: 48.8698,
    lon: 2.3078,
    bbox: [48.864, 2.293, 48.875, 2.323],
    line: [
      [48.8738, 2.295],
      [48.8698, 2.3078],
      [48.8656, 2.3212],
    ],
  },
  {
    id: "GLB-NYC-06",
    name: "Broadway & Midtown Corridor",
    city: "New York",
    country: "United States",
    region: "North America",
    class: "arterial",
    lat: 40.758,
    lon: -73.9855,
    bbox: [40.734, -73.994, 40.776, -73.979],
    line: [
      [40.7359, -73.9911],
      [40.758, -73.9855],
      [40.7745, -73.9815],
    ],
  },
  {
    id: "GLB-SFO-07",
    name: "Market Street Corridor",
    city: "San Francisco",
    country: "United States",
    region: "North America",
    class: "arterial",
    lat: 37.7879,
    lon: -122.4075,
    bbox: [37.766, -122.432, 37.796, -122.392],
    line: [
      [37.7689, -122.4293],
      [37.7815, -122.4112],
      [37.7936, -122.3948],
    ],
  },
  {
    id: "GLB-SAO-08",
    name: "Avenida Paulista",
    city: "São Paulo",
    country: "Brazil",
    region: "South America",
    class: "arterial",
    lat: -23.5614,
    lon: -46.6559,
    bbox: [-23.573, -46.665, -23.553, -46.643],
    line: [
      [-23.5707, -46.6451],
      [-23.5614, -46.6559],
      [-23.5558, -46.6624],
    ],
  },
  {
    id: "GLB-TYO-09",
    name: "Meiji-dori & Shinjuku Corridor",
    city: "Tokyo",
    country: "Japan",
    region: "East Asia",
    class: "arterial",
    lat: 35.6895,
    lon: 139.7006,
    bbox: [35.657, 139.698, 35.695, 139.709],
    line: [
      [35.6595, 139.7024],
      [35.6762, 139.7034],
      [35.6915, 139.7046],
    ],
  },
  {
    id: "GLB-SIN-10",
    name: "Orchard Road Corridor",
    city: "Singapore",
    country: "Singapore",
    region: "Southeast Asia",
    class: "arterial",
    lat: 1.3048,
    lon: 103.8318,
    bbox: [1.298, 103.826, 1.309, 103.845],
    line: [
      [1.3065, 103.8285],
      [1.304, 103.835],
      [1.3005, 103.8425],
    ],
  },
  {
    id: "GLB-DXB-11",
    name: "Sheikh Zayed Road (E11)",
    city: "Dubai",
    country: "UAE",
    region: "Middle East",
    class: "arterial",
    lat: 25.2048,
    lon: 55.2708,
    bbox: [25.185, 55.254, 25.225, 55.286],
    line: [
      [25.1885, 55.2572],
      [25.2048, 55.2708],
      [25.2215, 55.283],
    ],
  },
  {
    id: "GLB-NBO-12",
    name: "Kenyatta Avenue Corridor",
    city: "Nairobi",
    country: "Kenya",
    region: "Africa",
    class: "collector",
    lat: -1.2841,
    lon: 36.8219,
    bbox: [-1.289, 36.813, -1.28, 36.83],
    line: [
      [-1.2862, 36.8152],
      [-1.2841, 36.8219],
      [-1.2825, 36.8282],
    ],
  },
  {
    id: "GLB-SYD-13",
    name: "George Street Corridor",
    city: "Sydney",
    country: "Australia",
    region: "Oceania",
    class: "collector",
    lat: -33.8688,
    lon: 151.207,
    bbox: [-33.885, 151.202, -33.859, 151.211],
    line: [
      [-33.8825, 151.2042],
      [-33.873, 151.2067],
      [-33.8615, 151.2082],
    ],
  },
];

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
    global_bbox: GLOBAL_AREA.asList(),
    roads: ROADS.map((r) => ({ name: r.name, class: r.class, line: r.line })),
    pois: POIS,
    global_corridors: GLOBAL_CORRIDORS,
    note: "Live Global Corridor Map · Verified OpenStreetMap global street search, Open-Meteo telemetry, and Ahmedabad West Pilot Node (16 verified records).",
  };
}
