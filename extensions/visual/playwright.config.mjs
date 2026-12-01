import { defineConfig } from "@playwright/test"

export default defineConfig({
	testDir: "./tests",
	workers: 1,
	timeout: 60_000,
	retries: process.env.CI ? 1 : 0,
	use: {
		launchOptions: process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : undefined,
		trace: "retain-on-failure",
	},
})
