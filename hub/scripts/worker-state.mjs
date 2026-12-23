import fs from 'node:fs'
import path from 'node:path'

export function stateDirectory(profile) {
  return path.resolve(process.env.PITWALL_HOME || path.join(profile, '.agent-bridge', 'pitwall'))
}

function readJson(root, file) {
  try { return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')) } catch { return null }
}

export function readSlots(root) {
  const config = readJson(root, 'config.json')
  const ids = Array.isArray(config?.allowedAgents) ? config.allowedAgents : []
  const numbered = [...new Set(ids)].filter(id => typeof id === 'string' && /^agent[1-9]\d*$/.test(id))
  numbered.sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
  if (config?.antigravityEnabled === true && config.antigravityModel && ids.includes('antigravity')) numbered.push('antigravity')
  return numbered
}

function windowOf(window) {
  return Number.isFinite(window?.used) && window.used >= 0
    ? { used: window.used, resetsAt: Number.isFinite(window.resetsAt) ? window.resetsAt : 0 }
    : null
}

export function readLimits(root) {
  const cache = readJson(root, 'limits.json')
  const saved = Array.isArray(cache?.list) ? cache.list : []
  return readSlots(root).map(id => {
    const reading = saved.find(row => row?.id === id)
    const name = id === 'antigravity' ? 'Antigravity' : `GPT-${id.slice(5)}`
    const short = windowOf(reading?.short)
    const week = windowOf(reading?.week)
    const at = reading?.at ?? cache?.readAt
    const error = reading?.error ? 'Usage reading failed' : short || week ? '' : 'No saved usage yet'
    return { id, name, short, week, ...(Number.isFinite(at) && reading ? { at } : {}), error, blocked: (short?.used ?? 0) >= 100 || (week?.used ?? 0) >= 100 }
  })
}

export function recentDispatches(root, slots, now) {
  const runs = new Map()
  let fd
  try {
    fd = fs.openSync(path.join(root, 'dispatch.jsonl'), 'r')
    const size = fs.fstatSync(fd).size
    const tail = Buffer.alloc(Math.min(size, 400_000))
    const count = fs.readSync(fd, tail, 0, tail.length, size - tail.length)
    for (const line of tail.toString('utf8', 0, count).split('\n')) {
      try {
        const row = JSON.parse(line)
        if (typeof row?.run === 'string') runs.set(row.run, { ...runs.get(row.run), ...row })
      } catch { /* A partial line can appear while the orchestrator writes. */ }
    }
  } catch {
    return []
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
  return [...runs.values()]
    .filter(run => slots.includes(run.agent) && now - Date.parse(run.at) < 24 * 3600e3)
    .map(({ agent, at, state }) => ({ agent, at, state: state === 'working' && now - Date.parse(at) > 3600e3 ? 'stopped' : state }))
}
