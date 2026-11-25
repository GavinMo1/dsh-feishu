// The session <-> chat mapping.
//
// Keys are DSH session ids (never Feishu group names, which the user can edit).
// The reverse index (`byChat`) is the ONLY routing key for an inbound group
// message: routing from message text or from "the most recently used session"
// is how one session's words end up in another's transcript.
//
// The file is versioned, written atomically, and its two directions are checked
// against each other on load — a half-written table is a routing outage, and an
// outage that deletes nothing is recoverable while one that forgets a chat is
// not (the group stays in Feishu and the user's words vanish into it).
import { ABSENT, CORRUPT, OK, readState, writeState } from './jsonstore.js'

export const STATE_VERSION = 1
export const LIVE = 'live'
export const CLOSED = 'closed'
export const DEAD = 'dead'
export const UNKNOWN_VERSION = 'unknown-version'

/**
 * Validate the on-disk shape.
 * @param {unknown} value parsed JSON.
 * @returns {string | null} a problem description, or null when valid.
 */
export function validateGroups(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'expected an object'
  const record = /** @type {Record<string, unknown>} */ (value)
  if (record.version !== STATE_VERSION) {
    return record.version === undefined ? 'missing version' : `unsupported version ${String(record.version)}`
  }
  const groups = record.groups
  if (groups === null || typeof groups !== 'object' || Array.isArray(groups)) return 'groups is not an object'
  for (const [sessionId, entry] of Object.entries(groups)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return `groups[${sessionId}] is not an object`
    const row = /** @type {Record<string, unknown>} */ (entry)
    if (typeof row.chatId !== 'string' || row.chatId === '') return `groups[${sessionId}].chatId is empty`
    if (row.name !== undefined && typeof row.name !== 'string') return `groups[${sessionId}].name is not a string`
    if (row.state !== undefined && ![LIVE, CLOSED, DEAD].includes(/** @type {string} */ (row.state))) {
      return `groups[${sessionId}].state is not one of live|closed|dead`
    }
  }
  const byChat = record.byChat
  if (byChat === null || typeof byChat !== 'object' || Array.isArray(byChat)) return 'byChat is not an object'
  for (const [chatId, sessionId] of Object.entries(byChat)) {
    if (typeof sessionId !== 'string' || sessionId === '') return `byChat[${chatId}] is empty`
  }
  return null
}

/** An empty, valid table. */
export function emptyTable() {
  return { version: STATE_VERSION, groups: {}, byChat: {} }
}

export class GroupsStore {
  /**
   * @param {string} file absolute path of the state file.
   * @param {{now?: () => number}} [options] clock.
   */
  constructor(file, options = {}) {
    this.file = file
    this.now = options.now ?? (() => Date.now())
    /** @type {{version: number, groups: Record<string, any>, byChat: Record<string, string>}} */
    this.table = emptyTable()
    /** @type {string} absent | ok | corrupt | unknown-version (never 'recovered': the table is not silently restored) */
    this.loadedAs = ABSENT
    this.loadDetail = ''
  }

  /** Load from disk. Never throws; `unknown-version` is fatal to the caller. */
  load() {
    // No silent fallback to a backup: routing from a stale table sends one
    // session's messages into another session's transcript, which is worse than
    // refusing to route at all. The operator restores the file deliberately.
    const state = readState(this.file, validateGroups, { recover: false })
    this.loadDetail = state.detail ?? ''
    if (state.kind === OK) {
      this.table = state.value
      this.loadedAs = OK
      return this.loadedAs
    }
    if (state.kind === CORRUPT && /unsupported version/.test(this.loadDetail)) {
      this.table = emptyTable()
      this.loadedAs = UNKNOWN_VERSION
      return this.loadedAs
    }
    this.table = emptyTable()
    this.loadedAs = state.kind
    return this.loadedAs
  }

  /** True when routing must be refused: the table is unreadable or of an unknown version. */
  get unusable() {
    return this.loadedAs === CORRUPT || this.loadedAs === UNKNOWN_VERSION
  }

  /** session id for one chat, or undefined. This is the only inbound routing key. */
  sessionForChat(chatId) {
    const sessionId = this.table.byChat[chatId]
    return typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
  }

  /** mapping row for one session, or undefined. */
  entryForSession(sessionId) {
    return this.table.groups[sessionId]
  }

  /** every mapping row as [sessionId, entry]. */
  entries() {
    return Object.entries(this.table.groups)
  }

  /**
   * Bind a session to a chat. Both directions are written together.
   * @param {string} sessionId DSH session id.
   * @param {string} chatId Feishu chat id.
   * @param {string} name display name.
   */
  bind(sessionId, chatId, name) {
    const previous = this.table.groups[sessionId]
    if (previous !== undefined && previous.chatId !== chatId) delete this.table.byChat[previous.chatId]
    const at = this.now()
    this.table.groups[sessionId] = {
      chatId,
      name,
      state: LIVE,
      boundAt: previous !== undefined && previous.chatId === chatId ? previous.boundAt : at,
      lastUsedAt: at,
    }
    this.table.byChat[chatId] = sessionId
  }

  /** Mark one session's chat as closed / dead / live. */
  setState(sessionId, state) {
    const row = this.table.groups[sessionId]
    if (row === undefined) return false
    row.state = state
    return true
  }

  /** Update the cached display name only. */
  setName(sessionId, name) {
    const row = this.table.groups[sessionId]
    if (row === undefined) return false
    row.name = name
    return true
  }

  /** Record that a chat was used, without changing anything else. */
  touch(sessionId) {
    const row = this.table.groups[sessionId]
    if (row === undefined) return false
    row.lastUsedAt = this.now()
    return true
  }

  /** Remove a session's mapping. The Feishu group itself is never deleted. */
  unbind(sessionId) {
    const row = this.table.groups[sessionId]
    if (row === undefined) return false
    delete this.table.groups[sessionId]
    if (this.table.byChat[row.chatId] === sessionId) delete this.table.byChat[row.chatId]
    return true
  }

  /** Write the table atomically. */
  persist() {
    writeState(this.file, this.table)
  }

  /**
   * Detect rows where the two directions disagree.
   * @returns {string[]} human-readable inconsistencies; empty when consistent.
   */
  inconsistencies() {
    const problems = []
    for (const [sessionId, row] of Object.entries(this.table.groups)) {
      const back = this.table.byChat[row.chatId]
      if (back !== sessionId) problems.push(`groups[${sessionId}].chatId ${row.chatId} maps back to ${String(back)}`)
    }
    for (const [chatId, sessionId] of Object.entries(this.table.byChat)) {
      if (this.table.groups[sessionId] === undefined) problems.push(`byChat[${chatId}] names unknown session ${sessionId}`)
      else if (this.table.groups[sessionId].chatId !== chatId) problems.push(`byChat[${chatId}] disagrees with groups[${sessionId}].chatId`)
    }
    return problems
  }
}
