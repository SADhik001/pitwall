import fs from 'node:fs'
import path from 'node:path'
import { liveSessions } from './live.mjs'
import { localTranscript } from './transcript-path.mjs'

const localHandle = /^local_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const folder = s => path.win32.normalize(s.cwd || '').replace(/[\\/]+$/, '').toLowerCase()
function dirs(root) {
  try { return fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(root, d.name)) }
  catch { return [] }
}

// Only look up the desktop IDs the app already exposes to this dashboard.
function desktopIds(localData, desktop) {
  const base = path.join(localData, 'Claude-Data')
  const sessionRoots = [base, ...dirs(base)].map(root => path.join(root, 'claude-code-sessions'))
  const accounts = sessionRoots.flatMap(root => dirs(root).flatMap(dirs))
  const ids = new Map()
  for (const { id } of desktop) {
    if (!localHandle.test(id)) continue
    const matches = new Set()
    for (const account of accounts) {
      try {
        const record = JSON.parse(fs.readFileSync(path.join(account, id + '.json'), 'utf8'))
        if (record.sessionId === id && record.cliSessionId && !record.isArchived) matches.add(record.cliSessionId)
      } catch { /* A remote session may have no local record. */ }
    }
    if (matches.size === 1) ids.set(id, matches.values().next().value)
  }
  return ids
}

export function roster(home, desktop, self, live = liveSessions(home), ids, claudeDir, localData = path.join(home, 'AppData', 'Local')) {
  ids ??= desktopIds(localData, desktop)
  const cli = new Map(live.map(s => [s.localId, s]))
  const out = []
  for (const s of desktop) {
    const localId = ids.get(s.id)
    const terminal = cli.get(localId)
    cli.delete(localId)
    if (self && (s.id === self || localId === self)) continue
    // Preserve the real desktop handle for replies when both views exist.
    out.push(terminal ? { ...terminal, id: s.id, title: s.title } : localId ? { ...s, localId } : s)
  }
  for (const s of cli.values()) {
    if (s.localId === self) continue
    out.push(s)
  }
  return out.map(s => {
    const file = s.localId && localTranscript(home, s.cwd, s.localId, claudeDir)
    const lastActivityAt = file ? fs.statSync(file, { throwIfNoEntry: false })?.mtime.toISOString() : ''
    // Cwd alone cannot attribute a separate worker run when terminals share a folder.
    const shared = live.some(t => t.localId !== s.localId && folder(t) === folder(s)) ||
      out.some(t => t.id !== s.id && folder(t) === folder(s))
    return { ...s, shared, lastActivityAt: lastActivityAt > s.lastActivityAt ? lastActivityAt : s.lastActivityAt }
  }).sort((a, b) => a.title.localeCompare(b.title))
}
