import { msg } from "@lingui/core/macro"
import { useLingui } from "@lingui/react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

const statuses = {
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

export function Status({ row, name }: { row: { status: string; stale: boolean; observedAt?: string }; name?: string }) {
	const { _ } = useLingui()
	const original = Object.hasOwn(statuses, row.status)
		? statuses[row.status as keyof typeof statuses]
		: statuses.unknown
	const [label, color] = row.stale ? statuses.stale : original
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span className="inline-flex min-w-0 max-w-full items-center gap-2">
					<span className={cn("size-2 shrink-0 rounded-full", color)} />
					<span className="truncate">{name ?? _(label)}</span>
					{name && <span className="sr-only"> · {_(label)}</span>}
				</span>
			</TooltipTrigger>
			<TooltipContent>
				{_(label)}
				{row.observedAt && ` · ${new Date(row.observedAt).toLocaleString()}`}
			</TooltipContent>
		</Tooltip>
	)
}
