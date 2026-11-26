// Atomic JSON state files with an explicit corruption vocabulary.
//
// The three read outcomes are deliberately three states, not two: a missing file
// and a file whose bytes are not JSON are different problems with different
// recoveries, and collapsing them (`catch { return {} }`) is how a bridge
// silently forgets which chats belong to which sessions.
import fs from 'node:fs'
import path from 'node:path'

/** Read outcome kinds. `absent` and `corrupt` are never merged. */
export const ABSENT = 'absent'
export const OK = 'ok'
export const CORRUPT = 'corrupt'
export const RECOVERED = 'recovered'

/**
 * Read one JSON state file.
 * @param {string} file absolute path.
 * @param {(value: unknown) => string | null} validate returns an error message, or null when acceptable.
 * @param {{recover?: boolean}} [options] `recover: false` refuses to substitute the backup for a damaged primary.
 * @returns {{kind: string, value?: unknown, detail?: string, source?: string}}
 */
export function readState(file, validate, options = {}) {
  const recover = options.recover !== false
  const primary = readParsed(file, validate)
  if (primary.kind === OK) return primary
  if (recover !== true) return primary
  if (primary.kind === ABSENT) {
    // The backup exists only because a previous write succeeded; its presence
    // while the primary is gone means the primary was deleted, not never used.
    const backup = readParsed(backupPath(file), validate)
    if (backup.kind === OK) return { kind: RECOVERED, value: backup.value, source: backupPath(file), detail: 'primary absent, backup used' }
    return { kind: ABSENT, detail: primary.detail }
  }
  const backup = readParsed(backupPath(file), validate)
  if (backup.kind === OK) return { kind: RECOVERED, value: backup.value, source: backupPath(file), detail: primary.detail }
  return { kind: CORRUPT, detail: primary.detail }
}

/** Path of the rotated copy kept beside a state file. */
export function backupPath(file) {
  return `${file}.bak`
}

/** How many rotated copies are kept, so one bad write cannot erase the only table. */
export const BACKUP_GENERATIONS = 5

function readParsed(file, validate) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { kind: ABSENT }
    return { kind: CORRUPT, detail: `unreadable: ${String(error && error.message)}` }
  }
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    return { kind: CORRUPT, detail: `not json: ${String(error && error.message)}` }
  }
  const problem = validate === undefined ? null : validate(value)
  if (problem !== null) return { kind: CORRUPT, detail: `invalid shape: ${problem}` }
  return { kind: OK, value }
}

/**
 * Write one JSON state file atomically: rotate the current bytes to `.bak`,
 * write a sibling temp file, then rename it over the target.
 * @param {string} file absolute path.
 * @param {unknown} value JSON-serializable value.
 */
export function writeState(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (fs.existsSync(file)) {
    try {
      // Shift the generations oldest-first: .bak.3 -> .bak.4, ..., .bak -> .bak.1.
      // One rotation means a single bad write can destroy the only surviving copy
      // of a routing table, and losing that table silently unbinds every chat.
      for (let generation = BACKUP_GENERATIONS - 2; generation >= 0; generation -= 1) {
        const from = generation === 0 ? backupPath(file) : `${backupPath(file)}.${generation}`
        const to = `${backupPath(file)}.${generation + 1}`
        if (fs.existsSync(from)) {
          try { fs.renameSync(from, to) } catch { /* a locked generation must not stop the write */ }
        }
      }
      fs.copyFileSync(file, backupPath(file))
    } catch {
      /* a failed rotation must not stop the new write */
    }
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  try {
    fs.renameSync(tmp, file)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch { /* best effort */ }
    throw error
  }
}
