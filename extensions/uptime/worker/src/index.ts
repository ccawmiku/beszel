import { DurableObject } from 'cloudflare:workers'
import { MonitorTarget } from '../../types/config'
import { bootstrapConfig, resolveConfiguration, secretMatches, syncConfiguration } from './config'
import { doMonitor, getStatus } from './monitor'
import { formatAndNotify, getWorkerLocation } from './util'
import { readState, writeState } from './state'
import { publish } from './publish'
import { statusResponse } from './status'
import pLimit from 'p-limit'

export interface Env {
  REMOTE_CHECKER_DO: DurableObjectNamespace<RemoteChecker>
  UPTIMEFLARE_D1: D1Database
  ASSETS?: Fetcher
  MONITOR_RUNNER_DO: DurableObjectNamespace<MonitorRunner>
  BESZEL_HUB_URL?: string
  BESZEL_UPTIME_TOKEN?: string
  BESZEL_UPTIME_SECRETS?: string
  MANUAL_CHECK_TOKEN?: string
  STATUS_PAGE_PASSWORD?: string
}

const Worker = {
  async scheduled(event: ScheduledEvent, env: Env): Promise<void> {
    await runner(env).run(event.scheduledTime)
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname
    if (path === '/check' || (path === '/' && request.method === 'POST')) {
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
      if (!env.MANUAL_CHECK_TOKEN || !secretMatches(request.headers.get('Authorization'), 'Bearer ' + env.MANUAL_CHECK_TOKEN)) {
        return new Response('Unauthorized', { status: 401 })
      }
      try {
        await runner(env).run(Date.now())
        return new Response('Manual check completed successfully')
      } catch {
        return new Response('Check failed', { status: 500 })
      }
    }
    return statusResponse(request, env)
  },
}

function runner(env: Env) {
  return env.MONITOR_RUNNER_DO.get(env.MONITOR_RUNNER_DO.idFromName('uptimeflare'))
}

export async function checkMonitors(env: Env, scheduledTime: number): Promise<void> {
    const { config, status: syncStatus } = await syncConfiguration(env)
    const runtime = config ? resolveConfiguration(config.config, env.BESZEL_UPTIME_SECRETS) : { monitors: [] }
    const workerConfig = { ...bootstrapConfig, ...runtime }
    const monitors = workerConfig.monitors.filter(monitor => !monitor.paused)
    const workerLocation = monitors.length ? (await getWorkerLocation().catch(() => undefined)) || 'ERROR' : 'ERROR'
    const state = await readState(env)
    if (monitors.length === 0) {
      await publish(env, state, config, syncStatus, Math.floor(scheduledTime / 1000)).catch(() => {})
      return
    }
    state.data.overallDown = 0
    state.data.overallUp = 0

    let statusChanged = false
    const currentTimeSecond = Math.floor(Math.min(scheduledTime, Date.now()) / 1000)
    if (currentTimeSecond <= state.data.lastUpdate) return

    // Parallel check multiple monitors
    // Max concurrent connection is 6 limited by Cloudflare Workers, we use 5 here to be safe
    type CheckResult = { id: string; location: string; status: { ping: number; up: boolean; err: string } }
    let checkQueue: Promise<CheckResult>[] = []
    const checkResult = new Map<string, CheckResult>();
    const limit = pLimit(5);
    for (const monitor of monitors) {
      checkQueue.push(limit(() => doMonitor(monitor, workerLocation, env)))
    }
    for (const result of await Promise.all(checkQueue)) {
      checkResult.set(result.id, result)
    }

    // Update each monitor's state based on check results
    for (const monitor of monitors) {
      console.log(`Processing monitor result: ${monitor.name} (${monitor.id})`)

      let monitorStatusChanged = false
      const { location: checkLocation, status } = checkResult.get(monitor.id)!

      // Update counters
      status.up ? state.data.overallUp++ : state.data.overallDown++

      // Update incidents
      // Create a dummy incident to store the start time of the monitoring and simplify logic
      if (state.incidentLen(monitor.id) === 0) {
        state.appendIncident(monitor.id, {
          start: [currentTimeSecond],
          end: currentTimeSecond,
          error: ['dummy'],
        })
        monitorStatusChanged = true
      }

      // Then lastIncident here must not be null
      let lastIncident = state.getIncident(monitor.id, state.incidentLen(monitor.id) - 1)

      if (status.up) {
        // Current status is up
        // close existing incident if any
        if (lastIncident.end === null) {
          lastIncident.end = currentTimeSecond
          // write back the modified last incident
          state.setIncident(monitor.id, state.incidentLen(monitor.id) - 1, lastIncident)

          monitorStatusChanged = true
          try {
            if (
              // grace period not set OR ...
              workerConfig.notification?.gracePeriod === undefined ||
              // only when we have sent a notification for DOWN status, we will send a notification for UP status (within 30 seconds of possible drift)
              currentTimeSecond - lastIncident.start[0] >=
                (workerConfig.notification.gracePeriod + 1) * 60 - 30
            ) {
              await formatAndNotify(runtime, monitor, true, lastIncident.start[0], currentTimeSecond, 'OK')
            } else {
              console.log(
                `grace period (${workerConfig.notification?.gracePeriod}m) not met, skipping webhook UP notification for ${monitor.name}`
              )
            }

            console.log('Calling config onStatusChange callback...')
            await workerConfig.callbacks?.onStatusChange?.(
              env,
              monitor,
              true,
              lastIncident.start[0],
              currentTimeSecond,
              'OK'
            )
          } catch (e) {
            console.log('Error calling callback: ')
            console.log(e)
          }
        }
      } else {
        // Current status is down
        // open new incident if not already open
        if (lastIncident.end !== null) {
          state.appendIncident(monitor.id, {
            start: [currentTimeSecond],
            end: null,
            error: [status.err],
          })
          monitorStatusChanged = true
        } else if (lastIncident.end === null && lastIncident.error.slice(-1)[0] !== status.err) {
          // append if the error message changes
          lastIncident.start.push(currentTimeSecond)
          lastIncident.error.push(status.err)

          // write back the modified last incident
          state.setIncident(monitor.id, state.incidentLen(monitor.id) - 1, lastIncident)
          monitorStatusChanged = true
        }

        const currentIncident = state.getIncident(monitor.id, state.incidentLen(monitor.id) - 1)
        try {
          if (
            // monitor status changed AND...
            (monitorStatusChanged &&
              // grace period not set OR ...
              (workerConfig.notification?.gracePeriod === undefined ||
                // have sent a notification for DOWN status
                currentTimeSecond - currentIncident.start[0] >=
                  (workerConfig.notification.gracePeriod + 1) * 60 - 30)) ||
            // grace period is set AND...
            (workerConfig.notification?.gracePeriod !== undefined &&
              // grace period is met
              currentTimeSecond - currentIncident.start[0] >=
                workerConfig.notification.gracePeriod * 60 - 30 &&
              currentTimeSecond - currentIncident.start[0] <
                workerConfig.notification.gracePeriod * 60 + 30)
          ) {
            if (
              currentIncident.start[0] !== currentTimeSecond &&
              workerConfig.notification?.skipErrorChangeNotification
            ) {
              console.log(
                'Skipping notification for following error reason change due to user config'
              )
            } else {
              await formatAndNotify(
                runtime,
                monitor,
                false,
                currentIncident.start[0],
                currentTimeSecond,
                'Probe failed'
              )
            }
          } else {
            console.log(
              `Grace period (${workerConfig.notification
                ?.gracePeriod}m) not met or no change (currently down for ${
                currentTimeSecond - currentIncident.start[0]
              }s, changed ${monitorStatusChanged}), skipping webhook DOWN notification for ${
                monitor.name
              }`
            )
          }

          if (monitorStatusChanged) {
            console.log('Calling config onStatusChange callback...')
            await workerConfig.callbacks?.onStatusChange?.(
              env,
              monitor,
              false,
              currentIncident.start[0],
              currentTimeSecond,
              status.err
            )
          }
        } catch (e) {
          console.log('Error calling callback: ')
          console.log(e)
        }

        try {
          console.log('Calling config onIncident callback...')
          await workerConfig.callbacks?.onIncident?.(
            env,
            monitor,
            currentIncident.start[0],
            currentTimeSecond,
            status.err
          )
        } catch (e) {
          console.log('Error calling callback: ')
          console.log(e)
        }
      }

      // append to latency data
      state.appendLatency(monitor.id, {
        loc: checkLocation,
        ping: Math.max(0, Math.min(65_535, Math.round(status.ping))) || 0,
        time: currentTimeSecond,
      })

      // discard old data
      while (
        state.latencyLen(monitor.id) > 0 &&
        state.getFirstLatency(monitor.id).time < currentTimeSecond - (runtime.latencyRetentionHours ?? 720) * 3600
      ) {
        state.unshiftLatency(monitor.id)
      }

      // discard old incidents
      while (
        state.incidentLen(monitor.id) > 0 &&
        state.getIncident(monitor.id, 0).end &&
        state.getIncident(monitor.id, 0).end! < currentTimeSecond - 90 * 24 * 60 * 60
      ) {
        state.shiftIncident(monitor.id)
      }

      if (
        state.incidentLen(monitor.id) === 0 ||
        (state.getIncident(monitor.id, 0).start[0] > currentTimeSecond - 90 * 24 * 60 * 60 &&
          state.getIncident(monitor.id, 0).error[0] != 'dummy')
      ) {
        // put the dummy incident back
        state.unshiftIncident(monitor.id, {
          start: [currentTimeSecond - 90 * 24 * 60 * 60],
          end: currentTimeSecond - 90 * 24 * 60 * 60,
          error: ['dummy'],
        })
      }

      statusChanged ||= monitorStatusChanged
    }

    console.log(
      `statusChanged: ${statusChanged}, lastUpdate: ${state.data.lastUpdate}, currentTime: ${currentTimeSecond}`
    )
    // Update state
    // Allow for a cooldown period before writing to storage
    if (
      statusChanged ||
      currentTimeSecond - state.data.lastUpdate >=
        (workerConfig.kvWriteCooldownMinutes ?? 3) * 60 - 10 // Allow for 10 seconds of clock drift
    ) {
      console.log('Updating state...')
      state.data.lastUpdate = currentTimeSecond
      await writeState(env, state)
    } else {
      console.log('Skipping state update due to cooldown period.')
    }
    await publish(env, state, config, syncStatus, currentTimeSecond).catch(() => {
      console.warn('Could not publish uptime observations to Beszel')
    })
}

export default Worker

// Serialize scheduled and manual checks before reading or modifying D1 history.
export class MonitorRunner extends DurableObject<Env> {
  private current: Promise<void> = Promise.resolve()

  run(time: number): Promise<void> {
    const run = this.current.then(() => checkMonitors(this.env, time))
    this.current = run.catch(() => {})
    return run
  }
}

export class RemoteChecker extends DurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
  }

  async getLocationAndStatus(
    monitor: MonitorTarget
  ): Promise<{ location: string; status: { ping: number; up: boolean; err: string } }> {
    const colo = (await getWorkerLocation()) as string
    console.log(`Running remote checker (DurableObject) at ${colo}...`)
    const status = await getStatus(monitor)
    return {
      location: colo,
      status: status,
    }
  }

  async kill() {
    // Throwing an error in `blockConcurrencyWhile` will terminate the Durable Object instance
    // https://developers.cloudflare.com/durable-objects/api/state/#blockconcurrencywhile
    this.ctx.blockConcurrencyWhile(async () => {
      throw 'killed'
    })
  }
}
