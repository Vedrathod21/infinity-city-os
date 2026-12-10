import itertools
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from icos import synth  # noqa: E402
from icos.service import CityNode  # noqa: E402

T0 = 1_800_000_000.0
_shot = itertools.count(10_000)


class Clock:
    def __init__(self, t=T0):
        self.t = t

    def __call__(self):
        return self.t

    def advance(self, seconds=0, days=0):
        self.t += seconds + days * 86400


def photo(kind="pothole", scene=1, severity=0.6, shot=None, quality=88, **kw):
    """JPEG bytes of a synthetic scene; every call has a unique shot -> unique bytes."""
    shot = next(_shot) if shot is None else shot
    return synth.to_jpeg(synth.render(kind, scene, shot, severity=severity, **kw), quality)


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def node(tmp_path, clock):
    return CityNode(tmp_path / "node", clock=clock, rate_limit=(50, 3600.0))


# a spot inside the pilot area
LAT, LON = 23.0361, 72.5601
