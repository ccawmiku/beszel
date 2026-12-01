import type { Env } from '.'
import type { IncidentRecord } from '../../types/config'
import { getFromStore, setToStore, type CompactedMonitorStateWrapper } from './store'
import { hubRequest, isMaintained, type Envelope, type SyncStatus } from './config'

const cursorKey = 'beszel:publish:v1'
const activeKey = 'beszel:active-series:v1'
const batchSize = 200
const ninetyDays = 90 * 86400

type Status = 'ok' | 'warning' | 'critical' | 'unavailable' | 'paused' | 'maintenance'
type Cursor = { time: number; key: string }
type Observation = {
  key: string
  systemId?: string
  observedAt: string
  label: string
  status: Status
  details: object
}

export const iso = (seconds: number) => new Date(seconds * 1000).toISOString()
const byCursor = (a: Cursor, b: Cursor) => a.time - b.time || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)

export function incidentsFor(state: CompactedMonitorStateWrapper, monitorId: string) {
  const records: IncidentRecord[] = []
  for (let index = 0; index < state.incidentLen(monitorId); index++) {
    records.push(state.getIncident(monitorId, index))
  }
  return records
}

export function percent(incidents: IncidentRecord[], asOf: number, from = asOf - ninetyDays) {
  if (!incidents.length) return null
  const start = Math.max(from, incidents[0].start[0])
  if (start >= asOf) return null
  const downtime = incidents.reduce(
    (sum, incident) => sum + Math.max(0, Math.min(asOf, incident.end ?? asOf) - Math.max(start, incident.start[0])),
    0,
  )
  return 100 * Math.max(0, 1 - downtime / (asOf - start))
}

function summary(state: CompactedMonitorStateWrapper, config: Envelope, now: number) {
  return config.config.monitors.map(monitor => {
    const hasLatency = state.latencyLen(monitor.id) > 0
    const latency = hasLatency ? state.getLastLatency(monitor.id) : null
    const incidents = incidentsFor(state, monitor.id)
    const last = incidents.at(-1)
    const open = last?.end === null
    const status: Status = monitor.paused ? 'paused'
      : isMaintained(config.config, monitor.id, now) ? 'maintenance'
      : !latency ? 'unavailable' : open ? 'critical' : 'ok'
    return {
      key: monitor.id,
      systemId: monitor.systemId,
      observedAt: iso(now),
      label: monitor.name,
      status,
      details: {
        kind: 'monitor',
        monitorId: monitor.id,
        revision: config.revision,
        latencyMs: open && latency?.ping === 0 ? null : latency?.ping ?? null,
        location: latency?.loc ?? null,
        lastCheckedAt: latency ? iso(latency.time) : null,
        uptime90dPercent: latency ? percent(incidents, latency.time) : null,
        incidentStartedAt: last && last.error[0] !== 'dummy' ? iso(last.start[0]) : null,
        incidentEndedAt: last && last.error[0] !== 'dummy' && last.end !== null ? iso(last.end) : null,
      },
    } satisfies Observation
  })
}

function backlog(state: CompactedMonitorStateWrapper, config: Envelope, cursor: Cursor, now: number) {
  const candidates: { cursor: Cursor; observation: Observation }[] = []
  const keepFrom = now - (config.config.latencyRetentionHours ?? 720) * 3600
  for (const monitor of config.config.monitors) {
    const incidents = incidentsFor(state, monitor.id)
    const samples = state.recentLatency(monitor.id, Math.max(keepFrom, cursor.time), batchSize + 1)
    for (const sample of samples) {
      // The current check is represented by a richer monitor summary.
      if (sample.time >= now) continue
      const key = monitor.id
      const position = { time: sample.time, key }
      if (byCursor(position, cursor) <= 0) continue
      const down = incidents.some(incident => incident.start[0] <= sample.time && (incident.end === null || incident.end > sample.time))
      candidates.push({
        cursor: position,
        observation: {
          key, systemId: monitor.systemId, label: monitor.name, observedAt: iso(sample.time),
          status: down ? 'critical' : 'ok',
          details: {
            kind: 'monitor', backfill: true, monitorId: monitor.id, latencyMs: down && sample.ping === 0 ? null : sample.ping,
            location: sample.loc, lastCheckedAt: iso(sample.time),
          },
        },
      })
    }
    for (const incident of incidents) {
      if (incident.error[0] === 'dummy') continue
      const key = 'incident:' + monitor.id + ':' + incident.start[0]
      const time = incident.end ?? incident.start.at(-1)!
      const position = { time, key }
      if (time < now - ninetyDays || byCursor(position, cursor) <= 0) continue
      candidates.push({
        cursor: position,
        observation: {
          key, systemId: monitor.systemId, label: monitor.name, observedAt: iso(time),
          status: incident.end === null ? 'critical' : 'ok',
          details: {
            kind: 'incident', monitorId: monitor.id, startedAt: iso(incident.start[0]),
            endedAt: incident.end === null ? null : iso(incident.end),
            changes: incident.start.slice(0, 120).map(at => ({ at: iso(at) })),
            changeCount: incident.start.length,
          },
        },
      })
    }
  }
  return candidates.sort((a, b) => byCursor(a.cursor, b.cursor)).slice(0, batchSize)
}

async function send(env: Env, observations: Observation[]) {
  for (let from = 0; from < observations.length; from += batchSize) {
    const response = await hubRequest(env, 'observations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 1, observations: observations.slice(from, from + batchSize) }),
    })
    const expected = Math.min(batchSize, observations.length - from)
    if (!response.ok || (await response.json<{ accepted: number }>()).accepted !== expected) {
      throw new Error('Hub rejected uptime observations')
    }
  }
}

export async function publish(
  env: Env, state: CompactedMonitorStateWrapper, config: Envelope | null, sync: SyncStatus, now: number,
) {
  if (!env.BESZEL_HUB_URL || !env.BESZEL_UPTIME_TOKEN) return
  const synchronization: Observation = {
    key: 'configuration', observedAt: iso(now), label: 'Configuration',
    status: sync === 'applied' || sync === 'unchanged' ? 'ok' : 'warning',
    details: { kind: 'configuration', revision: config?.revision ?? 0, synchronization: sync },
  }
  if (!config) {
    await send(env, [synchronization])
    return
  }
  const active = summary(state, config, now)
  const makeKey = (row: { key: string; systemId?: string }) => JSON.stringify([row.key, row.systemId ?? ''])
  const activeKeys = new Set(active.map(makeKey))
  const stored = await getFromStore(env, activeKey)
  const previous: { key: string; systemId?: string; label: string }[] = stored === null ? [] : JSON.parse(stored)
  const retired: Observation[] = previous.filter(row => !activeKeys.has(makeKey(row))).map(row => ({
    ...row, observedAt: iso(now), status: 'unavailable', details: { kind: 'monitor', retired: true },
  }))
  await send(env, [synchronization, ...active, ...retired])
  if (retired.length || previous.length !== active.length) {
    await setToStore(env, activeKey, JSON.stringify(active.map(({ key, systemId, label }) => ({ key, systemId, label }))))
  }
  const saved = await getFromStore(env, cursorKey)
  const cursor: Cursor = saved === null ? { time: 0, key: '' } : JSON.parse(saved)
  const batch = backlog(state, config, cursor, now)
  if (!batch.length) return
  await send(env, batch.map(entry => entry.observation))
  // Replays are safe if the Hub commits a batch and the cursor write fails.
  await setToStore(env, cursorKey, JSON.stringify(batch.at(-1)!.cursor))
}
