import type { Env } from '.'
import type { IncidentRecord } from '../../types/config'
import { isMaintained, secretMatches, storedConfiguration, type Configuration } from './config'
import { incidentsFor, iso, percent } from './publish'
import { readState } from './state'
import type { CompactedMonitorStateWrapper } from './store'

const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}
const escape = (value: unknown) => String(value).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
)
const safeLink = (value: string) => value.startsWith('/') && !value.startsWith('//') && !value.includes('\\') || /^https?:\/\//i.test(value)
const displayIncident = (incident: IncidentRecord) => ({
  start: incident.start,
  end: incident.end,
  // Historical records can contain an old target or a provider response with credentials.
  error: incident.error.map(() => 'Probe failed'),
})
const json = (value: unknown, status = 200) => Response.json(value, { status, headers })

function information(config: Configuration, state: CompactedMonitorStateWrapper, now: number) {
  return config.monitors.map(monitor => {
    const incident = incidentsFor(state, monitor.id).at(-1)
    const latency = state.latencyLen(monitor.id) ? state.getLastLatency(monitor.id) : null
    const up = latency ? incident?.end !== null : null
    const status: 'paused' | 'maintenance' | 'unavailable' | 'stale' | 'up' | 'down' = monitor.paused ? 'paused' : isMaintained(config, monitor.id, now) ? 'maintenance'
      : !latency ? 'unavailable' : now - latency.time > (config.kvWriteCooldownMinutes ?? 3) * 60 + 180
      ? 'stale' : up ? 'up' : 'down'
    return {
      monitor,
      status,
      up,
      latency: up === false && latency?.ping === 0 ? null : latency?.ping ?? null,
      location: latency?.loc ?? null,
      message: up === null ? 'No data' : up ? 'OK' : 'Probe failed',
    }
  })
}

const english = {
  title: 'UptimeFlare', status: 'Status', history: 'Incident history', planned: 'Scheduled maintenance',
  up: 'Operational', down: 'Unavailable', unavailable: 'No data', paused: 'Paused', maintenance: 'Maintenance',
  stale: 'Stale data', runtime: '90-day availability', latency: 'Recent response time', updated: 'Last updated',
  healthy: 'All monitored services operational', degraded: 'Service degradation', unknown: 'Monitoring data unavailable',
}
const chinese: typeof english = {
  title: 'UptimeFlare', status: '状态', history: '事件记录', planned: '计划维护',
  up: '正常', down: '不可用', unavailable: '未采集', paused: '已暂停', maintenance: '维护中',
  stale: '数据过期', runtime: '90 天可用率', latency: '近期响应时间', updated: '最近更新',
  healthy: '受监控服务正常', degraded: '服务异常', unknown: '暂无监测数据',
}

function render(request: Request, config: Configuration, state: CompactedMonitorStateWrapper, now: number) {
  const url = new URL(request.url)
  const zh = url.searchParams.get('lang') === 'zh' || /^zh\b/i.test(request.headers.get('Accept-Language') || '')
  const t = zh ? chinese : english
  const title = escape(config.page?.title ?? t.title)
  const favicon = config.page?.favicon ?? '/favicon.png'
  const logo = config.page?.logo ?? '/logo.svg'
  const monitorId = url.searchParams.get('id')
  const rows = information(config, state, now)
  const filtered = rows.filter(row => !monitorId || row.monitor.id === monitorId)
  const sections = new Map<string, string[]>()
  for (const { monitor, status, latency, location } of filtered) {
    const incidents = incidentsFor(state, monitor.id)
    const uptime = percent(incidents, now)
    const group = Object.entries(config.page?.group ?? {}).find(([, members]) => members.includes(monitor.id))?.[0] ?? ''
    const sectionsForGroup = sections.get(group) ?? []
    if (url.pathname === '/incidents') {
      const events = incidents.filter(incident => incident.error[0] !== 'dummy').reverse().map(incident =>
        `<li><time>${iso(incident.start[0])}</time> — ${incident.end === null ? escape(t.down) : `<time>${iso(incident.end)}</time>`}</li>`,
      ).join('')
      if (events) sectionsForGroup.push(`<article><h2>${escape(monitor.name)}</h2><ol>${events}</ol></article>`)
    } else {
      const bar = Array.from({ length: 90 }, (_, index) => {
        const day = Math.floor(now / 86400) * 86400 - (89 - index) * 86400
        const score = percent(incidents, Math.min(now, day + 86400), day)
        const classes = score === null ? 'unknown' : score === 100 ? 'good' : score > 0 ? 'degraded' : 'bad'
        const tooltip = iso(day).slice(0, 10) + ' ' + (score === null ? t.unavailable : score.toFixed(2) + '%')
        return `<span class="${classes}" title="${escape(tooltip)}"></span>`
      }).join('')
      const recent = monitor.hideLatencyChart ? [] : state.recentLatency(monitor.id, now - 2 * 3600, 120)
      const max = Math.max(1, ...recent.map(sample => sample.ping))
      const trend = recent.map(sample =>
        `<span class="good" style="height:${Math.max(1, (sample.ping / max) * 100)}%" title="${escape(iso(sample.time) + ' ' + sample.ping + ' ms')}"></span>`,
      ).join('')
      const link = monitor.statusPageLink && safeLink(monitor.statusPageLink)
        ? monitor.statusPageLink : '/?id=' + encodeURIComponent(monitor.id)
      sectionsForGroup.push(`<article><header><h2><a href="${escape(link)}">${escape(monitor.name)}</a></h2><strong class="${status === 'up' ? 'ok' : status === 'down' ? 'error' : ''}">${t[status]}</strong></header>
        ${monitor.tooltip ? `<p>${escape(monitor.tooltip)}</p>` : ''}
        <div class="bars" aria-label="${t.runtime}">${bar}</div>
        <p>${t.runtime} · ${uptime === null ? '—' : uptime.toFixed(2) + '%'}</p>
        ${monitor.hideLatencyChart ? '' : `<div class="bars latency" aria-label="${t.latency}">${trend}</div><p>${t.latency} · ${latency === null ? '—' : latency + ' ms'}${location ? ' · ' + escape(location) : ''}</p>`}
      </article>`)
    }
    sections.set(group, sectionsForGroup)
  }
  const links = (config.page?.links ?? []).filter(link => safeLink(link.link))
    .map(link => `<a href="${escape(link.link)}">${escape(link.label)}</a>`).join('')
  const windows = (config.maintenances ?? [])
    .filter(window => url.pathname === '/incidents' || window.end === undefined || new Date(window.end).getTime() / 1000 >= now)
    .filter(window => !monitorId || !window.monitors?.length || window.monitors.includes(monitorId))
    .map(window => `<article><h2>${escape(window.title ?? t.planned)}</h2><p><time>${new Date(window.start).toISOString()}</time>${
      window.end !== undefined ? ' — ' + new Date(window.end).toISOString() : ''
    }</p><p>${escape(window.body)}</p></article>`).join('')
  const content = Array.from(sections.entries()).filter(([, entries]) => entries.length)
    .map(([group, entries]) => (group ? `<h2>${escape(group)}</h2>` : '') + entries.join('')).join('')
  const countsLabel = rows.some(row => row.status === 'down') ? t.degraded
    : rows.some(row => row.status === 'up') ? t.healthy : t.unknown
  return new Response(`<!doctype html><html lang="${zh ? 'zh-CN' : 'en'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${title}</title>
    ${safeLink(favicon) ? `<link rel="icon" href="${escape(favicon)}">` : ''}
    <style>
    :root{color-scheme:light dark;font-family:system-ui,sans-serif}body{margin:0}main{max-width:820px;margin:auto;padding:20px}
    nav,header{display:flex;flex-wrap:wrap;align-items:center;gap:12px;justify-content:space-between}nav img{width:48px;height:48px}
    nav a,a{color:inherit}article{border:1px solid light-dark(#dedede,#414141);padding:16px 20px;border-radius:8px;margin-bottom:14px}
    h1{font-size:1.45rem}h2{font-size:1.12rem;margin:0}p{margin:10px 0 0;overflow-wrap:anywhere;white-space:pre-wrap}
    footer{padding:14px 0;font-size:.85rem}.ok{color:light-dark(#146e42,#5edd94)}.error{color:light-dark(#af2121,#ff8989)}
    .bars{margin-top:10px;display:flex;gap:2px;height:18px}.bars span{flex:1;border-radius:2px}.latency{height:42px;align-items:end}
    .good{background:#39a865}.degraded{background:#df9831}.bad{background:#d74848}.unknown{background:light-dark(#dedede,#515151)}
    </style><main><nav>${safeLink(logo) ? `<img alt="" src="${escape(logo)}">` : ''}<h1>${title}</h1>
    <a href="/">${t.status}</a><a href="/incidents">${t.history}</a>${links}</nav>
    ${url.pathname === '/incidents' ? `<h2>${t.history}</h2>` : `<article><h2>${countsLabel}</h2></article>`}
    ${windows}${content || `<p>${t.unavailable}</p>`}
    <footer>${state.data.lastUpdate ? t.updated + ' · ' + iso(state.data.lastUpdate) + '<br>' : ''}${
      config.page?.customFooter ? escape(config.page.customFooter) : 'Powered by <a href="https://github.com/lyc8503/UptimeFlare">UptimeFlare</a>'
    }</footer></main></html>`, { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } })
}

export async function statusResponse(request: Request, env: Env): Promise<Response> {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers })
  if (env.STATUS_PAGE_PASSWORD) {
    const bytes = new TextEncoder().encode(env.STATUS_PAGE_PASSWORD)
    const expected = 'Basic ' + btoa(String.fromCharCode(...bytes))
    if (!secretMatches(request.headers.get('Authorization'), expected)) {
      return new Response(null, { status: 401, headers: { ...headers, 'WWW-Authenticate': 'Basic realm="UptimeFlare", charset="UTF-8"' } })
    }
  }
  const { pathname, searchParams } = new URL(request.url)
  if (env.ASSETS && ['/favicon.png', '/logo.svg'].includes(pathname)) {
    return env.ASSETS.fetch(request)
  }
  if (!['/', '/incidents', '/api/data', '/api/badge', '/api/history'].includes(pathname)) {
    return new Response(null, { status: 404, headers })
  }
  try {
    const config = (await storedConfiguration(env))?.config ?? { monitors: [] }
    const state = await readState(env)
    const now = Math.floor(Date.now() / 1000)
    const rows = information(config, state, now)
    if (pathname === '/api/data') {
      const monitors = Object.fromEntries(rows.map(({ monitor, ...data }) => [monitor.id, data]))
      return json({ up: rows.filter(row => row.up === true).length, down: rows.filter(row => row.up === false).length,
        updatedAt: state.data.lastUpdate, monitors, maintenances: config.maintenances ?? [] })
    }
    if (pathname === '/api/badge') {
      const id = searchParams.get('id')
      const row = rows.find(entry => entry.monitor.id === id)
      const up = row?.up ?? null
      return json({
        schemaVersion: 1, label: searchParams.get('label') ?? id ?? 'UptimeFlare',
        message: up === null ? 'No data' : up ? searchParams.get('up') ?? 'UP' : searchParams.get('down') ?? 'DOWN',
        color: up === null ? 'lightgrey' : up ? searchParams.get('colorUp') ?? 'brightgreen' : searchParams.get('colorDown') ?? 'red',
        ...(up === null ? { isError: true } : {}),
      }, id ? row ? 200 : 404 : 400)
    }
    if (pathname === '/api/history') {
      const id = searchParams.get('id')
      if (!id || !rows.some(row => row.monitor.id === id)) return json({ error: 'Unknown monitor' }, 404)
      const since = Math.max(0, Number(searchParams.get('since')) || 0)
      const limit = Math.min(2000, Math.max(1, Number(searchParams.get('limit')) || 200))
      const latency = state.recentLatency(id, since, limit)
      const incidents = incidentsFor(state, id).filter(incident => incident.error[0] !== 'dummy').map(displayIncident)
      return json({ latency, incidents, nextSince: latency.length === limit ? latency.at(-1)!.time + 1 : null })
    }
    const response = render(request, config, state, now)
    return request.method === 'HEAD' ? new Response(null, { headers: response.headers }) : response
  } catch {
    return json({ error: 'Monitoring data unavailable' }, 503)
  }
}
