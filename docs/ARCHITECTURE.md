# Architecture (as built)

Four layers, one node per city.

| Layer | Modules | Purpose |
|---|---|---|
| 1 Observation | `api.py` (multipart intake), `web/report.html` | Citizens/crews submit photo + GPS |
| 2 City intelligence | `imaging.py`, `classifier.py`, `duplicates.py`, `geo.py` | Quality gate, AI detection, duplicate grouping, geo index |
| 3 Decision | `priority.py`, `city_data.py` | Explainable 0-100 priority |
| 4 Action & accountability | `service.py` (state machine), `store.py` (audit chain), `federation.py` | Assign, repair, verify, audit, share |

Status machine: OPEN -> ASSIGNED -> REPAIR_CLAIMED -> VERIFIED_COMPLETE; REPAIR_CLAIMED/ VERIFIED -> REOPENED; REOPENED -> ASSIGNED.
A repair is only CLAIMED if system checks pass (location <= 40 m, quality, defect not detected, same scene);
it is only COMPLETE after an *independent* party (field verifier != crew, or 2 independent citizens).

Federation: each node signs an open-data bundle (Ed25519). Peers verify with the publisher's public key; no central registry is required. Open311 mapping is provided for municipal ingestion.
Run `python scripts/serve.py --dev` for a local node; `python -m demo.run_demo` for the simulation.
