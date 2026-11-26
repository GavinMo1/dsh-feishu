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
// PART 2, the question panel (0.4.1). From 0.4.0 the bridge claims
// `user-questions/request`, so the host stops drawing the question itself — which
// used to leave a desktop user watching a spinner while the question waited in a
// Feishu card. This panel puts it back into `conversation.composer.dock`, directly
// above the composer: options visible, input never covered. Whoever answers first
// wins; the ruling lives in `lib/questiondesk.js` on the host, and this file never
// decides for itself whether a question is still open.
//
//   GET  /feishu-bridge/question?sessionId=…   → 200 question | 404 nothing open
//   POST /feishu-bridge/question/:rid/answer   → 200 {ok:true} | 409 {ok:false,code,by}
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

    const zh = {
      title: 'DSH 在问你',
      submit: '提交',
      waiting: '等你回',
      left: '后按取消处理',
      closed: '这道题已经处理过了。',
      feishu: '已在飞书那边回答。',
      desktop: '已在电脑上回答。',
      failed: '提交失败，请重试。',
      free: '都不合适？写你的答案',
      hint: '也能在飞书那边回答，谁先答谁赢。',
    }
    const t = (key) => zh[key] ?? key

    /** mm:ss left, from the host's deadline — never from a local copy of the wait. */
    function remaining(deadline, now) {
      const left = Math.max(0, Number(deadline) - Number(now || 0))
      const minutes = Math.floor(left / 60000)
      const seconds = Math.floor((left % 60000) / 1000)
      return `${minutes}:${String(seconds).padStart(2, '0')}`
    }

    /**
     * The sentence a surface shows when it lost the race.
     *
     * A question that was handed back to the host has NOT been cancelled — the
     * host draws it again natively — so the panel says nothing at all and simply
     * unmounts rather than describing a state that does not exist.
     */
    function closedNote(by) {
      if (by === 'handed-back' || by === 'timeout') return ''
      if (by === 'feishu') return t('feishu')
      if (by === 'desktop') return t('desktop')
      return t('closed')
    }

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
     * Submit one answer.
     *
     * Three outcomes, and they are NOT the same thing:
     *  * `{ok:true}` — the host took it; the panel unmounts.
     *  * `{closed:true}` — the host says this question is already closed (answered on
     *    the phone, timed out). The panel unmounts and says nothing: whatever happened
     *    is on the other surface, and a sentence here would be a second account of it.
     *  * `{note}` — the answer did NOT get through and the question is still open, so
     *    the panel stays and says why. The status code is in the sentence on purpose:
     *    404 (route missing) and 403 (refused) used to be reported as "already
     *    handled", which is exactly the lie this rewrite removes.
     */
    async function submitAnswer(env, rid, answers) {
      let response
      try {
        // The rid travels in the body: the host's routes are exact paths, so there is
        // no path segment to substitute. `QUESTION_ENDPOINT + '/answer'` must stay
        // equal to the host's QUESTION_ANSWER_PATH — a test asserts they match.
        response = await env.fetch(`${QUESTION_ENDPOINT}/answer`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ rid, answers }),
        })
      } catch {
        return { note: '连不上宿主，稍后重试；这道题还在等。' }
      }
      const data = await response.json().catch(() => ({}))
      if (response.ok === true && data?.ok === true) return { ok: true }
      if (response.status === 409) return { closed: true }
      if (response.status === 401 || response.status === 403) {
        return { note: `宿主拒绝了这次提交（HTTP ${response.status}），这道题还在等。` }
      }
      if (response.status === 404) {
        return { note: `宿主没有这条路由（HTTP 404），这道题还在等。` }
      }
      return { note: `提交失败（HTTP ${response.status}），这道题还在等。` }
    }

    /** A question with no options: one line of text is the whole answer. */
    function FreeAnswer({ item, index, busy, onAnswer }) {
      const [text, setText] = React.useState('')
      return h('div', { className: 'feishu-question__block' },
        h('div', { className: 'feishu-question__ask' }, String(item?.question ?? '')),
        h('input', {
          type: 'text',
          className: 'feishu-question__free',
          placeholder: t('free'),
          value: text,
          disabled: busy,
          onChange: (event) => setText(event.target.value),
        }),
        h('button', {
          type: 'button',
          className: 'feishu-question__submit',
          disabled: busy || text.trim() === '',
          onClick: () => onAnswer([{ id: item?.id, selected: [], custom: text.trim() }]),
        }, t('submit')),
      )
    }

    /** One question: buttons when single-select, checkboxes plus submit when not. */
    function QuestionBlock({ item, index, busy, onAnswer }) {
      const options = Array.isArray(item?.options) ? item.options : []
      const [picked, setPicked] = React.useState([])
      const label = (option, slot) => `${index + 1}.${slot + 1} ${option?.label ?? ''}`
      if (options.length === 0) return h(FreeAnswer, { item, index, busy, onAnswer })
      if (item?.multiSelect === true) {
        return h('div', { className: 'feishu-question__block' },
          h('div', { className: 'feishu-question__ask' }, String(item?.question ?? '')),
          ...options.map((option, slot) => h('label', { key: slot, className: 'feishu-question__option' },
            h('input', {
              type: 'checkbox',
              checked: picked.includes(option?.label),
              disabled: busy,
              onChange: (event) => setPicked((current) => (event.target.checked
                ? [...current, option?.label]
                : current.filter((value) => value !== option?.label))),
            }),
            ' ',
            label(option, slot))),
          h('button', {
            type: 'button',
            className: 'feishu-question__submit',
            disabled: busy || picked.length === 0,
            onClick: () => onAnswer([{ id: item?.id, selected: picked }]),
          }, t('submit')),
        )
      }
      return h('div', { className: 'feishu-question__block' },
        h('div', { className: 'feishu-question__ask' }, String(item?.question ?? '')),
        ...options.map((option, slot) => h('button', {
          key: slot,
          type: 'button',
          className: 'feishu-question__option',
          disabled: busy,
          onClick: () => onAnswer([{ id: item?.id, selected: [option?.label] }]),
        }, label(option, slot))),
      )
    }

    /**
     * The dock panel.
     *
     * Two rules, both learned from the live bug where the panel stayed on screen
     * saying「这道题已经处理过了」:
     *
     *  * a closed question renders **nothing at all** — the component returns null,
     *    it does not swap its state for a sentence. (Switching sessions cleared the
     *    old text because that unmounted the component: unmounting is the working
     *    path, so closing a question must use it too.)
     *  * the panel holds no opinion about whether a question is open. Its only state
     *    is the question the host last handed it; a 404 from the poll sets it to
     *    null. There is no `closed` flag, no cached answer, nothing to go stale.
     *
     * A submission that FAILED is different: the question really is still open, so
     * the panel stays and the reason goes in the hint line.
     */
    function QuestionDock({ sessionId }) {
      const [question, setQuestion] = React.useState(null)
      const [failure, setFailure] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [, setBeat] = React.useState(0)

      React.useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId === '') return undefined
        return startQuestionPolling({
          sessionId,
          fetch: (...args) => globalThis.fetch(...args),
          document: globalThis.document,
          setTimeout: (...args) => globalThis.setTimeout(...args),
          clearTimeout: (handle) => globalThis.clearTimeout(handle),
        }, (next) => {
          setQuestion(next)
          // A new question must never inherit the previous one's error text.
          if (next !== null) setFailure('')
        })
      }, [sessionId])

      // One second is enough for a countdown and cheap enough to forget about.
      React.useEffect(() => {
        if (question === null) return undefined
        const handle = setInterval(() => setBeat((value) => value + 1), 1000)
        return () => clearInterval(handle)
      }, [question])

      // Closed (answered here, answered on the phone, timed out, session gone):
      // render nothing. No residual node, no lingering sentence.
      if (question === null) return null

      const env = { fetch: (...args) => globalThis.fetch(...args), document: globalThis.document }
      const submit = async (answers) => {
        if (busy) return
        setBusy(true)
        const result = await submitAnswer(env, question.rid, answers)
        setBusy(false)
        if (result.ok === true || result.closed === true) {
          // The host closed it, so the panel goes away. The next poll decides
          // whether anything else is open; nothing is remembered here.
          setQuestion(null)
          setFailure('')
          return
        }
        setFailure(result.note)
      }

      const questions = Array.isArray(question.questions) ? question.questions : []
      return h('div', { className: 'feishu-question' },
        h('div', { className: 'feishu-question__head' },
          h('span', { className: 'feishu-question__title' }, t('title')),
          h('span', { className: 'feishu-question__countdown' },
            `${t('waiting')} ${remaining(question.deadline, Date.now())} ${t('left')}`),
        ),
        ...questions.map((item, index) => h(QuestionBlock, {
          key: String(item?.id ?? index), item, index, busy, onAnswer: submit,
        })),
        h('div', { className: 'feishu-question__hint' }, failure === '' ? t('hint') : failure),
      )
    }

    /** Panel styles. Colors are theme variables with neutral fallbacks. */
    const QUESTION_STYLE = `
.feishu-question { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px;
  border: 1px solid var(--dsh-border, #d0d3d9); border-radius: 10px; margin: 6px 0; font-size: 13px; }
.feishu-question--note { color: var(--dsh-text-secondary, #6b7280); }
.feishu-question__head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.feishu-question__title { font-weight: 600; }
.feishu-question__countdown { color: var(--dsh-text-secondary, #6b7280); font-variant-numeric: tabular-nums; }
.feishu-question__ask { margin: 6px 0 4px; white-space: pre-wrap; }
.feishu-question__option { display: block; width: 100%; text-align: left; padding: 6px 8px; margin: 3px 0;
  border: 1px solid var(--dsh-border, #d0d3d9); border-radius: 8px; background: transparent;
  color: inherit; font: inherit; cursor: pointer; }
label.feishu-question__option { display: flex; align-items: center; gap: 6px; }
.feishu-question__option:disabled { opacity: .5; cursor: default; }
.feishu-question__submit { align-self: flex-start; padding: 4px 12px; margin-top: 4px; border-radius: 8px;
  border: 1px solid var(--dsh-border, #d0d3d9); background: transparent; color: inherit; font: inherit; cursor: pointer; }
.feishu-question__free { width: 100%; padding: 6px 8px; border-radius: 8px;
  border: 1px solid var(--dsh-border, #d0d3d9); background: transparent; color: inherit; font: inherit; }
.feishu-question__hint { color: var(--dsh-text-secondary, #6b7280); font-size: 12px; }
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
        }, QuestionDock))
      },
      /** Exported only so the shipped file can be tested headlessly. */
      __test: {
        ENDPOINT, POLL_MS, HIDDEN_POLL_MS, MAX_POLL_MS,
        snapshotFromPayload, publish, subscribe, getSnapshot, isBound, startPolling, FeishuBadge,
        QUESTION_ENDPOINT, QUESTION_ACTIVE_MS, QUESTION_IDLE_MS, QUESTION_MAX_BACKOFF_MS,
        startQuestionPolling, submitAnswer, remaining, closedNote, QuestionDock,
      },
    }
  },
})
