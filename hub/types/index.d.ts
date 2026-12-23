export type Step = { content: string; status: string }
/** One step as the chat shows it: a command, a file read or edited, a search, or a line of text. */
export type Feed = { kind: string; text: string; at: string; state: string }
/** One message of a session's thread. */
export type Said = { who: 'you' | 'session' | 'opus'; text: string; at: string; /** The steps of that turn, newest last; only on a session's reply. */ steps?: Feed[] }
export type Worker = { who: string; id: string; model: string; effort: string; what: string; state: string; step: string; at: string; feed: Feed[] }
export type Talk = { who: 'You' | 'Opus'; text: string; at: number }
export type Hub = { isWorking: boolean; startedAt: number; talk: Talk[] }
/** What the collector script reads for one session. */
export type Detail = {
  id: string
  steps: Step[]
  said: string
  saidAt: string
  recap: string
  ask: string
  options: string[]
  /** A question dialog is open there: only that session's own screen can answer it. */
  isDialog: boolean
  asked: string
  askedAt: string
  doing: string
  model: string
  tokens: number
  turnStartedAt: string
  agents: Worker[]
  thread: Said[]
  feed: Feed[]
  branch: string
  changed: number
}
export type Context = { tokens: number; window: number; percent: number; compactsAt: number }
export type SessionRow = { id: string; localId?: string; shared?: boolean; isRunning?: boolean; title: string; cwd: string; state: string; lastActivityAt: string; detail: Detail | null; context: Context | null }
export type Window = { used: number; resetsAt: number }
export type Limit = { at?: number; id?: string; name: string; plan?: string; short?: Window | null; week?: Window | null; blocked?: boolean; error?: string; }
export type AgentUse = { id: string; working: string[]; today: number }
export type Board = { rows: SessionRow[]; agents: AgentUse[]; hub: Context | null; claude: Limit | null; error: string; checkedAt: number }

declare module 'claude-code' {
  interface PluginState {
    'session-dashboard': {
      board: Shaped<Board>
      limits: Shaped<{ list: Limit[]; checkedAt: number }>
      picked: Shaped<string>
      isLong: Shaped<boolean>
      target: Shaped<string>
      openAgent: Shaped<string>
      hub: Shaped<Hub>
      sent: Shaped<Record<string, { at: number; n: number; text: string; state: 'sending' | 'delivered' | 'queued' | 'failed' }>>
      /** How many earlier messages of the chosen thread are shown. */
      history: Shaped<number>
      /** Which sessions the list shows: all, needs or working. */
      filter: Shaped<string>
      /** The tab of the chosen session: chat or steps. */
      tab: Shaped<string>
      /** Which step lists of the chat are open or shut, by toggle key. */
      stepsOpen: Shaped<Record<string, boolean>>
      paneTop: Shaped<number>
      /** How far the sidebar has scrolled inside the pinned panel. */
      sideOffset: Shaped<number>
    }
  }
}
