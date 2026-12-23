import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Board, Context, Detail, Feed, Hub, Limit, Said, SessionRow, Talk, Window, Worker } from '../types'
import { BLUE, GREY, mark as picture, moved, NEON_GREEN, RED, track, typing } from './motion'
import type { Mark } from './motion'
import { ago, asks, closingQuestion, headline, isSending, label, modelName, options, ownWords, parseSessions, parseUsage, plain, span, steps } from './parse'

const PANE = 'session-dashboard'
const SERVER = 'ccd_session_mgmt'
const DASHBOARD_DESCRIPTION = 'Open the Sessions dashboard to monitor chats, agents, and usage'
// A light look at which sessions moved; only those are read again.
const TICK_MS = 4_000
const FULL_MS = 60_000
const LIMITS_MS = 60_000 // Display cadence is separate from the picker default.
const OPUS = 'opus'
const terminalOnly = (row: Pick<SessionRow, 'id'>) => row.id.startsWith('cli_')
const EMPTY: Board = { rows: [], agents: [], hub: null, claude: null, error: '', checkedAt: 0 }

const board = atom({ plugin: 'session-dashboard', key: 'board' } as const, EMPTY, { shape: 'board-4' })
const limits = atom({ plugin: 'session-dashboard', key: 'limits' } as const, { list: [], checkedAt: 0 }, { shape: 'limits-3' })
const picked = atom({ plugin: 'session-dashboard', key: 'picked' } as const, '', { shape: 'picked-1' })
const isLong = atom({ plugin: 'session-dashboard', key: 'isLong' } as const, false, { shape: 'is-long-1' })
const sent = atom({ plugin: 'session-dashboard', key: 'sent' } as const, {}, { shape: 'sent-3' })
// The session the next chat bar message goes to, or ''.
const target = atom({ plugin: 'session-dashboard', key: 'target' } as const, '', { shape: 'target-1' })
// The agent whose whole task is shown, or ''.
const openAgent = atom({ plugin: 'session-dashboard', key: 'openAgent' } as const, '', { shape: 'open-agent-1' })
const history = atom({ plugin: 'session-dashboard', key: 'history' } as const, 0, { shape: 'history-1' })
const filter = atom({ plugin: 'session-dashboard', key: 'filter' } as const, 'all', { shape: 'filter-1' })
const tab = atom({ plugin: 'session-dashboard', key: 'tab' } as const, 'chat', { shape: 'tab-1' })
const stepsOpen = atom({ plugin: 'session-dashboard', key: 'stepsOpen' } as const, {} as Record<string, boolean>, { shape: 'steps-open-1' })
// The row the pane shows at its top, so the side panel can be drawn there and stay in view.
const paneTop = atom({ plugin: 'session-dashboard', key: 'paneTop' } as const, 0, { shape: 'pane-top-1' })
const sideOffset = atom({ plugin: 'session-dashboard', key: 'sideOffset' } as const, 0, { shape: 'side-offset-1' })
const hub = atom({ plugin: 'session-dashboard', key: 'hub' } as const, { isWorking: false, startedAt: 0, talk: [] } as Hub, { shape: 'hub-1' })

let isRefreshing = false
let fullAt = 0
let activeRead: Promise<void> | undefined
let forcedRead: Promise<void> | undefined
let dashboardStarted = false

async function ask($: EngineInterface, tool: string, args: Record<string, unknown>): Promise<string> {
  const { content, isError } = await $.mcp.call(SERVER, tool, args)
  const text = content.map(block => ('text' in block && typeof block.text === 'string' ? block.text : '')).join('\n')
  if (isError) throw new Error(text.slice(0, 200) || `${tool} failed`)
  return text
}

async function collect<T>($: EngineInterface, what: string, stdin = ''): Promise<T> {
  const run = await $.process.run(['node', `${$.plugin.root}/scripts/collect.mjs`, what], { stdin, timeoutMs: 60_000 })
  if (run.exitCode !== 0) throw new Error(run.stderr.trim().split('\n').at(-1)?.slice(0, 160) || `${what} could not be read`)
  return JSON.parse(run.stdout) as T
}

async function usage($: EngineInterface, id: string) {
  try { return parseUsage(await ask($, 'get_usage', { session_id: id })) } catch { return { claude: null, context: null } }
}

// Sessions already warned about a nearly full context, by session and band (85, 95).
const warned = new Set<string>()
const FULL_AT = 85

async function refresh($: EngineInterface, isFull = false) {
  if (isRefreshing) return
  isRefreshing = true
  try {
    const before = await read($, board)
    // list_sessions defaults to a recent subset and has no pagination.
    const limit = Number.MAX_SAFE_INTEGER
    const [linked, detached, selfId] = await Promise.all([
      ask($, 'list_sessions', { linked: true, limit }).then(parseSessions).catch(() => null),
      ask($, 'list_sessions', { limit }).then(parseSessions).catch(() => null),
      $.session.id(),
    ])
    const desktop = new Map((linked ?? []).map(s => [s.id, s]))
    for (const s of detached ?? []) {
      if (s.isRunning && !desktop.has(s.id)) desktop.set(s.id, s)
    }
    const listed = await collect<ReturnType<typeof parseSessions>>($, 'live', JSON.stringify({ desktop: [...desktop.values()], self: selfId }))
    const error = !linked || !detached ? 'Some desktop sessions are unavailable.' : ''
    const isAll = isFull || Date.now() - fullAt > FULL_MS
    const old = (id: string) => before.rows.find(r => r.id === id)
    const moved = (s: (typeof listed)[number]) => {
      const prev = old(s.id)
      return isAll || !prev?.detail || prev.lastActivityAt !== s.lastActivityAt || prev.state !== s.state ||
        prev.title !== s.title || prev.localId !== s.localId || prev.shared !== s.shared || prev.cwd !== s.cwd
    }
    if (!isAll && before.error === error && !listed.some(moved) && listed.length === before.rows.length) return
    // The new status shows at once; the detail follows when it has been read.
    await update($, board, b => ({ ...b, rows: listed.map(s => ({ ...s, detail: old(s.id)?.detail ?? null, context: old(s.id)?.context ?? null })) }))
    const [found, self, ...contexts] = await Promise.all([
      collect<{ rows: Detail[]; agents: Board['agents'] }>($, 'sessions', JSON.stringify(listed.map(s => ({ ...s, skip: !moved(s) })))),
      isAll || !before.claude ? usage($, 'self') : { claude: null, context: null },
      ...listed.map(async (s): Promise<Context | null> => (terminalOnly(s) ? null : moved(s) ? (await usage($, s.id)).context : old(s.id)?.context ?? null)),
    ])
    const window = self.context?.window || before.hub?.window || 0
    const rows: SessionRow[] = listed.map((s, i) => {
      const detail = found.rows.find(r => r.id === s.id) ?? old(s.id)?.detail ?? null
      // A session that is asleep reports no window: work it out from its last reply.
      const guess = detail?.tokens && window ? { tokens: detail.tokens, window, percent: Math.round((detail.tokens / window) * 100), compactsAt: 0 } : null
      return { ...s, detail, context: contexts[i] ?? guess }
    })
    if (isAll) fullAt = Date.now()
    await update($, board, b => ({ rows, agents: found.agents, hub: self.context ?? b.hub, claude: self.claude ?? b.claude, error, checkedAt: Date.now() }))
    for (const r of rows) {
      const p = r.context?.percent ?? 0
      const band = p >= 95 ? 95 : p >= FULL_AT ? FULL_AT : 0
      if (band && !warned.has(`${r.id}:${band}`)) {
        warned.add(`${r.id}:${band}`)
        $.ui.toast(`${r.title}: context ${p}% full. It will compact soon and may lose detail.`)
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await update($, board, b => ({ ...b, error: message.slice(0, 200), checkedAt: Date.now() }))
  } finally {
    isRefreshing = false
  }
}

async function readLimits($: EngineInterface, fresh = false) {
  if (forcedRead) return forcedRead
  if (fresh) {
    forcedRead = (activeRead ?? Promise.resolve()).then(() => loadLimits($)).finally(() => { forcedRead = undefined })
    return forcedRead
  }
  activeRead ??= loadLimits($).finally(() => { activeRead = undefined })
  return activeRead
}

async function loadLimits($: EngineInterface) {
  try {
    const list = await collect<Limit[]>($, 'limits')
    await update($, limits, () => ({ list, checkedAt: Math.min(Date.now(), ...list.flatMap(l => l.at ? [l.at] : [])) }))
  } catch {
    await update($, limits, old => ({ ...old, checkedAt: -1 }))
  }
}

type SendState = 'sending' | 'delivered' | 'queued' | 'failed'

const mark = ($: EngineInterface, key: string, state: SendState) =>
  update($, sent, all => (all[key] ? { ...all, [key]: { ...all[key]!, state } } : all))

// Shown before anything else happens, so the press is answered at once.
async function show($: EngineInterface, key: string, text: string) {
  await update($, sent, all => ({ ...all, [key]: { at: Date.now(), n: (all[key]?.n ?? 0) + 1, text, state: 'sending' as const } }))
}

async function sendToOpus($: EngineInterface, text: string) {
  await show($, OPUS, text)
  // Not awaited: it resolves only once this chat is idle and takes the turn.
  void $.prompt.submit({ text, asUser: true, consent: 'Sent from the session dashboard' })
    .catch(async error => {
      await mark($, OPUS, 'failed')
      $.ui.toast(`Not sent: ${error instanceof Error ? error.message : String(error)}`)
    })
}

/** Straight to the session, without a turn of this chat; whether it got there. */
async function sendToSession($: EngineInterface, row: SessionRow, text: string): Promise<boolean> {
  if (terminalOnly(row)) return false
  const message = direct(row, text)
  await show($, row.id, text)
  try {
    const answer = await ask($, 'send_message', { session_id: row.id, message })
    await mark($, row.id, /delivery:\s*delivered/i.test(answer) ? 'delivered' : 'queued')
    void refresh($).catch(() => {})
    return true
  } catch (error) {
    await mark($, row.id, 'failed')
    $.ui.toast(`Not sent to ${row.title}: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

const isRelay = (text: string) => /^Pass this to /.test(text)
const addTalk = (h: Hub, talk: Talk): Hub => ({ ...h, talk: [...h.talk, talk].slice(-30) })

/** What was said in this chat before the dashboard loaded. */
async function seedTalk($: EngineInterface) {
  if ((await read($, hub)).talk.length) return
  const rows = await $.session.messages({ last: 60 })
  if (!Array.isArray(rows)) return
  const talk: Talk[] = []
  for (const r of rows) {
    const text = r.text.trim()
    if (!text || (r.role === 'user' && (text.startsWith('<') || isRelay(text)))) continue
    const who = r.role === 'user' ? 'You' : 'Opus'
    // Only the last thing said before the other side speaks.
    if (talk.at(-1)?.who === who) talk.pop()
    talk.push({ who, text, at: 0 })
  }
  await update($, hub, h => (h.talk.length ? h : { ...h, talk: talk.slice(-20) }))
}

const seat = ($: EngineInterface, isFull: boolean) =>
  $.ui.open({ id: PANE, title: 'Sessions', columns: 56, ...(isFull ? { placement: 'full' as const } : {}) })

async function openBeside($: EngineInterface, id: string) {
  try {
    const { content, isError } = await $.mcp.call('ccd_window', 'open_session_in', { session_id: id, target: 'split' })
    const first = content[0]
    if (isError) $.ui.toast(first && 'text' in first && typeof first.text === 'string' ? first.text.slice(0, 200) : 'Could not open it. Use the sidebar.')
  } catch {
    $.ui.toast('Could not open it from here. Use the sidebar.')
  }
}

function direct(row: SessionRow, text: string) {
  const question = asks(row)
  return `The user sent you this from their sessions dashboard, in their own words.\n\n${question ? `You asked: "${question}"\nTheir answer: ${text}` : text}`
}

// Blue marks selection. The grey overlays distinguish nearby surfaces in both modes.
const TINT = '#5f9bd126'
const HOVER = '#80808018'
const PRESS = '#80808036'
const PANEL = '#80808012'
const ACCENT = BLUE
const DIVIDER = '#80808030'
const SIDE_WIDTH = 52
const SIDE_HEADER_ROWS = 6.5
const SESSION_ROWS = 1.5
const LIMIT_HEADER_ROWS = 2
const LIMIT_ROWS = 1.5
const AGENT_WIDTH = 17.5
const RESET_WIDTH = 7
const WORKER: Record<string, string> = { working: 'Working', done: 'Done', failed: 'Failed', limit: 'Limit hit', stopped: 'Stopped early' }
const SENT = { sending: 'Sending', delivered: 'Delivered', queued: 'Waiting for it to finish what it is doing', failed: 'Not sent. Try again.' } as const
const SIGN = { sending: 'sending', delivered: 'done', queued: 'needs', failed: 'error' } as const
type Status = 'Sending' | 'Working' | 'Needs you' | 'Ready' | 'Claude limit hit' | 'Error'
const LINE: Record<Status, string> = { Sending: BLUE, Working: BLUE, 'Needs you': NEON_GREEN, Ready: GREY, 'Claude limit hit': GREY, Error: RED }
const QUICK = ['Go ahead', 'Where does it stand?', 'Pause for now']

/** gpt-6.2-sol → Sol 6.2; gemini-4-hydrogen-high → Gemini 4 Hydrogen; claude-opus-5-5 → Opus 5.5. */
export function shortModel(id: string): string {
  if (!id) return ''
  const gpt = /^gpt-([\d.]+)-(\w+)/.exec(id)
  if (gpt) return `${gpt[2]![0]!.toUpperCase()}${gpt[2]!.slice(1)} ${gpt[1]}`
  if (/^gemini/.test(id)) return 'Gemini 4 Hydrogen'
  if (/^claude-/.test(id)) return modelName(id)
  return id === 'gpt' ? 'GPT' : `${id[0]!.toUpperCase()}${id.slice(1)}`
}
// A new number for each pick, so the line draws itself in again.
let picks = 0
let sideScroll: { startColumn: number; visibleRows: number; maxOffset: number; sessions: string[] } | undefined

function watchDashboard($: EngineInterface) {
  if (dashboardStarted) return
  dashboardStarted = true
  $.clock.every(TICK_MS, () => { void refresh($).catch(() => {}) })
  $.clock.every(LIMITS_MS, () => { void readLimits($).catch(() => {}) })
}

const openDashboard = async ($: EngineInterface) => {
  await $.ui.open({ id: PANE, title: 'Sessions', columns: 56 })
  void refresh($).catch(() => {})
  void readLimits($).catch(() => {})
  if (!dashboardStarted) void seedTalk($).catch(() => {})
  watchDashboard($)
  return { text: 'Sessions dashboard opened.' }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'hub', description: DASHBOARD_DESCRIPTION, immediate: true })
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (dashboardStarted && !e.agentId) {
      const text = e.text.trim()
      await update($, hub, h => {
        const working = { ...h, isWorking: true, startedAt: Date.now() }
        return text && !text.startsWith('<') && !isRelay(text) ? addTalk(working, { who: 'You', text, at: Date.now() }) : working
      })
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (dashboardStarted && !e.agentId) {
      const text = e.answer.trim()
      await update($, hub, h => (text ? addTalk({ ...h, isWorking: false }, { who: 'Opus', text, at: Date.now() }) : { ...h, isWorking: false }))
      void refresh($).catch(() => {})
    }
    return next(e)
  })

  on('command.run', { command: 'hub' }, openDashboard)

  // Reply on a session, then type or dictate in the real chat bar: that one message goes there.
  on('prompt.submit', async ($, e, next) => {
    const to = await read($, target)
    if (!to || e.command || e.isMeta || !['composer', 'sdk', 'bridge'].includes(e.origin.kind)) return next(e)
    const words = ownWords(e.text)
    // Notes the app adds by itself are not the person's message.
    if (!words) return next(e)
    const row = (await read($, board)).rows.find(r => r.id === to)
    await update($, target, () => '')
    if (!row || terminalOnly(row)) return { drop: 'Session unavailable. Your message was not sent.' }
    const hand = (why: string) => next({ ...e, context: [...(e.context ?? []), `The user pressed Reply on the "${row.title}" session (${row.id}) before sending this, so it is meant for that session. ${why} Pass it on with SendMessage.`] })
    if (e.attachments?.length) return hand('Attachments cannot be forwarded directly, so describe them.')
    return (await sendToSession($, row, words)) ? { drop: `Sent to ${row.title}.` } : hand('It could not be delivered directly.')
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const to = await read($, target)
    const row = to ? (await read($, board)).rows.find(r => r.id === to) : undefined
    if (!row || e.props.hasSurvey) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    return (
      <Box flexDirection="row" alignItems="center" justifyContent="space-between" columnGap="md" paddingX="sm">
        <Text wrap="truncate-end"><Text color={NEON_GREEN}>●</Text> Your next message goes to <Text weight="semibold">{row.title}</Text></Text>
        <Button key="cancel-reply" plain dimColor onPress={async () => { await update($, target, () => '') }}>Cancel</Button>
      </Box>
    )
  })

  // Wheel over the sidebar moves its content independently of the main pane.
  on('ui.scroll', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const side = sideScroll
    if (side?.maxOffset && e.origin.kind === 'person' && e.pointer && e.pointer.column >= side.startColumn && e.pointer.column < side.startColumn + SIDE_WIDTH) {
      await update($, sideOffset, offset => Math.max(0, Math.min(side.maxOffset, Math.min(offset, side.maxOffset) + e.by)))
      return {}
    }
    // Pin the sidebar to the main pane's visible top without adding to its scroll height.
    const done = await next(e)
    if (!('deny' in done && done.deny)) await update($, paneTop, () => Math.max(0, Math.min(e.offset, Math.max(0, e.contentRows - e.bodyRows))))
    return done
  })

  on('ui.focus', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const side = sideScroll
    const row = side?.sessions.indexOf(e.element ?? '') ?? -1
    if (side?.maxOffset && row >= 0) {
      const top = SIDE_HEADER_ROWS + row * SESSION_ROWS
      await update($, sideOffset, offset => {
        const current = Math.min(offset, side.maxOffset)
        return Math.min(side.maxOffset, Math.min(top, Math.max(current, top + SESSION_ROWS - side.visibleRows)))
      })
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const { Box, Text, Button, Input, Markdown } = ui
    const b = await read($, board)
    // An open pane can outlive the module's timers after a plugin reload.
    if (b.checkedAt && !dashboardStarted) watchDashboard($)
    const pool = await read($, limits)
    const pick = await read($, picked)
    const long = await read($, isLong)
    const sends = await read($, sent)
    const opus = await read($, hub)
    const to = await read($, target)
    const agentOpen = await read($, openAgent)
    const earlier = await read($, history)
    const only = await read($, filter)
    const view = await read($, tab)
    const unfolded = await read($, stepsOpen)
    const now = Date.now()
    const columns = e.props.bodyColumns
    // Narrow: one column beside the chat. Wide: a reading column, with the chats in a panel on the right.
    const isWide = columns >= 96
    sideScroll = undefined

    const status = (row: SessionRow): Status => (sends[row.id]?.state !== 'failed' && isSending(row, sends[row.id]?.at, now) ? 'Sending' : label(row))
    const waiting = b.rows.filter(r => status(r) === 'Needs you').length
    const working = b.rows.filter(r => status(r) === 'Working').length
    const summary = [waiting ? `${waiting} need${waiting === 1 ? 's' : ''} you` : '', working ? `${working} working` : ''].filter(Boolean).join(', ') || 'All quiet'
    if (e.props.placement === 'widget') return <Text>{summary}</Text>

    const isOpus = isWide && pick === OPUS
    const shown = b.rows.filter(r => (only === 'needs' ? status(r) === 'Needs you' : only === 'working' ? ['Working', 'Sending'].includes(status(r)) : true))
    const chosen = isOpus ? undefined : b.rows.find(r => r.id === pick) ?? b.rows.find(r => label(r) === 'Needs you') ?? b.rows[0]
    const isFull = e.props.placement === 'full'
    // The chat bar has the app's own microphone, and shows only beside a docked pane.
    const toChatBar = async (id: string) => {
      await update($, target, () => (id === OPUS || to === id ? '' : id))
      if (isFull) await seat($, false)
    }
    const choose = async (id: string) => {
      picks += 1
      await update($, picked, () => id)
      await update($, isLong, () => false)
      await update($, openAgent, () => '')
      await update($, history, () => 0)
    }

    // ---- Moving marks -------------------------------------------------------
    const draw = (source: string, alt: string, width: number, height: number) => ('Svg' in ui ? <ui.Svg source={source} alt={alt} width={width} height={height} /> : null)
    const sign = (kind: Mark, alt: string, order = 0) => (
      <Box height={1} flexShrink={0} alignItems="center">
        {draw(picture(kind, order), alt, 12, 12) ?? <Text>{kind === 'done' ? '✓' : kind === 'ready' ? '○' : '●'}</Text>}
      </Box>
    )
    const line = (id: string, percent: number, color: string, isRunning: boolean) => {
      const { from, to: done } = moved(`line-${id}-${picks}`, percent)
      return <Box key="line" width="100%" minWidth={0} overflow="hidden">{'Svg' in ui ? <ui.Svg source={track(from, done, color, isRunning, picks)} alt={percent ? `${percent}% of steps done` : 'Progress'} height={2} /> : null}</Box>
    }

    // ---- The session list -----------------------------------------------------
    const dot = (state: Status) => (
      <Box width={1.5} flexShrink={0} alignItems="center" justifyContent="center">
        {state === 'Sending' ? sign('sending', state) : <Text size="caption" color={state === 'Working' ? BLUE : state === 'Needs you' ? NEON_GREEN : state === 'Error' || state === 'Claude limit hit' ? 'error' : undefined} dimColor={state === 'Ready'}>●</Text>}
      </Box>
    )
    const sessionRow = (row: SessionRow) => {
      const l = status(row)
      const isOn = row.id === chosen?.id
      const when = l === 'Working' && row.detail?.turnStartedAt ? span(now - Date.parse(row.detail.turnStartedAt)) : l === 'Claude limit hit' ? 'Limit hit' : l === 'Needs you' ? 'you' : l === 'Sending' ? 'Sending' : ago(row.detail?.saidAt || row.lastActivityAt, now).replace(' ago', '')
      const said = (l === 'Sending' ? `You: ${sends[row.id]?.text ?? ''}` : headline(row)).replace(/\s+/g, ' ').trim()
      return (
        <Button key={`pick-${row.id}`} label={[row.title, l, said].filter(Boolean).join('. ')} plain onPress={() => choose(row.id)}>
          <Box key={`row-${row.id}`} flexDirection="row" width="100%" backgroundColor={isOn ? TINT : undefined} hover={{ backgroundColor: isOn ? TINT : HOVER }}>
          <Box width={0.3} flexShrink={0} backgroundColor={isOn ? ACCENT : undefined} />
          <Box flexDirection="column" justifyContent="center" flexGrow={1} flexShrink={1} minWidth={0} height={isWide ? SESSION_ROWS : undefined} paddingLeft={1.2} paddingRight="md" paddingY={isWide ? 0 : 'xs'}>
            <Box flexDirection="row" alignItems="center" columnGap="xs">
              {dot(l)}
              <Box flexGrow={1} flexShrink={1} minWidth={0}>
                <Text size="footnote" weight="medium" wrap="truncate-end" maxLines={1}>{row.title}</Text>
              </Box>
              <Box flexShrink={0}><Text size="caption" color={l === 'Needs you' ? NEON_GREEN : undefined} dimColor={l !== 'Needs you'} tabular>{when}</Text></Box>
            </Box>
          </Box>
          </Box>
        </Button>
      )
    }
    const filters = (
      <Box key="filters" flexDirection="row" columnGap="xs" paddingX="md">
        {([['all', `All ${b.rows.length}`], ['needs', `Needs you ${waiting}`], ['working', `Working ${working}`]] as const).map(([id, text]) => (
          <Button key={`filter-${id}`} label={text} plain onPress={async () => { await update($, filter, v => (v === id ? 'all' : id)); await update($, sideOffset, () => 0) }}>
            <Box key={`filter-box-${id}`} paddingX="sm" backgroundColor={only === id ? TINT : undefined} hover={{ backgroundColor: only === id ? TINT : HOVER }}>
              <Text size="caption" weight={only === id ? 'semibold' : 'regular'} dimColor={only !== id}>{text}</Text>
            </Box>
          </Button>
        ))}
      </Box>
    )
    const nextNeeding = b.rows.filter(r => status(r) === 'Needs you' && r.id !== chosen?.id)[0]

    // ---- The agent pool -------------------------------------------------------
    const poolWidth = isWide ? SIDE_WIDTH : columns
    const showReset = poolWidth >= 50
    const usageCell = (text: string, w?: Window | null) => {
      const used = w ? (w.resetsAt && w.resetsAt <= now ? 0 : Math.min(100, Math.max(0, w.used))) : undefined
      const color = used === undefined ? undefined : used > 85 ? 'error' : used >= 50 ? '#ffd43b' : 'success'
      return (
        <Box width={6} minWidth={4} flexGrow={1} flexShrink={1} flexDirection="row" alignItems="center" columnGap={0.5}>
          <Box flexGrow={1} flexShrink={1} minWidth={0} height={0.28} backgroundColor={!!w ? DIVIDER : undefined}>
            {used !== undefined && used > 0 && <Box width={`${used}%`} height="100%" backgroundColor={color} />}
          </Box>
          <Box width={4} flexShrink={0} alignItems="flex-end">
            <Text size="caption" tabular dimColor={used === undefined} color={color === 'success' ? undefined : color}>
              {used === undefined ? text : `${Math.round(used)}%`}
            </Text>
          </Box>
        </Box>
      )
    }
    const poolValue = (width: number, text: string, dimColor = false) => (
      <Box width={width} flexShrink={0} alignItems="flex-end">
        <Text size="caption" tabular dimColor={dimColor} wrap="truncate-end" maxLines={1}>{text}</Text>
      </Box>
    )
    const poolRow = (l: Limit) => {
      const number = /^agent(\d+)$/i.exec(l.id ?? '')?.[1] ?? /^(?:ChatGPT )?Agent (\d+)\b/i.exec(l.name)?.[1]
      const id = l.id ?? (number ? `agent${number}` : l.name.toLowerCase())
      const isBusy = id === 'claude' ? opus.isWorking || working > 0 : b.agents.some(a => a.id === id && a.working.length > 0)
      const tag = number ? `GPT-${number}` : ''
      const name = tag ? '' : l.name
      const short = l.error ? null : l.short
      const week = l.error ? null : l.week
      const reset = Math.min(...[short, week].map(w => w && w.resetsAt > now ? w.resetsAt : Infinity))
      return (
        <Box key={`limit-${id}`} flexDirection="row" alignItems="center" columnGap={1} paddingX={1.5} height={LIMIT_ROWS} flexShrink={0} hover={{ backgroundColor: HOVER }}>
          <Box width={AGENT_WIDTH} flexShrink={0} flexDirection="row" alignItems="center" columnGap={0.5}>
            {l.error ? <Box width={1.5} flexShrink={0} alignItems="center">{sign('error', l.error)}</Box> : dot(isBusy ? 'Working' : l.blocked ? 'Error' : 'Ready')}
            {tag && <Box width={number && number.length > 1 ? 6.5 : 5.5} flexShrink={0}><Text size="caption" weight="semibold" dimColor>{tag}</Text></Box>}
            {name && <Box flexShrink={1} minWidth={0}><Text size="footnote" weight="medium" wrap="truncate-end" maxLines={1}>{name}</Text></Box>}
          </Box>
          {usageCell('–', short)}
          {usageCell('–', week)}
          {showReset && poolValue(RESET_WIDTH, Number.isFinite(reset) ? span(reset - now) : '–', !Number.isFinite(reset))}
        </Box>
      )
    }
    const stale = pool.checkedAt < 0 || (pool.checkedAt > 0 && now - pool.checkedAt >= 15 * 60_000) || pool.list.some(l => l.error && l.at)
    const stamp = new Date(pool.checkedAt)
    const checked = stale ? 'Stale' : pool.checkedAt ? [stamp.getHours(), stamp.getMinutes()].map(n => String(n).padStart(2, '0')).join(':') : ''
    const poolBlock = (
      <Box key="limits" flexDirection="column" flexShrink={0}>
        <Box flexDirection="column" justifyContent="space-between" height={LIMIT_HEADER_ROWS} flexShrink={0} paddingX={1.5} paddingTop={0.25}>
          <Box height={0.08} backgroundColor={DIVIDER} />
          <Box flexDirection="row" alignItems="center" columnGap={1}>
            <Box width={AGENT_WIDTH} flexShrink={0} flexDirection="row" columnGap={1}><Text size="caption" weight="semibold" color={ACCENT}>AGENTS</Text><Text size="caption" dimColor={!stale} color={stale ? '#ffd43b' : undefined}>{checked}</Text></Box>
            {usageCell('5h')}
            {usageCell('Week')}
            {showReset && poolValue(RESET_WIDTH, 'Reset', true)}
          </Box>
        </Box>
        {b.claude && poolRow(b.claude)}
        {pool.list.map(poolRow)}
        {pool.list.length === 0 && <Box flexDirection="row" alignItems="center" columnGap="sm" paddingX="md" height={isWide ? LIMIT_ROWS : undefined}><Text size="footnote" dimColor>{pool.checkedAt ? "No worker slots configured" : "Reading worker slots…"}</Text></Box>}
      </Box>
    )

    // ---- Messages -------------------------------------------------------------
    const bubble = (key: string, text: string, who: string, note: string, kind?: Mark) => (
      <Box key={key} flexDirection="row" justifyContent="flex-end" width="100%" paddingLeft="xl">
        <Box flexDirection="column" alignItems="flex-end" rowGap="xs" flexShrink={1} minWidth={0}>
          <Box flexDirection="column" paddingX="md" paddingY="sm" backgroundColor={TINT}>
            {who !== '' && <Text size="caption" dimColor>{who}</Text>}
            <Text>{text}</Text>
          </Box>
          {note !== '' && (
            <Box flexDirection="row" columnGap="xs" alignItems="center">
              {kind ? sign(kind, note) : null}
              <Text size="caption" dimColor>{note}</Text>
            </Box>
          )}
        </Box>
      </Box>
    )
    const reply = (key: string, title: string, text: string, when: string, isLast: boolean, recap: string) => {
      const isClipped = isLast && !long && text.length > 900
      return (
        <Box key={key} flexDirection="column" rowGap="xs" width="100%">
          <Text size="caption" dimColor>{when ? `${title} · ${when}` : title}</Text>
          {isClipped ? <Text>{recap || `${plain(text).slice(0, 600)}…`}</Text> : <Markdown key={`md-${key}`} text={text || 'No message yet'} />}
          {isLast && text.length > 900 && <Box flexDirection="row"><Button key="long" plain dimColor onPress={async () => { await update($, isLong, v => !v) }}>{long ? 'Show less' : 'Read the full message'}</Button></Box>}
        </Box>
      )
    }
    const earlierButton = (count: number) => count > 0 && (
      <Box key="earlier" flexDirection="row" justifyContent="center">
        <Button key="earlier" label="Show earlier messages" plain onPress={async () => { await update($, history, v => v + 6) }}>
          <Box key="earlier-box" paddingX="md" hover={{ backgroundColor: HOVER }}>
            <Text size="footnote" dimColor>{`↑ Show ${Math.min(6, count)} earlier (${count} more in this thread)`}</Text>
          </Box>
        </Button>
      </Box>
    )
    const fewer = earlier > 0 && (
      <Box key="fewer" flexDirection="row" justifyContent="center">
        <Button key="fewer" plain dimColor onPress={async () => { await update($, history, () => 0) }}>Hide earlier messages</Button>
      </Box>
    )
    const choices = (key: string, list: string[], deliver: (text: string) => Promise<unknown>) => list.length > 0 && (
      <Box flexDirection="row" columnGap="sm" rowGap="sm" flexWrap="wrap">
        {list.map((choice, i) => (
          <Button key={`choice-${key}-${i}`} variant={i === 0 ? 'primary' : 'secondary'} onPress={async () => { await deliver(choice) }}>{choice}</Button>
        ))}
      </Box>
    )
    const quick = (key: string, deliver: (text: string) => Promise<unknown>) => (
      <Box flexDirection="row" columnGap="xs" rowGap="xs" flexWrap="wrap">
        {QUICK.map((text, i) => (
          <Button key={`quick-${key}-${i}`} label={text} plain onPress={async () => { await deliver(text) }}>
            <Box key={`quick-box-${key}-${i}`} paddingX="sm" backgroundColor={TINT} hover={{ backgroundColor: PRESS }}>
              <Text size="caption">{text}</Text>
            </Box>
          </Button>
        ))}
      </Box>
    )
    const typeHere = (key: string, placeholder: string, deliver: (text: string) => Promise<unknown>) => (
      <Input key={`msg-${key}-${sends[key]?.n ?? 0}`} rows={2} placeholder={placeholder} submitLabel="Send" onSubmit={async text => { if (text.trim()) await deliver(text.trim()) }} />
    )

    // ---- Steps ----------------------------------------------------------------
    // Only a step that is running or has failed carries a mark; the rest read as plain lines.
    const feedRow = (f: Feed, i: number, prefix: string) => (
      <Box key={`${prefix}-${i}`} flexDirection="row" columnGap="sm" alignItems="flex-start" hover={{ backgroundColor: HOVER }}>
        <Box width={2} flexShrink={0}>{f.state === 'running' ? sign('working', 'Running') : f.state === 'error' ? sign('error', 'Failed') : null}</Box>
        <Box flexGrow={1} flexShrink={1} minWidth={0}>
          <Text size="footnote" wrap={f.kind === 'say' ? 'wrap' : 'truncate-end'} color={f.state === 'error' ? 'error' : undefined} dimColor={f.kind !== 'say' && f.state === 'done'} weight={f.state === 'running' ? 'medium' : 'regular'}>{f.text}</Text>
        </Box>
        <Box flexShrink={0}><Text size="caption" dimColor tabular>{ago(f.at, now).replace(' ago', '')}</Text></Box>
      </Box>
    )
    const planList = (row: SessionRow) => {
      const list = steps(row)
      if (!list.length) return null
      const done = list.filter(s => s.status === 'completed').length
      return (
        <Box key="plan" flexDirection="column" rowGap="xs" width={isWide ? '40%' : '100%'} flexShrink={0}>
          <Text size="footnote" weight="semibold">{`Plan · ${done} of ${list.length} done`}</Text>
          {list.map((s, i) => (
            <Box key={`step-${i}`} flexDirection="row" columnGap="sm">
              {s.status === 'completed' ? sign('done', 'Done', i) : s.status === 'in_progress' ? sign(status(row) === 'Working' ? 'sending' : 'now', 'Current step') : sign('ready', 'To do')}
              <Box flexShrink={1} minWidth={0}><Text size="footnote" dimColor={s.status !== 'in_progress'} weight={s.status === 'in_progress' ? 'medium' : 'regular'}>{s.content}</Text></Box>
            </Box>
          ))}
        </Box>
      )
    }
    const stepsView = (row: SessionRow) => {
      const feed = row.detail?.feed ?? []
      const isBusy = status(row) === 'Working'
      return (
        <Box key="steps" flexDirection={isWide ? 'row' : 'column'} columnGap="xl" rowGap="lg">
          {planList(row)}
          <Box flexDirection="column" rowGap="xs" flexGrow={1} flexShrink={1} minWidth={0}>
            <Box flexDirection="row" alignItems="center" columnGap="sm">
              {isBusy ? sign('working', 'Live') : null}
              <Text size="footnote" weight="semibold">{isBusy ? 'Live steps' : 'Steps of its last turn'}</Text>
              <Text size="caption" dimColor>{`${feed.length} shown, newest last`}</Text>
            </Box>
            {feed.length === 0 && <Text size="footnote" dimColor>No steps recorded yet.</Text>}
            {feed.map((f, i) => feedRow(f, i, 'feed'))}
            {isBusy && <Box key="typing">{draw(typing, 'Working', 26, 10)}</Box>}
          </Box>
        </Box>
      )
    }

    // ---- Agents ---------------------------------------------------------------
    const agentCard = (w: Worker, i: number) => {
      const key = `${w.who}-${w.at}`
      const isOpen = agentOpen === key
      const isBad = w.state === 'failed' || w.state === 'limit'
      const task = plain((w.state === 'working' && w.step) || w.what || 'Task not named')
      const feed = w.feed ?? []
      const model = w.model && w.who !== 'Command' ? shortModel(w.model) : ''
      return (
        <Button key={`worker-${i}`} label={`${w.who}. ${task}`} plain onPress={async () => { await update($, openAgent, () => (isOpen ? '' : key)) }}>
          <Box key={`worker-row-${i}`} flexDirection="row" width="100%" columnGap="sm" hover={{ backgroundColor: HOVER }}>
            {sign(w.state === 'working' ? 'working' : w.state === 'done' ? 'done' : isBad ? 'error' : 'ready', WORKER[w.state] ?? w.state, i)}
            <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>
              <Box flexDirection="row" justifyContent="space-between" columnGap="md">
                <Text size="footnote" wrap="truncate-end">{w.who}</Text>
                <Text size="caption" dimColor={!isBad} color={isBad ? 'error' : undefined}>{WORKER[w.state] ?? w.state}, {w.state === 'working' ? span(now - Date.parse(w.at)) : ago(w.at, now)}</Text>
              </Box>
              {(model || w.effort) && (
                <Box flexDirection="row" columnGap="sm">
                  {model ? <Text key={`model-${i}`} size="caption" dimColor>{model}</Text> : null}
                  {w.effort ? <Text key={`effort-${i}`} size="caption" dimColor>{`${w.effort} effort`}</Text> : null}
                </Box>
              )}
              <Text size="footnote" dimColor wrap={isOpen ? 'wrap' : 'truncate-end'}>{task}</Text>
              {isOpen && feed.map((f, j) => feedRow(f, j, `wfeed-${i}`))}
              {!isOpen && feed.length > 0 && <Text size="caption" dimColor>{`Press to see its ${feed.length} latest steps`}</Text>}
            </Box>
          </Box>
        </Button>
      )
    }
    const agentsView = (row: SessionRow) => {
      const list = row.detail?.agents ?? []
      return (
        <Box key="agents" flexDirection="column" rowGap="sm">
          {row.shared && <Text size="footnote" dimColor>Only agents linked to this session are shown because the folder is shared.</Text>}
          {!row.shared && list.length === 0 && <Text size="footnote" dimColor>No agents used in the last 12 hours.</Text>}
          {list.map(agentCard)}
        </Box>
      )
    }

    // ---- The chosen session ---------------------------------------------------
    const facts = (row: SessionRow) => {
      const l = status(row)
      const d = row.detail
      return [
        l === 'Ready' ? '' : l === 'Working' && d?.turnStartedAt ? `Working ${span(now - Date.parse(d.turnStartedAt))}` : l,
        terminalOnly(row) ? 'Local terminal' : '',
        d?.model ? shortModel(d.model) : '',
        row.context ? `${row.context.percent}% of context used` : '',
        d?.branch ?? '',
        d && d.changed > 0 ? `${d.changed} uncommitted files` : '',
      ].filter(Boolean).join('  ·  ')
    }
    // The title, a quiet line of facts, and the line of steps done.
    const hero = (top: { title: string; note: string; side: unknown; color: string; isBusy: boolean; percent: number; lineKey: string }) => (
      <Box key="hero" flexDirection="column" rowGap="lg">
        <Box flexDirection="row" justifyContent="space-between" alignItems="center" columnGap="md">
          <Box flexDirection="column" flexShrink={1} minWidth={0}>
            <Text size={isWide ? 'title' : 'heading'} weight="semibold">{top.title}</Text>
            <Text size="footnote" dimColor>{top.note}</Text>
          </Box>
          {top.side as never}
        </Box>
        {line(top.lineKey, top.percent, top.color, top.isBusy)}
      </Box>
    )
    const tabs = (row: SessionRow) => {
      const feedN = row.detail?.feed?.length ?? 0
      const live = (row.detail?.agents ?? []).filter(a => a.state === 'working').length
      const total = row.detail?.agents?.length ?? 0
      const items = [['chat', 'Chat'], ['steps', `Live steps${feedN ? ` · ${feedN}` : ''}`], ['agents', `Agents${live ? ` · ${live} working` : total ? ` · ${total}` : ''}`]] as const
      return (
        <Box key="tabs" flexDirection="row" columnGap="xs" flexWrap="wrap" rowGap="xs">
          {items.map(([id, text]) => (
            <Button key={`tab-${id}`} label={text} plain onPress={async () => { await update($, tab, () => id) }}>
              <Box key={`tab-box-${id}`} flexDirection="row" alignItems="center" columnGap="xs" paddingX="md" backgroundColor={view === id ? TINT : undefined} hover={{ backgroundColor: view === id ? TINT : HOVER }}>
                {(id === 'steps' && status(row) === 'Working') || (id === 'agents' && live) ? sign('working', 'Live') : null}
                <Text size="footnote" weight={view === id ? 'semibold' : 'regular'} dimColor={view !== id}>{text}</Text>
              </Box>
            </Button>
          ))}
        </Box>
      )
    }
    const offered = (row: SessionRow) => (status(row) === 'Sending' ? [] : options(row))
    // The working steps of one reply: a quiet toggle, and the rows under it. The running turn opens by itself and shows its last 8.
    const stepsOf = (row: SessionRow, t: Said, i: number, isRunning: boolean, turn: ReturnType<typeof reply>) => {
      const key = `steps-${row.id}-${i}`
      // The reply itself shows below, so its own text is not repeated as a step.
      const all = (t.steps ?? []).filter(s => !(s.kind === 'say' && t.text && s.text.trim() === t.text.trim()))
      const isOpen = unfolded[key] ?? isRunning
      const shown = isRunning ? all.slice(-8) : all
      return (
        <Box key={`turn-${i}`} flexDirection="column" rowGap="xs" width="100%">
          <Box flexDirection="row">
            <Button key={key} label={`${all.length} steps`} plain dimColor onPress={async () => { await update($, stepsOpen, v => ({ ...v, [key]: !(v[key] ?? isRunning) })) }}>
              <Text size="caption" dimColor>{`${isOpen ? '▾' : '▸'} ${all.length} step${all.length === 1 ? '' : 's'}`}</Text>
            </Button>
          </Box>
          {isOpen && (
            <Box key={`list-${i}`} flexDirection="column" rowGap="xs">
              {shown.map((f, j) => feedRow(f, j, `chat-${i}`))}
            </Box>
          )}
          {t.text !== '' && turn}
        </Box>
      )
    }
    const chatView = (row: SessionRow) => {
      const thread: Said[] = row.detail?.thread?.length ? row.detail.thread : row.detail?.said ? [{ who: 'session', text: row.detail.said, at: row.detail.saidAt }] : []
      const lastSession = thread.map(t => t.who).lastIndexOf('session')
      // The latest exchange always shows; earlier messages on request.
      const start = Math.max(0, thread.length - 2 - earlier)
      const l = status(row)
      const mine = sends[row.id]
      const isNew = !!mine?.at && mine.at > (Date.parse(row.detail?.saidAt ?? '') || 0) && !thread.some(t => t.who === 'you' && Date.parse(t.at) >= mine.at - 2000)
      const lastSay = [...(row.detail?.feed ?? [])].reverse().find(f => f.kind === 'say')
      const question = l === 'Sending' ? '' : asks(row)
      const isLongLast = (thread[lastSession]?.text.length ?? 0) > 900
      return (
        <Box key="chat" flexDirection="column" rowGap="md">
          {earlierButton(start)}
          {fewer}
          {thread.slice(start).map((t, j) => {
            const i = start + j
            if (t.who !== 'session') return bubble(`said-${i}`, t.text, t.who === 'opus' ? 'Opus, for you' : '', ago(t.at, now))
            const turn = reply(`said-${i}`, row.title, t.text, ago(t.at, now), i === lastSession, row.detail?.recap ?? '')
            return t.steps?.length ? stepsOf(row, t, i, i === thread.length - 1 && l === 'Working', turn) : turn
          })}
          {thread.length === 0 && <Text dimColor>No messages yet.</Text>}
          {question !== '' && isLongLast && !long ? <Text weight="medium">{question}</Text> : null}
          {isNew && bubble('pending', mine!.text, '', SENT[mine!.state], SIGN[mine!.state])}
          {l === 'Working' && (
            <Box key="now" flexDirection="column" rowGap="xs">
              <Box flexDirection="row" columnGap="sm" alignItems="center">
                {draw(typing, 'Working', 26, 10)}
                <Text size="footnote" weight="medium" wrap="truncate-end">{`Now: ${headline(row) || 'working'}`}</Text>
              </Box>
              {lastSay ? <Text size="footnote" dimColor wrap="wrap">{lastSay.text}</Text> : null}
            </Box>
          )}
          {row.detail?.isDialog && <Text size="footnote" dimColor>This question can only be answered in the session itself.</Text>}
        </Box>
      )
    }
    const composer = (row: SessionRow) => terminalOnly(row) ? (
      <Text key="foot" dimColor>Reply in the {row.title} terminal or via Remote Control.</Text>
    ) : (
      <Box key="foot" flexDirection="column" rowGap="sm">
        {choices(row.id, offered(row), text => sendToSession($, row, text))}
        {status(row) !== 'Sending' && quick(row.id, text => sendToSession($, row, text))}
        {typeHere(row.id, asks(row) ? 'Or type your own answer' : `Message ${row.title}`, text => sendToSession($, row, text))}
        <Box flexDirection="row" columnGap="md">
          <Button key="reply" plain dimColor onPress={() => toChatBar(row.id)}>{to === row.id ? 'The chat bar is set to this session. Cancel' : isWide ? 'Dictate in the chat bar' : 'Reply in the chat bar'}</Button>
          {!isWide && <Button key="open" plain dimColor onPress={() => openBeside($, row.id)}>Open session</Button>}
        </Box>
      </Box>
    )
    const sessionView = (row: SessionRow) => {
      const list = steps(row)
      const l = status(row)
      const percent = list.length ? Math.round((list.filter(s => s.status === 'completed').length / list.length) * 100) : 0
      return (
        <Box key={`view-${row.id}`} flexDirection="column" rowGap="lg">
          {hero({
            title: row.title, note: facts(row), color: LINE[l], percent, lineKey: row.id, isBusy: l === 'Working' || l === 'Sending',
            side: isWide && !terminalOnly(row) ? <Button key="open" onPress={() => openBeside($, row.id)}>Open session</Button> : null,
          })}
          {(row.context?.percent ?? 0) >= FULL_AT && (
            <Box key="context-alert" paddingX="md" paddingY="sm" backgroundColor={TINT}>
              <Text size="footnote" color={NEON_GREEN}>{`Context ${row.context!.percent}% full. It will compact soon and may lose detail; start a fresh session for new work.`}</Text>
            </Box>
          )}
          {tabs(row)}
          {view === 'steps' ? stepsView(row) : view === 'agents' ? agentsView(row) : chatView(row)}
          {view === 'chat' && composer(row)}
        </Box>
      )
    }

    const refreshButton = <Button key="refresh" plain dimColor onPress={async () => { await Promise.all([readLimits($, true), refresh($, true)]) }}>Refresh</Button>
    const seatButton = <Button key="full" plain dimColor onPress={async () => { await seat($, !isFull) }}>{isFull ? 'Exit full window' : 'Full window'}</Button>
    const nextButton = nextNeeding && <Button key="next-needs" label={`Next that needs you: ${nextNeeding.title}`} plain onPress={() => choose(nextNeeding.id)}><Text size="footnote" color={NEON_GREEN}>Next ›</Text></Button>
    const problem = b.error !== '' && <Text size="footnote" color="error">Could not refresh: {b.error}</Text>
    const empty = b.rows.length === 0 && <Text dimColor>{b.checkedAt ? 'No sessions to show.' : 'Loading your sessions…'}</Text>
    const listHead = (
      <Box key="head" flexDirection="column" rowGap="xs" paddingX="md">
        <Box flexDirection="row" justifyContent="space-between" alignItems="center">
          <Text weight="semibold">{summary}</Text>
          <Box flexDirection="row" columnGap="md">
            {nextButton}
            {refreshButton}
            {seatButton}
          </Box>
        </Box>
        <Text size="caption" dimColor>Updates by itself every few seconds. Nothing goes through Opus.</Text>
      </Box>
    )
    const noMatches = shown.length === 0 && b.rows.length > 0
    const list = (
      <Box key="list" flexDirection="column" flexShrink={0}>
        {shown.map(sessionRow)}
        {noMatches && <Box paddingX="md" height={isWide ? SESSION_ROWS : undefined} justifyContent="center"><Text size="footnote" dimColor>None right now.</Text></Box>}
      </Box>
    )

    if (!isWide) {
      return (
        <Box flexDirection="column" rowGap="lg" paddingY="md">
          <Box flexDirection="column" rowGap="sm">
            {listHead}
            {filters}
            {problem}
            {empty}
            {list}
          </Box>
          {chosen && <Box key="detail" flexDirection="column" paddingX="md">{sessionView(chosen)}</Box>}
          {poolBlock}
        </Box>
      )
    }

    const rows = Math.max(24, e.props.scroll.bodyRows - 1)
    // Never below the last row that still leaves a full window under it.
    const top = await read($, paneTop)
    const visibleRows = Math.min(rows, e.props.scroll.bodyRows)
    const contentRows = SIDE_HEADER_ROWS + (shown.length + Number(noMatches)) * SESSION_ROWS
      + LIMIT_HEADER_ROWS + (Math.max(1, pool.list.length) + Number(!!b.claude)) * LIMIT_ROWS
    const maxOffset = Math.max(0, contentRows - visibleRows)
    const offset = Math.min(await read($, sideOffset), maxOffset)
    sideScroll = { startColumn: columns - SIDE_WIDTH, visibleRows, maxOffset, sessions: shown.map(row => `pick-${row.id}`) }
    const opusView = () => {
      const pending = sends[OPUS]
      const isPending = !!pending?.at && pending.state !== 'failed' && now - pending.at < 10 * 60_000 && !opus.talk.some(t => t.who === 'You' && t.at >= pending.at - 1000)
      const lastOpus = [...opus.talk].reverse().find(t => t.who === 'Opus')
      const question = opus.isWorking || isPending ? '' : closingQuestion(lastOpus?.text ?? '')
      const start = Math.max(0, opus.talk.length - 2 - earlier)
      const when = (t: Talk) => (t.at ? ago(new Date(t.at).toISOString(), now) : '')
      return (
        <Box key="view-opus" flexDirection="column" rowGap="lg">
          {hero({
            title: 'Opus', side: null, color: BLUE, isBusy: opus.isWorking, percent: 0, lineKey: OPUS,
            note: [opus.isWorking ? `Working for ${span(now - opus.startedAt)}` : 'Ready', b.hub ? `${b.hub.percent}% of context used` : ''].filter(Boolean).join('  ·  '),
          })}
          <Box key="talk" flexDirection="column" rowGap="md">
            {earlierButton(start)}
            {fewer}
            {opus.talk.slice(start).map((t, j) => (t.who === 'You'
              ? bubble(`talk-${start + j}`, t.text.slice(0, 1200), '', when(t))
              : reply(`talk-${start + j}`, 'Opus', t.text, when(t), start + j === opus.talk.length - 1, '')))}
            {opus.talk.length === 0 && !isPending && <Text dimColor>Ask about any session, or hand over work that involves several of them.</Text>}
            {isPending && bubble('pending', pending.text, '', opus.isWorking ? 'Waiting for Opus to finish' : 'Sending', 'sending')}
            {opus.isWorking && <Box key="typing">{draw(typing, 'Opus is working', 26, 10)}</Box>}
          </Box>
          <Box key="foot" flexDirection="column" rowGap="sm">
            {choices(OPUS, question ? ['Yes', 'No'] : [], text => sendToOpus($, text))}
            {typeHere(OPUS, 'Message Opus', text => sendToOpus($, text))}
            {isFull && <Box flexDirection="row"><Button key="reply" plain dimColor onPress={() => toChatBar(OPUS)}>Dictate in the chat bar</Button></Box>}
          </Box>
        </Box>
      )
    }
    const sideHead = (
      <Box flexDirection="column" justifyContent="space-between" height={SIDE_HEADER_ROWS} flexShrink={0} paddingY={0.5}>
        <Box flexDirection="row" alignItems="center" justifyContent="space-between" paddingX="md">
          <Text size="caption" weight="semibold" color={ACCENT}>SESSIONS</Text>
          <Box flexDirection="row" columnGap="md">
            {refreshButton}
            {seatButton}
          </Box>
        </Box>
        <Box flexDirection="row" alignItems="center" justifyContent="space-between" paddingX="md">
          <Text size="footnote" weight="semibold">{summary}</Text>
          {nextButton}
        </Box>
        {filters}
        <Box flexDirection="column" paddingX="md">
          <Button key="opus-open" variant={isOpus ? 'secondary' : 'primary'} onPress={async () => { await choose(isOpus ? '' : OPUS) }}>{isOpus ? 'Back to sessions' : 'Message Opus'}</Button>
        </Box>
      </Box>
    )
    if (columns < SIDE_WIDTH + 40) {
      return (
        <Box flexDirection="column" width="100%" backgroundColor={PANEL} paddingBottom="md">
          {sideHead}
          {list}
          {poolBlock}
        </Box>
      )
    }
    return (
      <Box flexDirection="row" width="100%" minHeight={rows}>
        <Box key="main" flexDirection="row" justifyContent="center" flexGrow={1} flexShrink={1} minWidth={0} paddingX="xl" paddingY="lg" marginRight={SIDE_WIDTH}>
          <Box flexDirection="column" rowGap="lg" width={columns - SIDE_WIDTH > 124 ? 112 : '100%'}>
            {problem}
            {empty}
            {isOpus ? opusView() : chosen ? sessionView(chosen) : null}
          </Box>
        </Box>
        <Box key="side" position="absolute" top={top} right={0} bottom={0} overflow="hidden" flexDirection="column" width={SIDE_WIDTH} backgroundColor={PANEL}>
          <Box key="side-content" position="absolute" top={-offset} width="100%" flexDirection="column">
            <Box flexDirection="column" justifyContent="space-between" height={SIDE_HEADER_ROWS} flexShrink={0} paddingY={0.5}>
              <Box flexDirection="row" alignItems="center" justifyContent="space-between" paddingX="md">
                <Text size="caption" weight="semibold" color={ACCENT}>SESSIONS</Text>
                <Box flexDirection="row" columnGap="md">
                  {refreshButton}
                  {seatButton}
                </Box>
              </Box>
              <Box flexDirection="row" alignItems="center" justifyContent="space-between" paddingX="md">
                <Text size="footnote" weight="semibold">{summary}</Text>
                {nextButton}
              </Box>
              {filters}
              <Box flexDirection="column" paddingX="md">
                <Button key="opus-open" variant={isOpus ? 'secondary' : 'primary'} onPress={async () => { await choose(isOpus ? '' : OPUS) }}>{isOpus ? 'Back to sessions' : 'Message Opus'}</Button>
              </Box>
            </Box>
            {list}
            {poolBlock}
          </Box>
        </Box>
      </Box>
    )
  })
}
