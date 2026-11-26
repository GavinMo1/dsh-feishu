// Where the bridge keeps its state.
//
// Everything lives under %LOCALAPPDATA%\dsh-feishu so that no git working tree can
// ever contain the app secret, and so that one Windows account's bridge cannot
// read another's. Nothing here is derived from the DSH profile: the bridge owns
// these files and no DSH code writes them.
//
// The directory was `cc-feishu-dsh` before the plugin was renamed to dsh-feishu
// (0.2.0). `migrateState()` moves it once; see the note there.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** The state directory name used from 0.2.0 on. */
export const STATE_DIR_NAME = 'dsh-feishu'

/** The state directory name used up to 0.1.12. */
export const LEGACY_STATE_DIR_NAME = 'cc-feishu-dsh'

function localAppData(env) {
  const base = env.LOCALAPPDATA
  if (typeof base === 'string' && base !== '') return base
  // Not Windows: %LOCALAPPDATA% does not exist, and AppData\Local under $HOME is a
  // Windows-shaped guess. XDG_STATE_HOME is where per-user state belongs here.
  if (process.platform !== 'win32') {
    const xdg = env.XDG_STATE_HOME
    if (typeof xdg === 'string' && xdg !== '') return xdg
    return path.join(os.homedir(), '.local', 'state')
  }
  return path.join(os.homedir(), 'AppData', 'Local')
}

/** Root directory for all bridge state. */
export function stateDir(env = process.env) {
  // An explicit override keeps tests and the mock harness out of the real state
  // directory, so a stub run can never delete a live mapping.
  const override = env.FEISHU_BRIDGE_STATE
  if (typeof override === 'string' && override !== '') return override
  return path.join(localAppData(env), STATE_DIR_NAME)
}

/** Named state file paths, resolved lazily so tests can point them elsewhere. */
export function files(env = process.env) {
  const root = stateDir(env)
  return {
    root,
    config: path.join(root, 'config.json'),
    groups: path.join(root, 'groups.json'),
    seen: path.join(root, 'seen.json'),
    cards: path.join(root, 'cards.json'),
    pending: path.join(root, 'pending.json'),
    delivery: path.join(root, 'delivery.json'),
    usage: path.join(root, `usage-${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}.json`),
    log: path.join(root, 'bridge.log'),
    lock: path.join(root, 'bridge.lock'),
    inbox: path.join(root, 'inbox'),
    mock: path.join(root, 'mock'),
    credentialsReadme: path.join(root, 'README-凭据.md'),
  }
}

/**
 * Move the pre-0.2.0 state directory to its new name, once.
 *
 * A whole-directory rename rather than a copy: it cannot half-finish, it keeps
 * every file's ACL (an ACL belongs to the object, not to its path — `config.json`
 * stays readable only by this account), and it leaves nothing behind to be
 * migrated twice.
 *
 * When BOTH directories exist nothing is touched: merging two live state trees is
 * how one user's mapping ends up over another's, and guessing which is newer is
 * not a decision this code should make. The caller logs the skip.
 *
 * Only the default path is migrated — `FEISHU_BRIDGE_STATE` means the caller has
 * already said where the state lives.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{migrated: boolean, skipped?: string, from?: string, to?: string, detail?: string}}
 */
export function migrateState(env = process.env) {
  const override = env.FEISHU_BRIDGE_STATE
  if (typeof override === 'string' && override !== '') return { migrated: false, skipped: 'env-override' }

  const to = path.join(localAppData(env), STATE_DIR_NAME)
  const from = path.join(localAppData(env), LEGACY_STATE_DIR_NAME)
  if (from === to) return { migrated: false, skipped: 'same-path' }

  let fromExists = false
  let toExists = false
  try {
    fromExists = fs.statSync(from).isDirectory()
  } catch { /* absent */ }
  try {
    toExists = fs.statSync(to).isDirectory()
  } catch { /* absent */ }

  if (!fromExists) return { migrated: false, skipped: 'no-legacy-directory' }
  if (toExists) return { migrated: false, skipped: 'both-exist' }

  try {
    fs.renameSync(from, to)
    return { migrated: true, from, to }
  } catch (error) {
    return { migrated: false, skipped: 'rename-failed', from, to, detail: String(error && error.message) }
  }
}
