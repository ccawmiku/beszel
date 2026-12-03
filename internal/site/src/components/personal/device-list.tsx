import { Trans, useLingui } from "@lingui/react/macro"
import {
	flexRender,
	getCoreRowModel,
	getFilteredRowModel,
	getPaginationRowModel,
	getSortedRowModel,
	type ColumnDef,
	type SortingState,
	useReactTable,
} from "@tanstack/react-table"
import {
	ArrowDownIcon,
	ArrowUpIcon,
	ArrowUpDownIcon,
	ChevronRightIcon,
	LoaderCircleIcon,
	RefreshCwIcon,
	ServerIcon,
	XIcon,
} from "lucide-react"
import { useMemo, useState } from "react"
import { Link, navigate } from "@/components/router"
import { Button } from "@/components/ui/button"
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { DataTablePagination, usePagination } from "@/components/ui/data-table-pagination"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { Device } from "./data"
import { type DeviceModule, devicePath } from "./modules"
import { Status } from "./status"

export type NamedDevice = Device & { name: string }

export function DeviceList({
	module,
	title,
	devices,
	global,
	loading,
	error,
	onRefresh,
}: {
	module: DeviceModule
	title: string
	devices: NamedDevice[]
	global: boolean
	loading: boolean
	error?: boolean
	onRefresh: () => void
}) {
	const { t } = useLingui()
	const [filter, setFilter] = useState("")
	const [sorting, setSorting] = useState<SortingState>([{ id: "name", desc: false }])
	const { pagination, onPaginationChange, resetPageIndex } = usePagination()
	const columns = useMemo<ColumnDef<NamedDevice>[]>(
		() => [
			{
				accessorKey: "name",
				header: () => (
					<>
						<ServerIcon className="size-4" />
						<Trans>System</Trans>
					</>
				),
				cell: ({ row }) => (
					<Link
						href={devicePath(module, row.original.key)}
						className="inline-flex max-w-full items-center rounded-sm font-medium focus-visible:ring-2 focus-visible:ring-ring"
						title={row.original.name}
					>
						<Status name={row.original.name} row={row.original} />
					</Link>
				),
			},
			{
				accessorKey: "observedAt",
				header: () => <Trans>Last checked</Trans>,
				cell: ({ row }) =>
					row.original.observedAt ? (
						<time dateTime={row.original.observedAt}>{new Date(row.original.observedAt).toLocaleString()}</time>
					) : (
						"—"
					),
			},
		],
		[module]
	)
	const table = useReactTable({
		data: devices,
		columns,
		getRowId: (row) => row.key,
		getCoreRowModel: getCoreRowModel(),
		getFilteredRowModel: getFilteredRowModel(),
		getSortedRowModel: getSortedRowModel(),
		getPaginationRowModel: getPaginationRowModel(),
		onSortingChange: setSorting,
		onPaginationChange,
		state: { globalFilter: filter, sorting, pagination },
		autoResetPageIndex: false,
	})
	const rows = table.getRowModel().rows

	function updateFilter(value: string) {
		setFilter(value)
		resetPageIndex()
	}

	return (
		<Card className="w-full px-3 py-5 sm:px-6 sm:py-6">
			<CardHeader className="p-0 mb-3 sm:mb-4">
				<div className="grid items-end gap-x-5 gap-y-3 md:flex">
					<div className="px-2 sm:px-1">
						<CardTitle className="mb-2">{title}</CardTitle>
						<CardDescription>
							<Trans>Click on a system to view more information.</Trans>
						</CardDescription>
					</div>
					<div className="ms-auto flex w-full gap-2 md:w-80">
						<div className="relative min-w-0 flex-1">
							<Input
								aria-label={t`Search`}
								placeholder={t`Filter...`}
								value={filter}
								onChange={(e) => updateFilter(e.target.value)}
								className="w-full ps-4 pe-10"
							/>
							{filter && (
								<Button
									variant="ghost"
									size="icon"
									aria-label={t`Clear`}
									onClick={() => updateFilter("")}
									className="absolute end-1 top-1/2 size-7 -translate-y-1/2 text-muted-foreground"
								>
									<XIcon className="size-4" />
								</Button>
							)}
						</div>
						<Button variant="outline" size="icon" aria-label={t`Refresh`} onClick={onRefresh}>
							<RefreshCwIcon className="size-4 opacity-80" />
						</Button>
					</div>
				</div>
			</CardHeader>
			<div className="overflow-hidden rounded-md border">
				<Table className="table-fixed text-sm">
					<TableHeader>
						{table.getHeaderGroups().map((headerGroup) => (
							<TableRow key={headerGroup.id}>
								{headerGroup.headers.map((header) => {
									const sorted = header.column.getIsSorted()
									const Icon = sorted === "asc" ? ArrowUpIcon : sorted === "desc" ? ArrowDownIcon : ArrowUpDownIcon
									return (
										<TableHead
											key={header.id}
											className={header.id === "name" ? "w-[52%] sm:w-[60%]" : undefined}
											aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : "none"}
										>
											<Button
												variant="ghost"
												size="sm"
												className="-ms-2 gap-1.5"
												onClick={() => {
													header.column.toggleSorting(sorted === "asc")
													resetPageIndex()
												}}
											>
												{flexRender(header.column.columnDef.header, header.getContext())}
												<Icon className="size-4" />
											</Button>
										</TableHead>
									)
								})}
							</TableRow>
						))}
					</TableHeader>
					<TableBody>
						{rows.map((row) => (
							<TableRow
								key={row.id}
								className="h-15 cursor-pointer"
								onClick={(event) => {
									if (!(event.target as HTMLElement).closest("a") && !event.ctrlKey && !event.metaKey) {
										navigate(devicePath(module, row.original.key))
									}
								}}
							>
								{row.getVisibleCells().map((cell) => (
									<TableCell key={cell.id} className="overflow-hidden text-ellipsis">
										<div className="flex min-w-0 items-center justify-between gap-2">
											{flexRender(cell.column.columnDef.cell, cell.getContext())}
											{cell.column.id === "observedAt" && (
												<ChevronRightIcon className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" />
											)}
										</div>
									</TableCell>
								))}
							</TableRow>
						))}
						{!rows.length && (
							<TableRow>
								<TableCell colSpan={2} className="h-37 text-center">
									{loading ? (
										<LoaderCircleIcon aria-label={t`Loading`} className="mx-auto size-10 animate-spin opacity-60" />
									) : error ? (
										<span role="alert">
											<Trans>Failed to load monitoring data.</Trans>
										</span>
									) : filter ? (
										<Trans>No systems found.</Trans>
									) : (
										<Trans>No monitoring data.</Trans>
									)}
								</TableCell>
							</TableRow>
						)}
					</TableBody>
				</Table>
			</div>
			<DataTablePagination table={table} showSelected={false} />
			{global && (
				<div className="mt-3">
					<Button variant="outline" asChild>
						<Link href={devicePath(module, "global")}>
							<Trans>Global records</Trans>
						</Link>
					</Button>
				</div>
			)}
		</Card>
	)
}
