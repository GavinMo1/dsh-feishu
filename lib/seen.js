// Feishu message de-duplication.
//
// Feishu retries an unacknowledged event at 15s / 5m / 1h / 6h, so the record
// must exist on disk BEFORE the slow work starts — otherwise a retry that lands
// while the first delivery is still in flight is indistinguishable from a new
// message. On-disk shape follows the reference implementation (a list of
// [message_id, epoch_ms] pairs) because it is trivially auditable.
//
// Two deliberate choices:
//  * retention is a TIME window first (covering the last retry, ~7h, with
//    headroom) and a hard cap second. A pure cap is shorter than the retry
//    window under any real load, which turns the oldest messages back into
//    "new" ones.
//  * a corrupt file does NOT silently become an empty set. The reader reports
//    it, the caller logs it, and unknown ids are treated as new: delivering the
//    same instruction twice is recoverable, silently swallowing the user's words
//    is not.
import { ABSENT, CORRUPT, OK, RECOVERED, readState, writeState } from './jsonstore.js'

/** How long a message id is remembered, in milliseconds. */
export const DEFAULT_RETENTION_MS = 30 * 60 * 60 * 1000
/** Hard ceiling on remembered ids (the retention window is the primary bound). */
export const DEFAULT_MAX_ENTRIES = 2000

/**
 * Validate the on-disk shape: a list of [id, ms] pairs.
 * @param {unknown} value parsed JSON.
 * @returns {string | null} a problem description, or null when valid.
 */
export function validateSeen(value) {
  if (!Array.isArray(value)) return 'expected an array of [message_id, epoch_ms]'
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length < 2) return 'entry is not a pair'
    if (typeof entry[0] !== 'string' || entry[0] === '') return 'entry id is not a non-empty string'
    if (typeof entry[1] !== 'number' || !Number.isFinite(entry[1])) return 'entry timestamp is not a number'
  }
  return null
}

export class SeenStore {
  /**
   * @param {string} file absolute path of the state file.
   * @param {{retentionMs?: number, maxEntries?: number, now?: () => number}} [options] bounds and clock.
   */
  constructor(file, options = {}) {
    this.file = file
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.now = options.now ?? (() => Date.now())
    /** @type {Map<string, number>} insertion-ordered: oldest first. */
    this.entries = new Map()
    /** @type {string} one of absent | ok | recovered | corrupt */
    this.loadedAs = ABSENT
    this.loadDetail = ''
    this.prunedLast = 0
  }

  /** Load from disk, applying retention. Never throws. */
  load() {
    const state = readState(this.file, validateSeen)
    this.loadedAs = state.kind
    this.loadDetail = state.detail ?? ''
    this.entries = new Map()
    if (state.kind === OK || state.kind === RECOVERED) {
      for (const [id, at] of state.value) this.entries.set(id, at)
    }
    this.prune()
    return this.loadedAs
  }

  /** True when the last load found unparseable bytes. */
  get corrupt() {
    return this.loadedAs === CORRUPT
  }

  /**
   * Record one message id and persist before returning.
   * @param {string} messageId Feishu message id.
   * @param {number} [atMs] event creation time; defaults to now.
   * @returns {'new' | 'duplicate'} whether the caller should process the message.
   */
  begin(messageId, atMs) {
    if (this.entries.has(messageId)) return 'duplicate'
    this.entries.set(messageId, typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : this.now())
    this.prune()
    this.persist()
    return 'new'
  }

  /** Drop entries outside the retention window, then trim to the hard cap. */
  prune() {
    const cutoff = this.now() - this.retentionMs
    let dropped = 0
    for (const [id, at] of this.entries) {
      if (at >= cutoff) break
      this.entries.delete(id)
      dropped += 1
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next()
      if (oldest.done === true) break
      this.entries.delete(oldest.value)
      dropped += 1
    }
    this.prunedLast = dropped
    return dropped
  }

  /** Write the current set to disk atomically. */
  persist() {
    writeState(this.file, [...this.entries.entries()])
  }

  /** Current number of remembered ids. */
  get size() {
    return this.entries.size
  }
}
