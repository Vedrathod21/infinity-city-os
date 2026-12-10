"""Explainable repair-priority score (0-100).

WEIGHTS ARE INITIAL, UNTUNED DESIGN VALUES. They must be calibrated against
municipal repair-outcome data and reviewed with AMC engineers before any real
use. The function is deliberately a transparent weighted sum so every score can
be explained to citizens and auditors.
"""
from __future__ import annotations

from dataclasses import dataclass

from .city_data import ROAD_CLASSES, nearest_road, nearest_poi_distance

WEIGHTS = {"severity": 0.30, "road_importance": 0.15, "safety_risk": 0.20,
           "recurrence": 0.10, "evidence": 0.10, "age": 0.15}
assert abs(sum(WEIGHTS.values()) - 1.0) < 1e-9

POI_NEAR_M, POI_FAR_M = 150.0, 300.0
AGE_FULL_DAYS = 45.0
HIGH_PRIORITY, MEDIUM_PRIORITY = 60.0, 35.0


@dataclass
class PriorityInputs:
    lat: float
    lon: float
    severity_score: float        # 0..1 (image-based estimate, averaged over reports)
    n_reporters: int
    mean_confidence: float       # 0..1
    age_days: float
    prior_repairs_nearby: int    # verified-complete problems within 30 m in the last year
    field_confirmed: bool = False


def evidence_strength(n_reporters: int, mean_conf: float, field_confirmed: bool) -> float:
    if field_confirmed:
        return 1.0
    return (1.0 - 0.5 ** max(n_reporters, 0)) * max(0.0, min(1.0, mean_conf))


def compute_priority(inp: PriorityInputs) -> dict:
    road, road_d = nearest_road(inp.lat, inp.lon)
    importance, speed = ROAD_CLASSES[road["class"]]
    poi_d = nearest_poi_distance(inp.lat, inp.lon)
    if poi_d <= POI_NEAR_M:
        poi = 1.0
    elif poi_d >= POI_FAR_M:
        poi = 0.0
    else:
        poi = (POI_FAR_M - poi_d) / (POI_FAR_M - POI_NEAR_M)
    factors = {
        "severity": max(0.0, min(1.0, inp.severity_score)),
        "road_importance": importance,
        "safety_risk": min(1.0, 0.75 * speed + 0.25 * poi),
        "recurrence": min(1.0, inp.prior_repairs_nearby / 3.0),
        "evidence": evidence_strength(inp.n_reporters, inp.mean_confidence, inp.field_confirmed),
        "age": min(1.0, max(0.0, inp.age_days) / AGE_FULL_DAYS),
    }
    contrib = {k: round(100.0 * WEIGHTS[k] * v, 2) for k, v in factors.items()}
    score = round(sum(contrib.values()), 2)
    band = "high" if score >= HIGH_PRIORITY else "medium" if score >= MEDIUM_PRIORITY else "low"
    ranked = sorted(contrib.items(), key=lambda kv: -kv[1])
    return {
        "score": score, "band": band,
        "factors": {k: round(v, 3) for k, v in factors.items()},
        "contributions": contrib,
        "road": {"name": road["name"], "class": road["class"], "distance_m": round(road_d, 1)},
        "poi_distance_m": round(poi_d, 1),
        "explanation": [f"{k}: +{v}" for k, v in ranked if v > 0][:4],
        "weights_status": "initial-untuned",
    }
