"""Synthetic road-scene generator.

IMPORTANT: these are procedurally generated images, NOT real photographs. They
let the pipeline be exercised and regression-tested without field data. Any
accuracy measured on them says nothing about real-world performance.
"""
from __future__ import annotations

import math

import cv2
import numpy as np

W, H = 320, 240
NEGATIVE_KINDS = ("clean", "shadow", "manhole", "patch", "crack")
KINDS = ("pothole",) + NEGATIVE_KINDS


def _lowfreq(r, h, w, gh=5, gw=7, amp=1.0):
    g = r.standard_normal((gh, gw)).astype(np.float32)
    return cv2.resize(g, (w, h), interpolation=cv2.INTER_CUBIC) * amp


def base_scene(scene_seed: int, w: int = W, h: int = H) -> np.ndarray:
    """Gray-level asphalt. Same seed -> same place (used for before/after)."""
    r = np.random.default_rng(scene_seed)
    img = r.uniform(100, 135) + _lowfreq(r, h, w, amp=9.0)
    img += cv2.GaussianBlur(r.standard_normal((h, w)).astype(np.float32), (0, 0), 1.0) * 10
    if r.random() < 0.5:
        x0 = int(r.uniform(0.12, 0.85) * w)
        stripe = np.zeros((h, w), np.float32)
        stripe[:, x0:x0 + 4] = 55
        img += cv2.GaussianBlur(stripe, (0, 0), 0.8)
    return img


def _blob(r, h, w, cx, cy, rad, irregular, aspect):
    th = np.linspace(0, 2 * math.pi, 96, endpoint=False)
    rr = np.ones_like(th)
    for k in range(2, 7):
        rr += irregular * r.uniform(0.3, 1.0) / (k - 1) * np.cos(k * th + r.uniform(0, 2 * math.pi))
    pts = np.stack([cx + rad * rr * np.cos(th) * aspect, cy + rad * rr * np.sin(th)], 1).astype(np.int32)
    m = np.zeros((h, w), np.uint8)
    cv2.fillPoly(m, [pts], 255)
    return m.astype(np.float32) / 255.0


def _to_bgr(gray: np.ndarray) -> np.ndarray:
    bgr = np.stack([gray - 6, gray, gray + 5], axis=-1)
    return np.clip(bgr, 0, 255).astype(np.uint8)


def render(kind: str, scene_seed: int, shot_seed: int = 0, severity: float = 0.5,
           irregular: float = 0.22, brightness: float = 1.0, blur_sigma: float = 0.0,
           place_seed: int | None = None) -> np.ndarray:
    """Render one synthetic photo. `shot_seed` controls per-photo noise/placement jitter,
    `scene_seed` the place, so two photos of the same defect share scene_seed."""
    r = np.random.default_rng((scene_seed, 1))          # defect geometry belongs to the place
    rs = np.random.default_rng((shot_seed, 2))          # per-photo randomness
    img = base_scene(scene_seed)
    h, w = img.shape
    cx = w * (0.5 + r.uniform(-0.12, 0.12)) + rs.uniform(-6, 6)
    cy = h * (0.5 + r.uniform(-0.12, 0.12)) + rs.uniform(-6, 6)

    if kind == "pothole":
        area = 0.02 + 0.30 * severity
        rad = math.sqrt(area * h * w / math.pi)
        m = _blob(r, h, w, cx, cy, rad, irregular, r.uniform(0.8, 1.3))
        ms = cv2.GaussianBlur(m, (0, 0), 1.2)
        depth = 40 + 35 * severity
        gravel = cv2.GaussianBlur(rs.standard_normal((h, w)).astype(np.float32), (0, 0), 1.5) * 16
        gravel += (rs.random((h, w)) > 0.985) * 40
        rim = np.clip(cv2.GaussianBlur(m, (0, 0), 6) - ms, 0, 1)
        img = img - depth * ms + gravel * ms + 14 * rim
    elif kind == "shadow":
        m = np.zeros((h, w), np.float32)
        cv2.ellipse(m, (int(cx), int(cy)), (int(w * r.uniform(0.2, 0.45)), int(h * r.uniform(0.2, 0.45))),
                    float(r.uniform(0, 180)), 0, 360, 1.0, -1)
        ms = cv2.GaussianBlur(m, (0, 0), float(r.uniform(15, 28)))
        img = img - (28 + 20 * r.random()) * ms
    elif kind == "manhole":
        rad = w * r.uniform(0.09, 0.14)
        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        d = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
        ms = cv2.GaussianBlur((d <= rad).astype(np.float32), (0, 0), 1.0)
        img = img - 38 * ms + 8 * np.cos(d / 2.5) * ms
    elif kind == "patch":
        pw, ph = w * r.uniform(0.2, 0.4), h * r.uniform(0.15, 0.3)
        m = np.zeros((h, w), np.uint8)
        box = cv2.boxPoints(((cx, cy), (pw, ph), float(r.uniform(-12, 12)))).astype(np.int32)
        cv2.fillPoly(m, [box], 255)
        ms = cv2.GaussianBlur(m.astype(np.float32) / 255, (0, 0), 0.8)
        smooth = cv2.GaussianBlur(rs.standard_normal((h, w)).astype(np.float32), (0, 0), 2.0) * 4
        img = img - 30 * ms + smooth * ms
    elif kind == "crack":
        m = np.zeros((h, w), np.float32)
        pts = [(int(cx - w * 0.4), int(cy + r.uniform(-20, 20)))]
        for i in range(1, 9):
            pts.append((pts[0][0] + i * int(w * 0.1), int(cy + r.uniform(-25, 25))))
        cv2.polylines(m, [np.array(pts, np.int32)], False, 1.0, 2)
        img = img - 40 * cv2.GaussianBlur(m, (0, 0), 0.7)
    elif kind != "clean":
        raise ValueError(f"unknown kind {kind}")

    img = img + rs.standard_normal((h, w)).astype(np.float32) * 3.0   # sensor noise
    img = img * brightness
    if blur_sigma > 0:
        img = cv2.GaussianBlur(img, (0, 0), blur_sigma)
    out = _to_bgr(img)
    return out


def to_jpeg(img: np.ndarray, quality: int = 88) -> bytes:
    ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, quality])
    assert ok
    return buf.tobytes()


def random_shot_params(rng: np.random.Generator) -> dict:
    return {
        "brightness": float(rng.uniform(0.8, 1.15)),
        "blur_sigma": float(rng.choice([0.0, 0.0, 0.6, 1.2])),
    }
