"""Baseline pothole classifier: classical computer vision features + logistic regression.

This is a deliberately small, inspectable BASELINE. It is trained on synthetic
images only (see icos/synth.py and docs). It is NOT a substitute for a detector
trained on real data (e.g. YOLO on RDD2022 + local Ahmedabad photos); the
`Detector` protocol below is the seam where such a model plugs in.
Runtime needs only numpy + OpenCV; sklearn is used only by train_classifier.py.
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

import cv2
import numpy as np

WEIGHTS_PATH = Path(__file__).with_name("model_weights.json")
FEATURE_NAMES = ["area_ratio", "solidity", "circularity", "edge_sharpness",
                 "depth", "inner_texture", "rim_delta", "fill_extent"]
MIN_AREA_RATIO = 0.004
SEVERITY_LEVELS = ("none", "low", "medium", "high", "critical")


@dataclass
class Detection:
    label: str                      # "pothole" | "no_pothole"
    confidence: float               # model probability of the predicted label (uncalibrated)
    severity: str                   # none|low|medium|high|critical (image-based estimate)
    severity_score: float           # 0..1
    bbox: tuple[int, int, int, int] | None   # x, y, w, h in the 320-px working frame
    model_version: str
    features: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        d = dict(self.__dict__)
        d["bbox"] = list(self.bbox) if self.bbox else None
        return d


class Detector(Protocol):
    model_version: str

    def predict(self, img_bgr: np.ndarray) -> Detection: ...


def level_for_score(score: float) -> str:
    if score < 0.2:
        return "low"
    if score < 0.45:
        return "medium"
    if score < 0.7:
        return "high"
    return "critical"


def severity_from(area_ratio: float, depth: float) -> tuple[float, str]:
    """Image-based severity ESTIMATE (apparent area + contrast). Not a physical depth measurement."""
    score = 0.6 * min(1.0, area_ratio / 0.25) + 0.4 * min(1.0, depth / 60.0)
    return float(score), level_for_score(score)


def bbox_fraction(bbox, img_shape):
    """Convert a working-frame bbox (320 px wide) to fractions of the image."""
    if not bbox:
        return None
    h0, w0 = img_shape[:2]
    hw = max(1, int(round(h0 * 320.0 / w0)))
    x, y, w, h = bbox
    return (x / 320.0, y / hw, w / 320.0, h / hw)


def extract_features(img_bgr: np.ndarray):
    """Return (vector, info). Vector is zeros when no dark defect is found."""
    h0, w0 = img_bgr.shape[:2]
    s = 320.0 / w0
    img = cv2.resize(img_bgr, (320, max(1, int(round(h0 * s)))), interpolation=cv2.INTER_AREA)
    h, w = img.shape[:2]
    g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    gs = cv2.GaussianBlur(g, (5, 5), 0)
    # Global background level: a local median would swallow large defects.
    bg = np.full_like(gs, int(np.median(gs)))
    diff = bg.astype(np.float32) - gs.astype(np.float32)
    mask = (diff > 22).astype(np.uint8)
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    n, labels, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    zero = np.zeros(len(FEATURE_NAMES), np.float32)
    if n <= 1:
        return zero, {"area_ratio": 0.0, "depth": 0.0, "bbox": None}
    k = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
    area = float(stats[k, cv2.CC_STAT_AREA])
    area_ratio = area / float(h * w)
    x, y, bw, bh = (int(stats[k, c]) for c in (cv2.CC_STAT_LEFT, cv2.CC_STAT_TOP,
                                                 cv2.CC_STAT_WIDTH, cv2.CC_STAT_HEIGHT))
    if area_ratio < MIN_AREA_RATIO:
        return zero, {"area_ratio": area_ratio, "depth": 0.0, "bbox": (x, y, bw, bh)}
    comp = (labels == k).astype(np.uint8)
    cnts, _ = cv2.findContours(comp, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    cnt = max(cnts, key=cv2.contourArea)
    carea = max(cv2.contourArea(cnt), 1.0)
    hull_area = max(cv2.contourArea(cv2.convexHull(cnt)), 1.0)
    per = max(cv2.arcLength(cnt, True), 1.0)
    solidity = min(1.0, carea / hull_area)
    circularity = min(1.0, 4 * math.pi * carea / (per * per))
    depth = float(diff[comp > 0].mean())
    gx = cv2.Sobel(gs, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gs, cv2.CV_32F, 0, 1, ksize=3)
    grad = np.sqrt(gx * gx + gy * gy)
    edge = np.zeros_like(comp)
    cv2.drawContours(edge, [cnt], -1, 1, 2)
    edge_sharp = float(grad[edge > 0].mean()) / (depth + 1.0)
    inner_tex = float(gs[comp > 0].std())
    ring = cv2.dilate(comp, np.ones((9, 9), np.uint8)) - comp
    rim_delta = float(gs[ring > 0].mean() - bg[ring > 0].mean()) if ring.any() else 0.0
    fill_extent = area / float(max(bw * bh, 1))
    vec = np.array([min(area_ratio, 0.6), solidity, circularity, min(edge_sharp, 3.0),
                    depth / 50.0, inner_tex / 20.0, rim_delta / 10.0, fill_extent], np.float32)
    return vec, {"area_ratio": area_ratio, "depth": depth, "bbox": (x, y, bw, bh)}


class PotholeClassifier:
    def __init__(self, weights: dict):
        self.w = weights
        self.model_version = weights["model_version"]
        self.mean = np.array(weights["mean"], np.float32)
        self.std = np.array(weights["std"], np.float32)
        self.coef = np.array(weights["coef"], np.float32)
        self.bias = float(weights["intercept"])
        self.threshold = float(weights.get("threshold", 0.5))

    @classmethod
    def load(cls, path: str | Path | None = None) -> "PotholeClassifier":
        p = Path(path) if path else WEIGHTS_PATH
        return cls(json.loads(p.read_text()))

    def predict_proba(self, vec: np.ndarray) -> float:
        z = float(((vec - self.mean) / self.std) @ self.coef + self.bias)
        return 1.0 / (1.0 + math.exp(-max(-40.0, min(40.0, z))))

    def predict(self, img_bgr: np.ndarray) -> Detection:
        vec, info = extract_features(img_bgr)
        feats = {n: round(float(v), 4) for n, v in zip(FEATURE_NAMES, vec)}
        if not vec.any():
            return Detection("no_pothole", 0.9, "none", 0.0, info.get("bbox"),
                             self.model_version, {"rule": "no_significant_dark_region", **feats})
        p = self.predict_proba(vec)
        if p >= self.threshold:
            score, lvl = severity_from(info["area_ratio"], info["depth"])
            return Detection("pothole", p, lvl, score, info["bbox"], self.model_version, feats)
        return Detection("no_pothole", 1.0 - p, "none", 0.0, info["bbox"], self.model_version, feats)
