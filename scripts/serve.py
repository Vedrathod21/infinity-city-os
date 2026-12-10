"""Run a local pilot node.  python scripts/serve.py [--data ./data] [--port 8080] [--dev]

--dev enables POST /api/v1/auth/dev-token (anyone can mint any role): LOCAL TESTING ONLY.
Set ICOS_SECRET to a long random value in any real deployment.
"""
import argparse
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from icos.api import create_app  # noqa: E402
from icos.service import CityNode  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("--data", default="./data")
ap.add_argument("--port", type=int, default=8080)
ap.add_argument("--host", default="127.0.0.1")
ap.add_argument("--dev", action="store_true")
a = ap.parse_args()
if a.dev:
    os.environ.setdefault("ICOS_SECRET", "dev-only-secret-change-me")
app = create_app(CityNode(a.data), dev=a.dev)
app.run(host=a.host, port=a.port)
