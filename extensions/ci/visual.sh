#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

temporary="$(mktemp -d)"
cleanup() {
  if [[ -d "$temporary/baseline" ]]; then git worktree remove --force "$temporary/baseline"; fi
  rm -rf "$temporary"
}
trap cleanup EXIT
# An upstream sync may update this SHA. Fetch the actual object from upstream if
# the destination repository's checkout doesn't already contain it.
baseline="$(jq -er '.beszel.commit' docs/personal/upstreams.json)"
if ! git cat-file -e "$baseline^{commit}" 2>/dev/null; then
  git fetch --no-tags https://github.com/henrygd/beszel.git "$baseline"
fi
git worktree add --detach "$temporary/baseline" "$baseline"
npm ci --prefix "$temporary/baseline/internal/site" --no-audit
npm run build --prefix "$temporary/baseline/internal/site"
(cd "$temporary/baseline" && go build -o "$temporary/upstream" ./internal/cmd/hub)
go build -o "$temporary/personal" ./internal/cmd/hub
npm ci --prefix extensions/visual --no-audit
if [[ -z "${CHROMIUM_PATH:-}" ]]; then
  (cd extensions/visual && npx playwright install --with-deps chromium)
fi
PERSONAL_HUB_BIN="$temporary/personal" BASELINE_HUB_BIN="$temporary/upstream" npm test --prefix extensions/visual
