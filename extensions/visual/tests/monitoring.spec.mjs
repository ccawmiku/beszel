import { spawn } from "node:child_process"
import { once } from "node:events"
import { cp, mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { expect, test } from "@playwright/test"
import pixelmatch from "pixelmatch"
import { PNG } from "pngjs"

const modules = [
	["updates", "software-updates", "Software Updates"],
	["tls", "tls-monitoring", "TLS Monitoring"],
	["traffic", "traffic-audit", "Traffic Audit"],
	["uptime", "uptime-monitoring", "Uptime Monitoring"],
]
const moduleTokens = Object.fromEntries(modules.map(([name]) => [name, `visual-fixture-${name}-local-token-only`]))
const enabledEnv = Object.fromEntries(modules.map(([name]) => [`BESZEL_PERSONAL_${name.toUpperCase()}_TOKEN`, moduleTokens[name]]))
const identity = "visual@example.invalid"
const password = "local-visual-test-password"
const children = new Map()
let directory

async function json(url, payload, authorization) {
	const response = await fetch(url, {
		method: payload === undefined ? "GET" : "POST",
		headers: { "Content-Type": "application/json", ...(authorization && { Authorization: authorization }) },
		body: payload === undefined ? undefined : JSON.stringify(payload),
	})
	if (!response.ok) throw new Error(`${url}: HTTP ${response.status} ${await response.text()}`)
	return response.json()
}

async function start(name, binary, port, extra = {}, existingData) {
	const workingDirectory = join(directory, name)
	await mkdir(workingDirectory)
	if (existingData) await cp(existingData, join(workingDirectory, "data"), { recursive: true })
	const origin = `http://127.0.0.1:${port}`
	const env = { ...process.env, APP_URL: origin, ...extra }
	for (const variable of ["NETWORK", "LISTEN", "AUTO_LOGIN", "TRUSTED_AUTH_HEADER", "CHECK_UPDATES"]) delete env[variable]
	for (const key of Object.keys(enabledEnv)) if (!(key in extra)) delete env[key]
	const child = spawn(resolve(binary), ["serve", "--http", `127.0.0.1:${port}`, "--dir", join(workingDirectory, "data")], {
		cwd: workingDirectory, env, stdio: ["ignore", "ignore", "pipe"],
	})
	children.set(name, child)
	let error = ""
	child.stderr.on("data", (chunk) => { error = (error + chunk).slice(-8000) })
	child.on("error", (cause) => { error += String(cause) })
	for (let attempt = 0; attempt < 100; attempt++) {
		if (child.exitCode !== null) break
		try {
			if ((await fetch(`${origin}/api/beszel/first-run`)).ok) {
				if (!existingData) await json(`${origin}/api/beszel/create-user`, { email: identity, password })
				const auth = await json(`${origin}/api/collections/users/auth-with-password`, { identity, password })
				return { origin, auth, data: join(workingDirectory, "data") }
			}
		} catch (cause) {
			if (!(cause instanceof TypeError)) throw cause
		}
		await delay(100)
	}
	throw new Error(`${name} did not start. ${error}`)
}

async function initPage(browser, server, { viewport, language = "en", theme = "light" }) {
	const context = await browser.newContext({ viewport, locale: language, timezoneId: "UTC" })
	await context.addInitScript(({ auth, language, theme }) => {
		localStorage.setItem("pocketbase_auth", JSON.stringify(auth))
		localStorage.setItem("lang", language)
		localStorage.setItem("ui-theme", theme)
	}, { auth: server.auth, language, theme })
	return context.newPage()
}

let enabled, disabled, baseline

test.beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "beszel-personal-visual-"))
	const binary = process.env.PERSONAL_HUB_BIN
	const original = process.env.BASELINE_HUB_BIN
	if (!binary || !original) throw new Error("Set PERSONAL_HUB_BIN and BASELINE_HUB_BIN to built Hub binaries")
	;[enabled, disabled, baseline] = await Promise.all([
		start("enabled", binary, 18171, { ...enabledEnv, BESZEL_PERSONAL_TRAFFIC_SYSTEMS: "visualfixture01,visualfixture02" }),
		start("disabled", binary, 18172),
		start("baseline", original, 18173),
	])
})

test.afterAll(async () => {
	await Promise.all([...children.values()].map(async (child) => {
		if (child.exitCode === null && child.pid) {
			const closed = once(child, "exit")
			child.kill()
			await closed
		}
	}))
	if (directory) await rm(directory, { recursive: true, force: true })
})

test("original home matches upstream with extensions disabled", async ({ browser }, info) => {
	for (const viewport of [{ width: 1440, height: 900 }, { width: 375, height: 812 }]) {
		const first = await initPage(browser, baseline, { viewport })
		const second = await initPage(browser, disabled, { viewport })
		for (const page of [first, second]) {
			await page.goto(page === first ? baseline.origin : disabled.origin)
			await expect(page).toHaveTitle("All Systems / Beszel")
			await expect(page.getByRole("heading", { name: "All Systems" })).toBeVisible()
			await expect(page.getByText("No systems found.")).toBeVisible()
			await page.evaluate(() => document.fonts.ready)
		}
		const expected = await first.screenshot({ path: info.outputPath(`baseline-${viewport.width}.png`), animations: "disabled" })
		const actual = await second.screenshot({ path: info.outputPath(`personal-disabled-${viewport.width}.png`), animations: "disabled" })
		const reference = PNG.sync.read(expected)
		const observed = PNG.sync.read(actual)
		const diff = new PNG({ width: reference.width, height: reference.height })
		const changed = pixelmatch(reference.data, observed.data, diff.data, reference.width, reference.height, { threshold: 0.1 })
		expect(changed, "home page pixel differences above the anti-aliasing threshold").toBeLessThanOrEqual(20)
		await first.context().close()
		await second.context().close()
	}
})

test("upgrades the baseline database and retains users and existing systems", async () => {
	const system = await json(`${baseline.origin}/api/collections/systems/records`, {
		name: "Before upgrade",
		host: "127.0.0.1",
		port: "45876",
		users: [baseline.auth.record.id],
	}, baseline.auth.token)
	const old = children.get("baseline")
	const stopped = once(old, "exit")
	old.kill("SIGTERM")
	await stopped
	const upgraded = await start("upgraded", process.env.PERSONAL_HUB_BIN, 18174, {
		BESZEL_PERSONAL_UPDATES_TOKEN: moduleTokens.updates,
	}, baseline.data)
	expect(upgraded.auth.record.id).toBe(baseline.auth.record.id)
	const retained = await json(`${upgraded.origin}/api/collections/systems/records/${system.id}`, undefined, upgraded.auth.token)
	expect(retained.name).toBe("Before upgrade")
	const empty = await json(`${upgraded.origin}/api/personal/v1/updates/observations`, undefined, upgraded.auth.token)
	expect(empty.items).toEqual([])
})

test("enabled pages, observations, pagination, failure and revisions", async ({ browser }, info) => {
	const desktop = await initPage(browser, enabled, { viewport: { width: 1440, height: 900 } })
	await desktop.goto(enabled.origin)
	for (const [, route, label] of modules) {
		await desktop.getByRole("link", { name: label, exact: true }).click()
		await expect(desktop).toHaveURL(`${enabled.origin}/${route}`)
		await expect(desktop.getByRole("heading", { name: label })).toBeVisible()
		await expect(desktop.getByText("No monitoring data.")).toBeVisible()
		await desktop.screenshot({ path: info.outputPath(`empty-${route}-light-desktop.png`), animations: "disabled" })
	}
	const system = await json(`${enabled.origin}/api/collections/systems/records`, {
		id: "visualfixture01", name: "Test system", host: "127.0.0.1", port: "45876",
		users: [enabled.auth.record.id],
	}, enabled.auth.token)
	expect(system.id).toBe("visualfixture01")
	const second = await json(`${enabled.origin}/api/collections/systems/records`, {
		id: "visualfixture02", name: "Second system", host: "127.0.0.1", port: "45877",
		users: [enabled.auth.record.id],
	}, enabled.auth.token)
	const longDomain = "monitoring-and-very-long-service-name.example.invalid"
	const lastBucket = Math.floor(Date.now() / 300_000) * 300_000
	const domainRows = [0, 1, 3].map((offset) => ({
		key: "domain:fixture", systemId: system.id, observedAt: new Date(lastBucket - offset * 300_000).toISOString(),
		label: longDomain, status: "ok",
		details: { kind: "domain", rootDomain: longDomain, bucketSeconds: 300, txBytes: 1024, rxBytes: 0, connections: 1 },
	}))
	await json(`${enabled.origin}/api/personal/v1/traffic/observations`, { version: 1, observations: [...domainRows, {
		...domainRows[0], systemId: second.id, label: "another.example.invalid",
		details: { ...domainRows[0].details, rootDomain: "another.example.invalid", txBytes: 1048576 },
	}] }, `Bearer ${moduleTokens.traffic}`)
	await desktop.getByRole("link", { name: "Traffic Audit" }).click()
	await expect(desktop.getByRole("button", { name: longDomain })).toHaveCount(0)
	await expect(desktop.getByRole("link", { name: /Second system/ })).toBeVisible()
	await desktop.screenshot({ path: info.outputPath("traffic-devices-light-desktop.png"), animations: "disabled" })
	await desktop.getByRole("link", { name: /Test system/ }).click()
	await expect(desktop.getByRole("heading", { name: "Test system" })).toBeVisible()
	await expect(desktop.getByRole("button", { name: longDomain })).toBeVisible()
	await expect(desktop.getByRole("button", { name: "another.example.invalid" })).toHaveCount(0)
	await expect(desktop.getByText("Range totals", { exact: false })).toContainText("3.00 KB")
	await expect(desktop.getByText("Range totals", { exact: false })).toContainText("0.00 B")
	await desktop.screenshot({ path: info.outputPath("traffic-trend-light-desktop.png"), animations: "disabled" })
	await json(`${enabled.origin}/api/personal/v1/tls/observations`, { version: 1, observations: [{
		key: "probe:edge", observedAt: new Date().toISOString(), label: "External probe", status: "warning",
		details: { kind: "external", node: "fixture-node", config: { name: "Probe A", primary: "example.invalid" },
			target: "example.invalid", metrics: { dnsMs: 0, httpMs: 80 } },
	}, {
		key: "probe:second", observedAt: new Date().toISOString(), label: "Other external probe", status: "ok",
		details: { kind: "external", node: "second-node", config: { name: "Probe B" }, target: "secondary.example.invalid" },
	}] }, `Bearer ${moduleTokens.tls}`)
	await desktop.getByRole("link", { name: "TLS Monitoring" }).click()
	await expect(desktop.getByRole("link", { name: /Probe B/ })).toBeVisible()
	await expect(desktop.getByRole("button", { name: "External probe", exact: true })).toHaveCount(0)
	await desktop.getByRole("link", { name: /Probe A/ }).click()
	await expect(desktop.getByRole("heading", { name: "Probe A" })).toBeVisible()
	await expect(desktop.getByRole("button", { name: "Other external probe" })).toHaveCount(0)
	await desktop.getByRole("button", { name: "External probe", exact: true }).click()
	await expect(desktop.getByRole("dialog")).toContainText("DNS lookup")
	await expect(desktop.getByRole("dialog")).toContainText("0 ms")
	await expect(desktop.getByRole("dialog")).not.toContainText("dnsMs")
	await expect(desktop.getByRole("dialog")).not.toContainText('"primary"')
	await desktop.screenshot({ path: info.outputPath("tls-details-light-desktop.png"), animations: "disabled" })
	await desktop.getByRole("button", { name: "Close" }).click()
	await expect(desktop.getByRole("dialog")).toHaveCount(0)

	const observedAt = new Date().toISOString()
	const longName = "超长名称用于验证中文窄屏布局".repeat(7)
	const observations = Array.from({ length: 80 }, (_, index) => ({
		key: `fixture:${index}`, systemId: system.id, observedAt, label: index === 0 ? longName : `Fixture package ${index}`,
		status: index === 0 ? "critical" : (index % 2 ? "warning" : "ok"),
		details: { kind: "package", currentVersion: "1.0", latestVersion: "2.0", securityRisk: index === 0 ? "critical" : null },
	}))
	await json(`${enabled.origin}/api/personal/v1/updates/observations`, { version: 1, observations: [...observations,
		{ ...observations[0], systemId: second.id, label: "Second device package" },
		{ key: "dependabot:fixture", observedAt, label: "Fixture dependency alerts", status: "ok", details: { kind: "dependabot" } },
	] }, `Bearer ${moduleTokens.updates}`)
	await desktop.getByRole("link", { name: "Software Updates" }).click()
	await expect(desktop.getByRole("button", { name: longName })).toHaveCount(0)
	await desktop.getByRole("link", { name: "Global records" }).click()
	await expect(desktop.getByRole("button", { name: "Fixture dependency alerts" })).toBeVisible()
	await desktop.goBack()
	await desktop.getByRole("link", { name: /Test system/ }).click()
	await expect(desktop.getByRole("table").getByRole("row")).toHaveCount(51)
	await expect(desktop.getByRole("button", { name: "Second device package" })).toHaveCount(0)
	await desktop.screenshot({ path: info.outputPath("updates-many-light-desktop.png"), animations: "disabled" })
	await desktop.getByRole("button", { name: "Next page" }).click()
	await expect(desktop.getByRole("table").getByRole("row")).toHaveCount(31)
	await desktop.route("**/api/personal/v1/updates/observations?*", (route) => route.fulfill({ status: 503, json: { message: "Test outage" } }))
	await desktop.getByRole("button", { name: "Refresh" }).click()
	await expect(desktop.getByRole("alert").getByText("Failed to load monitoring data.")).toBeVisible()
	await desktop.screenshot({ path: info.outputPath("updates-error-light-desktop.png"), animations: "disabled" })
	await desktop.unroute("**/api/personal/v1/updates/observations?*")
	await desktop.getByRole("link", { name: "Uptime Monitoring" }).click()
	await desktop.getByRole("button", { name: "Configuration" }).click()
	await desktop.getByLabel("Monitor configuration (JSON)").fill(JSON.stringify({ monitors: [
		{ id: "http-fixture", name: "HTTP fixture", method: "GET", target: "https://example.invalid" },
	] }))
	await desktop.getByRole("button", { name: "Publish configuration" }).click()
	await expect.poll(async () => (await json(`${enabled.origin}/api/personal/v1/uptime/config`, undefined, `Bearer ${moduleTokens.uptime}`)).revision).toBe(1)
	await desktop.screenshot({ path: info.outputPath("uptime-config-light-desktop.png"), animations: "disabled" })
	await desktop.context().close()

	const mobile = await initPage(browser, enabled, { viewport: { width: 375, height: 812 }, theme: "dark", language: "zh-CN" })
	await mobile.goto(enabled.origin)
	await expect(mobile.locator("html")).toHaveClass(/dark/)
	await mobile.getByRole("button", { name: "Open Menu" }).click()
	await mobile.getByRole("menuitem", { name: "软件更新" }).click()
	await expect(mobile.getByRole("heading", { name: "软件更新" })).toBeVisible()
	await mobile.screenshot({ path: info.outputPath("updates-devices-dark-mobile-zh.png"), animations: "disabled" })
	await mobile.getByRole("link", { name: /Test system/ }).click()
	await expect(mobile.getByRole("heading", { name: "Test system" })).toBeVisible()
	await expect(mobile.getByRole("row").filter({ hasText: longName }).getByText("1.0 → 2.0")).toBeVisible()
	await expect(mobile.getByRole("button", { name: longName })).toBeVisible()
	expect(await mobile.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
	await mobile.screenshot({ path: info.outputPath("updates-critical-dark-mobile-zh.png"), animations: "disabled" })
	await mobile.getByRole("button", { name: longName }).click()
	await expect(mobile.getByRole("dialog")).toBeVisible()
	await mobile.screenshot({ path: info.outputPath("updates-details-dark-mobile-zh.png"), animations: "disabled" })
	await mobile.context().close()

	const trafficMobile = await initPage(browser, enabled, { viewport: { width: 375, height: 812 }, language: "zh-CN" })
	await trafficMobile.goto(`${enabled.origin}/traffic-audit`)
	await trafficMobile.getByRole("link", { name: /Test system/ }).click()
	await trafficMobile.reload()
	const domain = trafficMobile.getByRole("button", { name: longDomain })
	await expect(domain).toBeVisible()
	expect(await domain.evaluate((element) => {
		const style = getComputedStyle(element)
		return style.whiteSpace === "nowrap" && element.clientWidth > 90 && element.scrollWidth > element.clientWidth
	})).toBe(true)
	expect(await trafficMobile.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
	await trafficMobile.screenshot({ path: info.outputPath("traffic-detail-light-mobile-zh.png"), animations: "disabled" })
	await domain.click()
	await expect(trafficMobile.getByText("清除域名筛选")).toBeVisible()
	await expect(trafficMobile.getByText(longDomain, { exact: true })).toBeVisible()
	await trafficMobile.context().close()

	const tlsMobile = await initPage(browser, enabled, { viewport: { width: 375, height: 812 }, language: "zh-CN" })
	await tlsMobile.goto(`${enabled.origin}/tls-monitoring`)
	await tlsMobile.getByRole("link", { name: /Probe A/ }).click()
	await expect(tlsMobile.getByRole("row").filter({ hasText: "External probe" }).getByRole("cell", { name: /公网探测/ })).toBeVisible()
	await tlsMobile.getByRole("button", { name: "External probe", exact: true }).click()
	await expect(tlsMobile.getByRole("dialog")).toContainText("DNS 解析")
	await expect(tlsMobile.getByRole("dialog")).toContainText("0 ms")
	await expect(tlsMobile.getByRole("dialog")).not.toContainText("dnsMs")
	await tlsMobile.screenshot({ path: info.outputPath("tls-details-light-mobile-zh.png"), animations: "disabled" })
	await tlsMobile.context().close()
})
