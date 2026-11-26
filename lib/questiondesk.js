// One authority over "is this question still open, and who answered it".
//
// From 0.4.0 a question is drawn on two surfaces at once: the Feishu card and a
// panel in the desktop composer dock. Both write their answer through here, and so
// does the typed reply and the timeout. The rule that keeps them from fighting is
// small and absolute:
//
//   an entry leaves the desk exactly once; every other caller is told it is
//   `closed` and which surface won.
//
// Pure on purpose: no `ctx`, no I/O, no clock of its own. `index.js` owns the host
// promise and tells the relay; `client.js` only ever asks through the host route.
// That is what makes every rule below testable with a fake clock.

/**
 * How long the bridge holds a question before handing it back to the host.
 *
 * 28 minutes, not 10: once the answer can always be handed back to the host's own
 * dialog, a short wait only manufactures "nobody answered on either side". This is
 * the same figure cc-feishu uses (`hook-ask.mjs:22`) for the identical reason.
 *
 * ONE definition — the host timer reads it, and nothing anywhere keeps a second
 * copy. Changing the wait is this line and nothing else.
 */
export const QUESTION_TIMEOUT_MS = 28 * 60 * 1000

/** Who closed an entry. Only `feishu` carries an answer; the rest hand it on. */
export const CLOSED_BY = Object.freeze({
  feishu: 'feishu',
  desktop: 'desktop',
  /** Given back to the host: its own dialog owns the question from here. */
  handedBack: 'handed-back',
  timeout: 'timeout',
  aborted: 'aborted',
  disposed: 'disposed',
  expired: 'expired',
})

/** How many closed rids are remembered so a loser can be told who won. */
const TOMBSTONES = 32

/**
 * @typedef {{ rid: string, sessionId: string, questions: any[], openedAt: number, deadline: number }} OpenQuestion
 */

export class QuestionDesk {
  /**
   * @param {{now?: () => number, setTimeout?: Function, clearTimeout?: Function, timeoutMs?: number}} [options]
   *   the timers are injectable so a test can advance ten minutes without waiting.
   */
  constructor({ now = Date.now, setTimeout: arm = setTimeout, clearTimeout: disarm = clearTimeout, timeoutMs = QUESTION_TIMEOUT_MS } = {}) {
    this.now = now
    this.arm = arm
    this.disarm = disarm
    this.timeoutMs = timeoutMs
    /** @type {Map<string, OpenQuestion & {timer: any, onTimeout?: Function}>} */
    this.entries = new Map()
    /** @type {Map<string, {by: string, outcome: object}>} */
    this.tombstones = new Map()
  }

  get size() {
    return this.entries.size
  }

  /**
   * Register a question that both surfaces may now answer.
   *
   * The timer is armed here and nowhere else, so "a question nobody answered" has
   * exactly one expiry path. `onTimeout` runs AFTER the entry is closed, so the
   * caller can patch a card without racing the desk.
   * @param {{rid: string, sessionId: string, questions?: any[], onTimeout?: (entry: OpenQuestion) => void}} input
   * @returns {OpenQuestion} what the surfaces are told to draw.
   */
  open({ rid, sessionId, questions = [], onTimeout }) {
    const openedAt = this.now()
    const entry = {
      rid, sessionId, questions, openedAt,
      deadline: openedAt + this.timeoutMs,
      timer: undefined,
      onTimeout,
    }
    entry.timer = this.arm(() => {
      // Close first, notify second: a surface must never be told "expired" while
      // the entry is still answerable.
      const closed = this.close(rid, { by: CLOSED_BY.timeout, outcome: { kind: 'cancelled', reason: 'timeout' } })
      if (closed !== undefined) onTimeout?.(closed)
    }, this.timeoutMs)
    // A ten-minute wait must not be the reason a process stays alive: unref where
    // the timer allows it (Node), and the host's exit path does not depend on it.
    entry.timer?.unref?.()
    this.entries.set(rid, entry)
    return { rid, sessionId, questions, openedAt, deadline: entry.deadline }
  }

  /** The open entry for one rid, or undefined. */
  get(rid) {
    const entry = this.entries.get(rid)
    if (entry === undefined) return undefined
    return { rid: entry.rid, sessionId: entry.sessionId, questions: entry.questions, openedAt: entry.openedAt, deadline: entry.deadline }
  }

  /** The open question for one session, if any. A session asks one at a time. */
  findForSession(sessionId) {
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId) {
        return { rid: entry.rid, sessionId: entry.sessionId, questions: entry.questions, openedAt: entry.openedAt, deadline: entry.deadline }
      }
    }
    return undefined
  }

  /** Every open question, oldest first. Diagnostics and the panel's fallback. */
  list() {
    return [...this.entries.values()]
      .sort((left, right) => left.openedAt - right.openedAt)
      .map((entry) => ({ rid: entry.rid, sessionId: entry.sessionId, questions: entry.questions, openedAt: entry.openedAt, deadline: entry.deadline }))
  }

  /**
   * Take an answer from one surface.
   *
   * The FIRST caller wins and gets `{ok: true}`; everyone after gets
   * `{ok: false, code: 'closed', by}` naming the winner — that is what lets the
   * losing surface say "已在电脑上回答" instead of just vanishing.
   * @param {string} rid
   * @param {any[]} answers normalized answers, in the shape the host expects.
   * @param {string} by which surface answered: `CLOSED_BY.feishu` or `.desktop`.
   */
  resolve(rid, answers, by) {
    const entry = this.entries.get(rid)
    if (entry === undefined) {
      const tomb = this.tombstones.get(rid)
      return { ok: false, code: 'closed', by: tomb?.by ?? 'unknown' }
    }
    this.close(rid, { by, outcome: { kind: 'answered', answers } })
    return { ok: true, rid, by }
  }

  /**
   * Close without an answer: interrupted, superseded, or the wait ran out.
   *
   * A cancellation is never a refusal — the same ruling the bridge already applies
   * to approvals. Silence means the question never happened, not that the user
   * said no.
   */
  cancel(rid, by, reason = by) {
    const entry = this.entries.get(rid)
    if (entry === undefined) return { ok: false, code: 'closed', by: this.tombstones.get(rid)?.by ?? 'unknown' }
    this.close(rid, { by, outcome: { kind: 'cancelled', reason } })
    return { ok: true, rid, by }
  }

  /** Every open question at once: session ended, plugin disposed, relay gone. */
  closeAll(by, reason = by) {
    const closed = []
    for (const rid of [...this.entries.keys()]) {
      const entry = this.close(rid, { by, outcome: { kind: 'cancelled', reason } })
      if (entry !== undefined) closed.push(entry)
    }
    return closed
  }

  /**
   * The single exit. Clears the timer before the entry is dropped, so no timer
   * outlives its question and patches a card that closed ten minutes ago.
   * @returns {OpenQuestion | undefined} what was closed, or undefined if it was already gone.
   */
  close(rid, { by, outcome }) {
    const entry = this.entries.get(rid)
    if (entry === undefined) return undefined
    if (entry.timer !== undefined) {
      this.disarm(entry.timer)
      entry.timer = undefined
    }
    this.entries.delete(rid)
    this.tombstones.delete(rid)
    this.tombstones.set(rid, { by, outcome })
    while (this.tombstones.size > TOMBSTONES) {
      this.tombstones.delete(this.tombstones.keys().next().value)
    }
    return { rid: entry.rid, sessionId: entry.sessionId, questions: entry.questions, openedAt: entry.openedAt, deadline: entry.deadline, by, outcome }
  }

  /** How many timers are still armed. Tests use it to prove nothing leaks. */
  armedTimers() {
    let total = 0
    for (const entry of this.entries.values()) if (entry.timer !== undefined) total += 1
    return total
  }
}
