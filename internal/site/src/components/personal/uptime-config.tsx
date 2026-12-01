import { Trans } from "@lingui/react/macro"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Textarea } from "@/components/ui/textarea"
import { pb } from "@/lib/api"
import { display, type List, personalApi, usePersonalRequest } from "./data"

type Revision = { revision: number; publishedAt: string }
type Config = Revision & { config: object }

const configPath = `${personalApi("uptime")}/config`

export function UptimeConfig({ onClose }: { onClose: () => void }) {
	const [reload, setReload] = useState(0)
	const [revision, setRevision] = useState<number>()
	const [draft, setDraft] = useState("")
	const [prior, setPrior] = useState("")
	const [pending, setPending] = useState(false)
	const [loaded, setLoaded] = useState(false)
	const [error, setError] = useState("")
	const histories = usePersonalRequest<Revision[]>(`${configPath}/revisions`, reload)
	const status = usePersonalRequest<List>(`${personalApi("uptime")}/observations?kind=configuration`, reload)
	const latest = status?.data?.items[0]

	useEffect(() => {
		const controller = new AbortController()
		pb.send<Config>(`${configPath}/admin`, { signal: controller.signal, requestKey: null })
			.then((value) => {
				setRevision(value.revision)
				setDraft(JSON.stringify(value.config, null, 2))
				setLoaded(true)
			})
			.catch((err) => {
				if (controller.signal.aborted) return
				if (err.status === 404) {
					setRevision(0)
					setDraft(JSON.stringify({ monitors: [] }, null, 2))
					setLoaded(true)
				} else {
					setError("load")
				}
			})
		return () => controller.abort()
	}, [reload])

	async function publish(rollback?: number) {
		if (revision === undefined || pending) return
		let body: object
		try {
			body = rollback
				? { expectedRevision: revision, rollbackTo: rollback }
				: { expectedRevision: revision, config: JSON.parse(draft) }
		} catch {
			setError("json")
			return
		}
		setPending(true)
		setError("")
		try {
			const result = await pb.send<Revision>(`${configPath}/admin`, { method: "POST", body, requestKey: null })
			setRevision(result.revision)
			setPrior("")
			setReload((value) => value + 1)
		} catch (err) {
			setError((err as { status?: number }).status === 409 ? "conflict" : "publish")
		} finally {
			setPending(false)
		}
	}

	return (
		<Sheet
			open
			onOpenChange={(open) => {
				if (!open) onClose()
			}}
		>
			<SheetContent className="w-full overflow-y-auto sm:max-w-2xl">
				<SheetHeader>
					<SheetTitle>
						<Trans>Uptime configuration</Trans>
					</SheetTitle>
					<SheetDescription>
						<Trans>The Worker keeps probing with its last valid configuration until it applies a new revision.</Trans>
					</SheetDescription>
				</SheetHeader>
				<div className="space-y-4 px-4 pb-4">
					<dl className="grid grid-cols-2 gap-2 text-sm">
						<dt className="text-muted-foreground">
							<Trans>Published revision</Trans>
						</dt>
						<dd>{display(revision)}</dd>
						<dt className="text-muted-foreground">
							<Trans>Worker revision</Trans>
						</dt>
						<dd>
							{display(latest?.details.revision)} {latest?.stale && <Trans>(data expired)</Trans>}
						</dd>
						<dt className="text-muted-foreground">
							<Trans>Last synchronization</Trans>
						</dt>
						<dd>
							{display(latest?.details.synchronization)}
							{latest && ` · ${new Date(latest.observedAt).toLocaleString()}`}
						</dd>
					</dl>
					{loaded && (
						<div className="space-y-2">
							<Label htmlFor="monitor-config">
								<Trans>Monitor configuration (JSON)</Trans>
							</Label>
							<Textarea
								id="monitor-config"
								rows={16}
								spellCheck={false}
								className="font-mono text-sm"
								value={draft}
								disabled={pending}
								onChange={(event) => setDraft(event.target.value)}
							/>
							<p className="text-sm text-muted-foreground">
								<Trans>Use Worker secret references for credentials. Keep the secret values in Cloudflare.</Trans>
							</p>
							<Button disabled={pending} onClick={() => void publish()}>
								<Trans>Publish configuration</Trans>
							</Button>
						</div>
					)}
					{error && (
						<p role="alert" className="text-sm text-destructive">
							{error === "json" ? (
								<Trans>Enter valid JSON.</Trans>
							) : error === "conflict" ? (
								<Trans>A newer revision exists. Reopen configuration to load it.</Trans>
							) : error === "load" ? (
								<Trans>Failed to load configuration.</Trans>
							) : (
								<Trans>Failed to publish configuration. Check the fields and try again.</Trans>
							)}
						</p>
					)}
					{(histories?.data?.length ?? 0) > 1 && (
						<div className="flex flex-wrap gap-2">
							<Select value={prior} onValueChange={setPrior}>
								<SelectTrigger className="w-64">
									<SelectValue placeholder={<Trans>Select a prior revision</Trans>} />
								</SelectTrigger>
								<SelectContent>
									{histories?.data
										?.filter((item) => item.revision !== revision)
										.map((item) => (
											<SelectItem key={item.revision} value={String(item.revision)}>
												#{item.revision} · {new Date(item.publishedAt).toLocaleString()}
											</SelectItem>
										))}
								</SelectContent>
							</Select>
							<AlertDialog>
								<AlertDialogTrigger asChild>
									<Button variant="outline" disabled={!prior || pending}>
										<Trans>Roll back</Trans>
									</Button>
								</AlertDialogTrigger>
								<AlertDialogContent>
									<AlertDialogHeader>
										<AlertDialogTitle>
											<Trans>Roll back configuration?</Trans>
										</AlertDialogTitle>
										<AlertDialogDescription>
											<Trans>This publishes the selected configuration as a new revision.</Trans>
										</AlertDialogDescription>
									</AlertDialogHeader>
									<AlertDialogFooter>
										<AlertDialogCancel>
											<Trans>Cancel</Trans>
										</AlertDialogCancel>
										<AlertDialogAction onClick={() => void publish(Number(prior))}>
											<Trans>Roll back</Trans>
										</AlertDialogAction>
									</AlertDialogFooter>
								</AlertDialogContent>
							</AlertDialog>
						</div>
					)}
				</div>
			</SheetContent>
		</Sheet>
	)
}
