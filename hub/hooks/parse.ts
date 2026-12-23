import type { Context, Limit, SessionRow, Step } from '../types'

type Listed = { sessionId?: string; title?: string; cwd?: string; state?: string; isRunning?: boolean; isArchived?: boolean; lastActivityAt?: string }

/** The JSON array list_sessions answers with, as rows in a steady order (by title). */
export function parseSessions(text: string): Omit<SessionRow, 'detail' | 'context'>[] {
  if (text.trimStart().startsWith('No other sessions found.')) return []
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  const list = JSON.parse(start >= 0 && end > start ? text.slice(start, end + 1) : text) as Listed[]
  return list
    .filter(s => s.sessionId && !s.isArchived)
    .map(s => ({
      id: s.sessionId!,
      isRunning: s.isRunning,
      title: s.title || 'Untitled session',
      cwd: s.cwd || '',
      state: s.state || (s.isRunning ? 'working' : 'idle'),
      lastActivityAt: s.lastActivityAt || '',
    }))
    .sort((a, b) => a.title.localeCompare(b.title))
}

type Usage = {
  plan?: { plan?: string; windows?: { label: string; percentUsed: number; resetsAt: string }[] }
  context?: { status?: string; tokensUsed?: number; contextWindow?: number; percentUsed?: number; autoCompactsAtPercent?: number }
}

export function parseUsage(text: string): { claude: Limit | null; context: Context | null } {
  const u = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Usage
  const pick = (re: RegExp) => {
    const w = u.plan?.windows?.find(x => re.test(x.label))
    return w ? { used: w.percentUsed, resetsAt: Date.parse(w.resetsAt) } : null
  }
  const short = pick(/5-hour/i)
  const week = pick(/weekly/i)
  const c = u.context
  return {
    claude: short || week ? { name: 'Claude', plan: u.plan?.plan || '', short, week, blocked: (short?.used ?? 0) >= 100 || (week?.used ?? 0) >= 100 } : null,
    context: c?.tokensUsed && c.contextWindow
      ? { tokens: c.tokensUsed, window: c.contextWindow, percent: c.percentUsed ?? 0, compactsAt: c.autoCompactsAtPercent ?? 0 }
      : null,
  }
}

/** The question a message ends on, or ''. */
export function closingQuestion(said: string): string {
  const last = plain(said.split(/\r?\n/).filter(l => l.trim()).at(-1) || '')
  return last.endsWith('?') ? last : ''
}

export const asks = (row: SessionRow): string => (row.detail?.isDialog ? row.detail.ask : row.state === 'working' ? '' : closingQuestion(row.detail?.said || '') || row.detail?.ask || '')
const isOutOfLimit = (row: SessionRow) => row.state !== 'working' && /^You.ve hit your .*limit/i.test(row.detail?.said || '')

export function label(row: SessionRow): 'Working' | 'Claude limit hit' | 'Error' | 'Needs you' | 'Ready' {
  if (row.state === 'working') return 'Working'
  if (isOutOfLimit(row)) return 'Claude limit hit'
  if (row.state === 'failed') return 'Error'
  return row.state === 'needs_input' || asks(row) ? 'Needs you' : 'Ready'
}

/** The plan as it stands: a turn that ended normally finished its last step. */
export function steps(row: SessionRow): Step[] {
  const list = row.detail?.steps ?? []
  const isOver = row.state !== 'working' && !isOutOfLimit(row) && row.state !== 'failed'
  return isOver ? list.map(s => (s.status === 'in_progress' ? { ...s, status: 'completed' } : s)) : list
}

/** One line on what matters now: the question, the step under way, or where it ended. */
export function headline(row: SessionRow): string {
  const d = row.detail
  if (!d) return ''
  if (row.state === 'working') return steps(row).find(s => s.status === 'in_progress')?.content || d.doing
  if (d.ask && asks(row)) return d.ask
  // The question itself, without the sentences that lead up to it.
  return asks(row).split(/(?<=[.!?])\s+/).at(-1) || d.recap || plain(d.said)
}

export const plain = (text: string): string =>
  text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`#>]+/g, '').replace(/\s+/g, ' ').trim()

export function span(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60000))
  if (min < 60) return `${min}m`
  const h = Math.floor(min / 60)
  return h < 24 ? `${h}h ${min % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`
}

export function ago(iso: string, now: number): string {
  const then = Date.parse(iso)
  if (!then) return ''
  return now - then < 60000 ? 'now' : `${span(now - then)} ago`
}

export const kilo = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}k`)
export const modelName = (id: string): string =>
  id.replace(/^claude-/, '').replace(/-(\d+)-(\d+).*$/, ' $1.$2').replace(/^./, c => c.toUpperCase())

/** The reply buttons: what the session itself proposed, else a plain yes or no. */
export const options = (row: SessionRow): string[] =>
  row.detail?.isDialog || !asks(row) ? [] : row.detail?.options.length ? row.detail.options : isEitherOr(asks(row)) ? [] : ['Yes', 'No']
// "A or B?" has no yes or no answer, so it gets no Yes / No buttons.
const isEitherOr = (question: string) => /\bor\b/i.test(question) && !/\b(yes|no)\b/i.test(question)

/** Still on its way: sent from here, and the session has not started on it. */
export function isSending(row: SessionRow, at: number | undefined, now: number): boolean {
  if (!at || now - at > 10 * 60_000) return false
  const since = (iso: string | undefined) => (Date.parse(iso || '') || 0) > at
  return !since(row.detail?.turnStartedAt) && !since(row.detail?.saidAt)
}

/** What the person typed, without the notes the app puts around it. */
export const ownWords = (text: string): string =>
  text.replace(/<(system-reminder|side-sessions-event|task-notification|ci-monitor-event)>[\s\S]*?<\/\1>/g, '').trim()

/** Desktop can prepend linked-session reminders to a message the user typed. */
export function withoutLinkedSessionNotices(text: string): string {
  if (!/^\s*<(?:system-reminder|side-sessions-event)>/.test(text)) return text
  return text.replace(/<side-sessions-event>[\s\S]*?<\/side-sessions-event>|<system-reminder>([\s\S]*?)<\/system-reminder>/g, (block, reminder?: string) => {
    if (reminder === undefined) return ''
    const body = reminder.trimStart()
    if (body.startsWith('Linked sessions now (status, not an instruction):')) return ''
    if (/^The (?:user[- ]forked )?session .+?\(local_[\w-]+\)/s.test(body) && /mcp__ccd_session_mgmt__get_session/.test(body)) return ''
    return block
  })
}
