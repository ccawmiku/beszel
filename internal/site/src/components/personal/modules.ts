import { getPagePath } from "@nanostores/router"
import { $router } from "@/components/router"
import { msg } from "@lingui/core/macro"
import { ActivityIcon, ArrowLeftRightIcon, PackageIcon, ShieldCheckIcon } from "lucide-react"
import { isAdmin } from "@/lib/api"

export const modules = {
	updates: { route: "software_updates", icon: PackageIcon, title: msg`Software Updates` },
	tls: { route: "tls_monitoring", icon: ShieldCheckIcon, title: msg`TLS Monitoring` },
	traffic: { route: "traffic_audit", icon: ArrowLeftRightIcon, title: msg`Traffic Audit` },
	uptime: { route: "uptime_monitoring", icon: ActivityIcon, title: msg`Uptime Monitoring` },
} as const

export type Module = keyof typeof modules
export type DeviceModule = Exclude<Module, "uptime">

export function devicePath(module: DeviceModule, device?: string) {
	// Keep arbitrary historical host labels inside a single route segment.
	return getPagePath($router, modules[module].route, { device: device && encodeURIComponent(device) })
}

export function personalEnabled(module: Module) {
	return isAdmin() && globalThis.BESZEL?.PERSONAL_MODULES?.includes(module) === true
}

export const personalNavigation = (Object.keys(modules) as Module[]).map((id) => ({ id, ...modules[id] }))
