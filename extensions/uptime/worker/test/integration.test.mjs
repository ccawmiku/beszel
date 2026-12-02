import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'

const bundled = await build({
  stdin: {
    contents: `export * from './src/index.ts'
      export * from './src/config.ts'
      export * from './src/state.ts'
      export * from './src/status.ts'
      export * from './src/publish.ts'`,
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
  plugins: [{
    name: 'workers-rpc',
    setup(bundle) {
      bundle.onResolve({ filter: /^cloudflare:/ }, args => ({ path: args.path, namespace: 'workers' }))
      bundle.onLoad({ filter: /.*/, namespace: 'workers' }, ({ path }) => ({
        contents: path === 'cloudflare:workers'
          ? 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } }'
          : 'export function connect() { throw new Error("No network sockets in unit tests") }',
      }))
    },
  }],
})
const temporary = await mkdtemp(join(tmpdir(), 'beszel-uptime-tests-'))
after(() => rm(temporary, { recursive: true, force: true }))
const modulePath = join(temporary, 'worker.mjs')
await writeFile(modulePath, bundled.outputFiles[0].contents)
const { checkMonitors, decodeEnvelope, percent, readState, statusResponse, syncConfiguration } =
  await import(pathToFileURL(modulePath))

function fixtureDB() {
  const database = new DatabaseSync(':memory:')
  database.exec('CREATE TABLE uptimeflare (key TEXT PRIMARY KEY, value BLOB NOT NULL)')
  function query(sql, bindings) {
    const prepared = database.prepare(sql)
    const run = () => prepared.run(...bindings)
    return {
      bind: (...bind) => query(sql, bind),
      first: async () => prepared.get(...bindings) ?? null,
      all: async () => ({ results: prepared.all(...bindings) }),
      run,
    }
  }
  return {
    prepare: sql => query(sql, []),
    async batch(statements) {
      database.exec('BEGIN')
      try {
        const results = statements.map(statement => statement.run())
        database.exec('COMMIT')
        return results
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
    },
  }
}

const secret = {
  TARGET: 'https://probe.example.invalid/secret-path',
  WEBHOOK: 'https://notification.example.invalid/incoming',
}

function fixtureEnv() {
  return {
    UPTIMEFLARE_D1: fixtureDB(),
    BESZEL_HUB_URL: 'https://hub.example.invalid',
    BESZEL_UPTIME_TOKEN: 'fixture-token',
    BESZEL_UPTIME_SECRETS: JSON.stringify(secret),
    STATUS_PAGE_PASSWORD: 'viewer:fixture-only',
  }
}

const fixtures = {
  monitors: [{ id: 'test-http', method: 'GET', target: '${secret:TARGET}', name: '长名称 <script>alert(1)</script>' }],
  notification: { webhook: { url: '${secret:WEBHOOK}', payloadType: 'json', payload: { text: '$MSG' } } },
}

test('configuration validation rejects malformed records and unresolved references', () => {
  const config = revision => ({ version: 1, revision, config: fixtures })
  assert.throws(() => decodeEnvelope(config(1)), /referenced Worker secret/)
  assert.throws(() => decodeEnvelope(config(0), JSON.stringify(secret)))
  assert.throws(() => decodeEnvelope({
    ...config(2), config: { monitors: [{ id: 'tcp', name: 'tcp', method: 'TCP_PING', target: 'host:66000' }] },
  }), /Invalid URL|Invalid TCP port/)
  const parsed = decodeEnvelope({ ...config(3), publishedAt: 'test' }, JSON.stringify(secret))
  assert.equal(parsed.config.monitors[0].target, '${secret:TARGET}')
  assert.equal(parsed.revision, 3)
})

test('config revisions survive Hub errors; older revision is rejected and republished content can roll back', async t => {
  const env = fixtureEnv()
  let revision = 1
  let code = 200
  let config = fixtures
  t.mock.method(globalThis, 'fetch', async (_input, options) => {
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer fixture-token')
    return code === 200 ? Response.json({ version: 1, revision, config }) : new Response(null, { status: code })
  })
  assert.equal((await syncConfiguration(env)).status, 'applied')
  code = 304
  assert.equal((await syncConfiguration(env)).status, 'unchanged')
  code = 502
  assert.equal((await syncConfiguration(env)).config.revision, 1)
  code = 200
  revision = 2
  config = { monitors: [] }
  assert.equal((await syncConfiguration(env)).status, 'applied')
  revision = 1
  config = fixtures
  const rejected = await syncConfiguration(env)
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.config.config.monitors.length, 0)
  revision = 3
  assert.equal((await syncConfiguration(env)).config.config.monitors.length, 1)
})

test('HTTP checks, alerts and history continue during Hub outage and rejoin without revealing targets', async t => {
  const env = fixtureEnv()
  let hubAvailable = true
  let up = true
  const notifications = []
  const posts = []
  const now = Math.floor(Date.now() / 1000) - 180
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input)
    if (url.hostname === 'hub.example.invalid') {
      if (!hubAvailable) throw new Error('network interrupted')
      if (url.pathname.endsWith('/config')) return Response.json({ version: 1, revision: 1, config: fixtures })
      const observations = JSON.parse(options.body).observations
      posts.push(...observations)
      return Response.json({ accepted: observations.length })
    }
    if (url.hostname === 'cloudflare.com') return new Response('colo=TEST')
    if (url.href === secret.TARGET) return new Response('test', { status: up ? 200 : 503 })
    if (url.href === secret.WEBHOOK) {
      notifications.push(JSON.parse(options.body).text)
      return new Response('sent')
    }
    assert.fail('unexpected network access')
  })
  await checkMonitors(env, now * 1000)
  assert.equal((await readState(env)).latencyLen('test-http'), 1)
  hubAvailable = false
  up = false
  await checkMonitors(env, (now + 60) * 1000)
  assert.equal(notifications.length, 1)
  assert.match(notifications[0], /currently down/)
  assert.equal((await readState(env)).getIncident('test-http', 1).end, null)
  await checkMonitors(env, (now + 90) * 1000)
  assert.equal(notifications.length, 1)
  up = true
  await checkMonitors(env, (now + 120) * 1000)
  assert.equal(notifications.length, 2)
  assert.match(notifications[1], /is up/)
  hubAvailable = true
  await checkMonitors(env, (now + 180) * 1000)
  assert(posts.some(row => row.status === 'critical' && row.observedAt === new Date((now + 60) * 1000).toISOString()))
  assert(posts.some(row => row.details.kind === 'incident' && row.details.endedAt !== null))
  assert(!JSON.stringify(posts).includes('secret-path'))
  let response = await statusResponse(new Request('https://edge.example.invalid/api/data'), env)
  assert.equal(response.status, 401)
  const headers = { Authorization: 'Basic ' + Buffer.from(env.STATUS_PAGE_PASSWORD).toString('base64') }
  response = await statusResponse(new Request('https://edge.example.invalid/api/data', { headers }), env)
  assert.equal(response.status, 200)
  const publicData = await response.json()
  assert.equal(publicData.monitors['test-http'].up, true)
  assert(!JSON.stringify(publicData).includes('secret-path'))
  response = await statusResponse(new Request('https://edge.example.invalid/', { headers }), env)
  const html = await response.text()
  assert.match(html, /长名称 &lt;script&gt;/)
  assert(!html.includes('<script>'))
})

test('uptime denominator begins at first sample and handles true zero downtime', () => {
  assert.equal(percent([], 100), null)
  assert.equal(percent([{ start: [100], end: 100, error: ['dummy'] }], 100), null)
  assert.equal(percent([{ start: [100], end: 100, error: ['dummy'] }], 200), 100)
  assert.equal(percent([
    { start: [100], end: 100, error: ['dummy'] },
    { start: [120], end: 170, error: ['down'] },
  ], 200), 50)
})
