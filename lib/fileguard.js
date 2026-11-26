// Which local files may leave this machine for a Feishu chat.
//
// A group message can ask the agent to "present" a file, and `present` is what the
// bridge forwards — so without a gate, one sentence in a chat could exfiltrate
// `~/.aws/credentials` into a chat log that the user cannot unsend.
//
// The gate is a path allowlist, not a confirmation prompt: the user has said he
// does not want to be asked, so a prompt would just be an unclicked dialog. Real
// deliverables already live under a workspace or the session's own cwd, so the
// allowlist costs nothing in normal use.
import fs from 'node:fs'
import path from 'node:path'

/**
 * Paths under the home directory that never leave the machine, even when a
 * workspace contains them.
 *
 * Two kinds share one list because the gate treats them alike: a denied entry
 * matches itself and everything under it, so a directory blocks its whole subtree
 * and a single file blocks exactly itself.
 */
export const DEFAULT_DENIED_NAMES = [
  // Directories that hold credentials.
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.gcloud', '.docker',
  '.password-store', '.terraform.d', '.config', '.claude', '.dsh',
  // Single files that hold credentials.
  '.netrc', '.npmrc', '.credentials', '.git-credentials', '.pgpass',
]

/**
 * File names refused wherever they appear, including inside a workspace.
 *
 * Basename-only on purpose: the alternative — refusing any *path segment* that
 * matches — would also reject every file under a workspace folder called
 * `passwd`. These ten names are worth the false positive; nothing legitimate in a
 * workspace is called `id_rsa` or `shadow`.
 */
export const DEFAULT_DENIED_FILE_NAMES = [
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
  '.env', '.npmrc', '.netrc', '.credentials', 'shadow', 'passwd',
]

/** True when a resolved path's own file name is on the name list. */
export function isDeniedFileName(target) {
  const base = path.basename(target)
  if (base === '') return false
  // Lower-cased: Windows resolves `.ENV` to `.env`, so this rule has to as well.
  return DEFAULT_DENIED_FILE_NAMES.includes(base.toLowerCase())
}

/**
 * Resolve a path through every link before any decision is made.
 * @param {string} target candidate path.
 * @returns {string | undefined} the real path, or undefined when it does not exist.
 */
export function realpathOf(target) {
  try {
    return fs.realpathSync.native(target)
  } catch {
    return undefined
  }
}

/** True when `child` is `root` or lives underneath it. */
export function isInside(root, child) {
  const relative = path.relative(root, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/**
 * Build the allowlist: every workspace root, plus the session's own cwd.
 * @param {{workspacePaths?: string[], cwds?: string[]}} input raw paths.
 * @returns {string[]} real paths, de-duplicated.
 */
export function buildAllowedRoots({ workspacePaths = [], cwds = [] }) {
  const roots = []
  for (const raw of [...workspacePaths, ...cwds]) {
    if (typeof raw !== 'string' || raw === '') continue
    const real = realpathOf(raw) ?? path.resolve(raw)
    if (!roots.includes(real)) roots.push(real)
  }
  return roots
}

/**
 * Build the deny list: well-known secret directories under the home directory,
 * plus any explicit extra path (the bridge's own config file).
 * @param {{homeDir: string, extra?: string[]}} input locations.
 * @returns {string[]} real paths that must never be sent.
 */
export function buildDeniedRoots({ homeDir, extra = [] }) {
  const denied = []
  for (const name of DEFAULT_DENIED_NAMES) {
    const candidate = path.join(homeDir, name)
    const real = realpathOf(candidate) ?? candidate
    if (!denied.includes(real)) denied.push(real)
  }
  for (const raw of extra) {
    if (typeof raw !== 'string' || raw === '') continue
    const real = realpathOf(raw) ?? path.resolve(raw)
    if (!denied.includes(real)) denied.push(real)
  }
  return denied
}

/**
 * Decide whether one file may be sent.
 *
 * Order matters: the deny list wins over the allowlist, so a workspace rooted at
 * the home directory does not incidentally make `~/.ssh` sendable.
 * @param {string} target candidate path.
 * @param {{allowedRoots: string[], deniedRoots: string[]}} policy resolved paths.
 * @returns {{ok: true, path: string} | {ok: false, reason: string}}
 */
export function checkSendable(target, { allowedRoots, deniedRoots }) {
  if (typeof target !== 'string' || target === '') return { ok: false, reason: 'empty-path' }
  const real = realpathOf(target)
  if (real === undefined) return { ok: false, reason: 'missing' }
  for (const denied of deniedRoots) {
    if (isInside(denied, real)) return { ok: false, reason: 'denied-path' }
  }
  if (isDeniedFileName(real)) return { ok: false, reason: 'denied-name' }
  let stats
  try {
    stats = fs.statSync(real)
  } catch {
    return { ok: false, reason: 'missing' }
  }
  if (!stats.isFile()) return { ok: false, reason: 'not-a-file' }
  for (const root of allowedRoots) {
    if (isInside(root, real)) return { ok: true, path: real }
  }
  return { ok: false, reason: 'outside-workspace' }
}

/** One sentence a human can act on, per refusal reason. */
export function denialMessage(reason, shownPath) {
  switch (reason) {
    case 'denied-path': return `这个文件在敏感目录里（${shownPath}），我没发。`
    case 'denied-name': return `这个文件名是凭据类文件（${shownPath}），我没发。`
    case 'not-a-file': return `这不是一个文件（${shownPath}），我没发。`
    case 'missing': return `找不到这个文件（${shownPath}），我没发。`
    case 'empty-path': return '文件路径是空的，我没发。'
    default: return `这个文件不在工作区内（${shownPath}），我没发。`
  }
}
