// The browser half: one badge on the sidebar row of every session a Feishu chat
// can reach. The host half answers `/dsh-feishu/bound`; this file only asks.
//
// Three constraints come from the slot's owner and are load-bearing:
//  * the icons in `sidebar.session.row.trailing` are NON-INTERACTIVE and are
//    hidden while their row is hovered or focused, so this draws nothing clickable
//    and nothing that has to be read on hover;
//  * an occupant "addresses its own data by Session id" and "must not bind or
//    retain the Session" — so this reads a list of ids and renders a span. It never
//    opens, activates, or navigates to a session, and it binds nothing;
//  * blank Sessions omit the seat, so a row without a session id renders nothing.
//
// The answer is polled from one shared timer rather than one timer per row: a
// sidebar with 40 rows must not mean 40 requests every five seconds.
window.__ModuleLoader__.load({
  id: 'dsh-feishu',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** The host half's route (see INDICATOR_PATH in index.js). */
    const ENDPOINT = '/dsh-feishu/bound'
    /** Normal cadence while the page is visible. */
    const POLL_MS = 5000
    /** One probe per minute while the tab is hidden: nothing is being looked at. */
    const HIDDEN_POLL_MS = 60000
    /** Backoff ceiling after a failed poll. */
    const MAX_POLL_MS = 60000

    /**
     * The whole client state: which sessions a chat can reach.
     *
     * `React.useSyncExternalStore` compares snapshot identity, so the object is
     * replaced only when the set of ids actually changes — otherwise every poll
     * would re-render every row.
     */
    let snapshot = Object.freeze({ key: '', ids: Object.freeze([]), activeSessionId: '' })
    const listeners = new Set()

    /**
     * Read one payload into a snapshot. Anything unexpected reads as "no binding":
     * a broken answer must never light a badge on the wrong row.
     * @param {unknown} payload the parsed body.
     */
    function snapshotFromPayload(payload) {
      const raw = payload !== null && typeof payload === 'object' ? payload.boundSessionIds : undefined
      const ids = Array.isArray(raw) ? raw.filter((id) => typeof id === 'string' && id !== '') : []
      const activeSessionId = typeof payload?.activeSessionId === 'string' ? payload.activeSessionId : ''
      return { key: ids.join('\u0000'), ids, activeSessionId }
    }

    /** Install a new snapshot, notifying rows only when the ids changed. */
    function publish(next) {
      if (next.key === snapshot.key) return
      snapshot = Object.freeze({ key: next.key, ids: Object.freeze(next.ids), activeSessionId: next.activeSessionId })
      for (const listener of [...listeners]) {
        try {
          listener()
        } catch {
          /* one bad subscriber must not stop the others */
        }
      }
    }

    function subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }

    const getSnapshot = () => snapshot

    /** True when this session is one a chat can reach right now. */
    function isBound(sessionId) {
      return typeof sessionId === 'string' && sessionId !== '' && snapshot.ids.includes(sessionId)
    }

    /**
     * Poll the host route until the returned disposer runs.
     *
     * A failed poll KEEPS the last answer: a transient 500 or a closed laptop lid
     * should not make the badges blink, and a badge that vanishes is read as "the
     * binding is gone". Only a successful answer replaces the snapshot.
     *
     * @param {{fetch: Function, document: any, setTimeout: Function, clearTimeout: Function}} env
     * @returns {() => void} disposer.
     */
    function startPolling(env) {
      let stopped = false
      let timer
      let interval = POLL_MS

      const schedule = (ms) => {
        if (stopped) return
        timer = env.setTimeout(() => { void tick() }, ms)
      }

      const tick = async () => {
        if (stopped) return
        if (env.document !== undefined && env.document !== null && env.document.hidden === true) {
          schedule(HIDDEN_POLL_MS)
          return
        }
        try {
          const response = await env.fetch(ENDPOINT, { cache: 'no-store', credentials: 'same-origin' })
          if (response === undefined || response === null || response.ok !== true) {
            throw new Error(`HTTP ${String(response?.status)}`)
          }
          publish(snapshotFromPayload(await response.json()))
          interval = POLL_MS
        } catch {
          interval = Math.min(MAX_POLL_MS, interval * 2)
        }
        schedule(interval)
      }

      const onVisibilityChange = () => {
        if (env.document?.hidden === true) return
        // Back in front of the page: ask now rather than up to a minute later.
        interval = POLL_MS
        if (timer !== undefined) env.clearTimeout(timer)
        void tick()
      }
      env.document?.addEventListener?.('visibilitychange', onVisibilityChange)

      void tick()
      return () => {
        stopped = true
        if (timer !== undefined) env.clearTimeout(timer)
        env.document?.removeEventListener?.('visibilitychange', onVisibilityChange)
      }
    }

    /** Teal, non-interactive, 14px tall: it sits in the row's status-icon line. */
    const BADGE_STYLE = {
      marginInlineStart: 4,
      padding: '0 4px',
      borderRadius: 6,
      fontSize: 10,
      lineHeight: '14px',
      color: '#0f766e',
      background: 'rgba(20,184,166,.14)',
      border: '1px solid rgba(20,184,166,.35)',
      pointerEvents: 'none',
      whiteSpace: 'nowrap',
    }

    /**
     * One row's badge, or nothing at all.
     *
     * `sessionId` is the only prop the seat passes (see SessionRowTrailingOwnerProps).
     */
    function FeishuBadge({ sessionId }) {
      const state = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      if (typeof sessionId !== 'string' || sessionId === '') return null
      if (!state.ids.includes(sessionId)) return null
      return h('span', {
        'data-dsh-feishu-bound': 'on',
        title: '这个会话接到了飞书群：手机上发的消息进这里，手机也能答这里的提问',
        'aria-label': '已接通飞书',
        style: BADGE_STYLE,
      }, 'IM')
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx.slots
        if (slots === undefined || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
          // Say it once and stop: a badge is not worth breaking a page over.
          console.warn('[dsh-feishu] the slot registry is missing in this DSH version, so the sidebar badge stays off')
          return
        }
        ctx.effect(() => startPolling({
          fetch: (...args) => globalThis.fetch(...args),
          document: globalThis.document,
          setTimeout: (...args) => globalThis.setTimeout(...args),
          clearTimeout: (handle) => globalThis.clearTimeout(handle),
        }), 'dsh-feishu: bound-session poll')
        ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
          name: 'sidebar.session.row.trailing',
          id: 'dsh-feishu-bound',
          order: 100,
        }, FeishuBadge))
      },
      /** Exported only so the shipped file can be tested headlessly. */
      __test: { ENDPOINT, POLL_MS, HIDDEN_POLL_MS, MAX_POLL_MS, snapshotFromPayload, publish, subscribe, getSnapshot, isBound, startPolling, FeishuBadge },
    }
  },
})
