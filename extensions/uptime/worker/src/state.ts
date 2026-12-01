import type { Env } from '.'
import { CompactedMonitorStateWrapper, getFromStore } from './store'

const statePrefix = 'beszel:state:v1:'
const maxSegmentLength = 128_000

export async function readState(env: Env) {
  const rows = await env.UPTIMEFLARE_D1.prepare(
    'SELECT key, value FROM uptimeflare WHERE substr(key, 1, ?) = ? ORDER BY key',
  ).bind(statePrefix.length, statePrefix).all<{ key: string; value: string }>()
  for (const [index, row] of rows.results.entries()) {
    if (row.key !== statePrefix + String(index + 1).padStart(6, '0')) throw new Error('Missing uptime state segment')
  }
  const state = rows.results.length ? rows.results.map(row => row.value).join('') : await getFromStore(env, 'state')
  return new CompactedMonitorStateWrapper(state)
}

export async function writeState(env: Env, state: CompactedMonitorStateWrapper) {
  const json = state.getCompactedStateStr()
  const statements = [
    env.UPTIMEFLARE_D1.prepare('DELETE FROM uptimeflare WHERE substr(key, 1, ?) = ?')
      .bind(statePrefix.length, statePrefix),
  ]
  for (let start = 0; start < json.length;) {
    let end = Math.min(start + maxSegmentLength, json.length)
    if (end < json.length && /[\uD800-\uDBFF]/.test(json[end - 1])) end--
    const key = statePrefix + String(statements.length).padStart(6, '0')
    statements.push(env.UPTIMEFLARE_D1.prepare('INSERT INTO uptimeflare (key, value) VALUES (?, ?)').bind(key, json.slice(start, end)))
    start = end
  }
  await env.UPTIMEFLARE_D1.batch(statements)
}
