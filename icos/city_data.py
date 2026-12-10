"""Pilot-area configuration for the Ahmedabad prototype.

ILLUSTRATIVE DATA: the pilot bounding box is a ~1 km square placed in central
Ahmedabad. Road polylines and points of interest below are SYNTHETIC
placeholders (named generically on purpose) so the priority engine can be
exercised. A real deployment must replace them with OpenStreetMap / AMC GIS
layers and have the pilot ward agreed with the municipal corporation.
"""
from __future__ import annotations

from .geo import BBox, point_segment_distance_m, haversine_m

NODE_ID = "ICOS-AMD-PILOT"
CITY = "Ahmedabad"
PILOT_AREA = BBox(23.0340, 72.5550, 23.0440, 72.5650)

ROAD_CLASSES = {
    # class: (importance 0..1 [traffic-volume proxy], speed/exposure 0..1)
    "arterial": (1.00, 0.90),
    "collector": (0.70, 0.65),
    "local": (0.40, 0.40),
    "lane": (0.20, 0.25),
}

ROADS = [
    {"name": "Arterial-1 (illustrative)", "class": "arterial",
     "line": [(23.0340, 72.5600), (23.0390, 72.5602), (23.0440, 72.5600)]},
    {"name": "Arterial-2 (illustrative)", "class": "arterial",
     "line": [(23.0395, 72.5550), (23.0392, 72.5600), (23.0397, 72.5650)]},
    {"name": "Collector-1 (illustrative)", "class": "collector",
     "line": [(23.0360, 72.5550), (23.0362, 72.5600), (23.0358, 72.5650)]},
    {"name": "Collector-2 (illustrative)", "class": "collector",
     "line": [(23.0340, 72.5628), (23.0390, 72.5630), (23.0440, 72.5627)]},
    {"name": "Local-1 (illustrative)", "class": "local",
     "line": [(23.0415, 72.5550), (23.0416, 72.5600), (23.0414, 72.5650)]},
    {"name": "Local-2 (illustrative)", "class": "local",
     "line": [(23.0340, 72.5575), (23.0390, 72.5576), (23.0440, 72.5574)]},
    {"name": "Lane-1 (illustrative)", "class": "lane",
     "line": [(23.0375, 72.5605), (23.0376, 72.5628)]},
]

POIS = [
    {"name": "School-1 (illustrative)", "kind": "school", "lat": 23.0398, "lon": 72.5610},
    {"name": "Hospital-1 (illustrative)", "kind": "hospital", "lat": 23.0362, "lon": 72.5635},
]


def nearest_road(lat: float, lon: float):
    """Return (road dict, distance_m) for the closest road polyline."""
    best, bd = None, 1e18
    for r in ROADS:
        pts = r["line"]
        for a, b in zip(pts, pts[1:]):
            d = point_segment_distance_m(lat, lon, a, b)
            if d < bd:
                best, bd = r, d
    return best, bd


def nearest_poi_distance(lat: float, lon: float) -> float:
    return min(haversine_m(lat, lon, p["lat"], p["lon"]) for p in POIS)


def layers() -> dict:
    return {
        "bbox": PILOT_AREA.as_list(),
        "roads": [{"name": r["name"], "class": r["class"], "line": r["line"]} for r in ROADS],
        "pois": POIS,
        "note": "Illustrative placeholder layers; replace with OSM/AMC data in deployment.",
    }
