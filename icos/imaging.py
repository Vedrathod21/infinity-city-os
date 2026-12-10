"""Image decoding, quality gating, perceptual hashing, scene similarity."""
from __future__ import annotations

import hashlib

import cv2
import numpy as np

from .errors import ValidationError

MAX_BYTES = 12 * 1024 * 1024
MAX_SIDE = 8000
MIN_SIDE = 160


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def decode_image(data: bytes) -> np.ndarray:
    if not data or len(data) > MAX_BYTES:
        raise ValidationError("image_size_invalid", "image_size_invalid")
    arr = np.frombuffer(data, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        raise ValidationError("image_undecodable", "image_undecodable")
    h, w = img.shape[:2]
    if max(h, w) > MAX_SIDE:
        raise ValidationError("image_too_large", "image_too_large")
    return img


def normalize_for_storage(img: np.ndarray, max_side: int = 1280) -> bytes:
    """Resize + re-encode as JPEG. Re-encoding drops EXIF (privacy-by-design)."""
    h, w = img.shape[:2]
    s = max_side / max(h, w)
    if s < 1:
        img = cv2.resize(img, (int(w * s), int(h * s)), interpolation=cv2.INTER_AREA)
    ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 85])
    if not ok:
        raise ValidationError("image_encode_failed")
    return buf.tobytes()


def _working(img: np.ndarray, width: int = 320) -> np.ndarray:
    h, w = img.shape[:2]
    s = width / w
    return cv2.resize(img, (width, max(1, int(round(h * s)))), interpolation=cv2.INTER_AREA)


def quality_report(img: np.ndarray) -> dict:
    """Gate images that cannot support a reliable decision."""
    h, w = img.shape[:2]
    g = cv2.cvtColor(_working(img), cv2.COLOR_BGR2GRAY)
    blur = float(cv2.Laplacian(g, cv2.CV_64F).var())
    bright = float(g.mean())
    contrast = float(g.std())
    reasons = []
    if min(h, w) < MIN_SIDE:
        reasons.append("resolution_too_low")
    if blur < 25.0:
        reasons.append("image_too_blurry")
    if bright < 30.0:
        reasons.append("image_too_dark")
    if bright > 230.0:
        reasons.append("image_overexposed")
    if contrast < 4.0:
        reasons.append("image_has_no_detail")
    return {
        "ok": not reasons,
        "reasons": reasons,
        "width": w,
        "height": h,
        "sharpness": round(blur, 2),
        "brightness": round(bright, 2),
        "contrast": round(contrast, 2),
    }


def dhash(img: np.ndarray, size: int = 8) -> int:
    """64-bit difference hash. Robust to brightness shifts and JPEG recompression."""
    g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    g = cv2.GaussianBlur(g, (5, 5), 0)
    small = cv2.resize(g, (size + 1, size), interpolation=cv2.INTER_AREA)
    bits = (small[:, 1:] > small[:, :-1]).flatten()
    v = 0
    for b in bits:
        v = (v << 1) | int(b)
    return v


def hamming(a: int, b: int) -> int:
    return bin(a ^ b).count("1")


def hash_similarity(a: int, b: int) -> float:
    return 1.0 - hamming(a, b) / 64.0


def scene_similarity(a: np.ndarray, b: np.ndarray, size: int = 48,
                     exclude: list[tuple[float, float, float, float]] | None = None,
                     min_valid: float = 0.25) -> float | None:
    """Normalised cross-correlation of low-resolution grayscale, range [-1, 1].

    Used to check that a 'repaired' photo shows the same place as the 'before'
    photo. `exclude` lists defect boxes as fractions (x, y, w, h) of the frame;
    those regions (padded 15 %) are ignored because a repair legitimately changes
    them. Returns None when too little background remains to compare.
    Sensitive to large viewpoint change - see docs for limitations."""
    mask = np.ones((size, size), bool)
    for (x, y, w, h) in exclude or []:
        x0, x1 = int(max(0.0, x - 0.15 * w) * size), int(np.ceil(min(1.0, x + 1.15 * w) * size))
        y0, y1 = int(max(0.0, y - 0.15 * h) * size), int(np.ceil(min(1.0, y + 1.15 * h) * size))
        mask[y0:y1, x0:x1] = False
    if mask.mean() < min_valid:
        return None

    def prep(x):
        g = cv2.cvtColor(x, cv2.COLOR_BGR2GRAY)
        g = cv2.resize(g, (size, size), interpolation=cv2.INTER_AREA).astype(np.float32)
        return cv2.GaussianBlur(g, (3, 3), 0)

    pa, pb = prep(a)[mask], prep(b)[mask]
    pa, pb = pa - pa.mean(), pb - pb.mean()
    den = float(np.linalg.norm(pa) * np.linalg.norm(pb))
    if den < 1e-6:
        return 0.0
    return float((pa * pb).sum() / den)
