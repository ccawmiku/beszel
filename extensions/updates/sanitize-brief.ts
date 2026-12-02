import type { SanitizedBrief } from "./types"

const numericVersion = /^(?:v)?[0-9]{1,8}(?:\.[0-9]{1,8}){1,2}(?:-(?:alpha|beta|rc)\.?[0-9]{0,4})?$/i
const publicIdentifier = /^(?:[@a-z0-9_.-]+\/)?[a-z0-9_+.-]+$/i
const refreshMax = 720
let isolateKey: Uint8Array<ArrayBuffer> | undefined
const count = (value: number) => Number.isSafeInteger(value) && value >= 0 ? value : 0
const version = (value: string | null) => typeof value === "string" && numericVersion.test(value) ? value : null
const date = (value: string | null) => typeof value === "string" && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString()
  : null
const list = <T>(value: T[]) => Array.isArray(value) ? value : []
const category = (value: unknown, allowed: readonly string[], fallback: string) =>
  typeof value === "string" && allowed.includes(value) ? value : fallback

function allowedIdentifiers(raw?: string) {
  try {
    const list: unknown = JSON.parse(raw || "[]")
    if (Array.isArray(list)) {
      return new Set(list.filter((item): item is string =>
        typeof item === "string" && item.length <= 120 && publicIdentifier.test(item)
          && !/^\d+\.\d+\.\d+\.\d+$/.test(item),
      ))
    }
  } catch {
    // A malformed runtime allowlist publishes the same private defaults as an absent one.
  }
  return new Set<string>()
}

export async function sanitizeBrief(raw: SanitizedBrief, pseudonymKey?: string, identifiers?: string): Promise<SanitizedBrief> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey("raw", pseudonymKey ? encoder.encode(pseudonymKey) : (isolateKey ??= crypto.getRandomValues(new Uint8Array(32))), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const allow = allowedIdentifiers(identifiers)
  const pending = new Map<string, Promise<string>>()

  function pseudonym(kind: string, value: string) {
    const identity = JSON.stringify([kind, value])
    const existing = pending.get(identity)
    if (existing) return existing
    const alias = crypto.subtle.sign("HMAC", key, encoder.encode(identity)).then((bytes) => {
      const hash = Array.from(new Uint8Array(bytes).slice(0, 10), (byte) => byte.toString(16).padStart(2, "0")).join("")
      return `${kind}-${hash}`
    })
    pending.set(identity, alias)
    return alias
  }

  const publicName = (kind: string, text: string) => allow.has(text) ? text : pseudonym(kind, text)
  const role = (value: string) => category(value, ["public-vps", "home", "router", "nas"], "other")
  const runtime = (value: string) => category(value, ["github_release", "self_hosted", "registry_or_base"], "unknown")
  const gap = (value: string) => category(value, ["up_to_date", "patch", "minor", "major", "prerelease", "digest_changed"], "unknown")
  const manager = (value: string | null) => category(value, ["apt", "dnf", "yum", "pacman", "apk", "zypper", "xbps", "opkg"], "unknown")
  const origin = raw.needs_review
  const window = Number.isFinite(raw.expected_refresh_hours) && raw.expected_refresh_hours > 0 && raw.expected_refresh_hours <= refreshMax
    ? raw.expected_refresh_hours
    : 2

  return {
    brief_version: 1,
    generated_at: date(raw.generated_at) ?? "",
    expected_refresh_hours: window,
    notes: [
      "Host and container names use pseudonyms. Only explicitly approved public software identifiers are published.",
      "Security and breaking-change hints summarize the source release data.",
    ],
    summary: {
      systems_count: count(raw.summary.systems_count),
      containers_count: count(raw.summary.containers_count),
      container_updates_available: count(raw.summary.container_updates_available),
      security_package_updates_count: count(raw.summary.security_package_updates_count),
      normal_package_updates_count: count(raw.summary.normal_package_updates_count),
      recent_change_count: count(raw.summary.recent_change_count),
    },
    recent_changes: await Promise.all(list(raw.recent_changes).map(async (diff) => ({
      at: date(diff.at) ?? "",
      has_changes: diff.has_changes === true,
      changes: await Promise.all(list(diff.changes).map(async (change) => ({
        alias: await pseudonym("node", change.alias),
        kind: ["system", "container", "component"].includes(change.kind) ? change.kind : "system",
        name: change.kind === "system"
          ? await pseudonym("node", change.alias)
          : change.kind === "container"
            ? await pseudonym("container", change.name)
            : await publicName("component", change.name),
        change: ["added", "removed", "upgraded", "downgraded", "digest_changed", "version_changed"].includes(change.change)
          ? change.change : "version_changed",
        from: version(change.from),
        to: version(change.to),
      }))),
    }))),
    needs_review: {
      containers: await Promise.all(list(origin.containers).map(async (item) => ({
        alias: await pseudonym("node", item.alias),
        role: role(item.role),
        container: await pseudonym("container", item.container),
        repository: await publicName("repository", item.repository),
        source_type: runtime(item.source_type),
        upstream_repo: item.upstream_repo && allow.has(item.upstream_repo) ? item.upstream_repo : null,
        current_version: version(item.current_version),
        latest_version: version(item.latest_version),
        latest_published_at: date(item.latest_published_at),
        version_gap: gap(item.version_gap),
        newer_image_reported: item.newer_image_reported === true,
        security_hint: item.security_hint === true,
        breaking_hint: item.breaking_hint === true,
        health: category(item.health, ["healthy", "unhealthy", "starting"], "unknown"),
        release_notes_excerpt: null,
      }))),
      security_packages_summary: await Promise.all(list(origin.security_packages_summary).map(async (item) => ({
        alias: await pseudonym("node", item.alias),
        role: role(item.role),
        count: count(item.count),
        packages: await Promise.all(list(item.packages).map(async (item) => ({
          name: await publicName("package", item.name),
          available: version(item.available) ?? "unknown",
          installed: version(item.installed),
        }))),
      }))),
      normal_package_groups: await Promise.all(list(origin.normal_package_groups).map(async (item) => ({
        alias: await pseudonym("node", item.alias),
        role: role(item.role),
        manager: manager(item.manager),
        groups: await Promise.all(list(item.groups).map(async (group) => ({
          group: await publicName("group", group.group),
          packages: await Promise.all(list(group.packages).map((name) => publicName("package", name))),
          count: count(group.count),
          sample_installed: version(group.sample_installed),
          sample_available: version(group.sample_available),
          reboot_likely: group.reboot_likely === true,
        }))),
      }))),
      repos: await Promise.all(list(origin.repos).map(async (item) => ({
        repo: await publicName("repository", item.repo),
        alerts_complete: item.alerts_complete === true,
        open_security_alerts: await Promise.all(list(item.open_security_alerts).map(async (alert) => ({
          severity: category(alert.severity, ["critical", "high", "medium", "moderate", "low"], "unknown"),
          package_name: await publicName("package", alert.package_name),
          summary: "",
          patched_version: version(alert.patched_version),
        }))),
        open_dependabot_prs: list(item.open_dependabot_prs).map((pr) => ({
          number: count(pr.number),
          title: "Dependency update",
          created_at: date(pr.created_at) ?? "",
        })),
      }))),
    },
    up_to_date_containers: await Promise.all(list(raw.up_to_date_containers).map(async (item) => ({
      alias: await pseudonym("node", item.alias),
      container: await pseudonym("container", item.container),
      repository: await publicName("repository", item.repository),
      current_version: version(item.current_version),
      source_type: runtime(item.source_type),
    }))),
    systems_overview: await Promise.all(list(raw.systems_overview).map(async (item) => ({
      alias: await pseudonym("node", item.alias),
      role: role(item.role),
      os: null,
      architecture: category(item.architecture, ["amd64", "x86_64", "arm64", "aarch64", "arm", "386"], "unknown"),
      kernel: version(item.kernel),
      beszel_agent: version(item.beszel_agent),
      docker_engine: version(item.docker_engine),
      compose_version: version(item.compose_version),
      status: category(item.status, ["up", "down", "pending", "paused"], "unknown"),
      observed_at: date(item.observed_at) ?? "",
      package_status: category(item.package_status, ["reported", "not_reported", "fetch_failed", "system_unavailable", "unsupported"], "unknown"),
      components: await Promise.all(list(item.components).map(async (component) => ({
        name: await publicName("component", component.name),
        version: version(component.version) ?? "unknown",
        source: category(component.source, ["docker", "docker-label", "opkg", "beszel"], "unknown"),
      }))),
    }))),
  }
}
