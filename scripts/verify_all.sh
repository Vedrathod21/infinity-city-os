#!/usr/bin/env bash
# Re-runs everything and writes VERIFICATION.txt with the real output.
set -euo pipefail
cd "$(dirname "$0")/.."
{
  echo "INFINITY CITY OS - verification run"; date -u; python3 --version
  echo; echo "== retrain baseline (synthetic) =="; python3 -m icos.train_classifier >/dev/null && echo "ok"
  echo; echo "== pytest =="; python3 -m pytest tests -q -p no:cacheprovider
  echo; echo "== demo simulation =="; python3 -m demo.run_demo
} 2>&1 | tee VERIFICATION.txt
