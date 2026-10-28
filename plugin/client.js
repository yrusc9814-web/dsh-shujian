/**
 * Shujian (书见) DSH plugin — browser Client half (Step 1 skeleton).
 *
 * This is a THROWAWAY shell page. It exists only to prove the plugin installs,
 * appears in the sidebar, opens in the main content area, and can talk to its
 * Host half. It is NOT the Shujian frontend and must not grow into one: the
 * real business UI migrates from the existing `frontend/index.html` later.
 *
 * Every call goes through the documented rc.2 Client contract:
 *   ctx.connection.rpc.call(channel, endpoint, payload, signal?)
 * For endpoints mounted as exact `/api` Fetch routes the channel is `/api`.
 */
window.__ModuleLoader__.load({
  id: '@shujian/dsh-plugin',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'shujian'
    // Exact Fetch routes live on the shared API channel, so the logical channel
    // is `/api` and the endpoint is the route's name below it.
    const CHANNEL = '/api'
    const PING = 'shujian/ping'
    const DELAY = 'shujian/delay-ping'

    /** Page-visible machine state, readable from the console for verification. */
    const state = {
      applied: false,
      panelRegistered: false,
      sidebarRegistered: false,
      selectPanel: undefined,
      pingCount: 0,
      lastPing: null,
      delayState: 'idle', // idle | pending | cancelled | timeout | error
      lastDelay: null,
      lastDelayHost: null,
      cancelCount: 0,
    }

    let clientCtx
    let delayController = null

    /** Call one `/api` endpoint through the official client contract. */
    async function rpc(endpoint, payload, signal) {
      const started = Date.now()
      try {
        const result = await clientCtx.connection.rpc.call(CHANNEL, endpoint, payload, signal)
        return { ok: result?.ok === true, result, ms: Date.now() - started }
      } catch (error) {
        const aborted = error?.name === 'AbortError' || signal?.aborted === true
        if (aborted) throw error
        return {
          ok: false,
          result: { ok: false, error: { code: 'client-throw', name: error?.name ?? null, message: String(error) } },
          ms: Date.now() - started,
        }
      }
    }

    /** Run an immediate ping round-trip. */
    async function runPing() {
      state.pingCount += 1
      const outcome = await rpc(PING, { from: 'shujian-shell', seq: state.pingCount, at: Date.now() })
      state.lastPing = outcome
      return outcome
    }

    /**
     * Start a delayed ping and cancel it with the caller's AbortController.
     * The Host settles the waiter only when it observes the request abort, so a
     * `cancelled` verdict here means real cancellation, not a local shortcut.
     */
    async function runDelayThenCancel() {
      const controller = new AbortController()
      delayController = controller
      state.delayState = 'pending'
      state.lastDelay = null
      state.lastDelayHost = null
      const started = Date.now()
      try {
        const outcome = await rpc(DELAY, { delayMs: 15000 }, controller.signal)
        // A cap-timeout result is legitimate; a normal success here means the
        // cancel never reached the Host.
        const verdict = { outcome: outcome.result?.value?.reason ?? 'resolved', ms: Date.now() - started }
        state.lastDelay = verdict
        state.delayState = verdict.outcome === 'timeout' ? 'timeout' : 'error'
        return verdict
      } catch (error) {
        const aborted = error?.name === 'AbortError'
        const verdict = {
          outcome: aborted ? 'cancelled' : 'error',
          errorName: error?.name ?? null,
          message: String(error?.message ?? error),
          ms: Date.now() - started,
        }
        state.lastDelay = verdict
        state.delayState = aborted ? 'cancelled' : 'error'
        return verdict
      } finally {
        if (delayController === controller) delayController = null
      }
    }

    /** Ask the Host what it saw for the delayed ping that just settled. */
    async function readHostDelayEvidence() {
      try {
        const response = await clientCtx.connection.rpc.call('/api', 'shujian/state', null)
        const counters = response?.ok === true ? response.value?.counters : null
        state.lastDelayHost = counters?.delayLast ?? null
        return state.lastDelayHost
      } catch (error) {
        state.lastDelayHost = { error: String(error?.message ?? error) }
        return state.lastDelayHost
      }
    }

    /** Cancel the in-flight delayed ping from the page. */
    function cancelDelay() {
      if (delayController === null) return false
      state.cancelCount += 1
      delayController.abort()
      return true
    }

    function ShujianShell() {
      const [database, setDatabase] = React.useState({ status: 'starting', ready: false, error: null, owner: null })
      React.useEffect(() => {
        let stopped = false
        const read = async () => {
          try {
            const response = await clientCtx.connection.rpc.call('/api', 'shujian/state', null)
            if (stopped) return
            const next = response?.ok === true ? response.value?.database : null
            if (next) setDatabase(next)
          } catch { /* the next poll retries while the panel is open */ }
        }
        read()
        const timer = setInterval(read, 1000)
        return () => { stopped = true; clearInterval(timer) }
      }, [])
      if (!database.ready) {
        return h('div', { style: { padding: 24, color: 'inherit' }, 'data-testid': 'shujian-database-status' },
          database.status === 'failed'
            ? `书见数据库没有就绪：${database.error || '初始化失败'}`
            : '书见正在准备这个 profile 的数据库……')
      }
      return h('iframe', {
        'data-testid': 'shujian-app-frame',
        title: '书见',
        src: '/api/shujian/ui/index.html',
        style: { width: '100%', height: '100%', border: 0, background: 'transparent' },
      })
    }

    function ShujianIcon() {
      return h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': true, style: { display: 'block' } },
        h('path', {
          d: 'M4 5.5C4 4.67 4.67 4 5.5 4H11v16H5.5A1.5 1.5 0 0 1 4 18.5v-13Z',
          fill: 'none', stroke: '#8a9ba3', 'stroke-width': 1.6, 'stroke-linejoin': 'round',
        }),
        h('path', {
          d: 'M20 5.5c0-.83-.67-1.5-1.5-1.5H13v16h5.5a1.5 1.5 0 0 0 1.5-1.5v-13Z',
          fill: 'none', stroke: '#8a9ba3', 'stroke-width': 1.6, 'stroke-linejoin': 'round',
        }),
        h('path', { d: 'M12 4v16', stroke: '#247bbf', 'stroke-width': 1.6, 'stroke-linecap': 'round' }))
    }

    // Theme-adaptive control style: translucent surface, inherited text color.
    const Btn = {
      padding: '6px 12px', fontSize: 13, borderRadius: 8,
      border: '1px solid rgba(148,163,184,0.4)', background: 'rgba(148,163,184,0.12)',
      color: 'inherit', cursor: 'pointer',
    }

    return {
      inject: ['slots', 'connection', 'layout'],
      apply(ctx) {
        clientCtx = ctx
        state.applied = true
        // Machine-readable handle for the acceptance script.
        window.__SHUJIAN_PLUGIN__ = state
        window.__SHUJIAN_PLUGIN_API__ = { ping: runPing, delayThenCancel: runDelayThenCancel, cancel: cancelDelay, readHostState: readHostDelayEvidence }

        ctx.slots.inject('main', () => {
          state.panelRegistered = true
          return ctx.slots.register({ name: 'main', key: PANEL_ID, inject: () => ({}) }, ShujianShell)
        })

        ctx.slots.inject('sidebar.panellist', () => {
          state.sidebarRegistered = true
          return ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 40, label: () => '书见' }, ShujianIcon)
        })

        // Selecting after registration settles gives the click-less entry point
        // used by the acceptance script; a failure is recorded, never fatal.
        setTimeout(() => {
          try {
            ctx.layout.selectPanel(PANEL_ID)
            state.selectPanel = 'selected'
          } catch (error) {
            state.selectPanel = `error: ${String(error)}`
          }
        }, 300)

        ctx.effect(() => () => {
          // Release the caller-side controller so a disabled plugin holds no
          // in-flight page request.
          if (delayController !== null) {
            try { delayController.abort() } catch { /* already aborted */ }
            delayController = null
          }
          state.delayState = 'idle'
        }, 'shujian: release page delay controller')
      },
    }
  },
})
