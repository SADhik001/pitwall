import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PID_FILE = /^([1-9]\d*)\.json$/
const MAX_PID = 0x7fffffff
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function processExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function readRegistration(file) {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const stat = fs.fstatSync(fd)
      const registration = JSON.parse(fs.readFileSync(fd, 'utf8'))
      return { registration, stat }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

export function liveSessions(home = os.homedir(), alive = processExists, claudeDir = path.join(home, '.claude')) {
  const dir = path.join(claudeDir, 'sessions')
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }

  const sessions = new Map()
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const match = PID_FILE.exec(entry.name)
    if (!match) continue
    const pid = Number(match[1])
    if (pid > MAX_PID) continue

    const file = readRegistration(path.join(dir, entry.name))
    if (!file) continue
    const { registration, stat } = file
    if (registration?.pid !== pid || registration.kind !== 'interactive') continue
    const { entrypoint, sessionId, name, cwd, status, startedAt } = registration
    if (entrypoint !== 'cli') continue
    if (typeof sessionId !== 'string' || !UUID.test(sessionId)) continue
    if (typeof cwd !== 'string' || !cwd.trim() || !Number.isFinite(startedAt)) continue
    if (!alive(pid)) continue

    const key = sessionId.toLowerCase()
    const previous = sessions.get(key)
    if (previous && previous.mtimeMs >= stat.mtimeMs) continue
    sessions.set(key, {
      mtimeMs: stat.mtimeMs,
      row: {
        id: `cli_${sessionId}`,
        title: typeof name === 'string' && name.trim() ? name.trim() : path.win32.basename(cwd) || cwd,
        cwd,
        state: status === 'busy' ? 'working' : status === 'waiting' ? 'needs_input' : 'idle',
        lastActivityAt: stat.mtime.toISOString(),
        localId: sessionId,
        startedAt,
      },
    })
  }

  return Array.from(sessions.values(), ({ row }) => row)
}
