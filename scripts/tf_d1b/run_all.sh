#!/usr/bin/env bash
# TF-D1B whole pipeline (heavy inputs stay in $D1B_BASE; repo carries scripts/tables/report).
set -euo pipefail
export D1B_BASE="${D1B_BASE:-/home/yh/ybt/tribe-evo}"
cd "$(dirname "$0")/../.."
python3 scripts/tf_d1b/01_fetch_rest.py
python3 scripts/tf_d1b/02_build_base.py
python3 scripts/tf_d1b/03_vote.py
python3 scripts/tf_d1b/04_selfcheck.py
python3 scripts/tf_d1b/05_make_report.py
