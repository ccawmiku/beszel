import type { MessageDescriptor } from "@lingui/core"
import { msg } from "@lingui/core/macro"
import { useLingui } from "@lingui/react"
import { Trans } from "@lingui/react/macro"
import type { ReactNode } from "react"
import type { Observation } from "./data"
import type { Module } from "./modules"

type Field = readonly [key: string, label: MessageDescriptor, unit?: string]

const tlsConfig: Field[] = [
	["primary", msg`Primary target`],
	["backups", msg`Backup targets`],
	["ip", msg`Address`],
	["enabled", msg`Enabled`],
]
const tlsThresholds: Field[] = [
	["warnMs", msg`Warning threshold`, "ms"],
	["criticalMs", msg`Critical threshold`, "ms"],
	["failures", msg`Consecutive failures`],
	["staleMinutes", msg`Heartbeat timeout`, "min"],
	["cooldownMinutes", msg`Notification interval`, "min"],
]
const tlsTimings: Field[] = [
	["addresses", msg`DNS addresses`],
	["dnsMs", msg`DNS lookup`, "ms"],
	["tcpMs", msg`TCP connection`, "ms"],
	["tlsMs", msg`TLS handshake`, "ms"],
	["httpMs", msg`HTTP response`, "ms"],
]
const tlsProtocol: Field[] = [
	["tlsVersion", msg`TLS version`],
	["alpn", msg`ALPN`],
	["group", msg`Key exchange group`],
	["certValid", msg`Certificate valid`],
	["certDays", msg`Certificate days remaining`],
	["ocspStapled", msg`OCSP stapled`],
	["tlsRecordBytes", msg`TLS record size`, "B"],
	["httpStatus", msg`HTTP status`],
	["status", msg`HTTP status`],
	["locationHost", msg`Redirect host`],
	["locationScheme", msg`Redirect scheme`],
	["cdn", msg`CDN fingerprint`],
	["error", msg`Error`],
]

export const checkKindLabels = {
	heartbeat: msg`Probe heartbeat`,
	agent: msg`Agent checks`,
	external: msg`Public checks`,
	incident: msg`Incidents`,
} as const

const updateFields: Field[] = [
	["currentVersion", msg`Current version`],
	["latestVersion", msg`Latest version`],
	["updateType", msg`Update type`],
	["securityRisk", msg`Security risk`],
	["muted", msg`Muted`],
	["alertStatus", msg`Alert status`],
	["manager", msg`Package manager`],
	["coverage", msg`Package coverage`],
	["normalUpdateCount", msg`Updates`],
	["securityUpdatesReported", msg`Security updates`],
	["packageCount", msg`Package count`],
	["packageNames", msg`Packages`],
	["health", msg`Health`],
	["image_reference", msg`Image`],
	["digest", msg`Image digest`],
	["repo_digests", msg`Repository digests`],
	["image_id", msg`Image ID`],
	["tag", msg`Tag`],
	["restart_count", msg`Restarts`],
	["status", msg`Container status`],
	["source", msg`Source`],
	["upstream_repo", msg`Upstream repository`],
	["latest_published_at", msg`Release date`],
	["newer_image_reported", msg`Newer image reported`],
	["breaking_hint", msg`Breaking changes`],
	["release_notes_excerpt", msg`Release notes`],
	["rebootLikely", msg`Restart recommended`],
	["sampleInstalled", msg`Example installed version`],
	["sampleAvailable", msg`Example available version`],
	["alertsComplete", msg`Alerts complete`],
]
const uptimeFields: Field[] = [
	["latencyMs", msg`Latency (ms)`],
	["uptime90dPercent", msg`Uptime (90 days, %)`],
	["location", msg`Location`],
	["lastCheckedAt", msg`Last checked`],
	["revision", msg`Revision`],
	["synchronization", msg`Last synchronization`],
	["incidentStartedAt", msg`Incident started`],
	["incidentEndedAt", msg`Incident ended`],
	["startedAt", msg`Started`],
	["endedAt", msg`Ended`],
	["changes", msg`Incident history`],
	["changeCount", msg`Number of changes`],
]

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function values(value: unknown): string[] {
	if (typeof value === "number" || typeof value === "string") return value === "" ? [] : [String(value)]
	if (Array.isArray(value))
		return value.flatMap((item) => (typeof item === "string" || typeof item === "number" ? [String(item)] : []))
	return []
}

function Fields({ title, source, fields }: { title: ReactNode; source: Record<string, unknown>; fields: Field[] }) {
	const { _ } = useLingui()
	const items = fields.flatMap<{ key: string; label: MessageDescriptor; value: ReactNode }>(([key, label, unit]) => {
		const value = source[key]
		if (typeof value === "boolean") return [{ key, label, value: value ? <Trans>Yes</Trans> : <Trans>No</Trans> }]
		const parts = values(value)
		return parts.length ? [{ key, label, value: parts.join(", ") + (unit ? ` ${unit}` : "") }] : []
	})
	if (!items.length) return null
	return (
		<section className="min-w-0 rounded-md border">
			<h3 className="border-b bg-table-header px-3 py-2 text-sm font-medium">{title}</h3>
			<dl className="divide-y divide-border/60 px-3 text-sm">
				{items.map(({ key, label, value }) => (
					<div key={key} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-3 py-2">
						<dt className="text-muted-foreground">{_(label)}</dt>
						<dd className="min-w-0 wrap-anywhere whitespace-pre-line">{value}</dd>
					</div>
				))}
			</dl>
		</section>
	)
}

function date(value: unknown) {
	return typeof value === "number" && Number.isFinite(value) ? new Date(value).toLocaleString() : undefined
}

export function Diagnostics({ module, row }: { module: Module; row: Observation }) {
	const { details } = row
	if (module === "tls") {
		const local = record(details.localService)
		const event = record(details.event)
		const health = record(details.health)
		return (
			<div className="grid min-w-0 gap-3">
				<Fields
					title={<Trans>Probe</Trans>}
					source={{
						...record(details.config),
						target: details.target,
						seenAt: date(details.lastSeen),
						reasons: health.reasons,
					}}
					fields={[["target", msg`Target`], ["seenAt", msg`Last seen`], ["reasons", msg`Health reasons`], ...tlsConfig]}
				/>
				<Fields title={<Trans>Network timings</Trans>} source={record(details.metrics)} fields={tlsTimings} />
				<Fields title={<Trans>TLS and HTTP</Trans>} source={record(details.metrics)} fields={tlsProtocol} />
				<Fields
					title={<Trans>Local services</Trans>}
					source={local}
					fields={[
						["xray", msg`Xray service`],
						["xrayVersion", msg`Xray version`],
						["listen443", msg`Port 443 listening`],
					]}
				/>
				<Fields
					title={<Trans>Thresholds</Trans>}
					source={{ ...record(details.config), tlsRecordLimit: details.tlsRecordLimit }}
					fields={[...tlsThresholds, ["tlsRecordLimit", msg`TLS record size limit`, "B"]]}
				/>
				<Fields
					title={<Trans>Event</Trans>}
					source={{ ...event, retryAt: date(event.retryAt) }}
					fields={[
						["title", msg`Name`],
						["body", msg`Description`],
						["delivery", msg`Delivery`],
						["channel", msg`Type`],
						["attempts", msg`Attempts`],
						["retryAt", msg`Retry time`],
					]}
				/>
			</div>
		)
	}
	if (module === "updates") {
		const labels = record(details.labels)
		const securityAlerts = Array.isArray(details.securityAlerts) ? details.securityAlerts.map(record) : []
		const pullRequests = Array.isArray(details.pullRequests) ? details.pullRequests.map(record) : []
		return (
			<div className="grid min-w-0 gap-3">
				<Fields
					title={<Trans>Details</Trans>}
					source={{
						...details,
						revision: labels["org.opencontainers.image.revision"],
						imageVersion: labels["org.opencontainers.image.version"],
						imageSource: labels["org.opencontainers.image.source"],
					}}
					fields={[
						...updateFields,
						["revision", msg`Git revision`],
						["imageVersion", msg`Image version`],
						["imageSource", msg`Image source`],
					]}
				/>
				{securityAlerts.map((alert, index) => (
					<Fields
						key={index}
						title={<Trans>Security alert</Trans>}
						source={alert}
						fields={[
							["package_name", msg`Package`],
							["severity", msg`Severity`],
							["vulnerable_version_range", msg`Affected versions`],
							["patched_version", msg`Patched version`],
							["summary", msg`Description`],
							["html_url", msg`URL`],
						]}
					/>
				))}
				{pullRequests.map((pr, index) => (
					<Fields
						key={index}
						title={<Trans>Dependabot pull request</Trans>}
						source={pr}
						fields={[
							["title", msg`Name`],
							["number", msg`Number`],
							["html_url", msg`URL`],
						]}
					/>
				))}
			</div>
		)
	}
	const fields =
		module === "uptime"
			? uptimeFields
			: ([
					["lastFlushAt", msg`Last flush`],
					["bucketSeconds", msg`Bucket duration`, "s"],
					["collectorSchema", msg`Schema version`],
					["subdomains", msg`Subdomains`],
					["socketDrops", msg`Socket drops`],
					["flowLimitDrops", msg`Flow limit drops`],
					["sourceLimitDrops", msg`Source limit drops`],
					["pendingBudgetDrops", msg`Pending buffer drops`],
				] satisfies Field[])
	const source = Array.isArray(details.changes)
		? { ...details, changes: details.changes.map((item) => record(item).at) }
		: details
	return <Fields title={<Trans>Details</Trans>} source={source} fields={fields} />
}
