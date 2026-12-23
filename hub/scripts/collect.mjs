// Collect sessions, workers, and saved usage from this machine.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { roster } from './roster.mjs'
import { liveSessions } from './live.mjs'
import { stateDirectory, readSlots, readLimits, recentDispatches } from './worker-state.mjs'
import { localTranscript } from './transcript-path.mjs'
import { clip, json, readCodexRun, readTranscript } from './read.mjs'

const profile = os.homedir()
const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(profile, '.claude')
const state = stateDirectory(profile)
const DAY = 86400e3
const norm = p => String(p || '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
const list = d => { try { return fs.readdirSync(d) } catch { return [] } }
const stat = f => { try { return fs.statSync(f) } catch { return null } }
function read(file, maxBytes, fromStart = false) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const { size } = fs.fstatSync(fd)
    const len = Math.min(size, maxBytes)
    const buf = Buffer.alloc(len)
    const count = fs.readSync(fd, buf, 0, len, fromStart ? 0 : size - len)
    return buf.toString('utf8', 0, count)
  } catch {
    return ''
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

// A worktree's .git file names the repository it belongs to.
function repoOf(cwd) {
  try {
    const m = fs.readFileSync(path.join(cwd, '.git'), 'utf8').match(/gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees/)
    if (m) return norm(m[1])
  } catch { /* a normal checkout, or gone */ }
  return norm(cwd)
}

function codexRuns(now, slots) {
  const runs = []
  for (const agent of slots.filter(id => id.startsWith('agent'))) {
    for (const ago of [0, 1]) {
      const d = new Date(now - ago * DAY)
      const dir = path.join(state, 'accounts', agent, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'))
      for (const f of list(dir)) {
        if (!f.endsWith('.jsonl')) continue
        const file = path.join(dir, f)
        const st = stat(file)
        if (!st || now - st.mtimeMs > 12 * 3600e3) continue
        runs.push({ agent, file, m: st.mtimeMs, size: st.size })
      }
    }
  }
  return runs.sort((a, b) => b.m - a.m).slice(0, 50).map(r => {
    const first = read(r.file, 250_000, true)
    const cwd = json(`"${first.match(/"cwd":"((?:[^"\\]|\\.)*)"/)?.[1] || ''}"`) || ''
    const run = readCodexRun(r.size > 1_200_000 ? `${first}\n${read(r.file, 1_000_000)}` : read(r.file, r.size))
    // No end was written and nothing for 20 minutes: the process is gone.
    if (run.state === 'working' && now - r.m > 20 * 60e3) run.state = 'stopped'
    return { agent: r.agent, cwd, repo: repoOf(cwd), at: new Date(r.m).toISOString(), ...run }
  })
}

const git = cwd => new Promise(done => {
  if (!cwd) return done({ branch: '', changed: -1 })
  execFile('git', ['--no-optional-locks', '-C', cwd, 'status', '--porcelain', '-b'], { timeout: 8000, windowsHide: true, maxBuffer: 4e6 }, (error, out) => {
    if (error) return done({ branch: '', changed: -1 })
    const [head, ...rest] = out.trim().split('\n')
    done({ branch: head.replace(/^## /, '').split('...')[0], changed: rest.filter(Boolean).length })
  })
})

async function sessions(input) {
  const now = Date.now()
  const slots = readSlots(state)
  const runs = codexRuns(now, slots)
  const dispatches = recentDispatches(state, slots, now)
  const roots = input.map(s => norm(s.cwd))
  const owner = run => {
    let best = -1
    for (const c of [norm(run.cwd), run.repo]) roots.forEach((r, i) => {
      if (r && (c === r || c.startsWith(`${r}/`)) && (best < 0 || r.length > roots[best].length)) best = i
    })
    return input[best]?.shared ? -1 : best
  }
  const owned = runs.map(r => ({ ...r, owner: owner(r) }))
  const rows = await Promise.all(input.map(async (s, i) => {
    if (s.skip) return null
    const file = localTranscript(profile, s.cwd, s.localId, claudeDir)
    const t = file ? readTranscript(read(file, 30_000_000)) : readTranscript('')
    const sub = file.slice(0, -6)
    const jobs = t.jobs.map(j => {
      const st = j.agentId ? stat(path.join(sub, 'subagents', `agent-${j.agentId}.jsonl`)) : null
      let state = j.state
      // A job whose session restarted never reports an end.
      if (state === 'working' && (j.agentId ? now - (st?.mtimeMs || 0) > 15 * 60e3 : now - Date.parse(j.at) > 45 * 60e3)) state = 'stopped'
      let step = ''
      let feed = []
      if (state === 'working' && st) {
        const inner = readTranscript(read(path.join(sub, 'subagents', `agent-${j.agentId}.jsonl`), 400_000).replaceAll('"isSidechain":true', '"isSidechain":false'))
        step = inner.doing
        feed = inner.feed.slice(-10)
      }
      return { who: j.kind, id: j.kind === 'Claude' ? 'claude' : 'command', model: j.model, effort: j.effort || '', what: j.what, state, step, at: j.at, feed }
    })
    const gpt = owned.filter(r => r.owner === i).map(r => ({ who: `GPT-${r.agent.slice(5)}`, id: r.agent, model: r.model || 'gpt', effort: r.effort || '', what: r.task, state: r.state, step: r.state === 'working' ? r.step : r.said, at: r.startedAt || r.at, feed: r.feed }))
    const recent = [...gpt, ...jobs.filter(j => j.who === 'Claude' || j.state === 'working')]
      .filter(j => j.state === 'working' || now - Date.parse(j.at) < 12 * 3600e3)
      .sort((a, b) => Number(b.state === 'working') - Number(a.state === 'working') || Date.parse(b.at) - Date.parse(a.at))
      .slice(0, 10)
    return {
      id: s.id, steps: t.steps, said: clip(t.said, 6000), saidAt: t.saidAt, recap: t.recap, ask: t.ask, options: t.options, isDialog: t.isDialog, asked: t.asked, askedAt: t.askedAt,
      thread: t.thread, feed: t.feed,
      doing: clip(t.doing, 120), model: t.model, tokens: t.tokens, turnStartedAt: t.turnStartedAt, agents: recent, ...(await git(s.cwd)),
    }
  }))
  const agents = slots.map(id => ({
    id,
    working: owned.filter(run => run.agent === id && run.state === 'working').map(run => input[run.owner]?.title || 'another folder'),
    today: dispatches.filter(run => run.agent === id && new Date(run.at).toDateString() === new Date(now).toDateString()).length,
  }))
  // Dispatch records cover workers that have no session transcript.
  for (const agent of agents) {
    if (!agent.working.length && dispatches.some(run => run.agent === agent.id && run.state === 'working')) agent.working.push('another folder')
  }
  return { rows: rows.filter(Boolean), agents }
}

if (process.argv[2] === 'limits') console.log(JSON.stringify(readLimits(state)))
else if (process.argv[2] === 'live') {
  const { desktop, self } = JSON.parse(fs.readFileSync(0, 'utf8'))
  const live = liveSessions(profile, undefined, claudeDir)
  console.log(JSON.stringify(roster(profile, desktop, self, live, undefined, claudeDir, process.env.LOCALAPPDATA)))
}
else if (process.argv[2] === 'sessions') console.log(JSON.stringify(await sessions(JSON.parse(fs.readFileSync(0, 'utf8')))))
