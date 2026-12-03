import { useEffect, useState } from "react"
import { pb } from "@/lib/api"
import type { Module } from "./modules"

export type Observation = {
	key: string
	systemId?: string
	observedAt: string
	label: string
	status: string
	stale: boolean
	details: Record<string, unknown>
}

export type Device = {
	key: string
	systemId?: string
	label?: string
	status: string
	stale: boolean
	observedAt?: string
}

export type List = { items: Observation[]; page: number; hasMore: boolean }

export const personalApi = (module: Module) => `/api/personal/v1/${module}`

export function usePersonalRequest<T>(path: string | undefined, refresh: number) {
	const [result, setResult] = useState<{ path: string; data?: T; error?: boolean; refresh: number }>()
	useEffect(() => {
		if (!path) return
		const controller = new AbortController()
		pb.send<T>(path, { signal: controller.signal, requestKey: null })
			.then((data) => setResult({ path, data, refresh }))
			.catch(() => {
				if (!controller.signal.aborted) setResult({ path, error: true, refresh })
			})
		return () => controller.abort()
	}, [path, refresh])
	return result?.path === path && result?.refresh === refresh ? result : undefined
}

export function display(value: unknown): string {
	if (value === null || value === undefined || value === "") return "—"
	if (Array.isArray(value)) return value.map(display).join(", ")
	if (typeof value === "object") return JSON.stringify(value, null, 2)
	return String(value)
}

export function timeRange(hours: number) {
	const end = new Date()
	return {
		start: new Date(end.getTime() - hours * 3_600_000).toISOString(),
		end: end.toISOString(),
	}
}
