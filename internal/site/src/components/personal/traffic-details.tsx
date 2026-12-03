import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react"
import { Trans, useLingui } from "@lingui/react/macro"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { decimalString, formatBytes } from "@/lib/utils"
import Spinner from "@/components/spinner"
import { personalApi, usePersonalRequest } from "./data"

type TrafficReply = {
	rows: Array<{
		label: string
		rootDomain?: string
		serviceLabel?: string
		category?: string
		unidentified?: boolean
		txBytes?: number
		rxBytes?: number
		sharePct?: number
		uploadBytes?: number | null
		downloadBytes?: number | null
		countryCode?: string | null
		connections: number
		missingByteRows?: number
	}>
	totals: {
		txBytes?: number | null
		rxBytes?: number | null
		uploadBytes?: number | null
		downloadBytes?: number | null
		missingByteRows?: number | null
	}
	categories?: Array<{ category: string; totalBytes: number; sharePct: number }>
	regions?: Array<{
		countryCode: string | null
		uniqueSources: number
		totalBytes: number | null
		missingByteRows: number
	}>
	hasMore: boolean
}

function number(value?: number | null) {
	return value == null ? "—" : new Intl.NumberFormat().format(value)
}

function bytes(value?: number | null) {
	if (value == null) return "—"
	const formatted = formatBytes(value)
	return `${decimalString(formatted.value)} ${formatted.unit}`
}

function percent(value?: number) {
	return value === undefined
		? "—"
		: new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 }).format(value / 100)
}

export function TrafficDetails({
	query,
	kind,
	refresh,
	page,
	onPage,
	onDomain,
}: {
	query: URLSearchParams
	kind: string
	refresh: number
	page: number
	onPage: (page: number) => void
	onDomain: (name: string) => void
}) {
	const { t } = useLingui()
	const request = usePersonalRequest<TrafficReply>(`${personalApi("traffic")}/details?${query}`, refresh)
	const result = request?.data
	const sources = kind === "source"
	return (
		<>
			<div className="rounded-md border">
				<Table className="table-fixed">
					<TableHeader>
						<TableRow>
							<TableHead className="w-[44%] sm:w-2/5">
								<Trans>Name</Trans>
							</TableHead>
							<TableHead className="w-[28%] px-2 text-end sm:w-auto sm:px-4">{t`Sent`}</TableHead>
							<TableHead className="w-[28%] px-2 text-end sm:w-auto sm:px-4">{t`Received`}</TableHead>
							<TableHead className="hidden text-end sm:table-cell">
								<Trans>Connections</Trans>
							</TableHead>
							<TableHead className="hidden text-end sm:table-cell">{sources ? t`Country` : t`Share`}</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{result?.rows.map((row) => (
							<TableRow key={row.label}>
								<TableCell className="min-w-0 whitespace-normal">
									{row.rootDomain && kind === "domain" && !row.unidentified ? (
										<Button
											variant="link"
											className="block h-auto max-w-full truncate p-0 text-start"
											title={row.label}
											onClick={() => onDomain(row.rootDomain!)}
										>
											{row.label}
										</Button>
									) : row.unidentified ? (
										t`Unidentified traffic`
									) : (
										<div className="truncate" title={row.label}>
											{row.label}
										</div>
									)}
									{row.serviceLabel && (
										<div
											className="truncate text-xs text-muted-foreground"
											title={`${row.serviceLabel} · ${row.category}`}
										>
											{row.serviceLabel} · {row.category}
										</div>
									)}
									<div className="text-xs text-muted-foreground sm:hidden">
										{sources ? (row.countryCode ?? t`Unknown`) : percent(row.sharePct)} · {t`Connections`}{" "}
										{number(row.connections)}
									</div>
									{!!row.missingByteRows && (
										<div className="text-xs text-muted-foreground">
											<Trans>Some byte counts unavailable</Trans>
										</div>
									)}
								</TableCell>
								<TableCell
									className="whitespace-nowrap px-2 text-end tabular-nums sm:px-4"
									title={number(sources ? row.uploadBytes : row.txBytes)}
								>
									{bytes(sources ? row.uploadBytes : row.txBytes)}
								</TableCell>
								<TableCell
									className="whitespace-nowrap px-2 text-end tabular-nums sm:px-4"
									title={number(sources ? row.downloadBytes : row.rxBytes)}
								>
									{bytes(sources ? row.downloadBytes : row.rxBytes)}
								</TableCell>
								<TableCell className="hidden text-end tabular-nums sm:table-cell">{number(row.connections)}</TableCell>
								<TableCell className="hidden text-end sm:table-cell">
									{sources ? (row.countryCode ?? "—") : percent(row.sharePct)}
								</TableCell>
							</TableRow>
						))}
						{!result?.rows.length && (
							<TableRow>
								<TableCell colSpan={5} className="relative h-24 text-center">
									{!request ? (
										<div role="status" aria-label={t`Loading`}>
											<Spinner />
										</div>
									) : request.error ? (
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
			{result && !!result.rows.length && (
				<p className="mt-2 text-sm text-muted-foreground">
					<Trans>Range totals</Trans> · {t`Sent`}: {bytes(sources ? result.totals.uploadBytes : result.totals.txBytes)}{" "}
					· {t`Received`}: {bytes(sources ? result.totals.downloadBytes : result.totals.rxBytes)}
				</p>
			)}
			{(page > 1 || result?.hasMore) && (
				<div className="flex items-center justify-end gap-2 pt-4">
					<span className="text-sm text-muted-foreground">
						<Trans>Page {page}</Trans>
					</span>
					<Button
						size="icon"
						variant="outline"
						aria-label={t`Previous page`}
						disabled={page === 1}
						onClick={() => onPage(page - 1)}
					>
						<ChevronLeftIcon className="size-4" />
					</Button>
					<Button
						size="icon"
						variant="outline"
						aria-label={t`Next page`}
						disabled={!result?.hasMore}
						onClick={() => onPage(page + 1)}
					>
						<ChevronRightIcon className="size-4" />
					</Button>
				</div>
			)}
			{!!result?.categories?.length && (
				<div className="mt-5 rounded-md border">
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>
									<Trans>Category</Trans>
								</TableHead>
								<TableHead>
									<Trans>Total bytes</Trans>
								</TableHead>
								<TableHead>
									<Trans>Share</Trans>
								</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{result.categories.map((category) => (
								<TableRow key={category.category}>
									<TableCell>{category.category}</TableCell>
									<TableCell>{number(category.totalBytes)}</TableCell>
									<TableCell>{percent(category.sharePct)}</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</div>
			)}
			{!!result?.regions?.length && (
				<div className="mt-5 rounded-md border">
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>
									<Trans>Country</Trans>
								</TableHead>
								<TableHead>
									<Trans>Unique sources</Trans>
								</TableHead>
								<TableHead>
									<Trans>Total bytes</Trans>
								</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{result.regions.map((region) => (
								<TableRow key={region.countryCode ?? "unknown"}>
									<TableCell>{region.countryCode ?? t`Unknown`}</TableCell>
									<TableCell>{number(region.uniqueSources)}</TableCell>
									<TableCell>
										{number(region.totalBytes)} {!!region.missingByteRows && <Trans>(partial)</Trans>}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</div>
			)}
		</>
	)
}
