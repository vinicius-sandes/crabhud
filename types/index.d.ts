// ---- HUD (model, effort, context, limits, cost) ----

/** One rate-limit window: `five_hour`, `seven_day`, or a gateway's `spend_limit`. */
export type HudLimit = {
  kind: string
  percent: number
  /** Epoch milliseconds, or null when the engine gave no reset time. */
  resetsAt: number | null
  /** How fast the window fills, in points per hour, from the readings so far; absent until there are two. */
  rate?: number | null
}

/** What belongs to this chat alone: its context window and its cost. */
export type HudChat = {
  ctxTokens: number | null
  /** The autocompact window when the engine names one, else the model's. */
  ctxWindow: number
  ctxPercent: number | null
  costUsd: number | null
}

/**
 * The account's limits, shared by every chat: the freshest reading any chat
 * running the HUD got, and when it got it (epoch ms).
 */
export type HudLimits = {
  limits: HudLimit[]
  at: number
}

export type HudLang = 'en' | 'pt-BR'

/** How the bars look (`/crabhud style`): eleven drawn styles and the classic text blocks. */
export type HudStyle = 'pixel' | 'segments' | 'line' | 'solid' | 'dots' | 'spark' | 'classic' | 'wave' | 'stripes' | 'neon' | 'glass' | 'stairs'

/** The style picked on each surface: the desktop app and the terminal keep their own. */
export type HudStyles = { terminal: HudStyle; desktop: HudStyle }

/** What the hooks module hands the drawing (plain JSON). */
export type HudProps = {
  surface: 'terminal' | 'desktop'
  lang: HudLang
  style: HudStyle
  /**
   * The style picker's preview: draw one sample bar this many cells long,
   * alive, instead of the HUD.
   */
  preview?: number
  chat: HudChat | null
  limits: HudLimit[]
  model: string
  effort: string | null
  /** Ultracode: the app's picker's top step, or the terminal's Tab switch. */
  ultracode: boolean
  working: boolean
  expanded: boolean
  now: number
  /** `/crabhud budget`: past this the chat's cost turns amber (null: no budget). */
  budget?: number | null
  /** Today's and this month's spend over every chat, for the open HUD's last line. */
  spend?: { today: number; month: number } | null
}

// ---- Progress bar, crab and agents panel ----

export type Phase = 'plan' | 'design' | 'delegate' | 'review' | 'close'

export type PlannedTask = {
  title: string
  tier: string
  after: number[]
}

/** A named stretch of the bar (one skill, say) and the steps it holds, in order. */
export type StepGroup = {
  name: string
  steps: string[]
  /** A short name per step for the bar's pill ('' = use the step's name). */
  short: string[]
}

export type Flow = {
  title: string
  total: number
  done: number
  running: number
  phase: Phase
  isFinished: boolean
  tasks: PlannedTask[]
  /** The step in progress, when the caller names it; else read from `groups`. */
  step: string
  groups: StepGroup[]
  /** The last step forward: the percent before it and when it came, so the tag glides from there. */
  moved?: { from: number; at: number }
  /** Who drives the bar: the progress tool (a skill, /crab-flow), Claude's own task list, or an approved plan. */
  source?: 'tool' | 'todo' | 'plan'
  /** When it reached 100%, for the crab's celebration. */
  doneAt?: number
}

/** The main agent's current turn: since when, and how many tools it has called. */
export type TurnStats = {
  startedAt: number
  actions: number
  /** Set when the turn ended. */
  endedAt?: number
}

export type AgentStatus = 'running' | 'done' | 'failed'

export type AgentRun = {
  id: string
  agentId?: string
  type: string
  description: string
  model: string
  effort?: string
  status: AgentStatus
  startedAt: number
  endedAt?: number
  contextTokens: number
  contextMax: number
  tokens: number
  costUsd: number
  steps: number
  round: number
  /** Self-reported by the worker through the `step` tool. */
  stepDone?: number
  stepTotal?: number
  stepNote?: string
}

/** The main agent's tool in flight, for the crab's mood. */
export type Activity = {
  id: string
  kind: 'read' | 'search' | 'web' | 'write' | 'run' | 'other'
  target: string
}

/** Claude waiting on the person: a permission prompt or its own question. */
export type Waiting = {
  kind: 'permission' | 'answer'
  /** The tool asking, and what it acts on (a command, a file, the question). */
  tool: string
  detail: string
  /** The call it waits on; cleared when that call ends. */
  id: string
}

export type Panel = {
  isCompact: boolean
  isDoneCollapsed: boolean
  autoOpenedFor: string
}

declare module 'claude-code' {
  interface PluginState {
    crabhud: {
      // HUD
      chat: HudChat | null
      limits: HudLimits | null
      model: string
      effort: string | null
      ultracode: boolean
      expanded: boolean
      hidden: boolean
      alerted: string[]
      language: HudLang | null
      style: HudStyles
      /** Bumped every 30 s so the app's HUD redraws its reset countdowns. */
      tick: number
      // Progress bar and agents panel
      flow: Flow | null
      agents: AgentRun[]
      panel: Panel
      now: number
      /** The agents panel's own, slower clock in the app. */
      paneNow: number
      activity: Activity | null
      waiting: Waiting | null
      /** Sounds on (`/crabhud sound on`); off by default. */
      sound: boolean
      /** `/crabhud budget`: past this many dollars the chat's cost turns amber; null for none. */
      budget: number | null
      turn: TurnStats | null
      /** What the chats on this machine spent, by day (YYYY-MM-DD, local). */
      spend: Record<string, number>
      /** `/crabhud theme on`: the app wears the palette, background and blur picked; off by default. */
      theme: boolean
      /** `/crabhud palette` or the picker: the theme's colors (an id from hooks/palettes.ts). */
      palette: string
      /** `/crabhud scene` or the picker: the theme's background (hooks/backdrops.ts); `auto` follows the bar. */
      backdrop: string
      /** `/crabhud blur` or the picker: how much the panels blur the background (sharp, light, medium). */
      blur: string
      /** The picker's open tab in the app: bar, scene, palette or blur. */
      pickerTab: string
      /** The background tab's page, from 0; null opens the page of the current background. */
      pickerPage: number | null
      /** `/crabhud demo` on until this time (ms), else 0. */
      demo: number
    }
  }
}
