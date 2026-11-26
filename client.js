// The browser half: two things that both hang off one question — "is this session
// reachable from a chat" in the sidebar, and the question itself in the composer.
//
// PART 1, the badge. One badge on the sidebar row of every session a Feishu chat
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
//
// PART 2, the question bar (0.4.3). From 0.4.0 the bridge claims
// `user-questions/request`, so the host stops drawing the question itself — which
// used to leave a desktop user watching a spinner while the question waited in a
// Feishu card. The answer to that is NOT to draw the question again: the host has its
// own dialog (cc-feishu relies on exactly that, and has no drawing code at all). So
// this half draws one bar, and its single action gives the question back.
//
//   GET  /feishu-bridge/question?sessionId=…   → 200 {rid,count,deadline,state} | 404
//   POST /feishu-bridge/question/handback      → 200 {ok:true} | 409 {ok:false,code}
//
// Both paths exist in index.js's route table (`QUESTION_PATH`, `QUESTION_HANDBACK_PATH`).
// There is no answer route and no answer payload: a desktop answer comes out of the
// host's own dialog, and a half-built channel would only be reconnected later.
//
// WHY ONE FILE: the loader serves exactly one entry script per package
// (`/plugins/<pkg>/client.js`) and any extra file has to be named `client.<name>.js`
// AND be requested with its exact `?rev=` chunk URL — a relative `import` from this
// entry resolves to a path the server does not serve. So a second module cannot be
// imported here; code that belongs to this package's client half lives in this file.
//
// PLACEMENT: anything `position: fixed` contributed to the composer dock must be
// portalled to `document.body`, or the docked composer's containing block clips it.
// The panel below is an in-flow block and needs no portal — keep it that way, and
// portal any popover added later.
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

    /** The question route (see QUESTION_PATH in index.js). */
    const QUESTION_ENDPOINT = '/feishu-bridge/question'
    /** While a question is on screen. */
    const QUESTION_ACTIVE_MS = 2000
    /** Nothing open: slow enough to be invisible, fast enough to notice the next one. */
    const QUESTION_IDLE_MS = 5000
    /** Backoff ceiling for the question poll. */
    const QUESTION_MAX_BACKOFF_MS = 30000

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


    // ---------------------------------------------------------------- the question
    //
    // The desktop does NOT draw the question. cc-feishu's desktop half taught the
    // lesson: its UI was never drawn by the plugin — it only hooked the ask and sent
    // it to Feishu; when nobody answered, the host's OWN dialog appeared. We have the
    // same host, so the whole job here collapses to "be visible" and "give it back":
    // one bar, one button, and the host draws the real thing.

    const zh = {
      bar: '飞书上有个提问等你答',
      button: '改回桌面作答',
      busy: '正在交回…',
      failed: '交回失败，请再点一次。',
    }
    const t = (key) => zh[key] ?? key
    /**
     * Poll for this session's open question until the returned disposer runs.
     *
     * Three stops, on purpose: the component unmounts, the tab goes to the
     * background (no timer at all), and one request per tick — coming back to a
     * visible tab must not stack a second fetch on one already in flight, which is
     * exactly the gap that only shows up when someone switches tabs.
     *
     * A 404 is authoritative: the question was answered on the phone, cancelled, or
     * the session ended. The panel unmounts and the cadence drops to the slow one —
     * a full stop would mean the next question never opens the panel at all.
     *
     * @param {{sessionId: string, fetch: Function, document: any, setTimeout: Function, clearTimeout: Function}} env
     * @param {(question: object | null) => void} onChange
     * @returns {() => void} disposer.
     */
    function startQuestionPolling(env, onChange) {
      let stopped = false
      let timer
      let interval = QUESTION_IDLE_MS
      let inFlight = false

      const schedule = (ms) => {
        if (stopped) return
        if (timer !== undefined) env.clearTimeout(timer)
        timer = env.setTimeout(() => { void tick() }, ms)
      }
      const hidden = () => env.document !== undefined && env.document !== null && env.document.hidden === true

      const tick = async () => {
        if (stopped) return
        // One request at a time. The visibility handler clears the timer and calls
        // this directly, so without the guard a resume lands on top of a live fetch.
        if (inFlight) return
        if (hidden()) return
        inFlight = true
        let next = interval
        try {
          const response = await env.fetch(`${QUESTION_ENDPOINT}?sessionId=${encodeURIComponent(env.sessionId)}`, {
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          })
          if (response !== undefined && response !== null && response.status === 404) {
            interval = QUESTION_IDLE_MS
            next = interval
            onChange(null)
          } else if (response === undefined || response === null || response.ok !== true) {
            throw new Error(`HTTP ${String(response?.status)}`)
          } else {
            const data = await response.json()
            const question = data !== null && typeof data === 'object' && typeof data.rid === 'string' ? data : null
            interval = QUESTION_IDLE_MS
            next = question === null ? QUESTION_IDLE_MS : QUESTION_ACTIVE_MS
            onChange(question)
          }
        } catch {
          interval = Math.min(QUESTION_MAX_BACKOFF_MS, interval * 2)
          next = interval
        } finally {
          inFlight = false
        }
        schedule(next)
      }

      const onVisibilityChange = () => {
        if (hidden()) return
        interval = QUESTION_IDLE_MS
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


    /**
     * Ask the host to take the question back.
     *
     * The only write this half can do. There is no answer to submit — a desktop
     * answer comes from the host's own dialog — so the request carries nothing but
     * the rid and the response is a yes/no.
     *
     * `QUESTION_ENDPOINT + '/handback'` must stay equal to the host's
     * QUESTION_HANDBACK_PATH; a test asserts the two strings match, because a
     * mismatch between what the browser builds and what the host registers stays
     * invisible until someone clicks on a real machine.
     * @returns {{ok: true} | {note: string}}
     */
    async function requestHandback(env, rid) {
      let response
      try {
        response = await env.fetch(`${QUESTION_ENDPOINT}/handback`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ rid }),
        })
      } catch {
        return { note: t('failed') }
      }
      // 409 means the host already closed it (answered on the phone, or handed back a
      // moment ago). From the bar's point of view that is the same as success: the
      // host owns the question, so the bar goes.
      if (response.status === 409 || response.ok === true) return { ok: true }
      return { note: `${t('failed')}（HTTP ${response.status}）` }
    }

    /**
     * The bar: one line, one button, nothing else.
     *
     * It shows while the host says a question is open for this session and holds no
     * opinion beyond that — the only state is what the last poll returned, and a 404
     * sets it to null. No cached answer, no "closed" flag, no optimistic update: the
     * three bugs this replaced were all a second copy of state.
     *
     * When the question closes for any reason — answered here, answered on the phone,
     * handed back, timed out — the component returns null. Switching sessions used to
     * be the only way to clear stale text because that unmounted it; closing now takes
     * the same path.
     */
    function QuestionBar({ sessionId }) {
      const [open, setOpen] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [failure, setFailure] = React.useState('')

      React.useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId === '') return undefined
        return startQuestionPolling({
          sessionId,
          fetch: (...args) => globalThis.fetch(...args),
          document: globalThis.document,
          setTimeout: (...args) => globalThis.setTimeout(...args),
          clearTimeout: (handle) => globalThis.clearTimeout(handle),
        }, setOpen)
      }, [sessionId])

      if (open === null) return null

      const env = { fetch: (...args) => globalThis.fetch(...args), document: globalThis.document }
      const handback = async () => {
        if (busy) return
        setBusy(true)
        const result = await requestHandback(env, open.rid)
        setBusy(false)
        if (result.ok === true) {
          // The host owns it now and its dialog is about to appear: the bar has no
          // reason to exist, so it goes instead of reporting on what happens next.
          setOpen(null)
          setFailure('')
          return
        }
        setFailure(result.note)
      }

      return h('div', { className: 'feishu-qbar' },
        h('span', { className: 'feishu-qbar__text' }, failure === '' ? t('bar') : failure),
        h('button', {
          type: 'button',
          className: 'feishu-qbar__button',
          disabled: busy,
          onClick: handback,
        }, busy ? t('busy') : t('button')),
      )
    }
    /** Bar styles. Theme variables with neutral fallbacks: it must not look like a
     *  host control, because it is not one. */
    const QUESTION_STYLE = `
.feishu-qbar { display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 6px 10px; margin: 4px 0; border: 1px solid var(--dsh-border, #d0d3d9);
  border-radius: 8px; font-size: 12px; color: var(--dsh-text-secondary, #6b7280); }
.feishu-qbar__text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.feishu-qbar__button { flex: none; padding: 3px 10px; border-radius: 6px; font: inherit; cursor: pointer;
  border: 1px solid var(--dsh-border, #d0d3d9); background: transparent; color: inherit; }
.feishu-qbar__button:disabled { opacity: .5; cursor: default; }
`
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
        // The panel's styles ride on an element, so unloading the plugin removes
        // them; nothing is left behind in <head> after a reload.
        ctx.effect(() => {
          const style = globalThis.document?.createElement?.('style')
          // No document (headless test, or a page that is tearing down): nothing to
          // undo, but the effect still has to hand back a callable disposer.
          if (style === undefined || style === null) return () => {}
          style.dataset.dshPlugin = 'dsh-feishu-question'
          style.textContent = QUESTION_STYLE
          globalThis.document.head.appendChild(style)
          return () => { style.remove() }
        }, 'dsh-feishu: question panel styles')
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'dsh-feishu-question',
          order: 40,
        }, QuestionBar))
      },
      /** Exported only so the shipped file can be tested headlessly. */
      __test: {
        ENDPOINT, POLL_MS, HIDDEN_POLL_MS, MAX_POLL_MS,
        snapshotFromPayload, publish, subscribe, getSnapshot, isBound, startPolling, FeishuBadge,
        QUESTION_ENDPOINT, QUESTION_ACTIVE_MS, QUESTION_IDLE_MS, QUESTION_MAX_BACKOFF_MS,
        startQuestionPolling, requestHandback, QuestionBar,
      },
    }
  },
})

