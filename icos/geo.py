"""Geospatial primitives (pure Python, no external GIS dependency).

PostGIS is the intended production store (see docs/schema_postgis.sql); this
module gives the prototype the same operations with a grid index.
"""
from __future__ import annotations

import math
from collections import defaultdict, deque
from dataclasses import dataclass

EARTH_R = 6371008.8  # metres


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dphi = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_R * math.asin(min(1.0, math.sqrt(a)))


def to_local_xy(lat: float, lon: float, lat0: float, lon0: float) -> tuple[float, float]:
    """Equirectangular projection to metres around (lat0, lon0). Fine below ~10 km."""
    x = math.radians(lon - lon0) * EARTH_R * math.cos(math.radians(lat0))
    y = math.radians(lat - lat0) * EARTH_R
    return x, y


def from_local_xy(x: float, y: float, lat0: float, lon0: float) -> tuple[float, float]:
    lat = lat0 + math.degrees(y / EARTH_R)
    lon = lon0 + math.degrees(x / (EARTH_R * math.cos(math.radians(lat0))))
    return lat, lon


def valid_coord(lat: float, lon: float) -> bool:
    return (
        isinstance(lat, (int, float))
        and isinstance(lon, (int, float))
        and math.isfinite(lat)
        and math.isfinite(lon)
        and -90.0 <= lat <= 90.0
        and -180.0 <= lon <= 180.0
        and not (lat == 0.0 and lon == 0.0)  # "null island" = GPS failure marker
    )


@dataclass(frozen=True)
class BBox:
    min_lat: float
    min_lon: float
    max_lat: float
    max_lon: float

    def contains(self, lat: float, lon: float) -> bool:
        return self.min_lat <= lat <= self.max_lat and self.min_lon <= lon <= self.max_lon

    @property
    def center(self) -> tuple[float, float]:
        return (self.min_lat + self.max_lat) / 2, (self.min_lon + self.max_lon) / 2

    def size_m(self) -> tuple[float, float]:
        la, lo = self.center
        w = haversine_m(la, self.min_lon, la, self.max_lon)
        h = haversine_m(self.min_lat, lo, self.max_lat, lo)
        return w, h

    def as_list(self) -> list[float]:
        return [self.min_lat, self.min_lon, self.max_lat, self.max_lon]


def point_segment_distance_m(lat, lon, a, b) -> float:
    """Distance in metres from point to segment a-b (each (lat, lon))."""
    px, py = to_local_xy(lat, lon, lat, lon)
    ax, ay = to_local_xy(a[0], a[1], lat, lon)
    bx, by = to_local_xy(b[0], b[1], lat, lon)
    dx, dy = bx - ax, by - ay
    seg2 = dx * dx + dy * dy
    if seg2 == 0:
        return math.hypot(ax - px, ay - py)
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / seg2))
    return math.hypot(ax + t * dx - px, ay + t * dy - py)


class GridIndex:
    """Uniform-grid spatial index with radius queries."""

    def __init__(self, cell_m: float = 50.0, lat0: float = 23.0, lon0: float = 72.5):
        self.cell_m = cell_m
        self.lat0, self.lon0 = lat0, lon0
        self._cells: dict[tuple[int, int], set] = defaultdict(set)
        self._pos: dict = {}

    def _cell(self, lat, lon):
        x, y = to_local_xy(lat, lon, self.lat0, self.lon0)
        return int(math.floor(x / self.cell_m)), int(math.floor(y / self.cell_m))

    def insert(self, key, lat, lon):
        if key in self._pos:
            self.remove(key)
        self._pos[key] = (lat, lon)
        self._cells[self._cell(lat, lon)].add(key)

    def remove(self, key):
        pos = self._pos.pop(key, None)
        if pos is not None:
            self._cells[self._cell(*pos)].discard(key)

    def __len__(self):
        return len(self._pos)

    def query(self, lat, lon, radius_m):
        cx, cy = self._cell(lat, lon)
        n = int(math.ceil(radius_m / self.cell_m))
        out = []
        for i in range(cx - n, cx + n + 1):
            for j in range(cy - n, cy + n + 1):
                for key in self._cells.get((i, j), ()):
                    la, lo = self._pos[key]
                    d = haversine_m(lat, lon, la, lo)
                    if d <= radius_m:
                        out.append((key, d))
        out.sort(key=lambda t: t[1])
        return out


def hotspots(points, eps_m: float = 40.0, min_pts: int = 3):
    """DBSCAN-style density clustering. points: list of (id, lat, lon, weight).

    Returns list of dicts sorted by total weight (largest first)."""
    idx = GridIndex(cell_m=max(eps_m, 10.0))
    meta = {}
    for pid, la, lo, w in points:
        idx.insert(pid, la, lo)
        meta[pid] = (la, lo, w)
    seen, clusters = set(), []
    for pid in meta:
        if pid in seen:
            continue
        nb = [k for k, _ in idx.query(*meta[pid][:2], eps_m)]
        if len(nb) < min_pts:
            continue
        comp, q = set(), deque([pid])
        seen.add(pid)
        while q:
            cur = q.popleft()
            comp.add(cur)
            nbrs = [k for k, _ in idx.query(*meta[cur][:2], eps_m)]
            if len(nbrs) >= min_pts:
                for k in nbrs:
                    if k not in seen:
                        seen.add(k)
                        q.append(k)
        tw = sum(meta[k][2] for k in comp) or 1.0
        clat = sum(meta[k][0] * meta[k][2] for k in comp) / tw
        clon = sum(meta[k][1] * meta[k][2] for k in comp) / tw
        clusters.append({"ids": sorted(comp), "size": len(comp), "weight": tw, "lat": clat, "lon": clon})
    clusters.sort(key=lambda c: -c["weight"])
    return clusters
