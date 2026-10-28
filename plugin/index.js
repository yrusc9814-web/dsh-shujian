/**
 * Shujian (书见) DSH plugin — Host half (Step 1 skeleton).
 *
 * Scope of this step is deliberately narrow: prove that a packaged third-party
 * plugin can install into the profile, appear in the web UI, and talk to its
 * Host half over the official shared `/api` carrier. Step 2 adds this profile's
 * SQLite database and its stable owner; there is still no book, AI or exercise
 * logic here.
 *
 * Transport note (rc.2): `connection.rpc.handle(channel, handler)` cannot be
 * used from a third-party plugin in the shipped web composition — its internal
 * `owner.effect(() => owner.webServer.register(route))` reads `webServer`
 * through the connection plugin's own shadow context and throws
 * `cannot get property "webServer" without inject`. The officially supported
 * alternative on the same service is `connection.fetch.register`, an exact
 * Fetch route on the shared `/api` channel. That is what this plugin uses; the
 * browser half still calls the documented `ctx.connection.rpc.call(...)`.
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeDatabase, openDatabase } from './db.js'
import { createShujianHost, hostAssetRoot, DshAi } from './dist/host.cjs'
export { Config } from './dist/config.js'

/** Stable identity. Kept in sync with package.json by the acceptance script. */
const PLUGIN_NAME = '@shujian/dsh-plugin'
const PLUGIN_VERSION = '0.1.0'

/** Logical endpoints; each is an exact Fetch route directly under /api. */
const PREFIX = 'shujian'
const PING_ENDPOINT = `${PREFIX}/ping`
const DELAY_ENDPOINT = `${PREFIX}/delay-ping`
const STATE_ENDPOINT = `${PREFIX}/state`
const DB_ENDPOINT = `${PREFIX}/db`
const PING_PATH = `/api/${PING_ENDPOINT}`
const DELAY_PATH = `/api/${DELAY_ENDPOINT}`
const STATE_PATH = `/api/${STATE_ENDPOINT}`
const DB_PATH = `/api/${DB_ENDPOINT}`

/** Upper bound on one delayed ping; a caller cancel is what the probe exercises. */
const DELAY_CAP_MS = 15000

/** One random id per module load, so a re-apply after disable is observable. */
const instanceId = randomUUID()
const appliedAt = new Date().toISOString()

/** Host-observable bookkeeping, read back through the `state` endpoint. */
const counters = {
  applyCount: 0,
  disposeCount: 0,
  routesRegistered: 0,
  routesDisposed: 0,
  pingCount: 0,
  lastPing: null,
  delayActive: 0,
  delayLast: null,
  delayRecords: [],
  lastDisposedAt: null,
}

/**
 * This profile's database. `ready` flips only after migrations and the owner
 * row succeed; until then the snapshot reports `status: "initializing"` and
 * the database routes answer `not-ready`. A failed init keeps `error` and
 * never deletes the file.
 */
const database = {
  status: 'starting',
  ready: false,
  error: null,
  profileDir: null,
  paths: null,
  owner: null,
  appliedMigrations: null,
  handle: null,
}

/** In-flight delayed pings, released on plugin disposal. */
const inFlight = new Set()

/** Where the lifecycle journal lives; evidence, not product data. */
const journalPath = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'shujian-plugin', 'lifecycle.jsonl')

/** Append one lifecycle line; journal failure never breaks the plugin. */
function journal(event, detail = {}) {
  try {
    mkdirSync(join(journalPath, '..'), { recursive: true })
    appendFileSync(journalPath, `${JSON.stringify({
      at: new Date().toISOString(), event, instanceId, plugin: PLUGIN_NAME, version: PLUGIN_VERSION, pid: process.pid, ...detail,
    })}\n`, 'utf8')
  } catch { /* journal is best effort */ }
}

/**
 * Wait until a signal aborts or the cap elapses.
 * @param {AbortSignal} signal - request signal (caller disconnect).
 * @param {AbortController} local - plugin-owned controller, aborted on dispose.
 * @param {number} capMs - longest wait before a normal timeout result.
 * @returns {Promise<'signal-aborted'|'disposed'|'timeout'>}
 */
function waitForAbortOrCap(signal, local, capMs) {
  if (signal.aborted) return Promise.resolve('signal-aborted')
  if (local.signal.aborted) return Promise.resolve('disposed')
  return new Promise((resolve) => {
    const finish = (reason) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onRequest)
      local.signal.removeEventListener('abort', onDispose)
      resolve(reason)
    }
    const onRequest = () => finish('signal-aborted')
    const onDispose = () => finish('disposed')
    const timer = setTimeout(() => finish('timeout'), capMs)
    signal.addEventListener('abort', onRequest, { once: true })
    local.signal.addEventListener('abort', onDispose, { once: true })
  })
}

/** The `ping` endpoint: an immediate round-trip used to prove wiring. */
async function pingHandler(payload, signal) {
  counters.pingCount += 1
  counters.lastPing = {
    at: new Date().toISOString(),
    payloadType: payload === null ? 'null' : typeof payload,
    callerAbortedBeforeDispatch: signal.aborted,
  }
  return {
    ok: true,
    value: {
      op: 'pong',
      plugin: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      instanceId,
      hostPid: process.pid,
      hostTime: Date.now(),
      received: payload ?? null,
    },
  }
}

/** The `delay-ping` endpoint: settles on a caller cancel, a cap, or plugin disposal. */
async function delayHandler(payload) {
  const requested = Number(payload?.delayMs)
  const capMs = Number.isFinite(requested) ? Math.max(0, Math.min(requested, DELAY_CAP_MS)) : DELAY_CAP_MS
  return { capMs, requested }
}

/** Build one exact Fetch route that mirrors the connection envelope contract. */
function createRpcRoute(path, endpoint, handle, logger) {
  return {
    path,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (mediaType !== 'application/json') {
        return new Response('content type must be application/json', { status: 415 })
      }
      let body
      try { body = await request.json() } catch { return new Response('body is not JSON', { status: 400 }) }
      const valid = body !== null && typeof body === 'object'
        && body.type === 'client-request' && typeof body.rpcId === 'string'
      if (!valid) {
        return Response.json({
          type: 'server-response',
          rpcId: typeof body?.rpcId === 'string' ? body.rpcId : 'invalid-request',
          result: { ok: false, error: { code: 'gateway/bad-request', message: 'invalid client-request message', details: {} } },
        })
      }
      if (body.method !== endpoint) {
        return Response.json({
          type: 'server-response',
          rpcId: body.rpcId,
          result: {
            ok: false,
            error: {
              code: 'gateway/bad-request',
              message: `method ${JSON.stringify(body.method)} does not match endpoint ${JSON.stringify(endpoint)}`,
              details: {},
            },
          },
        })
      }
      try {
        const result = await handle(body.payload, request.signal)
        const { status, ...rest } = result
        return Response.json({ type: 'server-response', rpcId: body.rpcId, result: rest }, status === undefined ? undefined : { status })
      } catch (error) {
        logger?.warn?.(error instanceof Error ? error : new Error(String(error)))
        return new Response(`handler failure: ${String(error)}`, { status: 500 })
      }
    },
  }
}

/**
 * Read this profile's database. Reports the stable owner and, on request,
 * renames it — the rename never changes `User.id`. Refuses while the database
 * is not ready instead of answering with a stale or empty identity.
 * @param {{op?: string, displayName?: string}|null} payload
 */
async function dbHandler(payload) {
  if (!database.ready || database.handle === null) {
    return { ok: false, error: { code: 'not-ready', message: database.error ?? 'database is not ready', details: { status: database.status } } }
  }
  if (payload?.op === 'rename-owner') {
    const displayName = typeof payload.displayName === 'string' ? payload.displayName.trim() : ''
    if (displayName === '') {
      return { ok: false, error: { code: 'bad-request', message: 'displayName is required', details: {} } }
    }
    const renamed = await database.handle.prisma.user.update({
      where: { id: database.owner.id }, data: { displayName },
    })
    database.owner = { id: renamed.id, externalKey: renamed.externalKey, displayName: renamed.displayName }
  }
  const migrations = await database.handle.prisma.$queryRawUnsafe(
    'SELECT COUNT(*) AS applied FROM _prisma_migrations',
  )
  return {
    ok: true,
    value: {
      owner: database.owner,
      appliedMigrations: Number(migrations[0].applied),
      databaseFile: database.paths.databaseFile,
    },
  }
}

/** Build the delayed-ping route; the waiter is tracked so disposal releases it. */
function createDelayRoute(logger) {
  return {
    path: DELAY_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (mediaType !== 'application/json') return new Response('content type must be application/json', { status: 415 })
      let body
      try { body = await request.json() } catch { return new Response('body is not JSON', { status: 400 }) }
      if (body === null || typeof body !== 'object' || body.type !== 'client-request' || typeof body.rpcId !== 'string'
        || body.method !== DELAY_ENDPOINT) {
        return Response.json({
          type: 'server-response',
          rpcId: typeof body?.rpcId === 'string' ? body.rpcId : 'invalid-request',
          result: { ok: false, error: { code: 'gateway/bad-request', message: 'invalid delay-ping request', details: {} } },
        })
      }

      const { capMs } = await delayHandler(body.payload)
      const local = new AbortController()
      inFlight.add(local)
      counters.delayActive = inFlight.size
      const startedAt = Date.now()
      let reason = 'timeout'
      try {
        reason = await waitForAbortOrCap(request.signal, local, capMs)
      } finally {
        inFlight.delete(local)
        counters.delayActive = inFlight.size
      }
      const record = {
        startedAt,
        settledAt: Date.now(),
        elapsedMs: Date.now() - startedAt,
        reason,
        capMs,
      }
      counters.delayLast = record
      counters.delayRecords.push(record)
      if (counters.delayRecords.length > 50) counters.delayRecords.shift()
      journal('delay-ping-settled', record)
      logger?.info?.(`shujian: delay-ping settled reason=${reason} after ${record.elapsedMs}ms`)

      if (reason === 'signal-aborted') {
        return {
          ok: false,
          error: { code: 'aborted', message: 'delay-ping observed the request signal abort', details: { reason } },
        }
      }
      if (reason === 'disposed') {
        return {
          ok: false,
          error: { code: 'plugin-disposed', message: 'delay-ping was released because the plugin unloaded', details: { reason } },
        }
      }
      return { ok: true, value: { op: 'delay-pong', reason, elapsedMs: record.elapsedMs, capMs } }
    },
  }
}

/** Snapshot the plugin's own bookkeeping plus the profile database. */
function stateSnapshot() {
  return {
    plugin: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    instanceId,
    hostPid: process.pid,
    appliedAt,
    journalPath,
    counters: { ...counters, inFlight: inFlight.size },
    database: {
      status: database.status,
      ready: database.ready,
      error: database.error,
      profileDir: database.profileDir,
      paths: database.paths,
      owner: database.owner,
      appliedMigrations: database.appliedMigrations,
    },
  }
}

/**
 * State route. The `fetch` route registry keys on the exact path, so one
 * registration owns both faces of `/api/shujian/state`:
 *   - `GET`  → the plain snapshot, for scripts and dashboards;
 *   - `POST` → the same snapshot inside a standard RPC envelope, because the
 *     page reads it through `ctx.connection.rpc.call`, which always POSTs.
 * Declaring only GET made the page's own read-back 404.
 */
function createStateRoute() {
  return {
    path: STATE_PATH,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (request.method === 'GET') return Response.json(stateSnapshot())
      let body = null
      try { body = await request.json() } catch { /* fall through to the envelope error */ }
      const rpcId = typeof body?.rpcId === 'string' ? body.rpcId : 'invalid-request'
      if (body?.method !== STATE_ENDPOINT) {
        return Response.json({
          type: 'server-response',
          rpcId,
          result: {
            ok: false,
            error: {
              code: 'gateway/bad-request',
              message: `method ${JSON.stringify(body?.method)} does not match endpoint ${JSON.stringify(STATE_ENDPOINT)}`,
              details: {},
            },
          },
        })
      }
      return Response.json({ type: 'server-response', rpcId, result: { ok: true, value: stateSnapshot() } })
    },
  }
}

/**
 * Services this Host half reads. Cordis gates property reads behind the
 * module's own `inject` declaration, so `ctx.connection` throws without it.
 */
export const inject = ['connection', 'profileContext']

/**
 * Mount this plugin's Host contributions.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 */
export function apply(ctx, config) {
  let settings = null
  const ai = new DshAi({
    version: () => config.aiDataNoticeVersion.get(),
    writable: () => settings?.writable === true && ctx.fiber.entry !== undefined,
    acknowledge: async (version) => {
      const entry = ctx.fiber.entry
      if (!settings || !entry) {
        throw new Error('settings unavailable')
      }
      // The settings service keys forms by the patch-level id (`entry.options.id`),
      // not the loader's fully qualified id (`include:shujian`). Using the qualified
      // id makes write() fail with "No configurable plugin entry".
      const entryId = entry.options?.id ?? entry.id
      if (typeof entryId !== 'string' || !entryId) {
        throw new Error('settings entry id unavailable')
      }
      await settings.update(entryId, { aiDataNoticeVersion: version })
    },
  })
  ctx.inject(['settings'], (child) => {
    settings = child.settings
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
    child.effect(() => () => { settings = null })
  })
  ctx.inject(['llm', 'agentDefaultModel'], (child) => {
    const detach = ai.attach({ llm: child.llm, agentDefaultModel: child.agentDefaultModel })
    child.effect(() => detach)
  })
  // This host-only seam gives later learning composition the same trusted owner and AI client.
  ctx.provide('shujian', {
    get owner() { return database.owner },
    ai,
  })
  counters.applyCount += 1
  journal('apply', { applyCount: counters.applyCount })
  const logger = ctx.logger

  // `connection.fetch.register` returns the owner effect's disposer, so each
  // route is owned by THIS plugin's fiber and disappears when the plugin
  // unloads. Registering directly (not inside another effect) keeps the
  // disposal order below unambiguous.
  const disposePing = ctx.connection.fetch.register(createRpcRoute(PING_PATH, PING_ENDPOINT, pingHandler, logger))
  const disposeDelay = ctx.connection.fetch.register(createDelayRoute(logger))
  const disposeState = ctx.connection.fetch.register(createStateRoute())
  const disposeDb = ctx.connection.fetch.register(createRpcRoute(DB_PATH, DB_ENDPOINT, dbHandler, logger))
  counters.routesRegistered += 4
  journal('routes-registered', { paths: [PING_PATH, DELAY_PATH, STATE_PATH, DB_PATH] })
  logger?.info?.(`shujian: host routes registered (${PING_PATH}, ${DELAY_PATH}, ${STATE_PATH}, ${DB_PATH})`)

  // The profile directory is the only path input. The database is ready only
  // after its migrations and owner row succeed; failure is reported, not repaired.
  database.status = 'initializing'
  database.ready = false
  database.error = null
  database.profileDir = ctx.profileContext.dir
  let unloaded = false
  let business = null
  const businessDisposers = []
  const opening = openDatabase(database.profileDir).then(async (opened) => {
    const applied = await opened.prisma.$queryRawUnsafe('SELECT COUNT(*) AS applied FROM _prisma_migrations')
    database.handle = opened
    database.paths = opened.paths
    database.owner = { id: opened.owner.id, externalKey: opened.owner.externalKey, displayName: opened.owner.displayName }
    database.appliedMigrations = Number(applied[0].applied)
    if (unloaded) {
      database.handle = null
      await closeDatabase(opened)
      journal('database-closed-before-ready', { ownerId: opened.owner.id })
      return
    }
    business = createShujianHost(opened, { uiDir: hostAssetRoot(dirname(fileURLToPath(import.meta.url))), ai })
    if (unloaded) {
      business.stop()
      await business.drain()
      business = null
      database.handle = null
      await closeDatabase(opened)
      journal('business-closed-before-ready', { ownerId: opened.owner.id })
      return
    }
    for (const route of business.routes) businessDisposers.push(ctx.connection.fetch.register(route))
    database.status = 'ready'
    database.ready = true
    journal('database-ready', { ownerId: database.owner.id, appliedMigrations: database.appliedMigrations, databaseFile: database.paths.databaseFile, businessRoutes: business.routes.length })
    logger?.info?.(`shujian: database ready, ${database.appliedMigrations} migrations, owner ${database.owner.id}`)
  }).catch((error) => {
    database.status = 'failed'
    database.error = error instanceof Error ? error.message : String(error)
    journal('database-failed', { error: database.error })
    logger?.warn?.(`shujian: database init failed: ${database.error}`)
  })

  // Teardown runs before the route disposers their fiber also owns: release the
  // in-flight delayed-ping waiters first, then remove the routes so the paths
  // answer 404 again. A `disposed` guard keeps the counters exact even though
  // the fiber disposes the same route wrappers a second time (a no-op).
  let disposed = false
  ctx.effect(() => () => {
    if (disposed) return
    disposed = true
    for (const controller of [...inFlight]) {
      try { controller.abort() } catch { /* already aborted */ }
    }
    const released = inFlight.size
    inFlight.clear()
    counters.delayActive = 0
    counters.routesDisposed += 4
    counters.disposeCount += 1
    counters.lastDisposedAt = new Date().toISOString()
    unloaded = true
    database.ready = false
    database.status = 'closed'
    const activeBusiness = business
    ai.stop()
    if (activeBusiness) activeBusiness.stop()
    journal('dispose', { disposeCount: counters.disposeCount, releasedWaiters: released, business: activeBusiness !== null })
    logger?.info?.(`shujian: releasing ${released} in-flight waiter(s) and disposing host routes`)
    // Wait out an init still running, drain business work, then close the client.
    // A database that becomes ready after unload is closed by `opening` itself.
    return opening.catch(() => {}).then(async () => {
      const aiDrained = await ai.drain()
      journal('ai-drained', aiDrained)
      if (activeBusiness) {
        const drained = await activeBusiness.drain()
        journal('business-drained', drained)
      }
      await Promise.allSettled(businessDisposers.splice(0).map((dispose) => dispose()))
      const handle = database.handle
      database.handle = null
      return handle === null ? undefined : closeDatabase(handle)
    }).then(() => {
      journal('database-closed', {})
      return Promise.allSettled([disposeDb(), disposeState(), disposeDelay(), disposePing()]).then(() => undefined)
    })
  }, 'shujian: release waiters, then remove /api RPC routes')
}
