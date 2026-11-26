// The delivery ledger: what happened to each message we tried to hand the session.
//
// Why a ledger at all: "did it arrive?" is sometimes unanswerable. The honest
// shape of that is a THIRD state — `uncertain` — which may never be retried
// automatically, because a retry of something that already arrived runs the
// instruction twice. Retrying is a human decision, and only the text is ever
// replayed: the tools the first attempt triggered are not re-run.
//
// Pure and file-free: the host owns the file, this decides the shape.

/** The only three states. `uncertain` is not a failure, it is an admission. */
export const DELIVERED = 'delivered'
export const FAILED = 'failed'
export const UNCERTAIN = 'uncertain'

export const DELIVERY_STATES = Object.freeze([DELIVERED, FAILED, UNCERTAIN])

/** How many entries the ledger keeps. Same bound as cards.json: oldest fall off. */
export const MAX_ENTRIES = 500

/** Longest message body stored for a replay. */
export const MAX_TEXT_CHARS = 8 * 1024

/** @param {unknown} value */
export function isDeliveryState(value) {
  return typeof value === 'string' && DELIVERY_STATES.includes(value)
}

/**
 * One ledger entry, normalized.
 *
 * @param {{messageId?: string, sessionId?: string, chatId?: string, sessionName?: string,
 *   status?: string, reason?: string, text?: string, at?: number}} input
 * @returns {{messageId: string, sessionId: string, chatId: string, sessionName: string,
 *   status: string, reason: string, text: string, at: number, attempts: number}}
 */
export function makeEntry(input) {
  const status = isDeliveryState(input?.status) ? input.status : UNCERTAIN
  return {
    messageId: String(input?.messageId ?? ''),
    sessionId: String(input?.sessionId ?? ''),
    chatId: String(input?.chatId ?? ''),
    sessionName: String(input?.sessionName ?? ''),
    status,
    reason: String(input?.reason ?? ''),
    text: String(input?.text ?? '').slice(0, MAX_TEXT_CHARS),
    at: Number.isFinite(input?.at) ? input.at : Date.now(),
    attempts: Number.isFinite(input?.attempts) ? input.attempts : 1,
  }
}

/** Append one entry, newest first, bounded. A repeat id replaces the old row. */
export function appendEntry(list, entry) {
  const kept = (Array.isArray(list) ? list : []).filter((item) => item?.messageId !== entry.messageId)
  return [entry, ...kept].slice(0, MAX_ENTRIES)
}

/** Oldest first is easier to read in a chat; the file stays newest-first. */
export function toList(list, limit = 10) {
  const rows = (Array.isArray(list) ? list : []).slice(0, Math.max(1, limit))
  return rows.map((row) => ({
    messageId: row.messageId,
    status: row.status,
    at: row.at,
    sessionName: row.sessionName,
    attempts: row.attempts,
  }))
}

/**
 * May this entry be replayed without asking twice?
 *
 * `delivered` needs nothing, `failed` may be replayed, `uncertain` only with an
 * explicit force — replaying something that already arrived runs it twice.
 */
export function retryVerdict(entry, { force = false } = {}) {
  if (entry === undefined || entry === null) return { ok: false, reason: 'unknown-id' }
  if (entry.status === DELIVERED) return { ok: false, reason: 'already-delivered' }
  if (entry.status === UNCERTAIN && force !== true) return { ok: false, reason: 'uncertain-needs-confirmation' }
  if (entry.text === '') return { ok: false, reason: 'nothing-to-replay' }
  return { ok: true }
}

/** One line per entry, for the chat. */
export function describeEntry(row) {
  const when = new Date(Number(row.at) || 0).toLocaleTimeString('zh-CN', { hour12: false })
  const id = String(row.messageId ?? '').slice(0, 12)
  const who = row.sessionName === '' ? '' : ` · ${row.sessionName}`
  return `${id} · ${when} · ${row.status}${who}`
}
