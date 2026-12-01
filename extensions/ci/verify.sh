#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
export PYTHONDONTWRITEBYTECODE=1

python3 extensions/ci/check-migrations.py
npm ci --prefix internal/site --no-audit
npm run build --prefix internal/site
(cd internal/site && bun test)
env -u NETWORK -u LISTEN go test -tags='testing no_ui' ./...
for module in updates tls traffic deploy; do
  python3 -m unittest discover -s "extensions/$module" -v
done
node --test extensions/updates/test-brief.mjs
python3 -m unittest discover -s extensions/uptime/tools -v
npm ci --prefix extensions/uptime/worker --no-audit
npm run check --prefix extensions/uptime/worker
npm test --prefix extensions/uptime/worker
npm run build --prefix extensions/uptime/worker
