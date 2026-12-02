import { z } from 'zod'
import type { Env } from '.'
import type { WorkerConfig } from '../../types/config'
import { getFromStore, setToStore } from './store'

const identifier = z.string().regex(/^[a-zA-Z0-9_.-]{1,120}$/)
const label = z.string().min(1).max(300)
const httpMethods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE', 'CONNECT']
const timestamp = z.union([z.number().int().nonnegative(), z.string().min(1)])
  .refine(value => Number.isFinite(new Date(value).getTime()))
const headers = z.record(z.string(), z.union([z.string(), z.number()]))
const monitor = z.strictObject({
  id: identifier,
  name: label,
  method: z.string().transform(method => method.toUpperCase())
    .refine(method => method === 'TCP_PING' || httpMethods.includes(method)),
  target: z.string().min(1).max(4096),
  tooltip: z.string().max(4000).optional(),
  statusPageLink: z.string().max(4096).optional(),
  hideLatencyChart: z.boolean().optional(),
  expectedCodes: z.array(z.number().int().min(100).max(599)).min(1).max(500).optional(),
  timeout: z.number().int().min(1).max(65_535).optional(),
  headers: headers.optional(),
  body: z.string().max(65536).optional(),
  responseKeyword: z.string().max(4096).optional(),
  responseForbiddenKeyword: z.string().max(4096).optional(),
  checkProxy: z.string().max(4096).optional(),
  checkProxyFallback: z.boolean().optional(),
  systemId: identifier.optional(),
  paused: z.boolean().optional(),
})
const maintenance = z.strictObject({
  monitors: z.array(identifier).optional(),
  title: label.optional(),
  body: z.string().max(16000),
  start: timestamp,
  end: timestamp.optional(),
  color: z.string().max(40).optional(),
}).refine(window => window.end === undefined || new Date(window.end) >= new Date(window.start))
const webhook = z.strictObject({
  url: z.string().min(1).max(4096),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH']).optional(),
  headers: headers.optional(),
  payloadType: z.enum(['param', 'json', 'x-www-form-urlencoded']),
  payload: z.record(z.string(), z.json()),
  timeout: z.number().int().min(1).max(30000).optional(),
})
const page = z.strictObject({
  title: label.optional(),
  links: z.array(z.strictObject({ link: z.string(), label, highlight: z.boolean().optional() })).optional(),
  group: z.record(z.string(), z.array(identifier)).optional(),
  favicon: z.string().optional(),
  logo: z.string().optional(),
  maintenances: z.strictObject({ upcomingColor: z.string().optional() }).optional(),
  customFooter: z.string().max(16000).optional(),
})
const notification = z.strictObject({
  webhook: z.union([webhook, z.array(webhook).max(10)]).optional(),
  timeZone: z.string().refine(value => {
    try { new Intl.DateTimeFormat('en', { timeZone: value }); return true } catch { return false }
  }).optional(),
  gracePeriod: z.number().nonnegative().max(1440).optional(),
  skipNotificationIds: z.array(identifier).optional(),
  skipErrorChangeNotification: z.boolean().optional(),
})
const envelope = z.object({
  version: z.literal(1),
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  config: z.strictObject({
    monitors: z.array(monitor).max(200).refine(monitors => new Set(monitors.map(m => m.id)).size === monitors.length),
    maintenances: z.array(maintenance).max(500).optional(),
    notification: notification.optional(),
    notificationRef: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).optional(),
    page: page.optional(),
    latencyRetentionHours: z.number().int().min(1).max(720).optional(),
    kvWriteCooldownMinutes: z.number().int().min(1).max(1440).optional(),
  }),
})

export type Envelope = z.infer<typeof envelope>
export type Configuration = Envelope['config']
export type SyncStatus = 'applied' | 'unchanged' | 'unavailable' | 'rejected'
export const configurationKey = 'beszel:configuration:v1'

const secretPattern = /\$\{secret:([A-Za-z_][A-Za-z0-9_]{0,79})\}/g

function substitute(value: unknown, secrets: Record<string, string>): unknown {
  if (typeof value === 'string') {
    return value.replace(secretPattern, (_reference, name: string) => {
      if (!Object.hasOwnProperty.call(secrets, name) || typeof secrets[name] !== 'string') {
        throw new Error('A referenced Worker secret is missing')
      }
      return secrets[name]
    })
  }
  if (Array.isArray(value)) return value.map(entry => substitute(entry, secrets))
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, substitute(entry, secrets)]))
  }
  return value
}

function httpURL(value: string): URL {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Expected an HTTP or HTTPS URL without userinfo')
  }
  return url
}

export function resolveConfiguration(config: Configuration, secretsJSON?: string): Configuration {
  const secrets = z.record(z.string(), z.string()).parse(JSON.parse(secretsJSON || '{}'))
  if (config.notification && config.notificationRef) throw new Error('Specify one notification source')
  const notificationConfig = config.notificationRef
    ? notification.parse(JSON.parse(secrets[config.notificationRef] || 'null'))
    : config.notification
  const resolved = {
    ...config,
    monitors: config.monitors.map(({ target, headers, body, responseKeyword, responseForbiddenKeyword, checkProxy, ...publicFields }) => ({
      ...publicFields,
      target: substitute(target, secrets) as string,
      headers: substitute(headers, secrets) as typeof headers,
      body: substitute(body, secrets) as typeof body,
      responseKeyword: substitute(responseKeyword, secrets) as typeof responseKeyword,
      responseForbiddenKeyword: substitute(responseForbiddenKeyword, secrets) as typeof responseForbiddenKeyword,
      checkProxy: substitute(checkProxy, secrets) as typeof checkProxy,
    })),
    notification: substitute(notificationConfig, secrets) as Configuration['notification'],
  }
  for (const candidate of resolved.monitors) {
    if (candidate.method === 'TCP_PING') {
      if (candidate.target.startsWith('tcp://')) candidate.target = candidate.target.slice(6)
      const endpoint = new URL('https://' + candidate.target)
      if (!/^\[.*\]:\d+$|^[^\s/?#:@]+:\d+$/.test(candidate.target) || endpoint.username || endpoint.password) {
        throw new Error('TCP monitors require hostname:port or [IPv6]:port')
      }
      const port = Number(candidate.target.split(':').at(-1))
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid TCP port')
    } else {
      httpURL(candidate.target)
      if (candidate.body !== undefined && ['GET', 'HEAD'].includes(candidate.method)) {
        throw new Error('GET and HEAD cannot carry a request body')
      }
    }
    if (candidate.checkProxy && !/^worker:\/\/[a-z]+[a-z0-9]*$/.test(candidate.checkProxy)
      && !candidate.checkProxy.startsWith('globalping://')) {
      if (httpURL(candidate.checkProxy).protocol !== 'https:') throw new Error('Check proxies require HTTPS')
    }
    new Headers(candidate.headers as Record<string, string> | undefined)
  }
  const webhooks = resolved.notification?.webhook
  for (const candidate of webhooks === undefined ? [] : Array.isArray(webhooks) ? webhooks : [webhooks]) {
    const url = httpURL(candidate.url)
    if (url.protocol !== 'https:') throw new Error('Notification webhooks require HTTPS')
    new Headers(candidate.headers as Record<string, string> | undefined)
  }
  return resolved
}

export function decodeEnvelope(input: unknown, secretsJSON?: string): Envelope {
  const parsed = envelope.parse(input)
  resolveConfiguration(parsed.config, secretsJSON)
  return parsed
}

export function hubRequest(env: Env, path: string, options?: RequestInit): Promise<Response> {
  if (!env.BESZEL_HUB_URL || !env.BESZEL_UPTIME_TOKEN) throw new Error('Hub connection unconfigured')
  const base = new URL(env.BESZEL_HUB_URL)
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
    throw new Error('Expected HTTPS Hub base URL')
  }
  const url = base.href.replace(/\/$/, '') + '/api/personal/v1/uptime/' + path
  const requestHeaders = new Headers(options?.headers)
  requestHeaders.set('Authorization', 'Bearer ' + env.BESZEL_UPTIME_TOKEN)
  requestHeaders.set('User-Agent', 'Beszel-Personal-Uptime/1.0')
  return fetch(url, { ...options, headers: requestHeaders, signal: AbortSignal.timeout(5000), redirect: 'error' })
}

export async function storedConfiguration(env: Env): Promise<Envelope | null> {
  const raw = await getFromStore(env, configurationKey)
  return raw === null ? null : envelope.parse(JSON.parse(raw))
}

export async function syncConfiguration(env: Env): Promise<{ config: Envelope | null; status: SyncStatus }> {
  const previous = await storedConfiguration(env)
  let response: Response
  try {
    response = await hubRequest(env, 'config', {
      headers: previous ? { 'If-None-Match': '"' + previous.revision + '"' } : undefined,
    })
  } catch {
    return { config: previous, status: 'unavailable' }
  }
  if (response.status === 304 && previous) return { config: previous, status: 'unchanged' }
  if (!response.ok) return { config: previous, status: 'unavailable' }

  let candidate: Envelope
  try {
    const body = await response.text()
    if (body.length > 512 * 1024) throw new Error('Configuration is too large')
    candidate = decodeEnvelope(JSON.parse(body), env.BESZEL_UPTIME_SECRETS)
    if (previous && candidate.revision <= previous.revision) {
      const same = JSON.stringify(candidate) === JSON.stringify(previous)
      return { config: previous, status: same ? 'unchanged' : 'rejected' }
    }
  } catch {
    return { config: previous, status: 'rejected' }
  }
  try {
    await setToStore(env, configurationKey, JSON.stringify(candidate))
  } catch {
    return { config: previous, status: 'unavailable' }
  }
  return { config: candidate, status: 'applied' }
}

export const bootstrapConfig: WorkerConfig = { monitors: [] }

export function isMaintained(config: Configuration, monitorId: string, time: number) {
  const now = new Date(time * 1000)
  return (config.maintenances ?? []).some(window =>
    (!window.monitors?.length || window.monitors.includes(monitorId)) &&
    now >= new Date(window.start) && (window.end === undefined || now <= new Date(window.end)),
  )
}

export function secretMatches(actual: string | null, expected: string): boolean {
  if (actual === null || actual.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}
