#!/bin/bash
# Every check this repo has. CI and the Stop hook run the same script.
# Needs python3 (with venv), node 22 and npm. No database or API keys: the
# tests use in-memory fakes, and everything else gets the values in tests/fake.env.
set -euo pipefail
cd "$(dirname "$0")/.."

# Overrides any real credentials in the shell, and in .env files the code loads.
set -a
. tests/fake.env
set +a

echo "== python dependencies"
# 3.12 is what the live bot runs on.
[ -x .venv/bin/python ] || "$(command -v python3.12 || command -v python3)" -m venv .venv
if ! sha256sum -c .venv/requirements.sha256 >/dev/null 2>&1; then
  .venv/bin/pip install -q -r requirements-bot.txt
  sha256sum requirements-bot.txt > .venv/requirements.sha256
fi

echo "== python syntax"
.venv/bin/python -m compileall -q bot backtest utils tests ./*.py

echo "== engine self-test"
.venv/bin/python -m backtest.selftest

echo "== tests"
.venv/bin/python -m unittest discover -s tests -t .

cd web
echo "== web dependencies"
if ! sha256sum -c node_modules/package-lock.sha256 >/dev/null 2>&1; then
  npm ci --no-audit --no-fund
  sha256sum package-lock.json > node_modules/package-lock.sha256
fi

echo "== web lint"
npm run lint

echo "== web types"
npx --no-install tsc --noEmit

echo "== web build"
# Leaves web/.next built against the fake Supabase; rebuild before `npm start`.
npm run build

echo "== all checks passed"
