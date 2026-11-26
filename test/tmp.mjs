// Scratch directories for the test files: created under `os.tmpdir()` with a
// `feishu` prefix, and removed when this process exits.
//
// Why this exists: every test file used to call `fs.mkdtempSync()` and never delete
// anything, so one full run left ~100 `feishu*` directories behind in `%TEMP%`
// (1065 had to be swept by hand on 2026-11-26). The removal here is `fs.rmSync`
// rather than the recycle-bin route the repo uses for real artifacts — these are
// throwaway fixtures this process created a few milliseconds earlier, and sending
// them to a recycle bin would just move the pile.
//
// `process.on('exit')` is the one hook that also runs when a test fails or the
// runner bails out; it must stay synchronous, so `rmSync` is the right tool.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const created = []

/** `fs.mkdtempSync` with the temp root filled in and cleanup registered. */
export function mkdtemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  created.push(dir)
  return dir
}

/** Remove every directory this process created. Idempotent; never throws. */
export function cleanupTmp() {
  while (created.length > 0) {
    const dir = created.pop()
    try {
      // `maxRetries` matters on Windows: a spawned relay/child may still hold a
      // handle on the directory for a few milliseconds after it exits.
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // A leftover fixture is not worth failing a green test run over.
    }
  }
}

process.once('exit', cleanupTmp)
