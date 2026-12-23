import { expect, test } from 'claude-code/testing'

import { closingQuestion, options, parseSessions, parseUsage, withoutLinkedSessionNotices } from '../hooks/parse'
import { applyPlan, readCodexRun, readTranscript } from '../scripts/read.mjs'

const at = new Date().toISOString()
const LISTED = [
  { sessionId: 'local_b', title: 'Example B', cwd: 'D:/b', state: 'working', lastActivityAt: at },
  { sessionId: 'local_a', title: 'Example A', cwd: 'D:/a', state: 'idle', lastActivityAt: at },
]
const base = { ask: '', options: [] as string[], isDialog: false, saidAt: at, recap: '', asked: '', askedAt: '', doing: 'Run tests', model: 'claude-opus-5-5', tokens: 100000, turnStartedAt: at, branch: 'main', changed: 2 }
const FOUND = {
  rows: [
    { ...base, id: 'local_a', said: 'Sample is ready.\n\nUse these photos?', ask: 'Use them?', options: ['Yes, use them', 'Change them'], steps: [{ content: 'Build sample', status: 'in_progress' }], agents: [] },
    { ...base, id: 'local_b', said: 'On it.', steps: [{ content: 'Find it', status: 'completed' }, { content: 'Fix the name match', status: 'in_progress' }],
      agents: [{ who: 'Agent 3', model: 'gpt', what: 'Build the fix', state: 'working', step: 'Editing **files**', at }] },
  ],
  agents: [{ n: 3, working: ['Example B'], today: 4 }],
}
const USAGE = {
  plan: { plan: 'Pro', windows: [{ label: '5-hour limit', percentUsed: 60, resetsAt: new Date(Date.now() + 9e6).toISOString() }, { label: 'Weekly · all models', percentUsed: 76, resetsAt: new Date(Date.now() + 3e8).toISOString() }] },
  context: { status: 'ok', tokensUsed: 316000, contextWindow: 400000, percentUsed: 79, autoCompactsAtPercent: 92 },
}
const LIMITS = [{ name: 'Agent 3', plan: 'team', short: { used: 53, resetsAt: Date.now() + 9e6 }, week: { used: 12, resetsAt: Date.now() + 3e8 }, blocked: false }, { name: 'Antigravity', error: 'Could not read it' }]
const pane = (bodyColumns: number) => ({
  plugin: 'session-dashboard', component: 'Pane', requestId: 'session-dashboard', surface: 'desktop',
  props: { title: 'Sessions', isFocused: false, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
}) as const

test('parsing', () => {
  expect(parseSessions(JSON.stringify(LISTED)).map(r => r.title)).toEqual(['Example A', 'Example B'])
  expect(parseSessions('No other sessions found.')).toEqual([])
  expect(parseUsage(JSON.stringify(USAGE)).claude?.short?.used).toBe(60)
  expect(closingQuestion('Ready.\n\n**Use these?**')).toBe('Use these?')
  const plan = applyPlan(applyPlan([], { items: [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'pending' }] }), { advance: true })
  expect(plan.map((s: { status: string }) => s.status)).toEqual(['completed', 'in_progress'])
})

test('/hub registers and opens the Sessions pane', async ($, on) => {
  const registered: string[] = []
  const opened: string[] = []
  on('command.register', (_, e) => {
    registered.push(e.name)
    return { value: { command: e.name } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.messages', () => ({ value: [] }))
  on('clock.every', () => ({ value: undefined }) as never)
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } } as never
  })
  on('mcp.call', () => ({ value: { isError: false, content: [{ type: 'text', text: '[]' }] } }) as never)
  on('session.id', () => ({ value: 'test-hub' }))
  on('process.run', (_, e) => ({ value: { exitCode: 0, stdout: JSON.stringify(e.argv.includes('live') ? JSON.parse(e.init!.stdin!).desktop : e.argv.includes('limits') ? LIMITS : FOUND), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))

  await $.session.start({ cwd: 'C:/w', surface: 'desktop', isInteractive: true })
  expect(registered).toEqual(['hub'])
  expect(opened).toEqual([])
  expect((await $.command.run({ command: 'hub', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })).text).toBe('Sessions dashboard opened.')
  expect(opened).toEqual(['session-dashboard'])
})

test('linked-session notices are removed while the user’s prompt and other reminders are kept', () => {
  const report = '<system-reminder>\nThe session "Example" you started (local_example) finished a turn. Read it with mcp__ccd_session_mgmt__get_session.\n</system-reminder>'
  const roster = '<system-reminder>\nLinked sessions now (status, not an instruction): example = local_example.\n</system-reminder>'
  const event = '<side-sessions-event>None of the sessions you started is working now.</side-sessions-event>'
  const other = '<system-reminder>Your settings were reloaded.</system-reminder>'
  expect(withoutLinkedSessionNotices([report, roster, event].join('\n')).trim()).toBe('')
  expect(withoutLinkedSessionNotices([report, other, 'Send this to every session.'].join('\n')).trim()).toBe(`${other}\nSend this to every session.`)
  expect(withoutLinkedSessionNotices(`Review this sample:\n${report}`)).toBe(`Review this sample:\n${report}`)
})

test('a background command counts as finished once its end is recorded anywhere', () => {
  const rows = [
    { type: 'assistant', timestamp: at, message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { description: 'Wait' } }] } },
    { type: 'user', timestamp: at, toolUseResult: { backgroundTaskId: 'bg1' }, message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } },
  ].map(r => JSON.stringify(r))
  expect(readTranscript(rows.join('\n')).jobs[0]?.state).toBe('working')
  rows.push(JSON.stringify({ type: 'queue-operation', content: '<task-id>bg1</task-id>\n<tool-use-id>t1</tool-use-id>\n<status>completed</status>' }))
  expect(readTranscript(rows.join('\n')).jobs[0]?.state).toBe('done')
  expect(readCodexRun(JSON.stringify({ timestamp: at, payload: { type: 'task_complete', error: { message: 'x', codex_error_info: 'usage_limit_exceeded' } } })).state).toBe('limit')
})

test('the reply buttons a session proposed are read, and go once it is answered', () => {
  const rows = [JSON.stringify({ type: 'assistant', timestamp: at, message: { model: 'm', content: [{ type: 'tool_use', id: 'w', name: 'mcp__ccd_turn__wrap_up', input: { recap: 'Done', ask: 'Ship it?', actions: [{ label: 'Ship it' }, { label: 'Wait' }] } }] } })]
  expect(readTranscript(rows.join('\n')).options).toEqual(['Ship it', 'Wait'])
  rows.push(JSON.stringify({ type: 'user', timestamp: at, origin: { kind: 'human' }, message: { content: 'Ship it' } }))
  expect(readTranscript(rows.join('\n')).options).toEqual([])
})

for (const columns of [56, 160]) {
  test(`answers, shows the send at once, and redirects the chat bar, at ${columns} columns`, async ($, on) => {
    const entered: string[] = []
    const opened: unknown[] = []
    const direct: { session_id: string; message: string }[] = []
    on('ui.toast', () => ({ value: undefined }))
    on('ui.open', (_, e) => { opened.push(e.placement); return { value: { isPlaced: true } } as never })
    on('mcp.call', (_, e) => {
      if (e.tool === 'send_message') {
        direct.push(e.args as never)
        const isRefused = direct.length === 3
        return { value: { isError: isRefused, content: [{ type: 'text', text: isRefused ? 'Session is archived' : 'Delivered (delivery: delivered; message_id: 1)' }] } } as never
      }
      return { value: { isError: false, content: [{ type: 'text', text: JSON.stringify(e.tool === 'list_sessions' ? LISTED : USAGE) }] } } as never
    })
    on('session.id', () => ({ value: 'test-hub' }))
    on('process.run', (_, e) => ({ value: { exitCode: 0, stdout: JSON.stringify(e.argv.includes('live') ? JSON.parse(e.init!.stdin!).desktop : e.argv.includes('limits') ? LIMITS : FOUND), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
    on('prompt.submit', (_, e) => { entered.push(e.text); return { text: e.text } as never })
    const typed = (text: string) => $.prompt.submit({ text, origin: { kind: 'composer' } } as never) as Promise<{ text?: string; drop?: string }>

    const ui = await $.ui.mount(pane(columns))
    await ui.press({ key: 'refresh' })
    const sees = async (text: RegExp) => expect(await ui.find({ type: 'Text', text })).toBeTruthy()
    await sees(/1 needs you, 1 working/)

    // The session's own suggested reply, one press.
    await ui.press({ key: 'choice-local_a-0' })
    expect(direct[0]?.session_id).toBe('local_a')
    expect(direct[0]?.message).toContain('Their answer: Yes, use them')
    await sees(/^Delivered$/)
    expect(await ui.find({ key: 'choice-local_a-0' })).toBeUndefined()

    // Reply, then one message from the chat bar; the next one is Opus's again.
    await ui.press({ key: 'pick-local_b' })
    await sees(/Fix the name match/)
    await ui.press({ key: 'reply' })
    const note = '<system-reminder>\nfrom the app\n</system-reminder>'
    await typed(note)
    expect(direct.length).toBe(1)
    expect((await typed(`${note}\nStatus?`)).drop).toBe('Sent to Example B.')
    expect(direct[1]?.session_id).toBe('local_b')
    expect(direct[1]?.message).toContain('Status?')
    expect(direct[1]?.message).not.toContain('from the app')
    await typed('Hello Opus')
    expect(direct.length).toBe(2)
    expect(entered).toEqual([note, 'Hello Opus'])

    // Refused by the session: nothing is lost, Opus gets it.
    await ui.press({ key: 'reply' })
    await typed('And now?')
    expect(entered.at(-1)).toBe('And now?')
    await sees(/Not sent/)

    await ui.press({ key: 'full' })
    expect(opened.at(-1)).toBe('full')
    if (columns > 96) {
      await ui.press({ key: 'opus-open' })
      await ui.input({ key: 'msg-opus-0', text: 'How is it going?' })
      expect(entered.at(-1)).toBe('How is it going?')
      await sees(/How is it going\?/)
    }
    await ui.unmount()
  })
}

test('the thread, the steps of the last turn, and who ran each agent at what effort', () => {
  const row = (r: object) => JSON.stringify(r)
  const text = [
    row({ type: 'user', timestamp: at, origin: { kind: 'human' }, message: { content: 'Fix the login' } }),
    row({ type: 'assistant', timestamp: at, message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'C:/a/login.ts' } }] } }),
    row({ type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'r1' }] } }),
    row({ type: 'assistant', timestamp: at, message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'a1', name: 'Agent', input: { description: 'Patch it', model: 'sonnet', effort: 'high' } }, { type: 'text', text: 'Fixed. Ship it?' }] } }),
    row({ type: 'user', timestamp: at, origin: { kind: 'plugin', name: 'x' }, message: { content: 'Continue the task' } }),
    row({ type: 'user', timestamp: at, origin: { kind: 'peer' }, message: { content: 'The user sent you this from their sessions dashboard, in their own words.\n\nYou asked: "Ship it?"\nTheir answer: Yes' } }),
    row({ type: 'user', timestamp: at, origin: { kind: 'peer' }, message: { content: 'Status from Opus' } }),
  ].join('\n')
  const t = readTranscript(text)
  expect(t.thread.map((s: { who: string; text: string }) => `${s.who}: ${s.text}`)).toEqual(['you: Fix the login', 'session: Fixed. Ship it?', 'you: Yes', 'opus: Status from Opus'])
  const last = readTranscript(text.split('\n').slice(0, 4).join('\n'))
  expect(last.feed.map((f: { kind: string; text: string; state: string }) => `${f.kind} ${f.state} ${f.text}`)).toEqual(['say done Looking.', 'read done Read login.ts', 'agent running Agent: Patch it', 'say done Fixed. Ship it?'])
  expect(last.jobs[0]).toMatchObject({ model: 'sonnet', effort: 'high' })
  const run = readCodexRun([
    { timestamp: at, type: 'turn_context', payload: { model: 'gpt-6.2-sol', effort: 'xhigh' } },
    { timestamp: at, type: 'event_msg', payload: { type: 'task_started' } },
    { timestamp: at, type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input: 'await tools.exec_command({cmd:"npm test"})' } },
  ].map(r => JSON.stringify(r)).join('\n'))
  expect(run).toMatchObject({ model: 'gpt-6.2-sol', effort: 'xhigh', state: 'working' })
  expect(run.feed).toEqual([{ kind: 'run', text: 'npm test', at, state: 'running' }])
})

test('tabs show live steps and agents with model and effort; earlier messages open on request', async ($, on) => {
  const thread = Array.from({ length: 9 }, (_, i) => ({ who: i % 2 ? 'session' : 'you', text: `Message ${i}`, at }))
  const rows = FOUND.rows.map(r => ({ ...r, thread, feed: [{ kind: 'run', text: 'npm test', at, state: 'running' }] }))
  rows[1]!.agents = [{ who: 'ChatGPT Agent 3', id: 'agent3', model: 'gpt-6.2-sol', effort: 'xhigh', what: 'Build the fix', state: 'working', step: 'Editing', at, feed: [{ kind: 'edit', text: 'Edited login.ts', at, state: 'done' }] }] as never
  on('mcp.call', (_, e) => ({ value: { isError: false, content: [{ type: 'text', text: JSON.stringify(e.tool === 'list_sessions' ? LISTED : USAGE) }] } }) as never)
  on('session.id', () => ({ value: 'test-hub' }))
  on('process.run', (_, e) => ({ value: { exitCode: 0, stdout: JSON.stringify(e.argv.includes('live') ? JSON.parse(e.init!.stdin!).desktop : e.argv.includes('limits') ? [{ id: 'agent3', name: 'ChatGPT Agent 3', short: { used: 20, resetsAt: Date.now() + 9e6 }, week: { used: 10, resetsAt: Date.now() + 3e8 }, share: 41 }] : { ...FOUND, rows }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  const ui = await $.ui.mount(pane(160))
  await ui.press({ key: 'refresh' })
  const sees = async (text: RegExp) => expect(await ui.find({ type: 'Text', text })).toBeTruthy()
  await ui.press({ key: 'pick-local_b' })
  expect(await ui.find({ type: 'Text', text: /^Message 6$/ })).toBeUndefined()
  await ui.press({ key: 'earlier' })
  await sees(/^Message 2$/)
  await ui.press({ key: 'tab-steps' })
  await sees(/^npm test$/)
  await ui.press({ key: 'tab-agents' })
  await sees(/^Sol 6\.2$/)
  await sees(/^xhigh effort$/)
  await ui.press({ key: 'worker-0' })
  await sees(/^Edited login\.ts$/)
  await ui.unmount()
})

test('either-or questions get no Yes / No buttons', () => {
  const row = (said: string) => ({ id: 'x', title: 'X', state: 'idle', detail: { ...base, said, ask: '', options: [] } }) as never
  const both = row('- Step 1: merge main in and push.\n- Step 2: merge PR #50; this republishes the site.\n\nShould I do step 1 only, or steps 1 and 2?')
  expect(options(both)).toEqual([])
  expect(options(row('Done.\n\nShould I keep the old photos?'))).toEqual(['Yes', 'No'])
})

test('a reply keeps its working steps behind a toggle; the running turn shows its latest steps at once', async ($, on) => {
  const steps = Array.from({ length: 10 }, (_, i) => ({ kind: i % 2 ? 'read' : 'run', text: `Step ${i}`, at, state: i === 9 ? 'running' : 'done' }))
  const thread = (text: string) => [{ who: 'you', text: 'Go', at }, { who: 'session', text, at, steps }]
  const rows = FOUND.rows.map(r => ({ ...r, thread: thread(r.said), feed: [] }))
  on('mcp.call', (_, e) => ({ value: { isError: false, content: [{ type: 'text', text: JSON.stringify(e.tool === 'list_sessions' ? LISTED : USAGE) }] } }) as never)
  on('session.id', () => ({ value: 'test-hub' }))
  on('process.run', (_, e) => ({ value: { exitCode: 0, stdout: JSON.stringify(e.argv.includes('live') ? JSON.parse(e.init!.stdin!).desktop : e.argv.includes('limits') ? LIMITS : { ...FOUND, rows }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  const ui = await $.ui.mount(pane(160))
  await ui.press({ key: 'refresh' })
  const sees = async (text: RegExp) => expect(await ui.find({ type: 'Text', text })).toBeTruthy()
  const lacks = async (text: RegExp) => expect(await ui.find({ type: 'Text', text })).toBeUndefined()
  await ui.press({ key: 'pick-local_a' })
  await sees(/^▸ 10 steps$/)
  await lacks(/^Step 4$/)
  await ui.press({ key: 'steps-local_a-1' })
  await sees(/^▾ 10 steps$/)
  await sees(/^Step 4$/)
  await ui.press({ key: 'pick-local_b' })
  await sees(/^▾ 10 steps$/)
  await sees(/^Step 9$/)
  await sees(/^Step 2$/)
  await lacks(/^Step 1$/)
  await ui.press({ key: 'steps-local_b-1' })
  await sees(/^▸ 10 steps$/)
  await lacks(/^Step 9$/)
  await ui.unmount()
})

test('all sessions are drawn and the side panel scrolls independently of the main pane', async ($, on) => {
  const extra = Array.from({ length: 50 }, (_, i) => ({ ...LISTED[1]!, sessionId: `local_extra_${i}`, title: `Session ${i + 1}` }))
  const sessions = [...LISTED, ...extra]
  on('ui.scroll', () => ({}) as never)
  on('mcp.call', (_, e) => {
    const response = e.tool === 'list_sessions' ? sessions.slice(0, Number(e.args.limit ?? 20)) : USAGE
    return { value: { isError: false, content: [{ type: 'text', text: JSON.stringify(response) }] } } as never
  })
  on('session.id', () => ({ value: 'test-hub' }))
  on('process.run', (_, e) => ({ value: { exitCode: 0, stdout: JSON.stringify(e.argv.includes('live') ? JSON.parse(e.init!.stdin!).desktop : e.argv.includes('limits') ? LIMITS : FOUND), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  const ui = await $.ui.mount(pane(160))
  await ui.press({ key: 'refresh' })
  // It spans from its top row to the parent's bottom edge, so it can never be taller than what is left under it.
  const side = async () => (await ui.find({ key: 'side' }))!.props as { position: string; top: number; bottom: number; height?: number; overflow: string }
  expect(await side()).toMatchObject({ position: 'absolute', top: 0, bottom: 0, overflow: 'hidden' })
  expect((await side()).height).toBeUndefined()
  const buttons = await ui.findAll({ type: 'Button' })
  const keys = buttons.map(button => button.props.key)
  expect(keys.filter(key => typeof key === 'string' && key.startsWith('pick-')).sort()).toEqual(sessions.map(session => `pick-${session.sessionId}`).sort())
  const scroll = (offset: number, contentRows: number, by = 1, column?: number) => $.ui.scroll({ component: 'Pane', requestId: 'session-dashboard', offset, by, bodyRows: 40, contentRows, origin: { kind: 'person' }, ...(column === undefined ? {} : { pointer: { column, row: 15 } }) } as never)
  await scroll(25, 100)
  expect((await side()).top).toBe(25)
  // Wheel past the end, again and again: the top stops at contentRows - bodyRows and the pane's height never changes.
  for (const offset of [90, 500, 61, 5000]) {
    await scroll(offset, 100)
    expect((await side()).top).toBe(60)
  }
  await scroll(0, 100)
  expect((await side()).top).toBe(0)
  // A pane that fits has nowhere to scroll.
  await scroll(7, 40)
  expect((await side()).top).toBe(0)
  const sideOffset = async () => -Number((await ui.find({ key: 'side-content' }))?.props.top)
  await scroll(1, 100, 5, 125)
  expect(await sideOffset()).toBe(5)
  expect((await side()).top).toBe(0)
  await scroll(1, 100, 500, 125)
  const end = await sideOffset()
  expect(end).toBeGreaterThan(30)
  await scroll(1, 100, 500, 125)
  expect(await sideOffset()).toBe(end)
  await scroll(15, 100, 15, 50)
  expect((await side()).top).toBe(15)
  expect(await sideOffset()).toBe(end)
  await ui.press({ key: 'filter-working' })
  expect(await sideOffset()).toBe(0)
  expect(await ui.find({ key: 'pick-local_extra_29' })).toBeUndefined()
  expect(await ui.find({ key: 'pick-local_b' })).toBeTruthy()
  await ui.unmount()
})

test('the dashboard shows running detached sessions without pulling in unrelated or archived sessions', async ($, on) => {
  const reports = { ...LISTED[0]!, sessionId: 'local_active', title: 'Active session', isRunning: true }
  const archived = { ...LISTED[0]!, sessionId: 'local_archived', isRunning: true, isArchived: true }
  const onlyLocal = { ...LISTED[0]!, sessionId: 'local_unrelated' }
  const linked = LISTED[1]!
  on('session.id', () => ({ value: 'test-hub' }))
  on('mcp.call', (_, e) => {
    const text = e.tool === 'list_sessions' && e.args.linked ? 'No other sessions found.'
      : JSON.stringify(e.tool === 'list_sessions' ? [linked, reports, archived, onlyLocal] : USAGE)
    return { value: { isError: false, content: [{ type: 'text', text }] } } as never
  })
  on('process.run', (_, e) => ({ value: { exitCode: 0, stdout: JSON.stringify(e.argv.includes('live') ? JSON.parse(e.init!.stdin!).desktop : e.argv.includes('limits') ? LIMITS : FOUND), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  const ui = await $.ui.mount(pane(160))
  await ui.press({ key: 'refresh' })
  const buttons = await ui.findAll({ type: 'Button' })
  expect(buttons.map(button => String(button.props.key)).filter(key => key.startsWith('pick-')).sort())
    .toEqual([`pick-${reports.sessionId}`])
  await ui.unmount()
})

for (const columns of [36, 160]) test(`agent rows show readable labels and usage at ${columns} columns`, async ($, on) => {
  const list = [
    ...Array.from({ length: 9 }, (_, i) => ({
      id: `agent${i + 1}`,
      name: 'Configured slot',
      short: { used: i === 1 ? 100 : i === 3 ? 49 : i === 4 ? 50 : 59, resetsAt: Date.now() + (i === 2 ? -9e6 : 9e6) },
      week: { used: i === 0 ? 85 : 86, resetsAt: Date.now() + 3e8 },
    })),
    { id: 'antigravity', name: 'Antigravity', error: 'Could not read it' },
  ]
  const agents = [{ id: 'agent3', working: ['Example B'], today: 4 }, { id: 'agent9', working: [], today: 2 }]
  on('mcp.call', (_, e) => ({ value: { isError: false, content: [{ type: 'text', text: JSON.stringify(e.tool === 'list_sessions' ? LISTED : USAGE) }] } }) as never)
  on('session.id', () => ({ value: 'test-hub' }))
  on('process.run', (_, e) => ({ value: { exitCode: 0, stdout: JSON.stringify(e.argv.includes('live') ? JSON.parse(e.init!.stdin!).desktop : e.argv.includes('limits') ? list : { ...FOUND, agents }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  const ui = await $.ui.mount(pane(columns))
  await ui.press({ key: 'refresh' })
  const row = async (id: string) => (await ui.find({ key: `limit-${id}` }))?.text
  for (let i = 1; i <= 9; i++) {
    expect(await row('agent' + i)).toContain('GPT-' + i)
  }
  expect(await row('antigravity')).toContain('Antigravity')
  expect(await row('agent2')).toContain('100%')
  expect(await row('agent3')).toMatch(/GPT-3\s*0%/)
  expect(await row('antigravity')).toContain('–')
  expect(await ui.find({ type: 'Text', text: /Configured slot|\d+ today/ })).toBeUndefined()
  const header = (await ui.find({ key: 'limits' }))?.text
  if (columns === 160) {
    expect(header).toMatch(/Reset/)
    expect(await row('agent1')).toMatch(/85%\s*2h 30m/)
  } else {
    expect(header).not.toMatch(/Reset/)
  }
  const boxes = await ui.findAll({ type: 'Box' })
  for (const [width, backgroundColor] of [['49%', 'success'], ['50%', '#ffd43b'], ['59%', '#ffd43b'], ['60%', '#ffd43b'], ['85%', '#ffd43b'], ['86%', 'error']]) {
    expect(boxes.some(box => box.props.width === width && box.props.backgroundColor === backgroundColor)).toBe(true)
  }
  await ui.unmount()
})

test('Refresh re-reads saved usage and distinguishes an old reading from a current one', async ($, on) => {
  let calls = 0
  on('mcp.call', (_, e) => ({ value: { isError: false, content: [{ type: 'text', text: JSON.stringify(e.tool === 'list_sessions' ? LISTED : USAGE) }] } }) as never)
  on('session.id', () => ({ value: 'test-hub' }))
  on('process.run', (_, e) => {
    const limits = e.argv.includes('limits')
    if (limits) calls++
    const rows = [{ ...LIMITS[0], at: Date.now() - (calls === 1 ? 960000 : 0) }]
    return { value: { exitCode: 0, stdout: JSON.stringify(e.argv.includes('live') ? JSON.parse(e.init!.stdin!).desktop : limits ? rows : FOUND), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const ui = await $.ui.mount(pane(56))
  await ui.press({ key: 'refresh' })
  expect((await ui.find({ key: 'limits' }))?.text).toContain('Stale')
  await ui.press({ key: 'refresh' })
  expect(calls).toBe(2)
  expect((await ui.find({ key: 'limits' }))?.text).not.toContain('Stale')
  await ui.unmount()
})

test('a terminal appears on refresh without a desktop route and disappears on exit', async ($, on) => {
  let live = true
  const local = { id: 'cli_pc', localId: 'pc', title: 'Example terminal', cwd: 'D:/work', state: 'idle', lastActivityAt: at }
  const active = { ...LISTED[0]!, sessionId: 'local_new', isRunning: true, title: 'New project' }
  const called: string[] = []
  on('session.id', () => ({ value: 'test-hub' }))
  on('mcp.call', (_, e) => {
    if (e.args.session_id === local.id) called.push(e.tool)
    const data = e.tool === 'list_sessions' ? (e.args.linked ? [] : [active]) : USAGE
    return { value: { isError: false, content: [{ type: 'text', text: JSON.stringify(data) }] } } as never
  })
  on('process.run', (_, e) => {
    const result = e.argv.includes('live') ? [...JSON.parse(e.init!.stdin!).desktop, ...(live ? [local] : [])]
      : e.argv.includes('limits') ? LIMITS : { rows: [{ ...FOUND.rows[0], id: local.id }], agents: [] }
    return { value: { exitCode: 0, stdout: JSON.stringify(result), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const ui = await $.ui.mount(pane(160))
  await ui.press({ key: 'refresh' })
  expect(await ui.find({ key: 'pick-local_new' })).toBeTruthy()
  await ui.press({ key: 'pick-cli_pc' })
  expect(await ui.find({ type: 'Text', text: /Reply in the Example terminal terminal/ })).toBeTruthy()
  expect(await ui.find({ key: 'reply' })).toBeUndefined()
  expect(await ui.find({ key: 'open' })).toBeUndefined()
  expect(called).toEqual([])
  live = false
  await ui.press({ key: 'refresh' })
  expect(await ui.find({ key: 'pick-cli_pc' })).toBeUndefined()
  await ui.unmount()
})
