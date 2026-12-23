import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { recentDispatches } from '../scripts/worker-state.mjs'

const collector = fileURLToPath(new URL('../scripts/collect.mjs', import.meta.url))

test('collector reads the portable state and returns only generic slot labels and quota fields', t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-profile-'))
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }))
  const state = path.join(profile, '.agent-bridge', 'pitwall')
  fs.mkdirSync(state, { recursive: true })
  const env = { ...process.env, PITWALL_HOME: '', USERPROFILE: profile }
  const run = () => {
    const result = spawnSync(process.execPath, [collector, 'limits'], { env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const now = Date.now()
  const window = { used: 41, resetsAt: now + 36e5 }
  assert.deepEqual(run(), [])
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ allowedAgents: ['agent12', 'agent2', 'agent2', 'antigravity'], antigravityEnabled: false }))
  fs.writeFileSync(path.join(state, 'limits.json'), JSON.stringify({ readAt: now, list: [
    { id: 'agent2', name: 'Private label', short: window },
    { id: 'agent3', name: 'Previous slot', short: window },
  ] }))
  assert.deepEqual(run(), [
    { id: 'agent2', name: 'GPT-2', short: window, week: null, at: now, error: '', blocked: false },
    { id: 'agent12', name: 'GPT-12', short: null, week: null, error: 'No saved usage yet', blocked: false },
  ])

  const at = new Date(now).toISOString()
  fs.writeFileSync(path.join(state, 'dispatch.jsonl'), [
    { run: 'sample', agent: 'agent2', state: 'working', at },
    { run: 'sample', state: 'done' },
    { run: 'unconfigured', agent: 'agent3', state: 'working', at },
  ].map(row => JSON.stringify(row)).join('\n') + '\n{')
  assert.deepEqual(recentDispatches(state, ['agent2'], now), [{ agent: 'agent2', at, state: 'done' }])
})
