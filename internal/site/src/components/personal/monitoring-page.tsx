import { msg } from "@lingui/core/macro"
import { useLingui as useMessages } from "@lingui/react"
import { Trans, useLingui } from "@lingui/react/macro"
import { useStore } from "@nanostores/react"
import { ChevronLeftIcon, ChevronRightIcon, RefreshCwIcon } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { CartesianGrid, Legend, Line, LineChart, XAxis, YAxis } from "recharts"
import { FooterRepoLink } from "@/components/footer-repo-link"
import Spinner from "@/components/spinner"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { ChartContainer, ChartTooltip } from "@/components/ui/chart"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { $allSystemsById } from "@/lib/stores"
import { cn } from "@/lib/utils"
import { display, type List, type Observation, personalApi, timeRange, usePersonalRequest } from "./data"
import { type Module, modules, personalEnabled } from "./modules"
import { TrafficDetails } from "./traffic-details"
import { UptimeConfig } from "./uptime-config"

const status = {
	ok: [msg`Normal`, "bg-green-500"],
	warning: [msg`Warning`, "bg-yellow-500"],
	critical: [msg`Critical`, "bg-red-500"],
	offline: [msg`Offline`, "bg-red-500"],
	unavailable: [msg`Not collected`, "bg-muted-foreground/40"],
	paused: [msg`Paused`, "bg-primary/40"],
	maintenance: [msg`Maintenance`, "bg-primary/60"],
	unknown: [msg`Unknown`, "bg-muted-foreground/40"],
	stale: [msg`Data expired`, "bg-yellow-500"],
} as const

function Status({ row }: { row: Observation }) {
	const { _ } = useMessages()
	const original = Object.hasOwn(status, row.status) ? status[row.status as keyof typeof status] : status.unknown
	const [label, color] = row.stale ? status.stale : original
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span tabIndex={0} className="inline-flex items-center gap-2 whitespace-nowrap">
					<span className={cn("size-2 shrink-0 rounded-full", color)} />
					{_(label)}
				</span>
			</TooltipTrigger>
			<TooltipContent>
				{row.stale ? _(original[0]) : _(label)} · {new Date(row.observedAt).toLocaleString()}
			</TooltipContent>
		</Tooltip>
	)
}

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
		["node", msg`Probe`],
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

export default function MonitoringPage({ module }: { module: Module }) {
	const { _ } = useMessages()
	if (!personalEnabled(module)) return <h1 className="my-14 text-center text-3xl">404</h1>
	return <Observations module={module} title={_(modules[module].title)} />
}

function Observations({ module, title }: { module: Module; title: string }) {
	const { _ } = useMessages()
	const { t } = useLingui()
	const systems = useStore($allSystemsById)
	const [search, setSearch] = useState("")
	const [kind, setKind] = useState(module === "traffic" ? "domain" : module === "uptime" ? "monitor" : "all")
	const [rootDomain, setRootDomain] = useState("")
	const [systemId, setSystem] = useState("all")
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
		...(systemId !== "all" && { systemId }),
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
	const columns: ReadonlyArray<readonly [string, (typeof additionalColumns.updates)[0][1]]> = traffic
		? kind === "source"
			? [
					["uploadBytes", msg`Upload (bytes)`],
					["downloadBytes", msg`Download (bytes)`],
					["countryCode", msg`Country`],
				]
			: [
					["txBytes", msg`Upload (bytes)`],
					["rxBytes", msg`Download (bytes)`],
				]
		: additionalColumns[module]
	const items = result?.data?.items
	useEffect(() => {
		document.title = `${title} / Beszel`
	}, [title])

	return (
		<>
			<Card>
				<CardHeader className="gap-4">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<CardTitle>{title}</CardTitle>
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
									<SelectItem value="all">
										<Trans>All</Trans>
									</SelectItem>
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
								<Select
									value={systemId}
									onValueChange={(value) => {
										setSystem(value)
										setPage(1)
									}}
								>
									<SelectTrigger className="w-36" aria-label={t`System`}>
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="all">
											<Trans>All Systems</Trans>
										</SelectItem>
										{Object.values(systems).map((system) => (
											<SelectItem key={system.id} value={system.id}>
												{system.name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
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
				<CardContent className="pt-0">
					{traffic && kind === "domain" && (
						<TrafficChart range={range} systemId={systemId} search={search} refresh={refresh} />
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
						<div className="rounded-md border">
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead>
											<Button
												variant="ghost"
												size="sm"
												className="-ms-2"
												onClick={() => {
													setSort(sort === "label" ? "time" : "label")
													setPage(1)
												}}
											>
												<Trans>Name</Trans>
											</Button>
										</TableHead>
										<TableHead>
											<Trans>Status</Trans>
										</TableHead>
										<TableHead className={hiddenOnMobile}>
											<Trans>System</Trans>
										</TableHead>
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
										<TableRow key={JSON.stringify([row.systemId, row.key, row.observedAt])}>
											<TableCell className="max-w-52 break-all">
												<Button
													variant="link"
													className="h-auto p-0 text-start whitespace-normal"
													onClick={() => setSelected(row)}
												>
													{row.label}
												</Button>
											</TableCell>
											<TableCell>
												<Status row={row} />
											</TableCell>
											<TableCell className={hiddenOnMobile}>
												{display((row.systemId && systems[row.systemId]?.name) || row.details.host || row.systemId)}
											</TableCell>
											{columns.map(([key]) => (
												<TableCell key={key} className={cn("max-w-48 break-words", hiddenOnMobile)}>
													{typeof row.details[key] === "boolean"
														? row.details[key]
															? t`Yes`
															: t`No`
														: display(row.details[key])}
												</TableCell>
											))}
											<TableCell className={hiddenOnMobile}>{new Date(
													typeof row.details.sourceObservedAt === "string" && Number.isFinite(Date.parse(row.details.sourceObservedAt))
														? row.details.sourceObservedAt : row.observedAt,
												).toLocaleString()}</TableCell>
										</TableRow>
									))}
									{!items?.length && (
										<TableRow>
											<TableCell colSpan={columns.length + 4} className="relative h-24 text-center">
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
				</CardContent>
			</Card>
			{selected && <Details module={module} row={selected} onClose={() => setSelected(undefined)} />}
			{configuration && <UptimeConfig onClose={() => setConfiguration(false)} />}
			<FooterRepoLink />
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

function Details({ module, row, onClose }: { module: Module; row: Observation; onClose: () => void }) {
	const { t } = useLingui()
	const [page, setPage] = useState(1)
	const [hours, setHours] = useState(24)
	const range = useMemo(() => timeRange(hours), [hours])
	const query = new URLSearchParams({
		...range,
		key: row.key,
		systemId: row.systemId || "",
		history: "true",
		page: String(page),
	})
	const result = usePersonalRequest<List>(`${personalApi(module)}/observations?${query}`, 0)
	const latency = result?.data?.items
		.map((item) => ({
			at: item.observedAt,
			latency: item.details.latencyMs ??
			(item.details.metrics as Record<string, unknown> | undefined)?.tlsMs ??
			(item.details.metrics as Record<string, unknown> | undefined)?.httpMs ??
			(item.details.metrics as Record<string, unknown> | undefined)?.tcpMs ?? null,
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
					<SheetTitle className="break-words pe-8">{row.label}</SheetTitle>
					<SheetDescription>{new Date(row.observedAt).toLocaleString()}</SheetDescription>
				</SheetHeader>
				<div className="space-y-4 px-4 pb-4">
					<Status row={row} />
					<dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2 text-sm">
						{Object.entries(row.details).map(([name, value]) => (
							<div key={name} className="contents">
								<dt className="break-all text-muted-foreground">{name}</dt>
								<dd className="min-w-0 whitespace-pre-wrap break-words">{display(value)}</dd>
							</div>
						))}
					</dl>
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
						<TimeChart data={latency} lines={[["latency", t`Latency (ms)`, "#3b82f6"]]} />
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

function TrafficChart({
	range,
	systemId,
	search,
	refresh,
}: {
	range: ReturnType<typeof timeRange>
	systemId: string
	search: string
	refresh: number
}) {
	const { t } = useLingui()
	const query = new URLSearchParams({ ...range, ...(systemId !== "all" && { systemId }), search })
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
		const previous = buckets[index - 1]
		return previous && Date.parse(bucket.at) - Date.parse(previous.at) > step
			? [{ at: new Date(Date.parse(previous.at) + step).toISOString(), txBytes: null, rxBytes: null }, bucket]
			: [bucket]
	})
	return (
		<TimeChart
			data={chart}
			lines={[
				["txBytes", t`Upload (bytes)`, "#3b82f6"],
				["rxBytes", t`Download (bytes)`, "#16a34a"],
			]}
		/>
	)
}

function TimeChart({ data, lines }: { data: { at: string }[]; lines: [string, string, string][] }) {
	return (
		<ChartContainer className="mb-4 h-48 w-full">
			<LineChart data={data} margin={{ right: 12 }}>
				<CartesianGrid vertical={false} />
				<XAxis
					dataKey="at"
					tickFormatter={(value) => new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
				/>
				<YAxis
					width={64}
					tickFormatter={(value) => Intl.NumberFormat(undefined, { notation: "compact" }).format(value)}
				/>
				<ChartTooltip
					labelFormatter={(value) => new Date(value).toLocaleString()}
					contentStyle={{ background: "var(--card)", color: "var(--card-foreground)" }}
				/>
				<Legend />
				{lines.map(([key, name, stroke]) => (
					<Line key={key} dataKey={key} name={name} stroke={stroke} dot={data.length < 15} isAnimationActive={false} />
				))}
			</LineChart>
		</ChartContainer>
	)
}
