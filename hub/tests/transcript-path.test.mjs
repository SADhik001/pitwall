import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { localTranscript } from '../scripts/transcript-path.mjs'

const one = randomUUID()
const two = randomUUID()
const cwd = 'D:\\Work Space\\my.repo'

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-path-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const add = (id, project = 'D--Work-Space-my-repo') => {
    const dir = path.join(home, '.claude', 'projects', project)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, id + '.jsonl')
    fs.writeFileSync(file, '')
    return file
  }
  return { home, add }
}

test('same checkout resolves each session independently', t => {
  const { home, add } = fixture(t)
  const first = add(one)
  assert.equal(localTranscript(home, cwd, two), '')
  const second = add(two)
  assert.equal(localTranscript(home, cwd, one), first)
  assert.equal(localTranscript(home, 'D:/Work Space/my.repo/', two), second)
})

test('a sibling project with a shared prefix never supplies the transcript', t => {
  const { home, add } = fixture(t)
  add(one, 'D--Work-Space-my-repo-copy')
  assert.equal(localTranscript(home, cwd, one), '')
})

test('rejects malformed identifiers, traversal and missing directories', t => {
  const { home, add } = fixture(t)
  assert.equal(localTranscript(home, cwd, one), '')
  add(one)
  add('bad')
  for (const id of [null, undefined, [one], 'bad', '../D--Work-Space-my-repo/' + one]) {
    assert.equal(localTranscript(home, cwd, id), '')
  }
  assert.equal(localTranscript(home, '', one), '')
  assert.equal(localTranscript(home, 'D--Work-Space-my-repo', one), '')
})
