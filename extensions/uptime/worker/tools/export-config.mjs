#!/usr/bin/env node
import { build } from 'esbuild'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const [source, output, ...options] = process.argv.slice(2)
if (!source || !output || options.some(option => option !== '--dry-run' && option !== '--personal')) {
  console.error('Usage: node tools/export-config.mjs <trusted uptime.config.ts> <new private output dir> [--personal] [--dry-run]')
  process.exit(2)
}

let created = false
try {
  // A legacy configuration is executable TypeScript. Run this only against a trusted local checkout.
  const bundled = await build({
    entryPoints: [resolve(source)],
    platform: 'node',
    format: 'esm',
    bundle: true,
    write: false,
    logLevel: 'silent',
  })
  const { workerConfig, maintenances, pageConfig } = await import(
    'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].contents).toString('base64'),
  )
  if (!Array.isArray(workerConfig?.monitors) || workerConfig?.callbacks) {
    throw new Error('Unsupported configuration; migrate executable callbacks in Worker source')
  }
  const secrets = Object.create(null)
  const reference = (key, value) => {
    secrets[key] = String(value)
    return '${secret:' + key + '}'
  }
  const monitors = workerConfig.monitors.map((monitor, index) => {
    const prefix = 'MONITOR_' + (index + 1) + '_'
    const settings = { ...monitor }
    for (const field of ['target', 'checkProxy', 'body', 'responseKeyword', 'responseForbiddenKeyword']) {
      if (settings[field] !== undefined) settings[field] = reference(prefix + field.toUpperCase(), settings[field])
    }
    if (settings.headers) {
      settings.headers = Object.fromEntries(Object.entries(settings.headers).map(([header, value], order) =>
        [header, reference(prefix + 'HEADER_' + (order + 1), value)],
      ))
    }
    return settings
  })
  const config = {
    monitors,
    maintenances,
    page: pageConfig,
    kvWriteCooldownMinutes: workerConfig.kvWriteCooldownMinutes,
    ...(options.includes('--personal') ? { latencyRetentionHours: 720 } : {}),
  }
  if (workerConfig.notification) {
    config.notificationRef = 'NOTIFICATION'
    secrets.NOTIFICATION = JSON.stringify(workerConfig.notification)
  }
  if (!options.includes('--dry-run')) {
    mkdirSync(output, { mode: 0o700 })
    created = true
    const write = (name, data) => writeFileSync(resolve(output, name), data, { mode: 0o600, flag: 'wx' })
    write('config.json', JSON.stringify(config, null, 2) + '\n')
    write('worker-secrets.json', JSON.stringify(secrets, null, 2) + '\n')
    if (workerConfig.passwordProtection) write('status-page-password', workerConfig.passwordProtection)
  }
  console.log(JSON.stringify({
    monitors: monitors.length,
    maintenances: maintenances?.length ?? 0,
    references: Object.keys(secrets).length,
    status: options.includes('--dry-run') ? 'validated' : 'exported',
  }))
} catch {
  if (created) rmSync(output, { recursive: true, force: true })
  console.error('Configuration export failed. Check the trusted source, callback support, and output path.')
  process.exit(1)
}
