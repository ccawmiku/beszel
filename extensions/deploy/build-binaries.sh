#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
output="${1:-build/personal}"
target_os="${2:-$(go env GOOS)}"
target_arch="${3:-$(go env GOARCH)}"
revision="$(git rev-parse HEAD)"
version="$(jq -er '.beszel.version' docs/personal/upstreams.json)"
mkdir -p "$output"
extension=""
if [[ "$target_os" == windows ]]; then
  extension=".exe"
  dotnet build -c Release ./agent/lhm/beszel_lhm.csproj
  env -u GOOS -u GOARCH go generate -run fetchsmartctl ./agent
fi
if [[ ! -f internal/site/dist/index.html ]]; then
  printf '%s\n' 'Build the frontend with npm run build --prefix internal/site first.' >&2
  exit 1
fi
export GOOS="$target_os" GOARCH="$target_arch" CGO_ENABLED=0
go build -trimpath -ldflags "-w -s" -o "$output/beszel$extension" ./internal/cmd/hub
go build -trimpath -ldflags "-w -s" -o "$output/beszel-agent$extension" ./internal/cmd/agent
cp LICENSE "$output/LICENSE"
cp agent/test-data/amdgpu.ids "$output/amdgpu.ids"
mkdir -p "$output/licenses"
cp -R supplemental/licenses/. "$output/licenses"
jq -n --arg version "$version-personal-${revision:0:12}" --arg revision "$revision" --arg os "$target_os" \
  --arg architecture "$target_arch" --arg arm "${GOARM:-}" \
  '{version:$version, commit:$revision, os:$os, architecture:$architecture, goarm:$arm}' > "$output/BUILD.json"
(cd "$output" && sha256sum "beszel$extension" "beszel-agent$extension" LICENSE BUILD.json amdgpu.ids > SHA256SUMS)
