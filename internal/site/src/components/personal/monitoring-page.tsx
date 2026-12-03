import { msg } from "@lingui/core/macro"
import { useLingui as useMessages } from "@lingui/react"
import { Trans, useLingui } from "@lingui/react/macro"
import { useStore } from "@nanostores/react"
import {
	ArrowLeftIcon,
	ArrowUpDownIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	RefreshCwIcon,
	ServerIcon,
} from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { FooterRepoLink } from "@/components/footer-repo-link"
import Spinner from "@/components/spinner"
import { Button } from "@/components/ui/button"
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { $allSystemsById } from "@/lib/stores"
import { Link } from "@/components/router"
import { cn, decimalString, formatBytes } from "@/lib/utils"
import { display, type Device, type List, type Observation, personalApi, timeRange, usePersonalRequest } from "./data"
import { devicePath, type DeviceModule, type Module, modules, personalEnabled } from "./modules"
import { TrafficDetails } from "./traffic-details"
import { UptimeConfig } from "./uptime-config"

import { DeviceList } from "./device-list"
import { checkKindLabels, Diagnostics } from "./diagnostics"
import { MonitoringChart } from "./monitoring-chart"
import { Status } from "./status"

const kinds = {
	updates: [
		["package", msg`Packages`],
		["package-group", msg`Package groups`],
		["package-coverage", msg`Package coverage`],
		["heartbeat", msg`Collectors`],
		["container", msg`Containers`],
		["component", msg`Components`],
		["dependabot", msg`Dependabot`],
	],
	tls: [
		["heartbeat", msg`Probes`],
		["agent", msg`Agent checks`],
		["external", msg`Public checks`],
		["incident", msg`Incidents`],
	],
	traffic: [
		["domain", msg`Domains`],
		["subdomain", msg`Subdomains`],
		["source", msg`Sources`],
		["collector", msg`Collectors`],
	],
	uptime: [
		["monitor", msg`Monitors`],
		["incident", msg`Incidents`],
		["configuration", msg`Configuration`],
	],
} as const

const additionalColumns = {
	updates: [
		["currentVersion", msg`Current version`],
		["latestVersion", msg`Latest version`],
		["updateType", msg`Update type`],
		["securityRisk", msg`Security risk`],
		["muted", msg`Muted`],
		["alertStatus", msg`Alert status`],
	],
	tls: [
		["kind", msg`Type`],
		["target", msg`Target`],
	],
	traffic: [],
	uptime: [
		["latencyMs", msg`Latency (ms)`],
		["uptime90dPercent", msg`Uptime (90 days, %)`],
		["location", msg`Location`],
	],
} as const

const hiddenOnMobile = "hidden sm:table-cell"

function checkKind(kind: unknown) {
	return typeof kind === "string" && Object.hasOwn(checkKindLabels, kind)
		? checkKindLabels[kind as keyof typeof checkKindLabels]
		: undefined
}

function ObservationSubtitle({ module, row }: { module: Module; row: Observation }) {
	const { _ } = useMessages()
	const kind = module === "tls" ? checkKind(row.details.kind) : undefined
	const { currentVersion, latestVersion } = row.details
	const versions =
		module === "updates" && (typeof currentVersion === "string" || typeof latestVersion === "string")
			? [currentVersion, latestVersion]
					.filter((version): version is string => typeof version === "string" && version !== "")
					.join(" → ")
			: ""
	const subtitle = kind ? _(kind) : versions
	return subtitle && <div className="mt-1 text-xs text-muted-foreground sm:hidden">{subtitle}</div>
}

export default function MonitoringPage({ module, device }: { module: Module; device?: string }) {
	const { _ } = useMessages()
	if (!personalEnabled(module)) return <h1 className="my-14 text-center text-3xl">404</h1>
	const title = _(modules[module].title)
	return module === "uptime" ? (
		<>
			<Observations module={module} title={title} />
			<FooterRepoLink />
		</>
	) : (
		<DeviceMonitoring module={module} title={title} device={device && decodeDevice(device)} />
	)
}

function decodeDevice(device: string) {
	try {
		return decodeURIComponent(device)
	} catch {
		return device
	}
}

function DeviceMonitoring({ module, title, device }: { module: DeviceModule; title: string; device?: string }) {
	const { t } = useLingui()
	const systems = useStore($allSystemsById)
	const [refresh, setRefresh] = useState(0)
	const result = usePersonalRequest<{ devices: Device[] }>(`${personalApi(module)}/devices`, refresh)
	const devices = (result?.data?.devices ?? []).map((item) => ({
		...item,
		name: (item.systemId && systems[item.systemId]?.name) || item.label || item.key,
	}))
	const name =
		device === "global"
			? t`Global records`
			: (devices.find((entry) => entry.key === device)?.name ??
				(device?.startsWith("system:") ? systems[device.slice(7)]?.name : undefined) ??
				device)
	useEffect(() => {
		document.title = `${name ? `${name} · ` : ""}${title} / Beszel`
	}, [name, title])
	return (
		<>
			{device ? (
				<>
					<Button asChild variant="ghost" size="sm" className="mb-3 gap-2">
						<Link href={devicePath(module)}>
							<ArrowLeftIcon className="size-4 rtl:rotate-180" />
							{title}
						</Link>
					</Button>
					<Observations key={device} module={module} title={name ?? title} device={device} />
				</>
			) : (
				<DeviceList
					module={module}
					title={title}
					devices={devices.filter((item) => item.key !== "global")}
					global={devices.some((item) => item.key === "global")}
					loading={!result}
					error={result?.error}
					onRefresh={() => setRefresh((value) => value + 1)}
				/>
			)}
			<FooterRepoLink />
		</>
	)
}

function Observations({ module, title, device }: { module: Module; title: string; device?: string }) {
	const { _ } = useMessages()
	const { t } = useLingui()
	const systems = useStore($allSystemsById)
	const [search, setSearch] = useState("")
	const [kind, setKind] = useState(module === "traffic" ? "domain" : module === "uptime" ? "monitor" : "all")
	const [rootDomain, setRootDomain] = useState("")
	const [page, setPage] = useState(1)
	const [hours, setHours] = useState(24)
	const [sort, setSort] = useState("time")
	const [refresh, setRefresh] = useState(0)
	const [selected, setSelected] = useState<Observation>()
	const [configuration, setConfiguration] = useState(false)
	const traffic = module === "traffic"
	const aggregateTraffic = traffic && kind !== "collector" && kind !== "all"
	const range = useMemo(() => {
		void refresh
		return timeRange(hours)
	}, [hours, refresh])
	const filters = {
		...(kind !== "all" && { kind }),
		...(device && { device }),
		...(search && { search }),
	}
	const query = new URLSearchParams({
		...filters,
		sort,
		page: String(page),
		...(traffic && kind !== "collector" && { ...range, history: "true" }),
	})
	const result = usePersonalRequest<List>(
		aggregateTraffic ? undefined : `${personalApi(module)}/observations?${query}`,
		refresh
	)
	const columns = additionalColumns[module]
	const items = result?.data?.items
	useEffect(() => {
		if (module === "uptime") document.title = `${title} / Beszel`
	}, [module, title])

	return (
		<>
			<Card className="w-full min-w-0 px-3 py-5 sm:px-6 sm:py-6">
				<CardHeader className="mb-3 gap-3 p-0 sm:mb-4">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="min-w-0 px-2 sm:px-1">
							<CardTitle className="wrap-anywhere">{title}</CardTitle>
							{device && device !== "global" && (
								<CardDescription className="mt-2">
									<Trans>Device details</Trans>
								</CardDescription>
							)}
						</div>
						<div className="flex gap-2">
							{module === "uptime" && (
								<Button variant="outline" onClick={() => setConfiguration(true)}>
									<Trans>Configuration</Trans>
								</Button>
							)}
							<Button
								variant="outline"
								size="icon"
								aria-label={t`Refresh`}
								onClick={() => setRefresh((value) => value + 1)}
							>
								<RefreshCwIcon className="size-4" />
							</Button>
						</div>
					</div>
					<div className="flex flex-wrap gap-2">
						<Input
							className="w-full sm:w-52"
							aria-label={t`Search`}
							placeholder={t`Filter...`}
							value={search}
							onChange={(event) => {
								setSearch(event.target.value)
								setPage(1)
							}}
						/>
						{
							<Select
								value={kind}
								onValueChange={(value) => {
									setKind(value)
									setRootDomain("")
									setPage(1)
								}}
							>
								<SelectTrigger className="w-36" aria-label={t`Type`}>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{!traffic && (
										<SelectItem value="all">
											<Trans>All</Trans>
										</SelectItem>
									)}
									{kinds[module].map(([id, label]) => (
										<SelectItem key={id} value={id}>
											{_(label)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						}
						{traffic && (
							<>
								<RangeSelect
									hours={hours}
									onChange={(value) => {
										setHours(value)
										setPage(1)
									}}
								/>
								{rootDomain && (
									<Button
										variant="outline"
										onClick={() => {
											setRootDomain("")
											setPage(1)
										}}
									>
										<Trans>Clear domain filter</Trans>
									</Button>
								)}
							</>
						)}
					</div>
				</CardHeader>
				<div className="min-w-0">
					{rootDomain && <p className="mb-3 px-1 text-sm font-medium wrap-anywhere">{rootDomain}</p>}
					{traffic && kind === "domain" && (
						<TrafficChart range={range} device={device} hours={hours} search={search} refresh={refresh} />
					)}
					{aggregateTraffic ? (
						<TrafficDetails
							query={
								new URLSearchParams({ ...filters, ...range, ...(rootDomain && { rootDomain }), page: String(page) })
							}
							kind={kind}
							refresh={refresh}
							page={page}
							onPage={setPage}
							onDomain={(domain) => {
								setRootDomain(domain)
								setKind("subdomain")
								setSearch("")
								setPage(1)
							}}
						/>
					) : (
						<div className="overflow-hidden rounded-md border">
							<Table className="min-w-full">
								<TableHeader>
									<TableRow>
										<TableHead>
											<Button
												variant="ghost"
												size="sm"
												className="-ms-2 gap-1.5"
												onClick={() => {
													setSort(sort === "label" ? "time" : "label")
													setPage(1)
												}}
											>
												<ServerIcon className="size-4" />
												<Trans>Name</Trans>
												<ArrowUpDownIcon className="size-4" />
											</Button>
										</TableHead>
										<TableHead>
											<Trans>Status</Trans>
										</TableHead>
										{!device && (
											<TableHead className={hiddenOnMobile}>
												<Trans>System</Trans>
											</TableHead>
										)}
										{columns.map(([key, label]) => (
											<TableHead key={key} className={hiddenOnMobile}>
												{_(label)}
											</TableHead>
										))}
										<TableHead className={hiddenOnMobile}>
											<Trans>Last checked</Trans>
										</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{items?.map((row) => (
										<TableRow key={JSON.stringify([row.systemId, row.key, row.observedAt])} className="h-15">
											<TableCell className="max-w-52 wrap-anywhere">
												<Button
													variant="link"
													className="h-auto justify-start wrap-anywhere p-0 text-start font-medium whitespace-normal"
													onClick={() => setSelected(row)}
												>
													{row.label}
												</Button>
												<ObservationSubtitle module={module} row={row} />
											</TableCell>
											<TableCell>
												<Status row={row} />
											</TableCell>
											{!device && (
												<TableCell className={hiddenOnMobile}>
													{display((row.systemId && systems[row.systemId]?.name) || row.details.host || row.systemId)}
												</TableCell>
											)}
											{columns.map(([key]) => (
												<TableCell key={key} className={cn("max-w-48 break-words", hiddenOnMobile)}>
													{typeof row.details[key] === "boolean"
														? row.details[key]
															? t`Yes`
															: t`No`
														: module === "tls" && key === "kind"
															? _(checkKind(row.details.kind) ?? msg`Unknown`)
															: display(row.details[key])}
												</TableCell>
											))}
											<TableCell className={hiddenOnMobile}>
												{new Date(
													typeof row.details.sourceObservedAt === "string" &&
														Number.isFinite(Date.parse(row.details.sourceObservedAt))
														? row.details.sourceObservedAt
														: row.observedAt
												).toLocaleString()}
											</TableCell>
										</TableRow>
									))}
									{!items?.length && (
										<TableRow>
											<TableCell colSpan={columns.length + (device ? 3 : 4)} className="relative h-24 text-center">
												{!result ? (
													<div role="status" aria-label={t`Loading`}>
														<Spinner />
													</div>
												) : result.error ? (
													<span role="alert">
														<Trans>Failed to load monitoring data.</Trans>
													</span>
												) : (
													<Trans>No monitoring data.</Trans>
												)}
											</TableCell>
										</TableRow>
									)}
								</TableBody>
							</Table>
						</div>
					)}
					{!aggregateTraffic && (page > 1 || result?.data?.hasMore) && (
						<Pagination page={page} more={!!result?.data?.hasMore} onChange={setPage} />
					)}
				</div>
			</Card>
			{selected && <Details module={module} device={device} row={selected} onClose={() => setSelected(undefined)} />}
			{configuration && <UptimeConfig onClose={() => setConfiguration(false)} />}
		</>
	)
}

function Pagination({ page, more, onChange }: { page: number; more: boolean; onChange: (page: number) => void }) {
	const { t } = useLingui()
	return (
		<div className="flex items-center justify-end gap-2 pt-4">
			<span className="text-sm text-muted-foreground">
				<Trans>Page {page}</Trans>
			</span>
			<Button
				size="icon"
				variant="outline"
				aria-label={t`Previous page`}
				disabled={page === 1}
				onClick={() => onChange(page - 1)}
			>
				<ChevronLeftIcon className="size-4" />
			</Button>
			<Button
				size="icon"
				variant="outline"
				aria-label={t`Next page`}
				disabled={!more}
				onClick={() => onChange(page + 1)}
			>
				<ChevronRightIcon className="size-4" />
			</Button>
		</div>
	)
}

function RangeSelect({ hours, onChange }: { hours: number; onChange: (hours: number) => void }) {
	const { t } = useLingui()
	return (
		<Select value={String(hours)} onValueChange={(value) => onChange(Number(value))}>
			<SelectTrigger className="w-36" aria-label={t`Time range`}>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				<SelectItem value="1">
					<Trans>1 hour</Trans>
				</SelectItem>
				<SelectItem value="24">
					<Trans>24 hours</Trans>
				</SelectItem>
				<SelectItem value="168">
					<Trans>7 days</Trans>
				</SelectItem>
				<SelectItem value="720">
					<Trans>30 days</Trans>
				</SelectItem>
			</SelectContent>
		</Select>
	)
}

function Details({
	module,
	device,
	row,
	onClose,
}: {
	module: Module
	device?: string
	row: Observation
	onClose: () => void
}) {
	const { t } = useLingui()
	const [page, setPage] = useState(1)
	const [hours, setHours] = useState(24)
	const range = useMemo(() => timeRange(hours), [hours])
	const query = new URLSearchParams({
		...range,
		key: row.key,
		...(device ? { device } : { systemId: row.systemId || "" }),
		history: "true",
		page: String(page),
	})
	const result = usePersonalRequest<List>(`${personalApi(module)}/observations?${query}`, 0)
	const latency = result?.data?.items
		.map((item) => ({
			created: Date.parse(item.observedAt),
			latency: observationLatency(item),
		}))
		.reverse()
	return (
		<Sheet
			open
			onOpenChange={(open) => {
				if (!open) onClose()
			}}
		>
			<SheetContent className="w-full overflow-y-auto sm:max-w-xl">
				<SheetHeader>
					<SheetTitle className="wrap-anywhere pe-8">{row.label}</SheetTitle>
					<SheetDescription>{new Date(row.observedAt).toLocaleString()}</SheetDescription>
				</SheetHeader>
				<div className="space-y-4 px-4 pb-4">
					<Status row={row} />
					<Diagnostics module={module} row={row} />
					<div className="flex items-center justify-between gap-2">
						<h2 className="font-semibold">
							<Trans>History</Trans>
						</h2>
						<RangeSelect
							hours={hours}
							onChange={(value) => {
								setHours(value)
								setPage(1)
							}}
						/>
					</div>
					{latency?.some((sample) => typeof sample.latency === "number") && (
						<MonitoringChart
							data={latency}
							hours={hours}
							title={t`Latency (ms)`}
							series={[{ key: "latency", label: t`Latency (ms)`, color: 5 }]}
						/>
					)}
					{result?.error && (
						<p role="alert">
							<Trans>Failed to load monitoring data.</Trans>
						</p>
					)}
					{result?.data?.items.length === 0 && (
						<p className="text-sm text-muted-foreground">
							<Trans>No monitoring data.</Trans>
						</p>
					)}
					<ul className="divide-y text-sm">
						{result?.data?.items.map((item) => (
							<li className="flex justify-between gap-2 py-2" key={`${item.systemId}/${item.observedAt}`}>
								<time dateTime={item.observedAt}>{new Date(item.observedAt).toLocaleString()}</time>
								{module === "updates" && (
									<span>
										{display(item.details.currentVersion)} → {display(item.details.latestVersion)}
									</span>
								)}
								<Status row={item} />
							</li>
						))}
					</ul>
					{(page > 1 || result?.data?.hasMore) && (
						<Pagination page={page} more={!!result?.data?.hasMore} onChange={setPage} />
					)}
				</div>
			</SheetContent>
		</Sheet>
	)
}

function observationLatency(row: Observation) {
	const metrics = row.details.metrics as Record<string, unknown> | undefined
	const value = row.details.latencyMs ?? metrics?.tlsMs ?? metrics?.httpMs ?? metrics?.tcpMs
	return typeof value === "number" ? value : null
}

function TrafficChart({
	range,
	device,
	hours,
	search,
	refresh,
}: {
	range: ReturnType<typeof timeRange>
	device?: string
	hours: number
	search: string
	refresh: number
}) {
	const { t } = useLingui()
	const query = new URLSearchParams({ ...range, ...(device && { device }), search })
	const result = usePersonalRequest<{
		buckets: Array<{ at: string; txBytes: number | null; rxBytes: number | null }>
		periodSeconds: number
	}>(`${personalApi("traffic")}/summary?${query}`, refresh)
	if (!result?.data?.buckets.length)
		return result?.error ? (
			<p role="alert">
				<Trans>Failed to load traffic totals.</Trans>
			</p>
		) : null
	const buckets = result.data.buckets
	const step = result.data.periodSeconds * 1000
	const chart = buckets.flatMap((bucket, index) => {
		const created = Date.parse(bucket.at)
		const point = { created, txBytes: bucket.txBytes, rxBytes: bucket.rxBytes }
		const previous = index > 0 && Date.parse(buckets[index - 1].at)
		return previous && created - previous > step
			? [{ created: previous + step, txBytes: null, rxBytes: null }, point]
			: [point]
	})
	return (
		<div className="mb-4">
			<MonitoringChart
				title={t`Traffic history`}
				data={chart}
				hours={hours}
				format={(value) => {
					const bytes = formatBytes(value)
					return `${decimalString(bytes.value)} ${bytes.unit}`
				}}
				series={[
					{ key: "txBytes", label: t`Sent`, color: 5 },
					{ key: "rxBytes", label: t`Received`, color: 2 },
				]}
			/>
		</div>
	)
}
