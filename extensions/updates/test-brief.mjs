import assert from "node:assert/strict"
import { test } from "node:test"
import { sanitizeBrief } from "./sanitize-brief.ts"

const stamp = "2025-12-01T00:00:00Z"
const secret = "intranet-host.example"
const privateRepo = "private-team/internal-app"
const path = "/home/private/secrets"
const fakeKey = "test-value-5fab94"
const source = {
  brief_version: 1,
  generated_at: stamp,
  expected_refresh_hours: 2,
  notes: [secret],
  summary: { systems_count: 1, containers_count: 1 },
  recent_changes: [{ at: stamp, has_changes: true, changes: [
    { alias: secret, kind: "container", name: path, change: "upgraded", from: "10.20.30.40", to: "v2.2.3" },
  ] }],
  needs_review: {
    containers: [{
      alias: secret, role: "public-vps", container: path, repository: privateRepo,
      upstream_repo: privateRepo, current_version: fakeKey, latest_version: "v2.2.3",
      source_type: "github_release", version_gap: "major", breaking_hint: true, security_hint: true,
      release_notes_excerpt: `https://${secret}${path} token=${fakeKey}`,
    }],
    security_packages_summary: [{
      alias: secret, role: "public-vps", count: 1,
      packages: [{ name: "openssl", installed: "3.0.0", available: "3.0.1", notes: fakeKey }],
    }],
    normal_package_groups: [],
    repos: [{
      repo: privateRepo,
      open_security_alerts: [{ severity: "critical", package_name: "openssl", summary: fakeKey, patched_version: "2.0.0" }],
      open_dependabot_prs: [{ number: 17, title: fakeKey, created_at: stamp }],
    }],
  },
  up_to_date_containers: [],
  systems_overview: [{
    alias: secret, role: "public-vps", os: fakeKey, architecture: "arm64", kernel: "5.6.7",
    observed_at: stamp, components: [{ name: path, version: fakeKey, source: "beszel" }],
  }],
}

test("edge JSON projection rejects free text and non-public identifiers at every level", async () => {
  const projected = await sanitizeBrief(source, "local-test-key", '["openssl","10.20.30.40"]')
  const wire = JSON.stringify(projected)
  for (const text of [secret, path, privateRepo, fakeKey, "10.20.30.40"]) {
    assert.equal(wire.includes(text), false)
  }
  assert.equal(projected.brief_version, 1)
  assert.equal(projected.recent_changes[0].changes[0].alias, projected.systems_overview[0].alias)
  assert.equal(projected.recent_changes[0].changes[0].name, projected.needs_review.containers[0].container)
  assert.equal(projected.needs_review.containers[0].latest_version, "v2.2.3")
  assert.equal(projected.needs_review.containers[0].breaking_hint, true)
  assert.equal(projected.needs_review.repos[0].open_security_alerts[0].package_name, "openssl")
  assert.notEqual((await sanitizeBrief(source, "different-key")).systems_overview[0].alias, projected.systems_overview[0].alias)
})

test("absent or invalid public identifiers retain privacy by default", async () => {
  for (const allowed of [undefined, "not-json", '{"package":"openssl"}']) {
    const projected = await sanitizeBrief(source, "local-test-key", allowed)
    assert.equal(JSON.stringify(projected).includes("openssl"), false)
  }
})
