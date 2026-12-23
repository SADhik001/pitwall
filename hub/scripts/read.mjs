// Reading one Claude transcript or one Codex run from its text. No Node here, so the tests can load it.
export const clip = (s, n) => { const t = String(s || '').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }
export const json = s => { try { return JSON.parse(s) } catch { return null } }

const textOf = content => typeof content === 'string' ? content
  : (content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
const flat = s => String(s || '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`#>]+/g, '').replace(/\s+/g, ' ').trim()
const file = p => String(p || '').split(/[\\/]/).at(-1)

/** What sort of step a tool call is, for its icon and colour. */
export function kindOf(name) {
  if (/^(Bash|PowerShell)$/.test(name)) return 'run'
  if (name === 'Read' || name === 'NotebookRead') return 'read'
  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(name)) return 'edit'
  if (/^(Grep|Glob)$/.test(name)) return 'search'
  if (/^(Agent|Task|Workflow)$/.test(name)) return 'agent'
  if (/^Web/.test(name)) return 'web'
  if (name === 'SendMessage' || /__send_message$/.test(name)) return 'message'
  if (name === 'AskUserQuestion') return 'ask'
  return 'tool'
}

// A step as the chat shows it.
function describe(tool) {
  const i = tool.input || {}
  switch (tool.name) {
    case 'Read': return `Read ${file(i.file_path)}`
    case 'Edit': case 'MultiEdit': return `Edited ${file(i.file_path)}`
    case 'Write': return `Wrote ${file(i.file_path)}`
    case 'Grep': return clip(`Searched for “${i.pattern}”`, 90)
    case 'Glob': return clip(`Listed ${i.pattern}`, 90)
    case 'WebSearch': return clip(`Searched the web: ${i.query}`, 90)
    case 'WebFetch': return clip(`Read ${String(i.url || '').replace(/^https?:\/\//, '').split('/')[0]}`, 90)
    case 'Agent': return clip(`Agent: ${i.description || 'task'}`, 90)
    case 'Skill': return `Used the ${i.skill} skill`
    case 'AskUserQuestion': return clip(`Asked: ${i.questions?.[0]?.question || ''}`, 90)
  }
  if (i.description) return clip(i.description, 90)
  const name = tool.name.replace(/^mcp__.*__/, '').replaceAll('_', ' ')
  const about = i.file_path ? file(i.file_path) : i.pattern || i.query || i.skill || ''
  return clip(about ? `${name}: ${about}` : name, 90)
}

// The pinned plan, replayed from the update_plan calls.
export function applyPlan(steps, input) {
  if (input.items) return input.items.map(s => ({ content: s.content, status: s.status }))
  const next = steps.map(s => ({ ...s }))
  if (input.advance) {
    const at = next.findIndex(s => s.status === 'in_progress')
    if (at >= 0) next[at].status = 'completed'
    const then = next.find(s => s.status === 'pending')
    if (then) then.status = 'in_progress'
  }
  for (const n of input.done || []) if (next[n - 1]) next[n - 1].status = 'completed'
  if (input.start && next[input.start - 1]) {
    for (const s of next) if (s.status === 'in_progress') s.status = 'pending'
    next[input.start - 1].status = 'in_progress'
  }
  return next
}

const DASH = /^The user sent you this from their sessions dashboard, in their own words\.\s*/
/** A message as the person wrote it, and who sent it. */
function sender(raw, body, origin) {
  if (DASH.test(body)) {
    const rest = body.replace(DASH, '')
    return { who: 'you', text: rest.match(/\nTheir answer: ([\s\S]*)$/)?.[1]?.trim() || rest }
  }
  return { who: origin === 'peer' || /<cross-session-message/.test(raw) ? 'opus' : 'you', text: body }
}

export function readTranscript(text) {
  const out = { steps: [], said: '', saidAt: '', recap: '', ask: '', options: [], isDialog: false, asked: '', askedAt: '', doing: '', model: '', tokens: 0, turnStartedAt: '' }
  const jobs = new Map()
  const ended = new Map()
  const thread = []
  let feed = []
  const byId = new Map()
  let say = null
  // What a turn ended on joins the thread with the steps it took (30 at most, newest last).
  const flush = () => { if (say) thread.push({ who: 'session', text: clip(say.text, 6000), at: say.at, steps: feed.slice(-30) }); say = null }
  for (const line of text.split('\n')) {
    // Ends are told in several kinds of row: by tool-use id, or by task id after a restart.
    if (line.includes('</task-id>')) {
      const state = line.match(/<status>([a-z]+)/)?.[1]
      if (state) for (const m of line.matchAll(/<(?:task|tool-use)-id>([\w-]+)</g)) ended.set(m[1], state === 'completed' ? 'done' : state === 'failed' ? 'failed' : 'stopped')
    }
    if (!line.includes('"type":"assistant"') && !line.includes('"type":"user"')) continue
    const r = json(line)
    if (!r || r.isSidechain || !r.message) continue
    if (r.type === 'assistant') {
      const u = r.message.usage
      if (u && r.message.model !== '<synthetic>') {
        out.tokens = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0)
        out.model = r.message.model
      }
      for (const b of r.message.content || []) {
        if (b.type === 'text' && b.text.trim()) {
          out.said = b.text.trim(); out.saidAt = r.timestamp
          say = { text: out.said, at: r.timestamp }
          feed.push({ kind: 'say', text: clip(flat(b.text), 260), at: r.timestamp, state: 'done' })
        }
        if (b.type !== 'tool_use') continue
        if (b.name.endsWith('__update_plan')) out.steps = applyPlan(out.steps, b.input || {})
        else if (b.name.endsWith('__wrap_up')) Object.assign(out, { recap: b.input?.recap || '', ask: b.input?.ask || '', options: (b.input?.actions || []).map(a => a.label).filter(Boolean) })
        else {
          if (b.name === 'AskUserQuestion') {
            const q = b.input?.questions?.[0]
            Object.assign(out, { ask: q?.question || '', options: (q?.options || []).map(o => o.label), isDialog: true, dialogId: b.id })
          } else out.doing = describe(b)
          const step = { kind: kindOf(b.name), text: describe(b), at: r.timestamp, state: 'running' }
          feed.push(step); byId.set(b.id, step)
        }
        if (b.name === 'Agent') jobs.set(b.id, { what: clip(b.input?.description, 80), kind: 'Claude', model: b.input?.model || '', effort: b.input?.effort || '', at: r.timestamp, agentId: '', state: 'working' })
      }
      if (feed.length > 80) feed = feed.slice(-40)
      continue
    }
    const content = r.message.content
    const results = Array.isArray(content) ? content.filter(b => b.type === 'tool_result') : []
    for (const b of results) {
      if (out.isDialog && b.tool_use_id === out.dialogId) Object.assign(out, { ask: '', options: [], isDialog: false })
      const step = byId.get(b.tool_use_id)
      if (step) step.state = b.is_error ? 'error' : 'done'
      const job = jobs.get(b.tool_use_id)
      const t = r.toolUseResult
      if (job) {
        job.agentId = t?.agentId || job.agentId
        job.model = t?.resolvedModel || job.model
        if (t?.status !== 'async_launched') job.state = b.is_error ? 'failed' : 'done'
      } else if (t?.backgroundTaskId) {
        jobs.set(b.tool_use_id, { task: t.backgroundTaskId, what: out.doing, kind: 'Command', model: '', effort: '', at: r.timestamp, agentId: '', state: 'working' })
      }
    }
    if (results.length) continue
    const raw = textOf(content)
    const body = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/<\/?cross-session-message[^>]*>/g, '').trim()
    const origin = r.origin?.kind || ''
    if (!r.isMeta && !r.isCompactSummary) {
      // A new turn: what the last one ended on joins the thread, and the steps start over.
      flush()
      feed = []; byId.clear()
      Object.assign(out, { turnStartedAt: r.timestamp, ask: '', options: [], isDialog: false })
    }
    const hasImage = Array.isArray(content) && content.some(b => b.type === 'image')
    if (!r.isMeta && !r.isCompactSummary && origin === 'human' && !body && hasImage) thread.push({ who: 'you', text: '(an image)', at: r.timestamp })
    // A prompt a plugin submitted is not part of the conversation with the person.
    if (!r.isMeta && !r.isCompactSummary && origin && origin !== 'task-notification' && origin !== 'plugin' && body && !body.startsWith('<')) {
      out.asked = clip(body, 400)
      out.askedAt = r.timestamp
      out.recap = ''
      const from = sender(raw, body, origin)
      thread.push({ who: from.who, text: clip(from.text, 3000), at: r.timestamp })
    }
  }
  // A turn still running with no text yet is held by its steps alone.
  const isSilent = !say && feed.length > 0
  flush()
  if (isSilent) thread.push({ who: 'session', text: '', at: feed.at(-1).at, steps: feed.slice(-30) })
  for (const [id, job] of jobs) if (job.state === 'working') job.state = ended.get(id) || ended.get(job.agentId) || ended.get(job.task) || 'working'
  return { ...out, jobs: [...jobs.values()], thread: thread.slice(-40), feed: feed.slice(-30) }
}

// The commands a Codex code cell ran, first line of each.
function commandsOf(input) {
  const found = [...String(input || '').matchAll(/cmd:\s*(?:"((?:[^"\\]|\\.)*)"|`([^`]*)`)/g)].map(m => (m[1] !== undefined ? json(`"${m[1]}"`) : m[2].replace(/\\(.)/g, '$1')) || '')
  return found.map(c => clip(c.split('\n').find(l => l.trim()) || c, 110)).filter(Boolean)
}

export function readCodexRun(text) {
  const run = { state: 'working', startedAt: '', endedAt: '', step: '', said: '', task: '', model: '', effort: '', feed: [] }
  for (const line of text.split('\n')) {
    if (line.length > 400_000) continue
    const r = json(line)
    const p = r?.payload
    if (!p) continue
    const at = r.timestamp
    if (r.type === 'turn_context') { run.model = p.model || run.model; run.effort = p.effort || run.effort; continue }
    if (p.type === 'task_started') Object.assign(run, { state: 'working', startedAt: at, endedAt: '', step: '', feed: [] })
    else if (p.type === 'task_complete') {
      const why = p.error?.codex_error_info || ''
      Object.assign(run, { state: p.error ? (/usage_limit/.test(why) ? 'limit' : 'failed') : 'done', endedAt: at })
      if (p.last_agent_message || p.error?.message) run.said = clip(p.last_agent_message || p.error.message, 600)
    } else if (p.type === 'turn_aborted') Object.assign(run, { state: 'stopped', endedAt: at })
    else if (p.type === 'agent_message' && p.message) { run.step = clip(p.message, 160); run.feed.push({ kind: 'say', text: clip(flat(p.message), 220), at, state: 'done' }) }
    else if (p.type === 'item_completed' && p.item?.type === 'AgentMessage') run.step = clip(textOf((p.item.content || []).map(c => ({ ...c, type: 'text' }))), 160)
    else if (p.type === 'item_completed' && p.item?.type === 'UserMessage') {
      const t = textOf((p.item.content || []).map(c => ({ ...c, type: 'text' })))
      if (t) run.task = clip(t.replace(/^\s*(GOAL|TASK):\s*/i, '').trim().split('\n')[0], 110)
    } else if (p.type === 'custom_tool_call') {
      const edits = [...String(p.input || '').matchAll(/\*\*\* (?:Update|Add) File: ([^\n\\"]+)/g)].map(m => file(m[1].trim()))
      const cmds = commandsOf(p.input)
      if (edits.length) run.feed.push({ kind: 'edit', text: clip(`Edited ${[...new Set(edits)].join(', ')}`, 110), at, state: 'done' })
      for (const c of cmds) run.feed.push({ kind: 'run', text: c, at, state: 'done' })
      const used = [...new Set([...String(p.input || '').matchAll(/tools\.(\w+)\(/g)].map(m => m[1]).filter(n => n !== 'exec_command' && n !== 'apply_patch'))]
      if (!edits.length && !cmds.length) run.feed.push({ kind: 'tool', text: used.length ? clip(used.join(', ').replaceAll('_', ' '), 90) : 'Ran a script', at, state: 'done' })
    } else if (p.type === 'function_call' && p.name && p.name !== 'wait') run.feed.push({ kind: p.name === 'apply_patch' ? 'edit' : 'tool', text: p.name.replaceAll('_', ' '), at, state: 'done' })
    if (run.feed.length > 60) run.feed = run.feed.slice(-20)
  }
  if (run.state === 'working' && run.feed.length) run.feed.at(-1).state = 'running'
  run.feed = run.feed.slice(-12)
  return run
}
