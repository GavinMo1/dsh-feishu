// NDJSON framing over stdio. One JSON object per line, four frame kinds.
//
// The reader tolerates a trailing partial line (the writer may still be filling
// it), rejects an oversized line instead of buffering without bound, and reports
// a malformed frame as data rather than throwing into the caller's event loop.
export const MAX_LINE_BYTES = 4 * 1024 * 1024

/**
 * Create a line splitter.
 * @param {(frame: object) => void} onFrame receives every parsed frame.
 * @param {(problem: {kind: string, detail?: string}) => void} onProblem receives malformed input.
 */
export function createReader(onFrame, onProblem) {
  let buffer = ''
  return (chunk) => {
    buffer += chunk
    if (buffer.length > MAX_LINE_BYTES && !buffer.includes('\n')) {
      buffer = ''
      onProblem({ kind: 'oversized-line' })
      return
    }
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line === '') continue
      let frame
      try {
        frame = JSON.parse(line)
      } catch (error) {
        onProblem({ kind: 'bad-json', detail: String(error && error.message) })
        continue
      }
      if (frame === null || typeof frame !== 'object' || typeof frame.t !== 'string') {
        onProblem({ kind: 'bad-frame' })
        continue
      }
      onFrame(frame)
    }
    if (buffer.length > MAX_LINE_BYTES) {
      buffer = ''
      onProblem({ kind: 'oversized-line' })
    }
  }
}

/** Serialize one frame as a single line, newline included. */
export function encode(frame) {
  return `${JSON.stringify(frame)}\n`
}

/**
 * Render a friendly human string for a transport error code.
 * @param {string} code stable error code emitted by the other side.
 */
export function describeTransportError(code) {
  switch (code) {
    case 'ipc-timeout': return '桥没有在 15 秒内应答（不确定是否已送达）'
    case 'ipc-closed': return '桥进程不在了'
    case 'unsupported-method': return '对端不支持这个方法（版本不一致）'
    default: return code
  }
}
