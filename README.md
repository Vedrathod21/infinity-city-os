# INFINITY CITY OS — Ahmedabad Pothole Intelligence Prototype
*Cloud Dynasty — Beyond Boundaries. Beyond Time.*

Open-source civic infrastructure intelligence: citizen photo + GPS -> AI check -> duplicate grouping -> priority -> repair tracking -> independent verification, per-city nodes that share signed open data.

## Quick start (Python 3.10+)
```bash
pip install -r requirements.txt
python -m pytest tests -q              # 88 tests
python -m demo.run_demo                # simulated pilot -> demo/output/ (open dashboard.html)
python scripts/serve.py --dev          # local node: / dashboard, /report mobile page, /api/v1/*
./scripts/verify_all.sh                # retrain + test + demo, writes VERIFICATION.txt
```
## What is real vs simulated
Code, tests and the workflow are real and executed. **Images, citizens, crews and the road network in the demo are synthetic**, and the AI baseline is trained on synthetic data. See `docs/LIMITATIONS.md` before drawing conclusions.

Layout: `icos/` library + API + web UI · `tests/` · `demo/` · `docs/` · `scripts/` · `VERIFICATION.txt` (captured real run).
License: MIT (provisional; licence choice should be confirmed, e.g. Apache-2.0/AGPL-3.0, before publishing).
