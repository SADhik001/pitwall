import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { liveSessions } from '../scripts/live.mjs'

const startedAt = Date.parse('2026-01-01T09:00:00Z')
const modifiedAt = new Date('2026-01-01T10:00:00Z')
const newerAt = new Date('2026-01-01T10:01:00Z')

function sessionIdFor(pid) {
  return `abcd1234-2222-4222-8222-${String(pid).padStart(12, '0')}`
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'live-sessions-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const dir = path.join(home, '.claude', 'sessions')
  fs.mkdirSync(dir, { recursive: true })

  function register(pid, overrides = {}, mtime = modifiedAt, filename = `${pid}.json`) {
    const registration = {
      pid,
      sessionId: sessionIdFor(pid),
      kind: 'interactive',
      entrypoint: 'cli',
      cwd: '/workspace/first',
      startedAt,
      ...overrides,
    }
    const file = path.join(dir, filename)
    fs.writeFileSync(file, JSON.stringify(registration))
    fs.utimesSync(file, mtime, mtime)
  }

  return { home, dir, register }
}

test('maps named and unnamed CLI registrations from different working directories', t => {
  const { home, register } = fixture(t)
  register(101, { name: 'My session', status: 'busy', updatedAt: newerAt.valueOf() })
  register(102, { cwd: 'D:\\workspace\\second\\', status: 'waiting' })
  register(103, { cwd: '/workspace/third/', name: '  ' })

  const sessions = liveSessions(home, () => true).sort((a, b) => a.id.localeCompare(b.id))
  assert.deepEqual(sessions, [
    {
      id: `cli_${sessionIdFor(101)}`,
      title: 'My session',
      cwd: '/workspace/first',
      state: 'working',
      lastActivityAt: modifiedAt.toISOString(),
      localId: sessionIdFor(101),
      startedAt,
    },
    {
      id: `cli_${sessionIdFor(102)}`,
      title: 'second',
      cwd: 'D:\\workspace\\second\\',
      state: 'needs_input',
      lastActivityAt: modifiedAt.toISOString(),
      localId: sessionIdFor(102),
      startedAt,
    },
    {
      id: `cli_${sessionIdFor(103)}`,
      title: 'third',
      cwd: '/workspace/third/',
      state: 'idle',
      lastActivityAt: modifiedAt.toISOString(),
      localId: sessionIdFor(103),
      startedAt,
    },
  ])
})

test('ignores dead, desktop, headless and malformed registrations', t => {
  const { home, dir, register } = fixture(t)
  register(201)
  register(202)
  register(203, { kind: 'desktop' })
  register(204, { entrypoint: 'sdk' })
  register(205, { sessionId: 'invalid' })
  register(206, { sessionId: [sessionIdFor(206)] })
  register(207, { pid: 201 })
  register(208, { pid: '208' })
  register(209, { startedAt: String(startedAt) })
  register(210, { cwd: null })
  register(211, {}, modifiedAt, 'bak.json')
  register(212, {}, modifiedAt, '0212.json')
  register(216, { kind: 'cli' })
  register(217, { entrypoint: undefined })
  register(0)
  register(2147483648)
  fs.writeFileSync(path.join(dir, '213.json'), '{')
  fs.writeFileSync(path.join(dir, '214.json'), 'null')
  fs.mkdirSync(path.join(dir, '215.json'))

  const probed = []
  const sessions = liveSessions(home, pid => {
    probed.push(pid)
    return pid !== 202
  })
  assert.deepEqual(sessions.map(row => row.localId), [sessionIdFor(201)])
  assert.deepEqual(probed.sort((a, b) => a - b), [201, 202])
})

test('uses the newest live registration for each session UUID', t => {
  const { home, register } = fixture(t)
  const sessionId = sessionIdFor(301)
  register(301, { name: 'Newest live' }, newerAt)
  register(302, { sessionId: sessionId.toUpperCase(), name: 'Older' })
  register(303, { sessionId, name: 'Dead' }, new Date(newerAt.valueOf() + 60000))

  const sessions = liveSessions(home, pid => pid !== 303)
  assert.deepEqual(sessions.map(({ id, title, lastActivityAt }) => ({ id, title, lastActivityAt })), [
    { id: `cli_${sessionId}`, title: 'Newest live', lastActivityAt: newerAt.toISOString() },
  ])
})

test('uses a signal-zero probe by default with a temporary registration', t => {
  const { home, register } = fixture(t)
  register(process.pid)
  assert.deepEqual(liveSessions(home).map(row => row.localId), [sessionIdFor(process.pid)])
})

test('returns an empty array when the registration directory is missing', t => {
  const { home } = fixture(t)
  assert.deepEqual(liveSessions(path.join(home, 'missing'), () => true), [])
})
