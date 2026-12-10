import io
import math
import random

import cv2
import numpy as np
import pytest
from PIL import Image

from icos import geo, imaging, synth
from icos.errors import ValidationError


# ---------------- geo ----------------
def test_haversine_known_values():
    assert geo.haversine_m(0.5, 10, 0.5, 10) == 0
    one_deg_lat = geo.haversine_m(23.0, 72.5, 24.0, 72.5)
    assert one_deg_lat == pytest.approx(111_195, rel=0.002)
    assert geo.haversine_m(23, 72, 23.01, 72.02) == pytest.approx(geo.haversine_m(23.01, 72.02, 23, 72))


def test_local_projection_roundtrip():
    x, y = geo.to_local_xy(23.04, 72.57, 23.03, 72.56)
    la, lo = geo.from_local_xy(x, y, 23.03, 72.56)
    assert la == pytest.approx(23.04, abs=1e-9) and lo == pytest.approx(72.57, abs=1e-9)


@pytest.mark.parametrize("lat,lon,ok", [(23, 72, True), (91, 0, False), (0, 181, False),
                                        (0, 0, False), (float("nan"), 1, False), ("a", 1, False)])
def test_valid_coord(lat, lon, ok):
    assert geo.valid_coord(lat, lon) is ok


def test_bbox_contains_and_size():
    b = geo.BBox(23.0340, 72.5550, 23.0440, 72.5650)
    assert b.contains(23.04, 72.56) and not b.contains(23.05, 72.56)
    w, h = b.size_m()
    assert 900 < w < 1100 and 1050 < h < 1150


def test_grid_index_matches_bruteforce():
    rnd = random.Random(1)
    pts = {i: (23.03 + rnd.random() * 0.01, 72.55 + rnd.random() * 0.01) for i in range(300)}
    idx = geo.GridIndex(cell_m=40)
    for k, (la, lo) in pts.items():
        idx.insert(k, la, lo)
    for _ in range(25):
        qla, qlo, r = 23.03 + rnd.random() * 0.01, 72.55 + rnd.random() * 0.01, rnd.choice([20, 60, 150])
        got = {k for k, _ in idx.query(qla, qlo, r)}
        want = {k for k, (la, lo) in pts.items() if geo.haversine_m(qla, qlo, la, lo) <= r}
        assert got == want
    idx.remove(0)
    assert len(idx) == 299


def test_point_segment_distance():
    a, b = (23.0, 72.5), (23.0, 72.51)
    d = geo.point_segment_distance_m(23.0009, 72.505, a, b)
    assert d == pytest.approx(geo.haversine_m(23.0009, 72.505, 23.0, 72.505), rel=0.01)
    # beyond the end of the segment -> distance to endpoint
    assert geo.point_segment_distance_m(23.0, 72.52, a, b) == pytest.approx(
        geo.haversine_m(23.0, 72.52, 23.0, 72.51), rel=0.01)


def test_hotspots_finds_dense_group_only():
    dense = [(f"d{i}", 23.0360 + i * 0.00005, 72.5600, 1.0) for i in range(5)]
    sparse = [("s1", 23.0420, 72.5560, 1.0), ("s2", 23.0345, 72.5640, 1.0)]
    hs = geo.hotspots(dense + sparse, eps_m=25, min_pts=3)
    assert len(hs) == 1 and hs[0]["size"] == 5
    assert set(hs[0]["ids"]) == {p[0] for p in dense}


# ---------------- imaging ----------------
def test_decode_rejects_garbage_and_empty():
    for bad in (b"", b"not an image", b"\xff\xd8\xff garbage"):
        with pytest.raises(ValidationError):
            imaging.decode_image(bad)


def test_quality_gate_flags_blur_dark_and_tiny():
    good = synth.render("pothole", 5, 1)
    assert imaging.quality_report(good)["ok"]
    assert "image_too_blurry" in imaging.quality_report(synth.render("pothole", 5, 1, blur_sigma=7))["reasons"]
    dark = (good * 0.08).astype(np.uint8)
    assert "image_too_dark" in imaging.quality_report(dark)["reasons"]
    tiny = cv2.resize(good, (100, 75))
    assert "resolution_too_low" in imaging.quality_report(tiny)["reasons"]
    white = np.full((240, 320, 3), 250, np.uint8)
    assert "image_overexposed" in imaging.quality_report(white)["reasons"]


def test_dhash_robust_and_discriminative():
    a = synth.render("pothole", 7, 1, severity=0.6)
    same_scene_variants = [synth.render("pothole", 7, s, severity=0.6, brightness=b)
                           for s, b in [(2, 0.9), (3, 1.1), (4, 1.0)]]
    other_scenes = [synth.render("pothole", sc, 1, severity=0.6) for sc in (101, 202, 303, 404)]
    ha = imaging.dhash(a)
    near = [imaging.hamming(ha, imaging.dhash(v)) for v in same_scene_variants]
    far = [imaging.hamming(ha, imaging.dhash(v)) for v in other_scenes]
    assert max(near) < min(far), (near, far)
    # JPEG recompression barely changes the hash
    rec = cv2.imdecode(np.frombuffer(synth.to_jpeg(a, 40), np.uint8), cv2.IMREAD_COLOR)
    assert imaging.hamming(ha, imaging.dhash(rec)) <= 6


def test_scene_similarity_same_vs_different_place():
    before = synth.render("pothole", 11, 1, severity=0.7)
    after = synth.render("patch", 11, 2)
    other = synth.render("clean", 12, 3)
    assert imaging.scene_similarity(before, after) > 0.6
    assert imaging.scene_similarity(before, other) < 0.3
    assert imaging.scene_similarity(before, before) == pytest.approx(1.0, abs=1e-4)


def test_scene_similarity_excluding_defect_is_robust_for_large_potholes():
    from icos.classifier import PotholeClassifier, bbox_fraction
    clf = PotholeClassifier.load()
    before = synth.render("pothole", 21, 1, severity=0.95)
    after = synth.render("patch", 21, 2)
    ex = [bbox_fraction(clf.predict(before).bbox, before.shape), bbox_fraction(clf.predict(after).bbox, after.shape)]
    ex = [e for e in ex if e]
    masked = imaging.scene_similarity(before, after, exclude=ex)
    assert masked is not None and masked > 0.75
    other = imaging.scene_similarity(before, synth.render("patch", 22, 2), exclude=ex)
    assert other is not None and other < 0.35
    assert imaging.scene_similarity(before, after, exclude=[(0, 0, 1, 1)]) is None   # nothing left to compare


def test_storage_normalisation_strips_exif_and_downsizes():
    im = Image.fromarray(cv2.cvtColor(synth.render("clean", 3, 3), cv2.COLOR_BGR2RGB)).resize((3000, 2000))
    exif = Image.Exif()
    exif[0x010F] = "SecretPhoneMaker"
    buf = io.BytesIO()
    im.save(buf, "JPEG", exif=exif)
    assert b"SecretPhoneMaker" in buf.getvalue()
    out = imaging.normalize_for_storage(imaging.decode_image(buf.getvalue()))
    assert b"SecretPhoneMaker" not in out
    assert max(Image.open(io.BytesIO(out)).size) == 1280
