import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { roster } from '../scripts/roster.mjs'

const sample = { id: 'cli_sample', localId: randomUUID(), title: 'Example', cwd: 'D:/fixture/one' }

test('same-folder sessions are kept separately and marked as shared', () => {
  const other = { ...sample, id: 'cli_other', localId: randomUUID(), title: 'Second', cwd: 'd:/FIXTURE/one/' }
  const solo = { ...sample, id: 'cli_solo', localId: randomUUID(), title: 'Third', cwd: 'D:/fixture/two' }
  const rows = roster('', [], '', [sample, other, solo], new Map())
  assert.deepEqual(rows.map(r => [r.title, r.shared]), [['Example', true], ['Second', true], ['Third', false]])
})

test('discover a new session, update its name, exclude self and remove exited processes on the next scan', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-roster-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const dir = path.join(home, '.claude', 'sessions')
  fs.mkdirSync(dir, { recursive: true })
  const id = randomUUID()
  const file = path.join(dir, process.pid + '.json')
  const write = name => fs.writeFileSync(file, JSON.stringify({ pid: process.pid, sessionId: id, startedAt: Date.now(), name, cwd: sample.cwd, kind: 'interactive', entrypoint: 'cli' }))
  assert.deepEqual(roster(home, [], ''), [])
  write('Studio')
  assert.equal(roster(home, [], '')[0].title, 'Studio')
  write('Example session')
  assert.equal(roster(home, [], '')[0].title, 'Example session')
  assert.deepEqual(roster(home, [], id), [])
  fs.unlinkSync(file)
  assert.deepEqual(roster(home, [], ''), [])
})

test('matching desktop and terminal handles share one row even in a worktree', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-map-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const dir = path.join(home, 'AppData', 'Local', 'Claude-Data', 'desktop-profile', 'claude-code-sessions', 'account', 'team')
  fs.mkdirSync(dir, { recursive: true })
  const id = 'local_' + randomUUID()
  fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({sessionId:id,cliSessionId:sample.localId}))
  const rows = roster(home, [{ id, title: 'Example', cwd: 'D:/projects' }], '', [sample])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, id)
  assert.equal(rows[0].localId, sample.localId)
  assert.equal(rows[0].cwd, sample.cwd)
})
