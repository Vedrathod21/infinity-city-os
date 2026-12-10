"""Duplicate-complaint matching: location + image similarity (explainable score)."""
from __future__ import annotations

from dataclasses import dataclass

from .imaging import hash_similarity

BASE_RADIUS_M = 25.0
MAX_ACC_CREDIT_M = 30.0
W_GEO, W_IMG = 0.55, 0.45
THRESHOLD = 0.50


def search_radius(acc_a: float, acc_b: float) -> float:
    """Reported GPS uncertainty widens the search radius (capped)."""
    return BASE_RADIUS_M + 0.5 * min(acc_a, MAX_ACC_CREDIT_M) + 0.5 * min(acc_b, MAX_ACC_CREDIT_M)


@dataclass
class MatchScore:
    score: float
    geo: float
    image: float | None
    distance_m: float
    is_duplicate: bool

    def to_dict(self):
        return {"score": round(self.score, 4), "geo": round(self.geo, 4),
                "image": None if self.image is None else round(self.image, 4),
                "distance_m": round(self.distance_m, 2), "is_duplicate": self.is_duplicate}


def match_score(distance_m: float, acc_a: float, acc_b: float,
                hash_a: int | None, hash_b_list: list[int]) -> MatchScore:
    """Score = 0.55*geo + 0.45*image_term.

    geo        = 1 - d / radius (0 beyond radius)
    image_term = (similarity - 0.5) * 2, clipped to [0,1]; 0.5 is chance level
                 for a 64-bit hash, so only above-chance similarity counts.
    Same spot, no image evidence -> 0.55 (duplicate). 10 m apart with an unrelated
    image -> below threshold (separate pothole)."""
    radius = search_radius(acc_a, acc_b)
    geo = max(0.0, 1.0 - distance_m / radius)
    img = None
    if hash_a is not None and hash_b_list:
        sim = max(hash_similarity(hash_a, h) for h in hash_b_list)
        img = max(0.0, min(1.0, (sim - 0.5) * 2.0))
    score = W_GEO * geo + W_IMG * (img or 0.0)
    return MatchScore(score, geo, img, distance_m, geo > 0.0 and score >= THRESHOLD)
