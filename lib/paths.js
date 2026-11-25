// Where the bridge keeps its state.
//
// Everything lives under %LOCALAPPDATA%\cc-feishu-dsh so that no git working
// tree can ever contain the app secret, and so that one Windows account's
// bridge cannot read another's. Nothing here is derived from the DSH profile:
// the bridge owns these files and no DSH code writes them.
import os from 'node:os'
import path from 'node:path'

/** Root directory for all bridge state. */
export function stateDir(env = process.env) {
  // An explicit override keeps tests and the mock harness out of the real state
  // directory, so a stub run can never delete a live mapping.
  const override = env.FEISHU_BRIDGE_STATE
  if (typeof override === 'string' && override !== '') return override
  const base = env.LOCALAPPDATA
  if (typeof base === 'string' && base !== '') return path.join(base, 'cc-feishu-dsh')
  return path.join(os.homedir(), 'AppData', 'Local', 'cc-feishu-dsh')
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
    usage: path.join(root, `usage-${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}.json`),
    log: path.join(root, 'bridge.log'),
    lock: path.join(root, 'bridge.lock'),
    inbox: path.join(root, 'inbox'),
    mock: path.join(root, 'mock'),
    credentialsReadme: path.join(root, 'README-凭据.md'),
  }
}
