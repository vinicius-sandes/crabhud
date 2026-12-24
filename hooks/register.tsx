import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderElement, RenderInput, SessionRateLimit, SessionUsage, ToolCallInput, TurnStepResult } from 'claude-code'

import type { Activity, AgentRun, Flow, HudChat, HudLang, HudLimit, HudLimits, HudProps, HudStyle, HudStyles, Panel, Phase, PlannedTask, StepGroup, TurnStats, Waiting } from '../types'
import { autoThumb, blurWindow } from './picker-art'
import { BAR_CSS, GLIDE_MS, STYLE_HINTS, STYLE_NAMES, STYLES, asStyle, barCells, barSvg, mergeCells } from './bar-styles'
import type { Cell } from './bar-styles'
import { hudSvg } from './hud-svg'
import { layers } from './layers'
import { CYCLE, CYCLE_S, WORDS, pace } from './hud-words'
import { NO_PORTRAITS, mergePortraits, portraitFor, readPortraits } from './portraits'
import type { PortraitSet } from './portraits'
import { DEFAULT_PALETTE, PALETTE_IDS, PALETTES, asPalette, type PaletteId } from './palettes'
import { BACKDROPS, BLURS, DEFAULT_BACKDROP, DEFAULT_BLUR, HS, HS_KEYS, asBackdrop, asBlur, hsCard, hsSvg, isHs, parseScene, type Backdrop, type Blur } from './backdrops'
import { sceneSvg } from './scenes'
import { refusal, skin, skinCss, themeFor } from './theme'
import { STRINGS, TEXT } from './words'
import type { Lang } from './words'

// crabhud: the crab and the progress bar on top of the band above the prompt, the HUD
// under them, and the agents panel beside the chat. The engine follows $ only into
// functions of this same file, so every hook lives here; drawing that needs no $ may
// move to files of its own.

// ===========================================================================
// Progress bar, crab and agents panel
// ===========================================================================

const flow = atom({ plugin: 'crabhud', key: 'flow' } as const, null)
const agents = atom({ plugin: 'crabhud', key: 'agents' } as const, [])
const panel = atom({ plugin: 'crabhud', key: 'panel' } as const, {
  isCompact: false,
  isDoneCollapsed: false,
  autoOpenedFor: '',
})
const now = atom({ plugin: 'crabhud', key: 'now' } as const, 0)
// The agents panel's own clock in the app: slower, and a subagent's step does not move it,
// so a redraw touches only the cards that changed.
const paneNow = atom({ plugin: 'crabhud', key: 'paneNow' } as const, 0)
const PANE_TICK_S = 5
// The main agent's tool in flight, for the crab's mood; null between tools.
const activity = atom({ plugin: 'crabhud', key: 'activity' } as const, null)
// Claude waiting on the person (a permission, its own question); null otherwise.
const waitingA = atom({ plugin: 'crabhud', key: 'waiting' } as const, null)
// Sounds, off until /crabhud sound on.
const soundA = atom({ plugin: 'crabhud', key: 'sound' } as const, false)
// The main agent's turn: since when and how many tools it called.
const turnA = atom({ plugin: 'crabhud', key: 'turn' } as const, null)
// What the chats on this machine spent, by day; kept in $.store, read again for the panel.
const spendA = atom({ plugin: 'crabhud', key: 'spend' } as const, {})
// `/crabhud demo`: sample data on screen until this time (ms).
const demoA = atom({ plugin: 'crabhud', key: 'demo' } as const, 0)
// Claude's task tools (TaskCreate, TaskUpdate), by id in the order they came: the bar's steps.
const taskItems = new Map<string, TodoItem>()
// The calls in flight, by id, each with its tool and target: an ask still in
// flight after ASK_DELAY_MS is a prompt on screen.
const inFlight = new Map<string, string>()
// An ask the mode settles at once (rules, auto mode) never shows: wait this long first.
const ASK_DELAY_MS = 600

// The day a moment falls on, on this machine's calendar: "2026-10-15".
const dayOf = (t: number): string => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// Today's and this month's spend, summed over the days kept.
function spendNow(days: Record<string, number>, t: number): { today: number; month: number } {
  const today = dayOf(t)
  const month = today.slice(0, 8)
  let sum = 0
  for (const [day, usd] of Object.entries(days)) if (day.startsWith(month)) sum += usd
  return { today: days[today] ?? 0, month: sum }
}

// The spend every chat adds to, in $.store: the dollars of each day, and each
// chat's last cost (a chat's cost only grows, so what it adds is the step up).
type SpendBook = { days: Record<string, number>; last: Record<string, number> }
const SPEND_DAYS = 62
const SPEND_CHATS = 50

async function spendBook($: EngineInterface): Promise<SpendBook> {
  const v = (await $.store.get('spend').catch(() => null)) as Partial<SpendBook> | null
  return { days: { ...(v?.days ?? {}) }, last: { ...(v?.last ?? {}) } }
}

// This chat's cost moved: add the step to today's sum. The first reading of a
// chat only marks where it stands (a resumed chat's earlier cost is already
// in, or came before the mod counted).
async function addSpend($: EngineInterface, cost: number | null): Promise<void> {
  if (cost === null) return
  const id = await $.session.id()
  const book = await spendBook($)
  const before = book.last[id]
  if (before !== undefined && Math.abs(cost - before) < 0.0001) return
  const t = await $.clock.now()
  if (before !== undefined && cost > before) {
    const day = dayOf(t)
    book.days[day] = (book.days[day] ?? 0) + (cost - before)
  }
  delete book.last[id]
  book.last[id] = cost
  const chats = Object.keys(book.last)
  for (const old of chats.slice(0, Math.max(0, chats.length - SPEND_CHATS))) delete book.last[old]
  const oldest = dayOf(t - SPEND_DAYS * 86400000)
  for (const day of Object.keys(book.days)) if (day < oldest) delete book.days[day]
  await $.store.set('spend', book)
  await update($, spendA, () => book.days)
}

// Another chat may have added to the book: read it again.
async function pullSpend($: EngineInterface): Promise<void> {
  const { days } = await spendBook($)
  if (JSON.stringify(days) !== JSON.stringify(await read($, spendA))) await update($, spendA, () => days)
}

// A short clip of the mod's own (sounds/wait.wav, done.wav, finish.wav), when sounds are on.
async function chime($: EngineInterface, name: 'wait' | 'done' | 'finish') {
  if (!(await read($, soundA))) return
  void $.audio.play({ asset: `sounds/${name}.wav` }, { gain: 0.6 }).catch(() => undefined)
}

async function startWaiting($: EngineInterface, w: Waiting) {
  const before = await read($, waitingA)
  await update($, waitingA, () => w)
  if (before === null) await chime($, 'wait')
}

// The scene the walking crab plays on each surface (see walkSvg), so a redraw keeps the
// walk going and the next scene starts from where this one left the crab.
const walks: Record<string, Walk | null> = {}

const TOOL = 'mcp__crabhud__progress'
const STEP_TOOL = 'mcp__crabhud__step'
const PANE = 'crabhud-agents'
const PHASES: readonly Phase[] = ['plan', 'design', 'delegate', 'review', 'close']
const ACCENT = '#8f8cf4'
const DONE = '#5fbf8f'

type ProgressInput = {
  title?: string
  total?: number
  done?: number
  phase?: Phase
  finished?: boolean
  tasks?: { title?: string; tier?: string; after?: number[] }[]
  step?: string
  groups?: { name?: string; steps?: (string | { name?: string; short?: string })[] }[]
}

// ---------------------------------------------------------------------------
// Language: the `language` option, else Claude Code's `language` setting, else the
// process locale; English when nothing says Russian or Portuguese.


// Module scope is fine here: session.start sets it again on every (re)load.
let lang: Lang = 'en'
const tr = () => STRINGS[lang]

const langOf = (v: unknown): Lang | null =>
  typeof v !== 'string' ? null : /^(ru|russian|рус)/i.test(v.trim()) ? 'ru' : /^(pt|portug)/i.test(v.trim()) ? 'pt' : null

async function detectLang($: EngineInterface, option: unknown): Promise<Lang> {
  // The language picked with /crabhud language comes first: the whole mod speaks it.
  const picked = await $.store.get('language').catch(() => null)
  if (picked === 'en') return 'en'
  if (picked === 'pt-BR') return 'pt'
  if (option === 'en' || option === 'ru' || option === 'pt') return option
  try {
    const settings = (await $.settings.read()) as Record<string, unknown>
    if (typeof settings.language === 'string' && settings.language.trim()) return langOf(settings.language) ?? 'en'
  } catch {
    // No settings: fall through to the locale.
  }
  const locale = (await $.env.get('LC_ALL')) || (await $.env.get('LC_MESSAGES')) || (await $.env.get('LANG'))
  return langOf(locale) ?? 'en'
}

const blank = (): Flow => ({
  title: 'crab-flow',
  total: 0,
  done: 0,
  running: 0,
  phase: 'plan',
  isFinished: false,
  tasks: [],
  step: '',
  groups: [],
})

const isNewFlow = (prev: Flow | null, input: ProgressInput): boolean =>
  !prev || prev.isFinished || (input.title !== undefined && input.title.trim() !== prev.title)

const cleanTasks = (tasks: ProgressInput['tasks']): PlannedTask[] | undefined =>
  tasks
    ?.filter(t => t.title?.trim())
    .map(t => ({
      title: (t.title ?? '').trim(),
      tier: (t.tier ?? '').replace(/^crab-/, '').trim().toLowerCase(),
      after: (t.after ?? []).filter(n => Number.isInteger(n) && n > 0),
    }))

// Step names start with a capital, on the bar and in the panel.
const capital = (s: string): string => s.replace(/\p{L}/u, c => c.toLocaleUpperCase())

const cleanGroups = (groups: ProgressInput['groups']): StepGroup[] | undefined =>
  groups
    ?.map(g => {
      const steps = (g.steps ?? [])
        .map(t => (typeof t === 'string' ? { name: t, short: '' } : { name: t?.name ?? '', short: t?.short ?? '' }))
        .map(t => ({ name: capital(t.name.trim()), short: capital(t.short.trim()) }))
        .filter(t => t.name)
      return { name: (g.name ?? '').trim(), steps: steps.map(t => t.name), short: steps.map(t => t.short) }
    })
    .filter(g => g.steps.length)

const stepsOf = (f: Flow): string[] => f.groups.flatMap(g => g.steps)
const shortsOf = (f: Flow): string[] => f.groups.flatMap(g => g.steps.map((name, i) => g.short?.[i] || name))

const merge = (prev: Flow | null, input: ProgressInput): Flow => {
  // A new title means a new flow: never carry counters over from an earlier one.
  const base = isNewFlow(prev, input) || !prev ? blank() : { ...blank(), ...prev }
  const tasks = cleanTasks(input.tasks) ?? base.tasks
  const groups = cleanGroups(input.groups) ?? base.groups
  const counted = input.groups ? groups.reduce((n, g) => n + g.steps.length, 0) : input.tasks ? tasks.length : base.total
  const total = Math.max(0, Math.round(input.total ?? counted))
  const done = Math.min(total || Infinity, Math.max(0, Math.round(input.done ?? base.done)))
  const phase = input.phase && PHASES.includes(input.phase) ? input.phase : base.phase
  // A named step lasts until it is renamed or the count moves on.
  const step = input.step !== undefined ? input.step.trim() : done !== base.done ? '' : base.step
  return {
    ...base,
    title: input.title?.trim() || base.title,
    total,
    done,
    phase: input.finished ? 'close' : phase,
    isFinished: input.finished === true,
    tasks,
    step,
    groups,
  }
}

// The step in progress, as short as the bar's pill wants it: the one the caller named, else
// the next one in `groups`.
const currentStep = (f: Flow): string => {
  if (f.isFinished) return ''
  const steps = shortsOf(f)
  return capital(f.step) || steps[Math.min(f.done, steps.length - 1)] || ''
}

// The bar's tag: the step in progress and the count. With `maxPx` (the tag's
// widest, in px, as the app draws it) the step keeps whole words up to that room;
// without, a fixed number of letters (the alt text, the terminal, the tool's reply).
const label = (f: Flow, maxPx?: number): string => {
  const s = tr()
  if (f.isFinished) return s.done
  const step = currentStep(f)
  const count = f.total ? `${f.done}/${f.total}` : `${f.running} ${s.busy}`
  if (step && maxPx !== undefined) {
    const tail = ` · ${count}`
    // The tag is 16 px of padding plus its text at 11 px, 8% wide (bar-styles' tag).
    const room = (maxPx - 16) / 1.08 - textWidth(tail, 11)
    return `${fitWords(step, 11, room)}${tail}`
  }
  if (step) return `${clip(step, f.source === 'todo' || f.source === 'plan' ? 20 : 16)} · ${count}`
  if (f.phase === 'plan') return s.plan
  if (f.phase === 'design') return s.design
  return `${f.phase === 'review' ? s.review : s.tasks} ${count}`
}

// ---------------------------------------------------------------------------
// The automatic bar: Claude's own task list (TodoWrite, or the task tools) and a
// plan the person approved draw the bar too, when no skill drives it.

type TodoItem = { content: string; status: string; activeForm?: string }

// Words a step name may end on only if it says nothing ("Add the", "Ler o").
const DANGLING = new Set(['a', 'an', 'the', 'of', 'to', 'for', 'and', 'in', 'on', 'with', 'o', 'os', 'as', 'um', 'uma', 'de', 'do', 'da', 'dos', 'das', 'para', 'e', 'em', 'no', 'na', 'com'])

// A step name short enough for the bar's tag: whole words up to `max` letters,
// no markup, no trailing filler; one word too long is cut.
const shortStep = (raw: string, max = 20): string => {
  const plain = raw
    .replace(/[*_`~]/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/[.:;,]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (plain.length <= max) return capital(plain)
  const words = plain.split(' ')
  let out = ''
  for (const w of words) {
    const next = out ? out + ' ' + w : w
    if (next.length > max) break
    out = next
  }
  while (out.includes(' ') && DANGLING.has(out.split(' ').pop()!.toLowerCase())) out = out.split(' ').slice(0, -1).join(' ')
  return capital(out || clip(plain, max))
}

// A bar drawn from a task list: one unnamed stretch, a step per item, the tag on
// the item in progress (its "-ing" form, made short).
const listFlow = (title: string, items: TodoItem[], source: 'todo' | 'plan'): Flow => {
  const total = items.length
  const done = items.filter(t => t.status === 'completed').length
  const now_ = items.find(t => t.status === 'in_progress')
  const isFinished = total > 0 && done === total
  return {
    ...blank(),
    title,
    total,
    done,
    phase: isFinished ? 'close' : 'delegate',
    isFinished,
    step: now_ ? shortStep(now_.activeForm || now_.content) : '',
    groups: [{ name: '', steps: items.map(t => capital(t.content.trim())), short: items.map(t => shortStep(t.activeForm || t.content)) }],
    source,
  }
}

const unmark = (s: string): string => s.replace(/[*_`]/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim()

// An approved plan's title and steps: its first heading, and its top-level
// numbered items (else its top-level bullets, else its second-level headings).
const planOf = (md: string): { title: string; steps: string[] } => {
  const lines = md.split(/\r?\n/)
  const heading = lines.find(l => /^#\s+\S/.test(l))
  const title = heading ? unmark(heading.replace(/^#\s+/, '').replace(/^(plan|plano|план)\s*[:—–-]\s*/i, '')) : ''
  const pick = (re: RegExp) => lines.map(l => re.exec(l)?.[1]).filter((t): t is string => !!t && !!unmark(t)).map(unmark)
  let steps = pick(/^\s?\d+[.)]\s+(.+)/)
  if (steps.length < 2) steps = pick(/^[-*]\s+(.+)/)
  if (steps.length < 2) steps = pick(/^###?\s+(?:\d+[.)]?\s*)?(.+)/).filter(t => t !== title)
  return { title, steps: steps.map(t => t.split(/\s[—–-]\s|:\s/)[0] ?? t).slice(0, 20) }
}

// The crab in the corner acts out what Claude is doing right now.
type Mood = 'sleep' | 'think' | 'analyze' | 'work' | 'delegate'

const READS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead'])
const WEB = new Set(['WebFetch', 'WebSearch'])
const WRITES = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
const RUNS = new Set(['Bash', 'PowerShell'])

const kindOf = (tool: string): Activity['kind'] =>
  READS.has(tool) ? (tool === 'Read' || tool === 'NotebookRead' ? 'read' : 'search') : WEB.has(tool) ? 'web' : WRITES.has(tool) ? 'write' : RUNS.has(tool) ? 'run' : 'other'

const baseName = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? p

// The one thing about a call worth naming: the file, the pattern, the command's first word.
const targetOf = (input: Record<string, unknown>): string => {
  const str = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '')
  const path = str('file_path') || str('notebook_path') || str('path')
  if (path) return baseName(path)
  if (str('command')) return str('command').trim().split(/\s+/).slice(0, 2).join(' ')
  return str('pattern') || str('query') || str('url').replace(/^https?:\/\//, '').split('/')[0] || ''
}

const moodOf = (isWorking: boolean, running: number, act: Activity | null): Mood =>
  running > 0 ? 'delegate' : !isWorking ? 'sleep' : !act ? 'think' : act.kind === 'write' || act.kind === 'run' || act.kind === 'other' ? 'work' : 'analyze'

const moodText = (mood: Mood, running: number, act: Activity | null): string => {
  const s = tr()
  if (mood === 'sleep') return `${s.sleep} · ${s.sleepHint}`
  if (mood === 'delegate') return `${s.delegate} ${s.agentsN(running)}`
  if (mood === 'think' || !act) return `${s.think}…`
  const verb = { read: s.reading, search: s.searching, web: s.browsing, write: s.editing, run: s.running_, other: s.running_ }[act.kind]
  return `${mood === 'work' ? s.work : s.analyze} · ${verb}${act.target ? ' ' + act.target : ''}`
}

const ratio = (f: Flow): number => (f.isFinished ? 1 : f.total ? f.done / f.total : 0)

// Deterministic noise so the dither does not shimmer between redraws.
const noise = (x: number, y: number): number => {
  const s = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453
  return s - Math.floor(s)
}

// The whole row is one SVG: the desktop wraps sibling elements onto new lines,
// so title, bar, percent and the crab live in one drawing; only the count and
// the dismiss are Buttons beside it.
// The band's crab at 125% (3.3.0; it was 90%): the row and the crab's slot
// grow with it, so it keeps its footing beside the bar.
const BAND_CRAB = 1.25
const H = 36
const BAR_H = 16
const CRAB_W = 39
const CELL = 3
const FONT = "-apple-system,BlinkMacSystemFont,'SF Pro Text','Segoe UI',sans-serif"

const xml = (s: string): string =>
  s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c)

// The app reports the band in columns, not pixels. Its macOS build draws about
// 8.8 CSS px per column; elsewhere 8 is the guess. The drawings shrink to the
// room left, so a guess a little high only scales them down a touch.
let isMacHost = false
const pxPerCol = (surface: string): number => (surface === 'desktop' && isMacHost ? 8.8 : 8)

const clip = (s: string, max: number): string => (s.length > max ? s.slice(0, Math.max(1, max - 1)) + '…' : s)

// Rough advance of system UI text, in em; good enough to size the title's slot.
const charEm = (ch: string): number =>
  /[\s.,:;'|!il1()[\]]/.test(ch) ? 0.3 : /[A-ZА-ЯЁmwшщжюМШЩЖЮ@%]/.test(ch) ? 0.72 : 0.56

const textWidth = (s: string, size: number): number => [...s].reduce((w, ch) => w + charEm(ch) * size, 0)

// Whole words of `s` up to `maxW` pixels, no trailing filler ("Ler o"); a first
// word too long is cut with an ellipsis.
const fitWords = (s: string, size: number, maxW: number): string => {
  if (textWidth(s, size) <= maxW) return s
  let out = ''
  for (const w of s.split(' ')) {
    const next = out ? out + ' ' + w : w
    if (textWidth(next, size) > maxW) break
    out = next
  }
  while (out.includes(' ') && DANGLING.has(out.split(' ').pop()!.toLowerCase())) out = out.split(' ').slice(0, -1).join(' ')
  return out || fitText(s, size, maxW)
}

// Cuts `s` to fit `maxW` pixels, with an ellipsis when it had to cut.
const fitText = (s: string, size: number, maxW: number): string => {
  if (textWidth(s, size) <= maxW) return s
  let out = ''
  for (const ch of s) {
    if (textWidth(out + ch + '…', size) > maxW) break
    out += ch
  }
  return out + '…'
}

// A stretch of the bar per group: a group the data files name keeps its colour
// whichever groups are called; any other takes the next colour of the palette.
const GROUP_PALETTE = ['#3B7FF5', '#A259E6', '#F08C2E', '#D9649B', '#3FA7B5']
const groupColor = (name: string, i: number): string => portraits.groups[name.toLowerCase()] ?? GROUP_PALETTE[i % GROUP_PALETTE.length] ?? ACCENT

// A drawing in the app: its still picture, which carries the words, and a frame for each
// thing that moves, all on the same coordinates (see layers.ts for why). An empty picture
// over the frames takes the clicks, so none lands in a frame and takes the keyboard
// away from the prompt. `fixed` gives the picture its size, as the panel's cards have;
// without it the picture shrinks to the room left.
const drawing = (ui: any, key: string, src: string, alt: string, W: number, H: number, fixed = false): RenderElement => {
  const { Box, Svg } = ui
  const { still, under, over } = layers(src)
  const size = fixed ? { width: W, height: H } : {}
  const picture = <Svg key={key} source={still} alt={alt} {...size} />
  if (!under.length && !over.length) return picture
  const empty = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"/>`
  const placed = (name: string, el: RenderElement) => (
    <Box key={`${key}-${name}`} position="absolute" top={0} left={0} right={0}>
      {el}
    </Box>
  )
  // No words in a frame's alt: with any prop changed the app would load it anew.
  const frames = (name: string, sources: string[]) => sources.map((source, i) => placed(`${name}${i}`, <Svg source={source} alt="" isInteractive width={W} height={H} />))
  return (
    <Box key={`${key}-layers`} flexShrink={1} minWidth={0}>
      {under.length ? <Svg source={empty} alt="" {...size} /> : picture}
      {frames('under', under)}
      {under.length ? placed('words', picture) : null}
      {frames('over', over)}
      {placed('guard', <Svg source={empty} alt="" {...size} />)}
    </Box>
  )
}

// The row is taller when the bar carries the groups' names under it.
const named = (f: Flow): boolean => f.groups.some(g => g.name)
const rowHeight = (f: Flow): number => (named(f) ? 40 : H)

// The bar just reached 100%: the crab in the corner hops and pixel confetti in
// the bar's colours bursts out of it, once (`age`, ms since then, keeps a redraw
// from starting it over).
const PARTY_MS = 2600
const partySvg = (cx: number, cy: number, age: number, colors: string[]): string => {
  // The row is short: the burst opens sideways, back over the bar, and falls within it.
  const n = 28
  const delay = (extra: number) => `animation-delay:${(extra - age / 1000).toFixed(2)}s`
  const css: string[] = []
  const bits: string[] = []
  for (let i = 0; i < n; i++) {
    const a = Math.PI * (0.08 + (0.84 * i) / (n - 1)) + (noise(i, 7) - 0.5) * 0.3
    const reach = 24 + noise(i, 3) * 130
    const dx = -Math.abs(Math.cos(a)) * reach - 8
    const dy = (noise(i, 5) - 0.6) * 16
    css.push(`@keyframes cf${i}{0%{transform:translate(0,0);opacity:1}55%{transform:translate(${dx.toFixed(1)}px,${dy.toFixed(1)}px);opacity:1}100%{transform:translate(${(dx * 1.12).toFixed(1)}px,${Math.min(10, dy + 9).toFixed(1)}px);opacity:0}}.cf${i}{animation:cf${i} 1.5s cubic-bezier(.2,.7,.4,1) both;${delay(0.04 * (i % 4))}}`)
    const size = i % 3 === 0 ? 3 : 2
    bits.push(`<rect class="cf${i}" x="${cx}" y="${cy}" width="${size}" height="${size}" fill="${colors[i % colors.length]}"/>`)
  }
  css.push(`@keyframes jp{0%,36%,72%,100%{transform:translateY(0)}18%,54%{transform:translateY(-3px)}}.jp{animation:jp 1.2s ease-out both;${delay(0)}}`)
  css.push('@media (prefers-reduced-motion: reduce){[class^="cf"]{animation:none;opacity:0}.jp{animation:none}}')
  return `<style>${css.join('')}</style>${bits.join('')}`
}

const rowSvg = (f: Flow, W: number, mood: Mood, style: HudStyle, from?: { p: number; age: number }, party?: number): string => {
  const RH = rowHeight(f)
  // The title sits on its own line above (titleSvg): the bar runs from the left
  // edge up to the crab.
  const BAR_X = 0
  const BAR_W = Math.max(60, W - CRAB_W - 8)
  const y0 = named(f) ? 3 : (H - BAR_H) / 2

  // Where each group starts and ends on the bar (0-1), and which one is in progress.
  const spans: { name: string; color: string; f0: number; f1: number; done: number; size: number }[] = []
  let before = 0
  f.groups.forEach((g, i) => {
    const size = g.steps.length
    spans.push({
      name: g.name,
      color: f.isFinished ? DONE : groupColor(g.name, i),
      f0: f.total ? before / f.total : 0,
      f1: f.total ? (before + size) / f.total : 1,
      done: Math.max(0, Math.min(size, f.done - before)),
      size,
    })
    before += size
  })
  const live = spans.find(sp => sp.done < sp.size) ?? spans[spans.length - 1]
  const color = f.isFinished ? DONE : (live?.color ?? ACCENT)
  // Each stretch of the fill takes its group's color.
  const colorAt = (x: number): string => (spans.length ? (spans.find(sp => x < sp.f1) ?? spans[spans.length - 1])?.color ?? color : color)

  const bar = barSvg({
    style,
    x: BAR_X,
    y: y0,
    w: BAR_W,
    h: BAR_H,
    p: ratio(f) * 100,
    colorAt,
    head: color,
    live: !f.isFinished,
    uid: 'p',
    // The tag may take up to 45% of the bar, so the step shows whole when it fits.
    label: label(f, BAR_W * 0.45),
    from,
    steps: f.total,
    gaps: spans.slice(1).map(sp => sp.f0),
    // The tag stays on the group in progress: it starts no further left than that group does.
    tagFloor: pct => (spans.find(sp => pct / 100 < sp.f1 - 1e-9) ?? spans[spans.length - 1])?.f0 ?? 0,
  })
  // Under each stretch, its line and name. The group in progress shows its name
  // and count whole, in bold, reaching over its neighbours if it must (they then
  // keep their line only); the others show their name alone, or nothing when
  // fewer than four letters would fit, never a lone "…".
  const BAR_END = BAR_X + BAR_W
  const liveSpan = f.isFinished ? undefined : spans.find(sp => sp === live && sp.name)
  let liveBox: { x: number; text: string; w: number } | undefined
  if (liveSpan) {
    const text = `${liveSpan.name} ${liveSpan.done}/${liveSpan.size}`
    const w = textWidth(text, 10.5) * 1.05
    const x0 = BAR_X + Math.round(BAR_W * liveSpan.f0) + 2
    liveBox = { x: Math.max(BAR_X, Math.min(x0, BAR_END - w)), text, w }
  }
  const names = spans.filter(sp => sp.name).map(sp => {
    const isLive = sp === liveSpan
    const x0 = BAR_X + Math.round(BAR_W * sp.f0)
    const x1 = BAR_X + Math.round(BAR_W * sp.f1)
    const line = `<rect x="${x0 + 1}" y="${y0 + BAR_H + 4}" width="${Math.max(2, x1 - x0 - 3)}" height="2" rx="1" fill="${sp.color}" opacity="${isLive ? 0.9 : 0.4}"/>`
    const textAt = (x: number, t: string, weight: number) =>
      `<text x="${Math.round(x * 10) / 10}" y="${y0 + BAR_H + 17}" font-family="${FONT}" font-size="10.5" font-weight="${weight}" fill="${sp.color}">${xml(t)}</text>`
    if (isLive && liveBox) return line + textAt(liveBox.x, liveBox.text, 600)
    const fit = fitText(sp.name, 10.5, Math.max(0, x1 - x0 - 6))
    const letters = fit.endsWith('…') && fit !== sp.name ? fit.length - 1 : fit.length
    if (letters < Math.min(4, sp.name.length)) return line
    const w = textWidth(fit, 10.5)
    // A neighbour under the live group's name keeps its line only.
    if (liveBox && x0 + 2 < liveBox.x + liveBox.w + 6 && x0 + 2 + w + 6 > liveBox.x) return line
    return line + textAt(x0 + 2, fit, 400)
  })

  return `<svg xmlns="http://www.w3.org/2000/svg" data-style="${style}" width="${W}" height="${RH}" viewBox="0 0 ${W} ${RH}">
<style>
.t{fill:#1f1f1f}.m{fill:#6f6d67}
@media (prefers-color-scheme: dark){.t{fill:#ececec}.m{fill:#9a9a9a}}
${BAR_CSS}
</style>
${bar}
${names.join('')}
${CRAB_CSS}${party !== undefined ? `<g class="jp">${crab(W - CRAB_W + 1, 0, 'm-' + mood, false, false, BAND_CRAB)}</g>${partySvg(W - CRAB_W / 2, Math.round(H / 2 - 2), party, [...spans.map(sp => groupColor(sp.name, spans.indexOf(sp))), DONE, '#F2C14E', '#E46FB0'])}` : crab(W - CRAB_W + 1, 0, 'm-' + mood, false, true, BAND_CRAB)}
</svg>`
}

// The bar's title, on the line above it, as wide as its words (up to `maxW`):
// the buttons beside it keep to the right.
const TITLE_H = 20
const titleSvg = (title: string, maxW: number): string => {
  const t = fitText(title, 13, Math.max(60, maxW))
  const w = Math.max(1, Math.ceil(textWidth(t, 13) * 1.05) + 2)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${TITLE_H}" viewBox="0 0 ${w} ${TITLE_H}"><style>.t{fill:#1f1f1f}@media (prefers-color-scheme: dark){.t{fill:#ececec}}</style><text class="t" x="0" y="14" font-family="${FONT}" font-size="13" font-weight="600">${xml(t)}</text></svg>`
}

// The line between this bar and the mods drawn below it in the band.
const hairline = (W: number): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="13" viewBox="0 0 ${W} 13"><style>.l{stroke:#bdbbb5}@media (prefers-color-scheme: dark){.l{stroke:#5c5b57}}</style><line class="l" x1="0" y1="6.5" x2="${W}" y2="6.5" stroke-width="1"/></svg>`

// No flow running: the crab and what Claude is doing, in one drawing.
const moodSvg = (W: number, mood: Mood, text: string): string => `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<style>.t{fill:#1f1f1f}.m{fill:#6f6d67}@media (prefers-color-scheme: dark){.t{fill:#ececec}.m{fill:#9a9a9a}}</style>
${CRAB_CSS}${crab(0, 0, 'm-' + mood, false, true, BAND_CRAB)}
<text x="${CRAB_W + 8}" y="${H / 2 + 4.5}" font-family="${FONT}" font-size="13"><tspan class="t" font-weight="600">${xml(text.split(' · ')[0] ?? text)}</tspan><tspan class="m">${xml(text.includes(' · ') ? ' · ' + fitText(text.split(' · ').slice(1).join(' · '), 13, W - CRAB_W - 120) : '')}</tspan></text>
</svg>`

// No flow running and Claude at work: the text stays at the left and the crab
// walks sideways through the free part of the row, stops to do what Claude is
// doing, and walks on. One loop of WALK_S seconds. The drawing of a scene is the
// same for as long as the scene lasts: the app keeps its frame, and the loop goes
// on, through the redraws. Asleep, the crab keeps still (moodSvg).
const WALK_S = 16
// The loop: where each stretch ends (share of the loop) and at which stop. Its
// first stretch walks from stop 0 to stop 1.
const LOOP: [number, number][] = [[0, 0], [0.14, 1], [0.5, 1], [0.62, 2], [0.86, 2], [1, 0]]
const FIRST_MS = 0.14 * WALK_S * 1000
// A new scene does not start the loop over: the crab runs from where it stands
// straight to the new scene's stop 1, at a walking pace, and the loop carries on
// from there. A new costume fades in as it sets off.
const RUN_PX_S = 180
const RUN_MIN_MS = 300
const COSTUME_MS = 250

type Walk = {
  mood: Mood
  /** When the scene began. */
  at: number
  /** The free part of the row it walks, and the row's width. */
  lo: number
  hi: number
  W: number
  /** Its three stops. */
  xs: number[]
  /** Where the crab was when the scene began, and how long its run from there to stop 1 takes. */
  from: number
  run: number
  /** The costume changed: it fades in. */
  fresh: boolean
  /** Too little room to walk: it runs to the end of the free part and stays there, at its task. */
  still?: boolean
}

// CSS's ease-in-out, as JS, to tell where the crab is between redraws.
const easeInOut = (t: number): number => {
  const at = (a: number, b: number, u: number) => 3 * a * u * (1 - u) ** 2 + 3 * b * u * u * (1 - u) + u ** 3
  let lo = 0
  let hi = 1
  for (let k = 0; k < 24; k++) {
    const mid = (lo + hi) / 2
    if (at(0.42, 0.58, mid) < t) lo = mid
    else hi = mid
  }
  const u = (lo + hi) / 2
  return at(0, 1, u)
}

// How far into the loop the scene is at `age`: its run stands in for the
// loop's first stretch, so the loop picks up at stop 1 when the run ends.
const loopMs = (w: Walk, age: number): number => age - w.run + FIRST_MS

/** Where the crab of scene `w` stands at `t`. */
const walkX = (w: Walk, t: number): number => {
  const age = Math.max(0, t - w.at)
  const x1 = w.xs[1] ?? w.lo
  if (age < w.run) return w.from + (x1 - w.from) * easeInOut(age / w.run)
  const u = ((loopMs(w, age) / 1000) % WALK_S) / WALK_S
  for (let k = 1; k < LOOP.length; k++) {
    const [p1 = 0, s1 = 0] = LOOP[k] ?? []
    const [p0 = 0, s0 = 0] = LOOP[k - 1] ?? []
    if (u <= p1) {
      const a = w.xs[s0] ?? x1
      const b = w.xs[s1] ?? x1
      return a + (b - a) * easeInOut(p1 > p0 ? (u - p0) / (p1 - p0) : 1)
    }
  }
  return w.xs[0] ?? x1
}

// The row's text and note, and the free part of the row between them.
const walkLayout = (W: number, text: string, note: string) => {
  const [whole = text, ...rest] = text.split(' · ')
  // The text never runs under the crab in its corner: past the room it ends in "…".
  const room = Math.max(40, (W - CRAB_W - 30) / 1.04)
  const head = fitText(whole, 13, room)
  const left = room - textWidth(head, 13) - textWidth(' · ', 13)
  const tail = rest.length && left > 30 ? ' · ' + fitText(rest.join(' · '), 13, Math.min(left, Math.max(40, W * 0.45))) : ''
  const lo = Math.round(textWidth(head + tail, 13) * 1.04 + 26)
  // The note only when the row has room for it and for the walk.
  // Its slot grows in steps, so the ticking seconds do not change the path.
  const noteW = note ? Math.ceil((textWidth(note, 11.5) + 12) / 24) * 24 : 0
  const side = noteW && W - noteW - CRAB_W - lo > 80 ? note : ''
  const hi = W - CRAB_W - 2 - (side ? noteW : 0)
  return { head, tail, side, lo, hi }
}

/**
 * The scene for this redraw: the same one while the mood, the row's width and
 * the free part of the row allow; otherwise a new one that sets off from where
 * the crab stands now, so it never jumps.
 */
// Less free room than this and the crab does not pace a little strip: it stays put.
const WALK_ROOM = 80

const nextWalk = (prev: Walk | null, W: number, mood: Mood, text: string, note: string, t: number): Walk => {
  const { lo, hi } = walkLayout(W, text, note)
  const still = hi - lo < WALK_ROOM
  // Text that grew over its path, or a note that came in, makes room anew; shorter text keeps the walk
  // going (a crab kept still by long text sets off again once there is room).
  if (prev && prev.mood === mood && prev.W === W && lo <= prev.lo && hi >= prev.hi && !!prev.still === still) return prev
  // Where it stops: fixed per mood, so the same scene walks the same way.
  const seed = [...mood].reduce((n, ch) => n + ch.charCodeAt(0), 0)
  const xs = still ? [hi, hi, hi] : [0.12, 0.6, 0.34].map((f, i) => Math.round(lo + Math.max(0, hi - lo) * ((f + noise(seed, i) * 0.3) % 1)))
  // The first scene has nowhere to come from: it starts at stop 0, as the loop does.
  const from = prev ? Math.max(0, Math.min(W - CRAB_W, walkX(prev, t))) : (xs[0] ?? lo)
  const far = Math.abs(from - (xs[1] ?? lo))
  const run = far < 2 ? 0 : Math.round(Math.min(FIRST_MS, Math.max(RUN_MIN_MS, (far / RUN_PX_S) * 1000)))
  return { mood, at: t, lo, hi, W, xs, from, run, fresh: !!prev && prev.mood !== mood, still }
}

// The crab standing still at `x` (in the bar's corner): the next walk sets off from there.
const parked = (x: number, W: number, t: number): Walk => ({ mood: 'sleep', at: t, lo: x, hi: x, W, xs: [x, x, x], from: x, run: 0, fresh: false })

const walkSvg = (W: number, w: Walk, text: string, note = ''): string => {
  const { mood, xs } = w
  const { head, tail, side } = walkLayout(W, text, note)
  const { lo } = w
  // The path told from stop 1, where a run ends: the loop waits there while the crab runs in.
  const [, first] = LOOP
  const from1 = first?.[0] ?? 0
  const path = [...LOOP.slice(1).map(([pct, i]) => [pct - from1, i] as const), [1, first?.[1] ?? 1] as const]
  const key = path.map(([pct, i]) => `${+(pct * 100).toFixed(2)}%{transform:translateX(${xs[i] ?? lo}px)}`).join('')
  const loopDelay = -((loopMs(w, 0) / 1000) % WALK_S)
  const loop = (name: string, timing: string) => `${name} ${WALK_S}s ${timing} ${loopDelay.toFixed(2)}s infinite both`
  // Running from where it stood: a group around the path takes the way left to stop 1, down to
  // none. Never both on one element: two animations of one property there keep the page's
  // main thread busy for good, even once the run is over. The legs' loop is in its first
  // stretch meanwhile, so they walk.
  const running = w.run > 0
  const x1 = xs[1] ?? lo
  const css = `<style>.mv{animation:mv ${WALK_S}s ease-in-out ${w.run}ms infinite both}@keyframes mv{${key}}
${running ? `.rn{animation:rn ${w.run}ms ease-in-out both}@keyframes rn{from{transform:translateX(${Math.round(w.from) - x1}px)}to{transform:translateX(0px)}}
.sr{animation:sro ${w.run}ms steps(1) both}.si{animation:sri ${w.run}ms steps(1) both}@keyframes sro{from{opacity:1}to{opacity:0}}@keyframes sri{from{opacity:0}to{opacity:1}}` : '.sr{opacity:0}'}
${w.still
    ? // Kept still: it walks only while it runs to its place, then stands at its task.
      running ? `.wk{animation:sro ${w.run}ms steps(1) both}.st{animation:sri ${w.run}ms steps(1) both}` : '.wk{opacity:0}'
    : `.wk{animation:${loop('wk', 'steps(1)')}}.st{animation:${loop('sto', 'steps(1)')}}`}
@keyframes wk{0%{opacity:1}14%{opacity:0}50%{opacity:1}62%{opacity:0}86%{opacity:1}}@keyframes sto{0%{opacity:0}14%{opacity:1}50%{opacity:0}62%{opacity:1}86%{opacity:0}}
${w.fresh ? `.cin{animation:cin ${COSTUME_MS}ms ease-out both}@keyframes cin{from{opacity:0}}` : ''}
/* walking: the same costume, its props still and only the legs stepping */
.walk .la{animation:st .25s steps(1) infinite}.walk .lb{animation:st .25s steps(1) infinite -.125s}.walk .bd{animation:bob .25s steps(1) infinite -.06s}.walk g{transform-box:fill-box}
/* the smoke behind it: one trail per stretch of the walk, shown only on that stretch */
.smk{fill:#aeaaa1}@media (prefers-color-scheme: dark){.smk{fill:#9a978f}}
.sm0{animation:${loop('sm0', 'steps(1)')}}.sm1{animation:${loop('sm1', 'steps(1)')}}.sm2{animation:${loop('sm2', 'steps(1)')}}
@keyframes sm0{0%{opacity:1}14%{opacity:0}}@keyframes sm1{0%{opacity:0}50%{opacity:1}62%{opacity:0}}@keyframes sm2{0%{opacity:0}86%{opacity:1}}
.pf{transform-box:fill-box;transform-origin:center;animation:.8s ease-out infinite}.pf1{animation-delay:-.2s}.pf2{animation-delay:-.4s}.pf3{animation-delay:-.6s}
.pr .pf{animation-name:pfr}.pl .pf{animation-name:pfl}
@keyframes pfr{from{transform:translate(0,0) scale(.6);opacity:1}to{transform:translate(-14px,-5px) scale(1.8);opacity:0}}
@keyframes pfl{from{transform:translate(0,0) scale(.6);opacity:1}to{transform:translate(14px,-5px) scale(1.8);opacity:0}}
@media (prefers-reduced-motion: reduce){.rn,.mv,.wk,.st,.cin,.walk .la,.walk .lb,.walk .bd{animation:none}.wk,.sm0,.sm1,.sm2,.sr{opacity:0}}</style>`
  const costume = 'm-' + mood
  // Walking it wears what it wears when it stops, so nothing comes off on the way.
  const walking = crab(0, 0, costume, false, false, BAND_CRAB).replace(`class="c-${costume}"`, `class="c-${costume} walk"`)
  // Little pixel puffs at its feet on the side it walks away from; they grow and fade.
  const CW = Math.round((CRAB_W * BAND_CRAB) / CRAB_SCALE)
  const puff = (i: number) => `<g class="pf pf${i}"><rect class="smk" x="1" y="${i % 2}" width="4" height="4"/><rect class="smk" x="0" y="${2 + (i % 2)}" width="3" height="3"/><rect class="smk" x="4" y="${3 + (i % 2)}" width="2" height="2"/></g>`
  const trail = (i: number, from: number, to: number) => {
    const right = to >= from
    return `<g class="sm${i} ${right ? 'pr' : 'pl'}" transform="translate(${right ? -3 : CW - 3}, ${H - 10})">${[0, 1, 2, 3].map(puff).join('')}</g>`
  }
  const [x0 = lo, x2 = lo] = [xs[0], xs[2]]
  // While it runs in from where it stood, its own trail; the loop's trails after that.
  // A short hop raises no dust; a crab kept still leaves no loop trails.
  const smoke = `<g class="sr">${Math.abs(w.from - x1) < 20 ? '' : trail(3, w.from, x1)}</g><g class="si">${w.still ? '' : `${trail(0, x0, x1)}${trail(1, x1, x2)}${trail(2, x2, x0)}`}</g>`
  return `<svg xmlns="http://www.w3.org/2000/svg" data-walk="${mood}" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<style>.t{fill:#1f1f1f}.m{fill:#6f6d67}@media (prefers-color-scheme: dark){.t{fill:#ececec}.m{fill:#9a9a9a}}</style>${CRAB_CSS}${css}
<text x="0" y="${H / 2 + 4.5}" font-family="${FONT}" font-size="13"><tspan class="t" font-weight="600">${xml(head)}</tspan><tspan class="m">${xml(tail)}</tspan></text>
${side ? `<text class="m" x="${W}" y="${H / 2 + 4}" text-anchor="end" font-family="${FONT}" font-size="11.5" font-variant-numeric="tabular-nums">${xml(side)}</text>` : ''}
<g class="rn"><g class="mv">${smoke}<g class="cin"><g class="wk">${walking}</g><g class="st">${crab(0, 0, costume, false, true, BAND_CRAB)}</g></g></g></g></svg>`
}

// Claude waiting on the person (a permission, a question): the row turns
// amber, the crab holds up a sign that pulses, beside the text.
const WAIT = '#E9A23B'
const waitSvg = (W: number, text: string): string => {
  const [head = text, ...rest] = text.split(' · ')
  const tail = rest.length ? ' · ' + fitText(rest.join(' · '), 13, W - CRAB_W - 160) : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" data-wait="1" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<style>.m{fill:#6f6d67}@media (prefers-color-scheme: dark){.m{fill:#9a9a9a}}.wp{animation:wp 1.2s ease-in-out infinite}@keyframes wp{50%{opacity:.25}}@media (prefers-reduced-motion: reduce){.wp{animation:none}}</style>${CRAB_CSS}
${crab(0, 0, 'm-think', false, false, BAND_CRAB)}
<g class="wp"><rect x="${CRAB_W - 4}" y="1" width="9" height="11" rx="2" fill="${WAIT}"/><rect x="${CRAB_W - 0.5}" y="3" width="2" height="4.5" fill="#fff"/><rect x="${CRAB_W - 0.5}" y="8.5" width="2" height="2" fill="#fff"/></g>
<text x="${CRAB_W + 12}" y="${H / 2 + 4.5}" font-family="${FONT}" font-size="13"><tspan font-weight="600" fill="${WAIT}">${xml(head)}</tspan><tspan class="m">${xml(tail)}</tspan></text>
</svg>`
}

// The terminal's bar: the style's cells, each in its group's color.
const barText = (f: Flow, width: number, style: HudStyle): Cell[] => {
  const at = (x: number): string => {
    if (f.isFinished) return DONE
    let before = 0
    for (const [i, g] of f.groups.entries()) {
      before += g.steps.length
      if (f.total && x < before / f.total) return groupColor(g.name, i)
    }
    return f.groups.length ? groupColor(f.groups[f.groups.length - 1]?.name ?? '', f.groups.length - 1) : ACCENT
  }
  return barCells(style, ratio(f) * 100, width, i => at((i + 0.5) / width), 0, false)
}

// A text bar's cells as Texts, neighbours of one look joined.
const cellTexts = (Text: any, cells: Cell[]) =>
  mergeCells(cells).map((c, i) => (
    <Text key={i} color={c.c} dimColor={c.dim} backgroundColor={c.bg}>
      {c.t}
    </Text>
  ))

// ---------------------------------------------------------------------------
// Agents panel: every subagent of the session, plus the tasks the flow planned.

const TIER_COLOR: Record<string, string> = {
  fable: '#7F77DD',
  heavy: '#D85A30',
  careful: '#BA7517',
  medium: '#378ADD',
  light: '#1D9E75',
  other: '#888780',
  plan: '#2F6DB5',
}

// A bar that shows the context rather than progress.
const GREY = '#9a9a96'

// A tier's colour, or a portrait's from the data files.
const colorOf = (tier: string): string => TIER_COLOR[tier] ?? portraits.portraits[tier]?.color ?? '#888780'

// What each crab-flow tier runs on, for planned tasks that have no run yet.
const TIER_MODEL: Record<string, string> = {
  fable: 'Fable · high',
  heavy: 'Opus · xhigh',
  careful: 'Opus · high',
  medium: 'Opus · medium',
  light: 'Sonnet · low',
}

// USD per million tokens: input, output, cache read, cache write (5-minute TTL).
// The engine reports tokens, not money, so the panel's cost is an estimate.
const PRICES: [RegExp, [number, number, number, number]][] = [
  [/fable|mythos/, [10, 50, 0.25, 12.5]],
  [/opus-5-5/, [4, 20, 0.2, 5]],
  [/opus/, [5, 25, 0.5, 6.25]],
  [/sonnet/, [2, 10, 0.2, 2.5]],
  [/haiku/, [1, 5, 0.1, 1.25]],
]

type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

const priceOf = (model: string): [number, number, number, number] =>
  PRICES.find(([re]) => re.test(model.toLowerCase()))?.[1] ?? [4, 20, 0.2, 5]

const costOf = (model: string, u: Usage): number => {
  const [i, o, r, w] = priceOf(model)
  return (
    ((u.input_tokens || 0) * i +
      (u.output_tokens || 0) * o +
      (u.cache_read_input_tokens || 0) * r +
      (u.cache_creation_input_tokens || 0) * w) /
    1e6
  )
}

const windowOf = (model: string): number => (/haiku/i.test(model) ? 200_000 : 1_000_000)

// `crab-careful`, or `crab-flow:crab-careful` when the agents ship in a plugin.
const tierOf = (type: string): string => {
  const bare = type.replace(/^[^:]*:/, '')
  const t = bare.replace(/^crab-/, '').toLowerCase()
  return t in TIER_COLOR && bare.startsWith('crab-') ? t : 'other'
}

const modelName = (id: string): string => {
  const m = /(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/i.exec(id)
  const [, family = '', major = '', minor] = m ?? []
  if (!family) return id.replace(/^claude-/, '').replace(/\[.*\]$/, '') || '—'
  return `${family.charAt(0).toUpperCase()}${family.slice(1).toLowerCase()} ${major}${minor ? '.' + minor : ''}`
}

const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

const fmtTokens = (n: number): string =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${Math.round(n)}`

const fmtCost = (usd: number): string => `$${usd < 10 ? usd.toFixed(2) : usd.toFixed(1)}`

// A turn's time, short: 45s, 1m12s, 1h05m.
const fmtSpan = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
}

const elapsed = (a: AgentRun, at: number): number => (a.endedAt ?? Math.max(at, a.startedAt)) - a.startedAt

type Planned = PlannedTask & { n: number }

const plannedOf = (f: Flow | null, list: AgentRun[]): Planned[] => {
  if (!f || f.isFinished) return []
  const started = new Set(list.map(a => norm(a.description)))
  return (f.tasks ?? []).map((t, i) => ({ ...t, n: i + 1 })).filter(t => !started.has(norm(t.title)))
}

const totals = (list: AgentRun[], at: number) => {
  const cost = list.reduce((s, a) => s + a.costUsd, 0)
  const tokens = list.reduce((s, a) => s + a.tokens, 0)
  const start = Math.min(...list.map(a => a.startedAt))
  const end = Math.max(...list.map(a => a.endedAt ?? Math.max(at, a.startedAt)))
  return { cost, tokens, time: list.length ? end - start : 0 }
}

// --- desktop drawings: each row is one SVG, as the band above the prompt is.

const PANE_CSS = `<style>
.t{fill:#1f1f1f}.s{fill:#6b6b68}.m{fill:#6f6d67}.k{fill:#ecebe8}.ln{stroke:#e4e4e1}.tile{fill:#f4f3f0}
@media (prefers-color-scheme: dark){.t{fill:#ececec}.s{fill:#a8a8a4}.m{fill:#7d7d79}.k{fill:#2c2c2b}.ln{stroke:#333331}.tile{fill:#262625}}
.live{animation:p 1.6s ease-in-out infinite}@keyframes p{50%{opacity:.3}}
@media (prefers-reduced-motion: reduce){.live{animation:none}}
</style>`

// Pixel Clawd from DockCrab (Clawdy): a 24×18 crab on a 30×28 grid, one costume per tier.
// The body keeps the brand clay; the tier's color lives in the costume's accent.
const CLAY = '#D97757'
const INK = '#1F1E1D'

// `cls` puts a pixel in a named group: `bd` (the default) is the body and its
// costume, `la`/`lb` the leg pairs, anything else a prop with its own motion.
type Fill = (x: number, y: number, w: number, h: number, c: string, cls?: string) => void

const stamp = (f: Fill, x: number, y: number, rows: string[], map: Record<string, string>, cls?: string): void =>
  rows.forEach((row, dy) => [...row].forEach((ch, dx) => map[ch] && f(x + dx, y + dy, 1, 1, map[ch] ?? '', cls)))

// `armCls` lets a raised claw travel with the prop it holds.
const crabBody = (f: Fill, armFront = 0, armCls?: string): void => {
  f(7, 10, 16, 12, CLAY)
  f(3, 14, 4, 4, CLAY)
  f(23, 14 + armFront, 4, 4, CLAY, armCls)
  f(9, 12, 2, 2, INK)
  f(19, 12, 2, 2, INK)
  f(7, 22, 2, 4, CLAY, 'la')
  f(17, 22, 2, 4, CLAY, 'la')
  f(11, 22, 2, 4, CLAY, 'lb')
  f(21, 22, 2, 4, CLAY, 'lb')
}

// The body and legs alone, for a costume that places its own claws.
const crabTrunk = (f: Fill): void => {
  f(7, 10, 16, 12, CLAY)
  f(9, 12, 2, 2, INK)
  f(19, 12, 2, 2, INK)
  f(7, 22, 2, 4, CLAY, 'la')
  f(17, 22, 2, 4, CLAY, 'la')
  f(11, 22, 2, 4, CLAY, 'lb')
  f(21, 22, 2, 4, CLAY, 'lb')
}

// A big magnifier held in front of the right eye, which shows through it zoomed in (a 4×4 eye
// on paler, magnified skin); `ey`/`el` let both eyes glance and blink. Draw it over a trunk.
const magnifier = (f: Fill): void => {
  f(9, 12, 2, 2, CLAY); f(19, 12, 2, 2, CLAY)
  f(9, 12, 2, 2, INK, 'el')
  stamp(f, 14, 7, ['..kkkkkk..', '.k......k.', 'k........k', 'k........k', 'k........k', 'k........k', 'k........k', 'k........k', '.k......k.', '..kkkkkk..'], { k: '#3A3A3C' })
  stamp(f, 15, 8, ['.pppppp.', 'pppppppp', 'pppppppp', 'pppppppp', 'pppppppp', 'pppppppp', 'pppppppp', '.pppppp.'], { p: '#F2C2AE' })
  f(16, 9, 2, 1, '#fff'); f(16, 10, 1, 1, '#fff')
  f(17, 10, 4, 4, INK, 'ey'); f(19, 11, 1, 1, '#fff', 'ey')
  f(23, 15, 1, 1, '#7A4A26'); f(23, 16, 2, 1, '#7A4A26')
  f(23, 17, 4, 4, CLAY)
}

// Pure CSS, transforms and opacities only: in a frame of its own (layers.ts) a crab
// moves without the page's help. Every crab walks; each costume adds its prop's own
// motion on top.
const CRAB_CSS = `<style>
.run .la{animation:st .5s steps(1) infinite}.run .lb{animation:st .5s steps(1) infinite -.25s}
.run .bd{animation:bob .5s steps(1) infinite -.125s}
.run g{transform-box:fill-box}
@keyframes st{50%{transform:translateY(-1px)}}@keyframes bob{50%{transform:translateY(1px)}}
.c-fable.run{animation:float 1s ease-in-out infinite}
.c-fable.run .la,.c-fable.run .lb,.c-fable.run .bd{animation:none}
.c-fable.run .ant{animation:blink 1s steps(1) infinite}
.c-fable.run .star{animation:blink .5s steps(1) infinite -.25s}
@keyframes float{50%{transform:translateY(-2px)}}@keyframes blink{50%{opacity:.15}}
.c-heavy.run .it{animation:scan 1s steps(1) infinite}
.c-heavy.run .gl{animation:blink 1s steps(1) infinite -.5s}
@keyframes scan{25%{transform:translate(-1px,1px)}50%{transform:translate(-2px,2px)}75%{transform:translate(-1px,1px)}}
.c-careful.run .it{transform-origin:100% 100%;animation:twist .5s ease-in-out infinite}
@keyframes twist{50%{transform:rotate(-35deg)}}
.c-medium.run .pan{transform-origin:0 50%;animation:tilt 1s ease-in-out infinite}
.c-medium.run .egg{animation:flip 1s ease-in-out infinite}
@keyframes tilt{20%,40%{transform:rotate(-12deg)}}@keyframes flip{30%{transform:translateY(-5px) scaleY(-1)}60%{transform:translateY(0)}}
.c-light.run .la{animation-duration:.25s}.c-light.run .lb{animation-duration:.25s;animation-delay:-.125s}
.c-light.run .flag{transform-origin:0 50%;animation:wave .25s steps(1) infinite}
@keyframes wave{50%{transform:skewY(-12deg) scaleX(.85)}}
.c-explore.run .it{transform-origin:50% 100%;animation:fence .5s ease-in-out infinite}
@keyframes fence{50%{transform:rotate(25deg)}}
@keyframes c1{0%,24%{opacity:0}25%,100%{opacity:1}}@keyframes c2{0%,49%{opacity:0}50%,100%{opacity:1}}@keyframes c3{0%,74%{opacity:0}75%,100%{opacity:1}}
.c-m-sleep.run .la,.c-m-sleep.run .lb,.c-m-sleep.run .bd,.c-m-think.run .la,.c-m-think.run .lb,.c-m-analyze.run .la,.c-m-analyze.run .lb,.c-m-delegate.run .la,.c-m-delegate.run .lb{animation:none}
.c-m-sleep.run .bd{animation:breathe 2s ease-in-out infinite}@keyframes breathe{50%{transform:translateY(1px)}}
.c-m-sleep.run .z1{animation:zz 2s ease-in infinite}.c-m-sleep.run .z2{animation:zz 2s ease-in infinite -1s}
@keyframes zz{0%{transform:translate(0,3px);opacity:0}30%{opacity:1}100%{transform:translate(2px,-3px);opacity:0}}
.c-m-think.run .d1{animation:c1 1s steps(1) infinite}.c-m-think.run .d2{animation:c2 1s steps(1) infinite}.c-m-think.run .d3{animation:c3 1s steps(1) infinite}
.c-m-analyze.run .ey,.c-m-analyze.run .el{transform-origin:center;animation:peek 2s steps(1) infinite}
@keyframes peek{0%{transform:none}25%{transform:translateX(-1px)}50%{transform:translateX(1px)}75%{transform:none}85%{transform:scaleY(.25)}90%{transform:none}}
.c-m-work.run .hm{transform-origin:0 100%;animation:hammer .4s ease-in infinite}@keyframes hammer{50%{transform:rotate(-40deg)}}
.c-m-work.run .sp{animation:blink .4s steps(1) infinite}
.c-m-delegate.run .w1{animation:blink .5s steps(1) infinite}.c-m-delegate.run .w2{animation:blink .5s steps(1) infinite -.25s}
@media (prefers-reduced-motion: reduce){.run,.run g{animation:none!important}}
</style>`

// Portraits from data: each folder under ~/.claude/mods/ may hold a
// crabhud-portraits.json (see hooks/portraits.ts), read once per session.
const PORTRAITS_FILE = 'crabhud-portraits.json'
let portraits: PortraitSet = NO_PORTRAITS
const portraitCss = (): string => {
  const css = Object.values(portraits.portraits).map(p => p.css).filter(Boolean).join('\n')
  return css ? `<style>${css}</style>` : ''
}

async function loadPortraits($: EngineInterface): Promise<void> {
  const [configDir, home, profile] = await Promise.all([$.env.get('CLAUDE_CONFIG_DIR'), $.env.get('HOME'), $.env.get('USERPROFILE')])
  const base = (home || profile) && `${home || profile}/.claude`
  const roots = [...new Set([configDir, base].filter((d): d is string => Boolean(d)).map(d => `${d.replace(/[\\/]+$/, '')}/mods`))]
  let set = NO_PORTRAITS
  const problems: string[] = []
  for (const root of roots) {
    const entries = await $.fs.list(root).catch(() => [])
    for (const name of entries.filter(en => en.kind !== 'file').map(en => en.name).sort()) {
      const path = `${root}/${name}/${PORTRAITS_FILE}`
      const text = await $.fs.read(path).catch(() => null)
      if (text === null) continue
      const read = readPortraits(text, costume => costume in COSTUMES || costume in set.portraits)
      set = mergePortraits(set, read.set)
      problems.push(...read.problems.map(p => `${name}/${PORTRAITS_FILE}: ${p}`))
    }
  }
  portraits = set
  if (problems.length) $.ui.toast(`crabhud: ${problems.slice(0, 3).join('; ')}${problems.length > 3 ? ` (+${problems.length - 3})` : ''}`)
}

// The workers' clothes, on the body between the eyes (y 15) and the legs (y 21),
// sixteen columns wide: a row per line, a letter per pixel, `t` the tier's colour.
const OUTFIT: Record<string, (f: Fill, t: string) => void> = {
  // Astronaut: white suit, a chest panel with lights, the mission patch in the tier's colour.
  fable: (f, t) => stamp(f, 7, 16, ['ssssssssssssssss', 'sssgggggssssttss', 'sssgrybgssssttss', 'sssgggggssssssss', 'gggggggggggggggg', 'ssssssssssssssss'], { s: '#ECEEF2', g: '#B9BDC6', r: '#E5484D', y: '#F5C542', b: '#4CA3F0', t }),
  // Detective: khaki trench coat with lapels, white shirt, a tie in the tier's colour, a belt.
  heavy: (f, t) => stamp(f, 7, 15, ['cccdwwwttwwwdccc', 'ccccdwwttwwdcccc', 'cccccdwttwdccccc', 'ccccccdttdcccccc', 'bbbbbbbkkbbbbbbb', 'cccccccdcccccccc', 'cccccccdcccccccc'], { c: '#C9A66B', d: '#9C7A44', w: '#F8F6F1', t, b: '#7A5A2E', k: '#E8C25A' }),
  // Engineer: lime hi-vis vest with silver stripes and a tool belt.
  careful: (f, t) => stamp(f, 7, 16, ['vvvvv......vvvvv', 'vvvvvv....vvvvvv', 'ssssss....ssssss', 'vvvvvv....vvvvvv', 'bbbbbbbbbbbbbbbb', '..pp........tt..'], { v: '#C6DA3A', s: '#E6E8EE', b: '#6B4A2A', p: '#8B6238', t }),
  // Chef: double-breasted white jacket, a neckerchief in the tier's colour.
  medium: (f, t) => stamp(f, 7, 15, ['......tttt......', 'wwwwwwwttwwwwwww', 'wwwwkwwwwgwkwwww', 'wwwwwwwwwgwwwwww', 'wwwwkwwwwgwkwwww', 'wwwwwwwwwgwwwwww', 'wwwwkwwwwgwkwwww'], { w: '#F4F3EE', g: '#D2D1C8', k: '#3A3A3C', t }),
  // Racer: a suit in the tier's colour with the helmet's white stripes, a number and a sponsor patch.
  light: (f, t) => stamp(f, 7, 16, ['rrwwwrrwwrrrrrrr', 'rwwkwwrwwrrryyrr', 'rwwkwwrwwrrryyrr', 'rrwwwrrwwrrrrrrr', 'dddddddddddddddd', 'rrrrrrrwwrrrrrrr'], { r: t, w: '#F8F6F1', k: INK, y: '#F5C542', d: '#137A5A' }),
  // Pirate: striped shirt under a dark open vest, a gold buckle, navy trousers.
  explore: f => stamp(f, 7, 15, ['vvvv........vvvv', 'vvvvwwwwwwwwvvvv', 'vvvvrrrrrrrrvvvv', 'vvvvwwwwwwwwvvvv', 'bbbbbbbggbbbbbbb', 'pppppppppppppppp', 'pppppppppppppppp'], { v: '#3A2A1E', w: '#F8F6F1', r: '#C0392B', b: '#5A3519', g: '#F5C542', p: '#2F3E5C' }),
  // Handyman (general-purpose and any other agent): denim overalls with straps, buttons and a pocket.
  other: f => stamp(f, 7, 15, ['.j............j.', '.j...jjjjjj...j.', '..jjjjyjjyjjjj..', '..jjjjjppjjjjj..', 'jjjjjjjppjjjjjjj', 'jjjjjjjdjjjjjjjj', 'jjjjjjjdjjjjjjjj'], { j: '#3F6FA8', d: '#2E5585', y: '#F5C542', p: '#5584C0' }),
  // Architect (Plan): light-blue shirt, navy tie, dark trousers.
  plan: f => stamp(f, 7, 15, ['bbbbbbbkkbbbbbbb', 'bbbbbbbkkbbbbbbb', 'bpppbbbkkbbbbbbb', 'bpppbbbkkbbbbbbb', 'bbbbbbbkkbbbbbbb', 'nnnnnnnnnnnnnnnn', 'nnnnnnnnnnnnnnnn'], { b: '#CFE3F7', k: '#22315A', p: '#9CB9DA', n: '#3A3A3C' }),
}

const COSTUMES: Record<string, (f: Fill, t: string) => void> = {
  // Fable: astronaut in a glass dome; floats instead of walking, the antenna and the star blink.
  fable: (f, t) => {
    crabBody(f); OUTFIT.fable?.(f, t)
    f(6, 7, 18, 1, '#E6E8EE'); f(5, 8, 1, 14, '#E6E8EE'); f(24, 8, 1, 14, '#E6E8EE'); f(6, 22, 18, 1, '#C9CCD2')
    f(6, 8, 18, 14, 'rgba(169,214,245,.32)'); f(8, 9, 2, 1, '#fff'); f(8, 10, 1, 2, '#fff')
    f(14, 4, 2, 3, '#C9CCD2'); f(14, 2, 2, 2, t, 'ant')
    f(27, 3, 1, 3, '#F5C542', 'star'); f(26, 4, 3, 1, '#F5C542', 'star')
  },
  // Heavy: detective with a deerstalker; the magnifier sweeps and glints.
  heavy: (f, t) => {
    crabBody(f, -4, 'it'); OUTFIT.heavy?.(f, t)
    stamp(f, 6, 3, ['......bbbbbb......', '....bbcbbcbbbb....', '...bbbbbbbbbbbb...', '..bcbbcbbcbbcbbb..', '.bbbbbbbbbbbbbbbb.', 'dddddddddddddddddd'], { b: '#7A4A26', c: '#A0703F', d: '#5A3519' })
    f(6, 9, 18, 1, t)
    stamp(f, 23, 1, ['.kkk.', 'k...k', 'k...k', 'k...k', '.kkk.'], { k: '#3A3A3C' }, 'it')
    f(24, 2, 3, 3, 'rgba(169,214,245,.7)', 'it'); f(25, 6, 1, 4, '#7A4A26', 'it'); f(24, 2, 1, 1, '#fff', 'gl')
  },
  // Careful: engineer in a hard hat; the wrench turns a bolt.
  careful: (f, t) => {
    crabBody(f); OUTFIT.careful?.(f, t)
    stamp(f, 6, 4, ['.....yyyyyyyy.....', '...yyyyyhhyyyyy...', '..yyyyyyhhyyyyyy..', '..yyyyyyhhyyyyyy..', '.yyyyyyyhhyyyyyyy.', 'dddddddddddddddddd'], { y: '#F5C542', h: '#FBE08A', d: '#C99A1E' })
    f(13, 5, 4, 2, t)
    stamp(f, 0, 10, ['.s.s', 'sss.', '.s..', '.s..'], { s: '#8E929A' }, 'it')
  },
  // Medium: chef, the toque traced from DockCrab's Sprites.chefHat; tosses the omelette.
  medium: (f, t) => {
    crabBody(f, -4, 'pan'); OUTFIT.medium?.(f, t)
    stamp(f, 6, 0, ['........lll.......', '.......lllll......', '.wwwwgwwwwwwgwwwww', 'wwwwwwwwwwwwwwwwww', 'wwwwwwwwwwwwwwwwww', 'wwwwwgwwwwwggwwwww', '.wwwwgwwwwwggwwwww', '.dddbbbbbbbbbbbbb.', '.dddbbbbbbbbbbbbb.', '.dddbbbbbbbbbbbbb.'], { w: '#F4F3EE', l: '#F7F6F2', g: '#D2D1C8', b: t, d: '#B45F43' })
    f(22, 8, 7, 2, '#4A4A48', 'pan'); f(26, 10, 1, 1, '#4A4A48', 'pan'); f(24, 7, 3, 1, '#F5B731', 'egg')
  },
  // Light: racer in a helmet; runs at double pace, the checkered flag flutters.
  light: (f, t) => {
    crabBody(f, -4); OUTFIT.light?.(f, t)
    stamp(f, 6, 5, ['....rrrrrrrrrr....', '..rrrrrrwwrrrrrr..', '.rrrrrrrwwrrrrrrr.', '.rrrrrrrwwrrrrrrr.', '.rrrrrrrwwrrrrrrr.', '.kkkkkkkkkkkkkkkkr'], { r: t, w: '#F8F6F1', k: INK })
    f(25, 1, 1, 9, '#8E929A')
    stamp(f, 26, 1, ['wkwk', 'kwkw', 'wkwk'], { w: '#F8F6F1', k: INK }, 'flag')
  },
  // Explore: pirate scouting the code; the cutlass fences.
  explore: (f, t) => {
    crabBody(f); OUTFIT.explore?.(f, t)
    stamp(f, 5, 3, ['.kk..............kk.', '.kkk....kkkk....kkk.', '..kkkkkkkwwkkkkkkk..', '..kkkkkkkkkkkkkkkk..', '.gggggggggggggggggg.'], { k: '#55514C', w: '#F8F6F1', g: '#F5C542' })
    f(7, 11, 11, 1, INK); f(18, 11, 4, 3, INK)
    f(27, 6, 1, 9, '#C9CCD2', 'it'); f(26, 15, 3, 1, '#7A4A26', 'it')
  },
  // The corner crab's moods. Sleeping: eyes shut, claws down, Zs drifting up.
  'm-sleep': f => {
    f(7, 10, 16, 12, CLAY); f(3, 17, 4, 4, CLAY); f(23, 17, 4, 4, CLAY)
    f(9, 13, 2, 1, INK); f(19, 13, 2, 1, INK)
    f(7, 22, 2, 4, CLAY, 'la'); f(17, 22, 2, 4, CLAY, 'la'); f(11, 22, 2, 4, CLAY, 'lb'); f(21, 22, 2, 4, CLAY, 'lb')
    stamp(f, 22, 3, ['zzzz', '..z.', '.z..', 'zzzz'], { z: '#9a9a96' }, 'z1')
    stamp(f, 26, 0, ['zzz', '.z.', 'zzz'], { z: '#9a9a96' }, 'z2')
  },
  // Thinking: eyes up, a claw at the chin, and a white thought bubble with a grey rim (it reads
  // on light and dark) whose three dots fill in one by one.
  'm-think': f => {
    f(7, 10, 16, 12, CLAY); f(3, 14, 4, 4, CLAY); f(23, 16, 4, 4, CLAY); f(21, 18, 3, 2, CLAY)
    f(9, 11, 2, 2, INK); f(19, 11, 2, 2, INK)
    f(7, 22, 2, 4, CLAY, 'la'); f(17, 22, 2, 4, CLAY, 'la'); f(11, 22, 2, 4, CLAY, 'lb'); f(21, 22, 2, 4, CLAY, 'lb')
    const bubble = { k: '#8A8984', w: '#FFFFFF' }
    stamp(f, 13, 7, ['kk', 'kk'], bubble)
    stamp(f, 15, 4, ['.k.', 'kwk', '.k.'], bubble)
    stamp(f, 17, 0, ['.kkkkkkkkkkk.', 'kwwwwwwwwwwwk', 'kwwwwwwwwwwwk', 'kwwwwwwwwwwwk', 'kwwwwwwwwwwwk', '.kkkkkkkkkkk.'], bubble)
    f(19, 2, 2, 2, '#3A3A3C', 'd1'); f(22, 2, 2, 2, '#3A3A3C', 'd2'); f(25, 2, 2, 2, '#3A3A3C', 'd3')
  },
  // Analyzing: the big magnifier at the eye; the eyes glance left and right, then blink.
  'm-analyze': f => {
    crabTrunk(f)
    f(3, 14, 4, 4, CLAY)
    magnifier(f)
  },
  // Working: a hard hat; the hammer comes down, sparks fly.
  'm-work': f => {
    crabBody(f, -4)
    stamp(f, 6, 5, ['.....yyyyyyyy.....', '...yyyyyyyyyyyy...', '..yyyyyyyyyyyyyy..', 'dddddddddddddddddd'], { y: '#F5C542', d: '#C99A1E' })
    f(26, 5, 1, 6, '#7A4A26', 'hm'); f(24, 3, 5, 3, '#8E929A', 'hm')
    f(28, 12, 1, 1, '#F5C542', 'sp'); f(26, 14, 1, 1, '#F5C542', 'sp'); f(29, 15, 1, 1, '#F5C542', 'sp')
  },
  // Coordinating: a megaphone, calling the subagents to work.
  'm-delegate': f => {
    crabBody(f, -4)
    f(23, 8, 3, 3, '#D97757'); f(25, 7, 2, 5, '#E6E8EE'); f(27, 5, 2, 9, '#E6E8EE')
    f(29, 6, 1, 1, '#8f8cf4', 'w1'); f(29, 9, 1, 1, '#8f8cf4', 'w2'); f(29, 12, 1, 1, '#8f8cf4', 'w1')
  },
  // Any other agent: the handyman in overalls.
  other: (f, t) => {
    crabBody(f); OUTFIT.other?.(f, t)
  },
  // Plan: the architect, round glasses and a rolled blueprint in the claw.
  plan: (f, t) => {
    crabBody(f, -4, 'it'); OUTFIT.plan?.(f, t)
    stamp(f, 8, 11, ['kkkk.....kkkk', 'k..kkkkkkk..k', 'kkkk.....kkkk'], { k: '#3A3A3C' })
    f(22, 6, 7, 3, '#2F6DB5', 'it'); f(23, 7, 5, 1, '#CFE3F7', 'it'); f(28, 6, 1, 3, '#245394', 'it')
  },
}

const costumeOf = (type: string): string =>
  type === 'Explore' ? 'explore' : type === 'Plan' ? 'plan' : (portraitFor(portraits, type) ?? tierOf(type))

const CRAB_SCALE = 1.1

// Body and props nest inside `bd` so a prop rides the bob and adds its own motion;
// legs stay outside it and step on their own.
const crab = (x: number, y: number, costume: string, dim = false, isWalking = false, scale = CRAB_SCALE): string => {
  // Neighbours of one colour on a row are one rect: a costume is mostly runs, and the app reads every drawing whole.
  const groups = new Map<string, { x: number; y: number; w: number; h: number; c: string }[]>([['bd', []]])
  const f: Fill = (cx, cy, w, h, c, cls = 'bd') => {
    const of = groups.get(cls) ?? []
    groups.set(cls, of)
    const last = of[of.length - 1]
    if (last && last.c === c && last.y === cy && last.h === h && last.x + last.w === cx) last.w += w
    else of.push({ x: cx, y: cy, w, h, c })
  }
  const rects = (cls: string) => (groups.get(cls) ?? []).map(r => `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" fill="${r.c}"/>`).join('')
  const own = portraits.portraits[costume]
  const draw =
    COSTUMES[costume] ??
    (own ? (g: Fill, t: string) => own.pixels.forEach(([px, py, w, h, c, cls]) => g(px, py, w, h, c === 'role' ? t : c, cls)) : (g: Fill) => crabBody(g))
  draw(f, colorOf(costume))
  const group = (cls: string) => `<g class="${cls}">${rects(cls)}</g>`
  const isFront = (k: string) => k.split(' ').includes('fr')
  const props = [...groups.keys()].filter(k => k !== 'bd' && k !== 'la' && k !== 'lb' && !isFront(k))
  const front = [...groups.keys()].filter(isFront)
  const body = `<g class="bd">${rects('bd')}${props.map(group).join('')}</g>`
  // The legs go first, so a coat or an apron hangs over them.
  return `<g transform="translate(${x},${y}) scale(${scale})" opacity="${dim ? 0.45 : 1}" shape-rendering="crispEdges"><g class="c-${costume}${isWalking ? ' run' : ''}">${group('la')}${group('lb')}${body}${front.map(group).join('')}</g></g>`
}

const statusMark = (x: number, y: number, status: string, color: string): string => {
  if (status === 'running') return `<circle class="live" cx="${x}" cy="${y}" r="3.5" fill="${color}"/>`
  if (status === 'done') return `<path d="M${x - 5} ${y}l3.5 3.5 6.5-7" fill="none" stroke="#3B9C5F" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`
  if (status === 'failed') return `<path d="M${x - 4} ${y - 4}l8 8M${x + 4} ${y - 4}l-8 8" stroke="#D0453F" stroke-width="1.8" stroke-linecap="round"/>`
  return `<circle cx="${x}" cy="${y}" r="5" fill="none" stroke="#9a9a96" stroke-width="1.4"/><path d="M${x} ${y - 2.5}v2.8l1.8 1.2" fill="none" stroke="#9a9a96" stroke-width="1.4" stroke-linecap="round"/>`
}

const svg = (W: number, H: number, body: string, attrs = ''): string =>
  `<svg xmlns="http://www.w3.org/2000/svg"${attrs} width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${PANE_CSS}<style>${BAR_CSS}</style>${CRAB_CSS}${portraitCss()}${body}</svg>`

// The pane's own title already says "Agents": the header names the flow, if any,
// on the row the Collapse button shares.
const HEADER_H = 22
const headerSvg = (W: number, title: string): string =>
  svg(W, HEADER_H, `<text class="t" x="0" y="15" font-family="${FONT}" font-size="14" font-weight="600">${xml(fitText(title, 14, W))}</text>`)

// The panel's line of the moment: this answer (actions, time) at the left, the
// crew (how many agents, their cost, how long they ran) at the right. Today's and
// this month's spend live in the open HUD.
type UsageLine = { turn: string; crew: string }
function usageLine(turn: TurnStats | null, list: AgentRun[], t: ReturnType<typeof totals>, now: number): UsageLine {
  const s = tr()
  return {
    turn: turn ? `${s.thisTurn}: ${s.actionsN(turn.actions)} · ${fmtSpan((turn.endedAt ?? now) - turn.startedAt)}` : '',
    crew: list.length ? `${s.agentsN(list.length)} · ≈${fmtCost(t.cost)} · ${fmtSpan(t.time)}` : '',
  }
}

// One line when both halves fit, else the crew goes under the turn.
const usageStacked = (W: number, u: UsageLine): boolean =>
  !!(u.turn && u.crew) && textWidth(u.turn, 12) + textWidth(u.crew, 12) + 16 > W
const usageHeight = (W: number, u: UsageLine): number => (usageStacked(W, u) ? 40 : 22)

const usageSvg = (W: number, u: UsageLine): string => {
  const stacked = usageStacked(W, u)
  const t = (x: number, y: number, v: string, end: boolean) =>
    `<text class="s" x="${x}" y="${y}"${end ? ' text-anchor="end"' : ''} font-family="${FONT}" font-size="12" font-variant-numeric="tabular-nums">${xml(fitText(v, 12, W))}</text>`
  return svg(
    W,
    usageHeight(W, u),
    stacked ? `${t(0, 15, u.turn, false)}${t(0, 33, u.crew, false)}` : `${u.turn ? t(0, 15, u.turn, false) : ''}${u.crew ? t(W, 15, u.crew, true) : ''}`,
  )
}

// The flow's steps, group by group: done, in progress, still to come. Two columns when wide.
const STEP_ROW = 18
const stepColumns = (W: number): number => (W >= 380 ? 2 : 1)
const stepsHeight = (f: Flow, W: number): number =>
  f.groups.reduce((h, g) => h + 22 + Math.ceil(g.steps.length / stepColumns(W)) * STEP_ROW, 4)

const stepsSvg = (W: number, f: Flow): string => {
  const n = stepColumns(W)
  const colW = W / n
  // Each step carries its number in the whole flow (1 to the bar's total), in a
  // column as wide as the longest number.
  const numW = Math.ceil(String(stepsOf(f).length).length * 6.6) + 5
  const out: string[] = []
  let y = 0
  let index = 0
  f.groups.forEach((g, gi) => {
    const color = groupColor(g.name, gi)
    const gDone = Math.max(0, Math.min(g.steps.length, f.done - index))
    // The group's count sits right after its name: "Audit 1/2".
    out.push(`<text x="0" y="${y + 15}" font-family="${FONT}" font-size="12"><tspan font-weight="600" fill="${color}">${xml(fitText(g.name, 12, W - 60))}</tspan><tspan class="m" font-size="11" font-variant-numeric="tabular-nums"> ${f.isFinished ? g.steps.length : gDone}/${g.steps.length}</tspan></text>`)
    y += 22
    // Down the first column, then the second: the list reads in order.
    const rows = Math.ceil(g.steps.length / n)
    g.steps.forEach((name, i) => {
      const at = index + i
      const state = f.isFinished || at < f.done ? 'done' : at === f.done ? 'now' : 'next'
      const x = Math.floor(i / rows) * colW
      const ry = y + (i % rows) * STEP_ROW
      const mark =
        state === 'done'
          ? `<path d="M${x + 1} ${ry + 9}l3 3 6-6.5" fill="none" stroke="#3B9C5F" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`
          : state === 'now'
            ? `<circle class="live" cx="${x + 5}" cy="${ry + 9}" r="3.5" fill="${color}"/>`
            : `<circle cx="${x + 5}" cy="${ry + 9}" r="3.5" fill="none" stroke="#9a9a96" stroke-width="1.2"/>`
      out.push(`${mark}<text class="m" x="${x + 14 + numW}" y="${ry + 13}" text-anchor="end" font-family="${FONT}" font-size="11" font-variant-numeric="tabular-nums">${at + 1}.</text>
<text class="${state === 'next' ? 'm' : 't'}" x="${x + 18 + numW}" y="${ry + 13}" font-family="${FONT}" font-size="12" font-weight="${state === 'now' ? 600 : 400}">${xml(fitText(name, 12, colW - 24 - numW))}</text>`)
    })
    y += Math.ceil(g.steps.length / n) * STEP_ROW
    index += g.steps.length
  })
  return svg(W, stepsHeight(f, W), out.join('\n'))
}

// The task's own progress when the worker reports steps; a finished run is full.
const progressOf = (a: AgentRun): number | null => {
  if (a.status === 'done') return 1
  if (a.stepTotal) return Math.min(1, (a.stepDone ?? 0) / a.stepTotal)
  return null
}

const ctxOf = (a: AgentRun): number => (a.contextMax ? Math.min(100, Math.round((a.contextTokens / a.contextMax) * 100)) : 0)

const agentSvg = (W: number, a: AgentRun, at: number, style: HudStyle): string => {
  const s = tr()
  const tier = tierOf(a.type)
  const color = colorOf(costumeOf(a.type))
  const ctx = ctxOf(a)
  const textW = W - 42 - 22
  const meta = [a.effort ? `${modelName(a.model)} · ${a.effort}` : modelName(a.model)]
  if (a.round > 1) meta.push(`${s.round} ${a.round}`)
  if (a.status === 'failed') meta.push(s.failed)
  const barW = textW
  const progress = progressOf(a)
  const stats = `ctx ${ctx}% · ${fmtTokens(a.contextTokens)}  ≈${fmtCost(a.costUsd)}  ${fmtSpan(elapsed(a, at))}`
  const steps = a.stepTotal ? `${a.stepDone ?? 0}/${a.stepTotal}${a.stepNote ? ' · ' + a.stepNote : ''}` : ''
  const stepsW = Math.max(0, barW - textWidth(stats, 11) - 12)
  // Without reported steps the bar falls back to the context, drawn grey.
  const fill = progress === null ? GREY : color
  return svg(
    W,
    66,
    `${crab(0, 14, costumeOf(a.type), false, a.status === 'running')}
<text class="t" x="42" y="18" font-family="${FONT}" font-size="13" font-weight="600">${xml(fitText(a.description || a.type, 13, textW))}</text>
<text x="42" y="34" font-family="${FONT}" font-size="11"><tspan fill="${color}">${xml(tier === 'other' ? a.type : tier)}</tspan><tspan class="s">  ${xml(meta.join('  ·  '))}</tspan></text>
${steps && stepsW > 30 ? `<text class="t" x="42" y="49" font-family="${FONT}" font-size="11" font-variant-numeric="tabular-nums">${xml(fitText(steps, 11, stepsW))}</text>` : ''}
<text class="s" x="${42 + barW}" y="49" text-anchor="end" font-family="${FONT}" font-size="11" font-variant-numeric="tabular-nums">${stats}</text>
${barSvg({ style, x: 42, y: 54, w: barW, h: 8, p: (progress ?? ctx / 100) * 100, colorAt: () => fill, head: fill, live: a.status === 'running' && progress !== null, uid: `a${a.id.replace(/W/g, '')}`, steps: a.stepTotal })}
${statusMark(W - 8, 16, a.status, color)}
<line class="ln" x1="0" y1="65.5" x2="${W}" y2="65.5"/>`,
    ` data-style="${style}"`,
  )
}

// A card that finished well over a minute ago shrinks to one line: a small crab, the name,
// the cost and the time, and the check. Failed ones keep the full card, so they stay seen.
const SHRINK_MS = 60_000
const isShrunk = (a: AgentRun, at: number): boolean => a.status === 'done' && a.endedAt !== undefined && at - a.endedAt > SHRINK_MS
const SHRUNK_H = 26

const shrunkSvg = (W: number, a: AgentRun, at: number): string => {
  const stats = `≈${fmtCost(a.costUsd)}  ${fmtSpan(elapsed(a, at))}`
  const right = W - 22
  const textW = Math.max(20, right - 30 - textWidth(stats, 11) - 10)
  return svg(
    W,
    SHRUNK_H,
    `${crab(6, 5, costumeOf(a.type), true, false, 0.5)}
<text class="t" x="30" y="17" font-family="${FONT}" font-size="12" opacity=".8">${xml(fitText(a.description || a.type, 12, textW))}</text>
<text class="s" x="${right}" y="17" text-anchor="end" font-family="${FONT}" font-size="11" font-variant-numeric="tabular-nums">${stats}</text>
${statusMark(W - 8, 13, a.status, colorOf(costumeOf(a.type)))}
<line class="ln" x1="0" y1="${SHRUNK_H - 0.5}" x2="${W}" y2="${SHRUNK_H - 0.5}"/>`,
  )
}

const plannedSvg = (W: number, p: Planned): string => {
  const tier = p.tier in TIER_COLOR ? p.tier : 'other'
  const color = colorOf(tier)
  const textW = W - 42 - 22
  const meta = [TIER_MODEL[tier] ?? '']
  if (p.after.length) meta.push(`${tr().after} ${p.after.join(', ')}`)
  return svg(
    W,
    46,
    `${crab(0, 6, tier, true)}
<text class="s" x="42" y="18" font-family="${FONT}" font-size="13" font-weight="600">${xml(fitText(`${p.n}. ${p.title}`, 13, textW))}</text>
<text x="42" y="34" font-family="${FONT}" font-size="11"><tspan fill="${color}">${xml(tier)}</tspan><tspan class="m">  ${xml(meta.filter(Boolean).join('  ·  '))}</tspan></text>
${statusMark(W - 8, 16, 'planned', color)}
<line class="ln" x1="0" y1="45.5" x2="${W}" y2="45.5"/>`,
  )
}

const compactSvg = (W: number, list: AgentRun[], planned: Planned[], t: ReturnType<typeof totals>): string => {
  const icons = [
    ...list.filter(a => a.status === 'running').map(a => ({ k: costumeOf(a.type), c: colorOf(costumeOf(a.type)), s: 'running', dim: false })),
    ...list.filter(a => a.status !== 'running').map(a => ({ k: costumeOf(a.type), c: colorOf(costumeOf(a.type)), s: a.status, dim: false })),
    ...planned.map(p => ({ k: p.tier in TIER_COLOR ? p.tier : 'other', c: colorOf(p.tier), s: 'planned', dim: true })),
  ]
  const fit = Math.max(1, Math.floor((W - 150) / 36))
  const shown = icons.slice(0, fit)
  const more = icons.length - shown.length
  const body = shown
    .map((ic, i) => crab(i * 36, 0, ic.k, ic.dim, ic.s === 'running') + (ic.s === 'running' ? `<circle class="live" cx="${i * 36 + 32}" cy="4" r="3" fill="${ic.c}"/>` : ''))
    .join('')
  const x = shown.length * 36 + (more ? 4 : 0)
  return svg(
    W,
    32,
    `${body}${more ? `<text class="s" x="${x}" y="21" font-family="${FONT}" font-size="12">+${more}</text>` : ''}
<text class="s" x="${W}" y="21" text-anchor="end" font-family="${FONT}" font-size="12" font-variant-numeric="tabular-nums">≈${fmtCost(t.cost)} · ${fmtTokens(t.tokens)} · ${fmtSpan(t.time)}</text>`,
  )
}

// --- terminal drawing: the same rows in text.

const STATUS_GLYPH: Record<string, string> = { running: '●', done: '✓', failed: '✗', planned: '◷' }

// Opens the agents pane (or retitles it): see-through under the theme (3.3.0), so
// the background shows behind it as it does behind the chat.
async function openPane($: EngineInterface) {
  return $.ui.open({ id: PANE, title: tr().pane, ...((await read($, themeA)) ? { backgroundColor: 'transparent' } : {}) })
}

// Opens the agents pane, or closes it when it is up; true when it ends up open.
async function togglePane($: EngineInterface): Promise<boolean> {
  const isOpen = (await $.ui.panes()).some(p => p.id === PANE)
  if (isOpen) {
    await $.ui.close({ id: PANE })
    return false
  }
  const at = await $.clock.now()
  await update($, now, () => at)
  await update($, paneNow, () => at)
  await openPane($)
  return true
}

async function autoOpen($: EngineInterface, key: string): Promise<void> {
  const p = await read($, panel)
  if (p.autoOpenedFor === key) return
  await update($, panel, prev => ({ ...prev, autoOpenedFor: key }))
  void openPane($)
}

// Session start, after the other hooks: the language, the tools and the clock.
// The mod's register.tsx calls it (one session.start hook for the whole mod).
async function progressStart($: EngineInterface, options: Parameters<Register>[1]): Promise<void> {
  lang = await detectLang($, options.language)
  await loadPortraits($)
  await $.tool.register({
    name: 'progress',
    description:
      'Report /crab-flow progress to the progress bar above the prompt and the agents panel. ' +
      'Call it after presenting the plan (title, total, tasks, phase "delegate"), each time a task is accepted (done), ' +
      'when switching phase or re-planning (tasks), and once at the end with finished: true. Fields left out keep their previous value. ' +
      'Optional for any long job: `groups` splits the bar into named stretches (one per stage) with their steps, and the bar and the agents panel then show the step in progress.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short name of the overall task, a few words.' },
        total: { type: 'integer', minimum: 0, description: 'Number of planned worker tasks.' },
        done: { type: 'integer', minimum: 0, description: 'Number of tasks accepted after review.' },
        phase: { type: 'string', enum: [...PHASES] },
        finished: { type: 'boolean', description: 'True once the flow is closed.' },
        step: { type: 'string', description: 'The step in progress, a few words; shown on the bar. Not needed with `groups`, which name it from `done`.' },
        groups: {
          type: 'array',
          description:
            'Named stretches of the bar, in order, each with its steps in order. The total is the number of steps unless `total` is given; `done` counts steps across all groups.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'A word or two, shown under its stretch of the bar.' },
              steps: {
                type: 'array',
                description: 'The steps of this stretch, in order: a few words each, or { name, short } to give the bar a shorter name than the panel. Give a short (one word or two) whenever a name runs past about 14 letters.',
                items: {
                  anyOf: [
                    { type: 'string' },
                    { type: 'object', properties: { name: { type: 'string' }, short: { type: 'string', description: 'One word or two, for the bar.' } }, required: ['name'] },
                  ],
                },
              },
            },
            required: ['name', 'steps'],
          },
        },
        tasks: {
          type: 'array',
          description:
            'The planned worker tasks in order, numbered from 1. Each title must equal the Agent tool `description` the task will be delegated with, so the panel can match runs to tasks.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'A few words; reused verbatim as the Agent description.' },
              tier: { type: 'string', enum: ['fable', 'heavy', 'careful', 'medium', 'light'] },
              after: { type: 'array', items: { type: 'integer' }, description: 'Numbers of the tasks this one waits for.' },
            },
            required: ['title', 'tier'],
          },
        },
      },
    },
  })
  await $.tool.register({
    name: 'step',
    description:
      'For crab-flow workers: report progress on your own task to the agents panel. ' +
      'Right after reading the brief, call it with `total` (your plan in 3-8 steps) and `done: 0`; ' +
      'call it again as each step finishes. Cheap and silent: it only draws a bar.',
    inputSchema: {
      type: 'object',
      properties: {
        done: { type: 'integer', minimum: 0, description: 'Steps finished so far.' },
        total: { type: 'integer', minimum: 1, description: 'Steps planned; may change if the plan changes.' },
        note: { type: 'string', description: 'The step in progress, a few words.' },
      },
      required: ['done'],
    },
  })
  await $.command.register({
    name: 'agents-info',
    description: 'Show or hide the panel of subagents: running, finished and planned, with model, context, cost and time',
  })

  // A chat reopened (the app restarted, the computer slept) finds its bar as it left it.
  const kept = await keptBar($)
  if (kept?.flow && !kept.flow.isFinished && !(await read($, flow))) await update($, flow, () => kept.flow)

  // The agents pane stays open, like the file tree: empty until a subagent runs.
  if (!(await $.ui.panes()).some(p => p.id === PANE)) void openPane($)

  // Ticks the running agents' clocks and the main turn's; quiet when nothing runs.
  let second = 0
  $.clock.every(1000, () => {
    void (async () => {
      const list = await read($, agents)
      const turn = await read($, turnA)
      if (!list.some(a => a.status === 'running') && !(turn && turn.endedAt === undefined)) return
      const at = await $.clock.now()
      await update($, now, () => at)
      if (++second % PANE_TICK_S === 0) {
        await showSteps($)
        await update($, paneNow, () => at)
      }
    })()
  })
}

// The responses each running subagent got since the panel last showed them. Every write
// to `agents` draws the band and the whole panel again, and many subagents at work land
// a few responses a second: their numbers wait here for the panel's clock.
type Landed = Pick<AgentRun, 'model' | 'effort' | 'contextTokens' | 'contextMax' | 'tokens' | 'costUsd' | 'steps'>
const landed = new Map<string, Landed>()

/** Takes what waits for one subagent. Always before the write: what lands meanwhile waits anew. */
const takeLanded = (agentId: string): Landed | undefined => {
  const l = landed.get(agentId)
  landed.delete(agentId)
  return l
}

/** The run with what landed for it: tokens, cost and steps add up, the rest is the latest. */
const withLanded = (a: AgentRun, l: Landed | undefined): AgentRun =>
  l ? { ...a, ...l, effort: l.effort ?? a.effort, tokens: a.tokens + l.tokens, costUsd: a.costUsd + l.costUsd, steps: a.steps + l.steps } : a

async function showSteps($: EngineInterface): Promise<void> {
  if (!landed.size) return
  const taken = new Map(landed)
  landed.clear()
  await update($, agents, list => list.map(a => withLanded(a, a.agentId ? taken.get(a.agentId) : undefined)))
}

// A subagent's response landed: its model, context, tokens and cost.
async function progressAfterStep(
  $: EngineInterface,
  e: { agentId?: string; effort?: unknown; model: string },
  result: TurnStepResult,
): Promise<void> {
  const agentId = e.agentId
  const usage = result.usage
  if (!agentId || !usage) return

  const model = usage.model || e.model
  const before = landed.get(agentId)
  const context =
    (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.output_tokens || 0)
  landed.set(agentId, {
    model,
    effort: typeof e.effort === 'string' ? e.effort : before?.effort,
    contextTokens: context,
    contextMax: windowOf(model),
    tokens: (before?.tokens ?? 0) + context,
    costUsd: (before?.costUsd ?? 0) + costOf(model, usage),
    steps: (before?.steps ?? 0) + 1,
  })
  // One that was done and works again shows at once: with nothing running, the clock stands still.
  const run = (await read($, agents)).find(a => a.agentId === agentId)
  if (!run || run.status === 'running') return
  const taken = takeLanded(agentId)
  await update($, agents, list => list.map(a => (a.agentId === agentId ? { ...withLanded(a, taken), status: 'running' as const, endedAt: undefined } : a)))
}

// A bar drawn from Claude's own list leaves this long after it reached 100%.
const AUTO_CLEAR_MS = 10_000

// Every change to the bar goes through here: a step forward on the same bar
// remembers where the tag was (its glide), and reaching 100% starts the crab's
// celebration and a chime; a bar from Claude's own list then leaves on its own.
async function setFlow($: EngineInterface, change: (prev: Flow | null) => Flow | null): Promise<Flow | null> {
  const at = await $.clock.now()
  const hit: { done: Flow | null } = { done: null }
  const next = await update($, flow, p => {
    const n = change(p)
    if (!n || n === p) return n
    const same = !!p && !p.isFinished && p.title === n.title && (p.source ?? 'tool') === (n.source ?? 'tool')
    let out = n
    if (same && p && ratio(n) !== ratio(p)) out = { ...out, moved: { from: ratio(p) * 100, at } }
    if (n.isFinished && !(p?.isFinished && p.title === n.title)) {
      out = { ...out, doneAt: at }
      hit.done = out
    }
    return out
  })
  const done = hit.done
  if (done) {
    await chime($, 'finish')
    // The celebration over, the crab goes back to what Claude is doing.
    $.clock.after(PARTY_MS, () => void (async () => {
      const over = await $.clock.now()
      await update($, now, () => over)
    })())
    if (done.source === 'todo' || done.source === 'plan') {
      $.clock.after(AUTO_CLEAR_MS, () => void update($, flow, f => (f && f.isFinished && f.doneAt === done.doneAt ? null : f)))
    }
  }
  return next
}

// A skill's bar (the progress tool) wins over Claude's own list while it runs.
const toolBarOn = (f: Flow | null): boolean => !!f && !f.isFinished && (f.source ?? 'tool') === 'tool'

// Claude's task list, as it now stands: the bar follows it.
async function showList($: EngineInterface, items: TodoItem[]) {
  await setFlow($, p => {
    if (toolBarOn(p)) return p
    if (!items.length) return p && p.source === 'todo' ? null : p
    // The list carries on the plan it came from, and keeps its title while it runs.
    const keep = p && !p.isFinished && (p.source === 'plan' || p.source === 'todo')
    return listFlow(keep && p ? p.title : tr().tasks, items, 'todo')
  })
}

// A plan the person approved: its steps on the bar until a task list takes over.
async function showPlan($: EngineInterface, md: string) {
  const plan = planOf(md)
  if (plan.steps.length < 2) return
  const title = capital(clip(plan.title, 48)) || tr().plan
  await setFlow($, p => (toolBarOn(p) ? p : listFlow(title, plan.steps.map(content => ({ content, status: 'pending' })), 'plan')))
}

// /crabhud demo: twenty seconds of sample data (a bar that walks to 100%, two
// agents, the amber wait, limits when there are none), then everything back
// as it was. What was on screen is kept aside, not lost.
const DEMO_MS = 20_000
const DEMO_STEP_MS = 2_400
let demoKept: { flow: Flow | null; limits: HudLimits | null; hadLimits: boolean } | null = null

const DEMO_TEXT = {
  en: { title: 'crabhud demo', groups: [['Plan', ['Read the code', 'Sketch']], ['Build', ['Bar', 'Rings', 'Panel']], ['Check', ['Tests']]], agents: ['Draw the rings', 'Check the tests'], ask: 'npm test' },
  ru: { title: 'демо crabhud', groups: [['План', ['Читать код', 'Эскиз']], ['Сборка', ['Полоса', 'Кольца', 'Панель']], ['Проверка', ['Тесты']]], agents: ['Нарисовать кольца', 'Проверить тесты'], ask: 'npm test' },
  pt: { title: 'demo do crabhud', groups: [['Planejar', ['Ler o código', 'Esboçar']], ['Fazer', ['Barra', 'Anéis', 'Painel']], ['Conferir', ['Testes']]], agents: ['Desenhar os anéis', 'Conferir os testes'], ask: 'npm test' },
} as const

async function startDemo($: EngineInterface): Promise<void> {
  const at = await $.clock.now()
  if (!demoKept) {
    const limits = await read($, limitsA)
    demoKept = { flow: await read($, flow), limits, hadLimits: !!limits && limits.limits.length > 0 }
  }
  const until = at + DEMO_MS
  await update($, demoA, () => until)
  const D = DEMO_TEXT[lang]
  const groups: StepGroup[] = D.groups.map(([name, steps]) => ({ name, steps: [...steps], short: steps.map(() => '') }))
  const total = groups.reduce((n, g) => n + g.steps.length, 0)
  const bar = (done: number): Flow => ({
    title: D.title,
    total,
    done,
    running: 0,
    phase: done >= total ? 'close' : 'delegate',
    isFinished: done >= total,
    tasks: [],
    step: '',
    groups,
    source: 'tool',
  })
  await update($, flow, () => null)
  await setFlow($, () => bar(0))
  if (!demoKept.hadLimits) {
    const hour = 3600000
    await update($, limitsA, () => ({
      limits: [
        { kind: 'five_hour', percent: 37, resetsAt: at + 2 * hour + 10 * 60000, rate: 12 },
        { kind: 'seven_day', percent: 64, resetsAt: at + 3 * 24 * hour, rate: 0.6 },
      ],
      at: -1,
    }))
  }
  const live = async () => (await read($, demoA)) === until
  for (let done = 1; done <= total; done++) {
    $.clock.after(done * DEMO_STEP_MS, () => void (async () => {
      if (await live()) await setFlow($, () => bar(done))
    })())
  }
  const agent = (i: number, type: string, model: string): AgentRun => ({
    id: `demo-${i}`,
    type,
    description: D.agents[i] ?? '',
    model,
    status: 'running',
    startedAt: at + 3000,
    contextTokens: 42_000 + i * 31_000,
    contextMax: 200_000,
    tokens: 58_000 + i * 20_000,
    costUsd: 0.38 + i * 0.27,
    steps: 6,
    round: 1,
    stepDone: 1,
    stepTotal: 4,
    stepNote: D.groups[1][1][1 + i] ?? '',
  })
  $.clock.after(3000, () => void (async () => {
    if (!(await live())) return
    const now_ = await $.clock.now()
    await update($, now, () => now_)
    await update($, agents, l => [...l.filter(a => !a.id.startsWith('demo-')), agent(0, 'crabhud:crab-medium', 'claude-opus-5-5'), agent(1, 'crabhud:crab-light', 'claude-sonnet-5-5')])
  })())
  $.clock.after(6500, () => void (async () => {
    if (await live()) await update($, agents, l => l.map(a => (a.id.startsWith('demo-') ? { ...a, stepDone: 3 } : a)))
  })())
  // The amber wait, for a few seconds, as when Claude asks to run a command.
  $.clock.after(8000, () => void (async () => {
    if (await live()) await startWaiting($, { kind: 'permission', tool: 'Bash', detail: D.ask, id: 'demo-ask' })
  })())
  $.clock.after(11500, () => void (async () => {
    if (await live()) await update($, waitingA, w => (w?.id === 'demo-ask' ? null : w))
  })())
  $.clock.after(12500, () => void (async () => {
    if (!(await live())) return
    const end = await $.clock.now()
    await update($, agents, l => l.map(a => (a.id.startsWith('demo-') ? { ...a, status: 'done' as const, endedAt: end, stepDone: 4 } : a)))
  })())
  $.clock.after(DEMO_MS, () => void (async () => {
    if (await live()) await stopDemo($)
  })())
}

async function stopDemo($: EngineInterface): Promise<void> {
  await update($, demoA, () => 0)
  await update($, waitingA, w => (w?.id === 'demo-ask' ? null : w))
  await update($, agents, l => l.filter(a => !a.id.startsWith('demo-')))
  const kept = demoKept
  demoKept = null
  if (!kept) return
  // Only what the demo drew goes back: a real bar or reading that came meanwhile stays.
  const title = DEMO_TEXT[lang].title
  await update($, flow, f => (f && f.title === title ? kept.flow : f))
  await update($, limitsA, l => (l && l.at === -1 ? kept.limits : l))
}

// A tool call that ran and answered (no deny, no error).
const answered = (r: { deny?: string; isError?: boolean }): boolean => r.deny === undefined && !r.isError

// The flow's progress, reported to the bar.
// The skill's bar, kept on disk per chat in $.store: the engine's own state
// lives as long as the chat's process, so a chat reopened would lose it, and a
// lone `done` would then draw an empty bar. Recent chats only.
type KeptBar = { flow: Flow | null; at: number }
const KEPT_CHATS = 30
const KEPT_MS = 14 * 24 * 3600000

async function keptBars($: EngineInterface): Promise<Record<string, KeptBar>> {
  const v = (await $.store.get('bars').catch(() => null)) as Record<string, KeptBar> | null
  return v && typeof v === 'object' ? { ...v } : {}
}

async function keptBar($: EngineInterface): Promise<KeptBar | null> {
  const id = await $.session.id().catch(() => '')
  return id ? ((await keptBars($))[id] ?? null) : null
}

// `null` marks a bar the person closed (✕).
async function keepBar($: EngineInterface, f: Flow | null): Promise<void> {
  const id = await $.session.id().catch(() => '')
  if (!id) return
  const at = await $.clock.now()
  const all = await keptBars($)
  all[id] = { flow: f, at }
  const recent = Object.entries(all)
    .filter(([, b]) => at - b.at < KEPT_MS)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, KEPT_CHATS)
  await $.store.set('bars', Object.fromEntries(recent)).catch(() => undefined)
}

const NO_BAR =
  'no bar in this chat to move: send `title` and the full `groups` (or `total`) with `done` to draw it again'

async function reportProgress($: EngineInterface, e: ToolCallInput) {
  const input = e as unknown as ProgressInput
  // A bar of Claude's own list gives way to the skill's.
  const own = (p: Flow | null) => (p && (p.source ?? 'tool') !== 'tool' ? null : p)
  let prev = own(await read($, flow))
  const starts = input.title !== undefined || input.total !== undefined || !!input.groups?.length || !!input.tasks?.length
  if (!prev && !starts) {
    // Only a step forward, with no bar on: carry on from the one kept, rather
    // than draw an empty one.
    const kept = await keptBar($)
    if (kept && !kept.flow) return { result: 'ok: the person closed the bar' }
    if (!kept?.flow || kept.flow.isFinished) return { result: NO_BAR }
    prev = kept.flow
    await update($, flow, p => (own(p) ? p : kept.flow))
  }
  if (isNewFlow(prev, input) && input.title !== undefined) {
    // A new flow starts with a clean list; agents still running stay.
    await update($, agents, list => list.filter(a => a.status === 'running'))
  }
  const next = await setFlow($, p => ({ ...merge(own(p), input), source: 'tool' }))
  if (next) await keepBar($, next)
  if (next && input.tasks?.length) await autoOpen($, next.title)
  return { result: `ok: ${label(next ?? blank())}` }
}

// A worker's own progress: the call runs in the worker's loop, so agentId names it.
async function reportStep($: EngineInterface, e: ToolCallInput) {
  const input = e as unknown as { done?: number; total?: number; note?: string }
  const agentId = e.agentId
  if (!agentId) return { result: 'ignored: only subagents report steps' }
  await update($, agents, list =>
    list.map(a => {
      if (a.agentId !== agentId) return a
      const total = Math.max(0, Math.round(input.total ?? a.stepTotal ?? 0))
      const done = Math.max(0, Math.round(input.done ?? a.stepDone ?? 0))
      return { ...a, stepTotal: total, stepDone: total ? Math.min(total, done) : done, stepNote: input.note?.trim() || undefined }
    }),
  )
  return { result: 'ok' }
}

const registerProgress: Register = on => {
  on('command.run', { command: 'agents-info' }, async $ => {
    const isOpen = await togglePane($)
    return { text: isOpen ? tr().opened : tr().closed }
  })

  on('tool.call', { tool: TOOL }, reportProgress)

  on('tool.call', { tool: STEP_TOOL }, reportStep)

  on('turn.start', async ($, e, next) => {
    const started = await next(e)
    const at = await $.clock.now()
    await update($, turnA, t => (!t || t.endedAt !== undefined ? { startedAt: at, actions: 0 } : t))
    return started
  })

  // Claude's own task list, and a plan the person approved, draw the bar too.
  on('tool.call', { tool: 'TodoWrite' }, async ($, e, next) => {
    const r = await next(e)
    const todos = (e as unknown as { todos?: TodoItem[] }).todos
    if (!e.agentId && answered(r) && Array.isArray(todos)) await showList($, todos.filter(t => typeof t?.content === 'string' && t.content.trim()))
    return r
  })

  on('tool.call', { tool: 'TaskCreate' }, async ($, e, next) => {
    const r = await next(e)
    const input = e as unknown as { subject?: string; activeForm?: string }
    const id = (r.result as { task?: { id?: unknown } } | undefined)?.task?.id
    if (!e.agentId && answered(r) && id !== undefined && input.subject) {
      taskItems.set(String(id), { content: input.subject, status: 'pending', activeForm: input.activeForm })
      await showList($, [...taskItems.values()])
    }
    return r
  })

  on('tool.call', { tool: 'TaskUpdate' }, async ($, e, next) => {
    const r = await next(e)
    const input = e as unknown as { taskId?: string; status?: string; subject?: string; activeForm?: string }
    const id = String(input.taskId ?? '')
    const item = taskItems.get(id)
    if (!e.agentId && answered(r) && item) {
      if (input.status === 'deleted') taskItems.delete(id)
      else
        taskItems.set(id, {
          content: input.subject || item.content,
          status: input.status || item.status,
          activeForm: input.activeForm || item.activeForm,
        })
      await showList($, [...taskItems.values()])
    }
    return r
  })

  on('tool.call', { tool: 'ExitPlanMode' }, async ($, e, next) => {
    const r = await next(e)
    const plan = (r.result as { plan?: unknown } | undefined)?.plan
    if (!e.agentId && answered(r) && typeof plan === 'string') await showPlan($, plan)
    return r
  })

  // Safety net: worker launches move the faint layer even if the orchestrator forgets to report.
  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    // `crab-heavy`, or `crabhud:crab-heavy` as the Agent tool lists the mod's own agents.
    const type = String(e.subagent_type ?? '').replace(/^[^:]*:/, '')
    if (!type.startsWith('crab-')) return next(e)

    await update($, flow, prev => {
      const base = prev && !prev.isFinished ? { ...blank(), ...prev } : blank()
      return { ...base, running: base.running + 1, phase: base.phase === 'plan' ? 'delegate' : base.phase }
    })
    try {
      return await next(e)
    } finally {
      await update($, flow, prev => (prev ? { ...prev, running: Math.max(0, prev.running - 1) } : prev))
    }
  })

  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    if (started.deny !== undefined) return started

    const at = await $.clock.now()
    await update($, agents, list => {
      const round = 1 + list.filter(a => norm(a.description) === norm(e.description) && e.description).length
      const run: AgentRun = {
        id: started.agentId ?? e.tool_use_id,
        agentId: started.agentId,
        type: e.subagentType,
        description: e.description,
        model: started.model,
        status: 'running',
        startedAt: at,
        contextTokens: 0,
        contextMax: windowOf(started.model),
        tokens: 0,
        costUsd: 0,
        steps: 0,
        round,
      }
      return [...list.filter(a => a.id !== run.id), run].slice(-200)
    })
    await update($, now, () => at)
    if (e.subagentType.replace(/^[^:]*:/, '').startsWith('crab-')) {
      const f = await read($, flow)
      await autoOpen($, f && !f.isFinished ? f.title : 'crab-flow')
    } else if (!(await $.ui.panes()).some(p => p.id === PANE)) {
      void openPane($)
    }
    return started
  })

  // Each model request of a subagent: live context, tokens and cost.
  on('turn.complete', async ($, e, next) => {
    const agentId = e.agentId
    if (agentId) {
      const at = await $.clock.now()
      const taken = takeLanded(agentId)
      await update($, agents, list =>
        list.map((shown): AgentRun => {
          if (shown.agentId !== agentId) return shown
          const a = withLanded(shown, taken)
          // A run whose steps went unseen still gets the turn's own sum.
          const fallback = a.steps === 0 && e.usage
          return {
            ...a,
            status: e.reason === 'answer' ? 'done' : 'failed',
            endedAt: at,
            ...(fallback && e.usage
              ? {
                  model: e.usage.model || a.model,
                  tokens:
                    e.usage.input_tokens +
                    e.usage.output_tokens +
                    e.usage.cache_read_input_tokens +
                    e.usage.cache_creation_input_tokens,
                  costUsd: costOf(e.usage.model || a.model, e.usage),
                }
              : {}),
          }
        }),
      )
      await update($, now, () => at)
    } else {
      // The main turn ended: nothing is waiting on the person any more.
      await update($, waitingA, () => null)
      const at = await $.clock.now()
      await update($, turnA, t => (t && t.endedAt === undefined ? { ...t, endedAt: at } : t))
      // A plan no task list took over ends with the answer.
      if (e.reason === 'answer') await setFlow($, p => (p && p.source === 'plan' && !p.isFinished ? { ...p, done: p.total, isFinished: true, phase: 'close', step: '' } : p))
      await chime($, 'done')
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const s = tr()
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    const list = await read($, agents)
    const f = await read($, flow)
    const p: Panel = await read($, panel)
    const at = Math.max(e.surface === 'desktop' ? await read($, paneNow) : await read($, now), ...list.map(a => a.startedAt), 0)

    const running = list.filter(a => a.status === 'running').reverse()
    const finished = list.filter(a => a.status !== 'running').reverse()
    const planned = plannedOf(f, list)
    const t = totals(list, at)
    // The pane's title says "Agents"; inside, only the flow's own name.
    const title = f && !f.isFinished ? f.title : ''

    const toggleCompact = (
      <Button
        key="compact"
        label={p.isCompact ? s.expand : s.collapse}
        plain
        onPress={() => update($, panel, prev => ({ ...prev, isCompact: !prev.isCompact }))}
      />
    )
    const toggleDone = (
      <Button
        key="done"
        label={`${p.isDoneCollapsed ? '▸' : '▾'} ${s.finished} · ${finished.length}`}
        plain
        onPress={() => update($, panel, prev => ({ ...prev, isDoneCollapsed: !prev.isDoneCollapsed }))}
      />
    )
    const isEmpty = list.length === 0 && planned.length === 0
    const summary = `≈${fmtCost(t.cost)}, ${fmtTokens(t.tokens)} ${s.tokensWord}, ${fmtSpan(t.time)}`
    const usage = usageLine(await read($, turnA), list, t, Math.max(at, await $.clock.now()))
    const hasUsage = !!(usage.turn || usage.crew)
    // The tokens are only read aloud: the line keeps to count, cost and time.
    const usageAlt = [usage.turn, usage.crew && `${usage.crew}, ${fmtTokens(t.tokens)} ${s.tokensWord}`].filter(Boolean).join(' · ')

    const styles = await read($, styleA)
    if (e.surface === 'desktop' && 'Svg' in ui) {
      // With the theme on, every drawing takes the style's tones.
      const css = await skinOf($)
      const sk = (src: string) => skin(src, css)
      const { Svg } = ui
      const W = Math.max(240, Math.min(900, (e.props.bodyColumns || 40) * 8 - 8))
      const section = (key: string, text: string) => (
        <Text key={key} dimColor>
          {text}
        </Text>
      )

      if (p.isCompact) {
        return (
          <Box flexDirection="column" gap={1}>
            {drawing(ui, 'crew', sk(compactSvg(W, list, planned, t)), `${list.length} ${s.agentsCount}, ${summary}`, W, 32, true)}
            {/* The crabs' row already carries the crew's cost and time. */}
            {usage.turn ? drawing(ui, 'usage', sk(usageSvg(W, { turn: usage.turn, crew: '' })), usage.turn, W, 22, true) : null}
            {toggleCompact}
          </Box>
        )
      }
      return (
        <Box flexDirection="column">
          {/* The flow's name and the Collapse button share the top row. */}
          <Box key="head" flexDirection="row" flexWrap="nowrap" justifyContent={title ? 'space-between' : 'flex-end'} alignItems="center">
            {title ? (
              <Box key="head-title" flexShrink={1} minWidth={0}>
                {drawing(ui, 'title', sk(headerSvg(W - 110, title)), title, W - 110, HEADER_H)}
              </Box>
            ) : null}
            <Box key="head-btn" flexShrink={0}>
              {toggleCompact}
            </Box>
          </Box>
          {hasUsage && drawing(ui, 'usage', sk(usageSvg(W, usage)), usageAlt, W, usageHeight(W, usage), true)}
          {f && f.groups.length > 0 &&
            drawing(ui, 'steps', sk(stepsSvg(W, f)), stepsOf(f).map((x, i) => `${i < f.done || f.isFinished ? '✓' : i === f.done ? '→' : '○'} ${i + 1}. ${x}`).join(', '), W, stepsHeight(f, W), true)}
          {isEmpty && <Text dimColor>{s.empty}</Text>}
          {running.length > 0 && section('h-run', `${s.running} · ${running.length}`)}
          {running.map(a => drawing(ui, a.id, sk(agentSvg(W, a, at, styles.desktop)), `${a.description}: ${modelName(a.model)}, ${s.isRunning}`, W, 66, true))}
          {finished.length > 0 && toggleDone}
          {!p.isDoneCollapsed &&
            finished.map(a =>
              isShrunk(a, at)
                ? drawing(ui, a.id, sk(shrunkSvg(W, a, at)), `${a.description}: ${s.isFinished}, ≈${fmtCost(a.costUsd)}`, W, SHRUNK_H, true)
                : drawing(ui, a.id, sk(agentSvg(W, a, at, styles.desktop)), `${a.description}: ${modelName(a.model)}, ${s.isFinished}`, W, 66, true),
            )}
          {planned.length > 0 && section('h-plan', `${s.planned} · ${planned.length}`)}
          {planned.map(pl => drawing(ui, `plan-${pl.n}`, sk(plannedSvg(W, pl)), `${pl.n}. ${pl.title}: ${s.isPlanned}`, W, 46, true))}
        </Box>
      )
    }

    // Terminal: the same content in text rows.
    const cols = Math.max(24, e.props.bodyColumns || 40)
    const barW = Math.max(6, Math.min(20, cols - 34))
    const row = (a: AgentRun) => {
      if (isShrunk(a, at))
        return (
          <Box key={a.id} flexDirection="row" gap={1}>
            <Text dimColor wrap="truncate-end">
              {a.description || a.type}
            </Text>
            <Text color="green">{STATUS_GLYPH.done}</Text>
            <Text dimColor>
              ≈{fmtCost(a.costUsd)} {fmtSpan(elapsed(a, at))}
            </Text>
          </Box>
        )
      const tier = tierOf(a.type)
      const color = colorOf(costumeOf(a.type))
      const ctx = ctxOf(a)
      const progress = progressOf(a)
      const model = a.effort ? `${modelName(a.model)} · ${a.effort}` : modelName(a.model)
      const steps = a.stepTotal ? `${a.stepDone ?? 0}/${a.stepTotal}${a.stepNote ? ' ' + a.stepNote : ''} · ` : ''
      return (
        <Box key={a.id} flexDirection="column" marginBottom={1}>
          <Box flexDirection="row" gap={1}>
            <Text color={color}>▣</Text>
            <Text bold wrap="truncate-end">
              {a.description || a.type}
            </Text>
            <Text color={a.status === 'failed' ? 'red' : a.status === 'done' ? 'green' : color}>{STATUS_GLYPH[a.status]}</Text>
          </Box>
          <Text dimColor wrap="truncate-end">
            {'  '}
            {tier === 'other' ? a.type : tier} · {model}
            {a.round > 1 ? ` · ${s.round} ${a.round}` : ''}
          </Text>
          <Text wrap="truncate-end">
            {'  '}
            {cellTexts(Text, barCells(styles.terminal, progress === null ? ctx : progress * 100, barW, () => (progress === null ? GREY : color), 0, false))}
            <Text dimColor>
              {' '}
              {steps}ctx {ctx}% · {fmtTokens(a.contextTokens)} ≈{fmtCost(a.costUsd)} {fmtSpan(elapsed(a, at))}
            </Text>
          </Text>
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold wrap="truncate-end">
            {title}
          </Text>
          {toggleCompact}
        </Box>
        {usage.turn ? <Text dimColor wrap="truncate-end">{usage.turn}</Text> : null}
        {usage.crew ? <Text dimColor wrap="truncate-end">{usage.crew}</Text> : null}
        {p.isCompact ? (
          <Text wrap="truncate-end">
            {[...running, ...finished].map(a => (
              <Text key={a.id} color={colorOf(costumeOf(a.type))}>
                {STATUS_GLYPH[a.status]}{' '}
              </Text>
            ))}
            {planned.map(pl => (
              <Text key={`plan-${pl.n}`} dimColor>
                ◷{' '}
              </Text>
            ))}
          </Text>
        ) : (
          <Box flexDirection="column" marginTop={1}>
            {isEmpty && <Text dimColor>{s.empty}</Text>}
            {running.length > 0 && <Text dimColor>{s.running} · {running.length}</Text>}
            {running.map(row)}
            {finished.length > 0 && toggleDone}
            {!p.isDoneCollapsed && finished.map(row)}
            {planned.length > 0 && <Text dimColor>{s.planned} · {planned.length}</Text>}
            {planned.map(pl => {
              const tier = pl.tier in TIER_COLOR ? pl.tier : 'other'
              return (
                <Box key={`plan-${pl.n}`} flexDirection="column" marginBottom={1}>
                  <Text dimColor wrap="truncate-end">
                    <Text color={colorOf(tier)}>▢</Text> {pl.n}. {pl.title} ◷
                  </Text>
                  <Text dimColor wrap="truncate-end">
                    {'  '}
                    {tier} · {TIER_MODEL[tier] ?? ''}
                    {pl.after.length ? ` · ${s.after} ${pl.after.join(', ')}` : ''}
                  </Text>
                </Box>
              )
            })}
          </Box>
        )}
      </Box>
    )
  })

  // A call the engine puts to the person: once the ask has stood a moment
  // (a mode that settles it at once never shows a prompt), the row turns amber.
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    const detail = targetOf((e.input ?? {}) as Record<string, unknown>)
    // A query carries no id: the call in flight for the same tool and target is the one asked about.
    const id = e.tool_use_id ?? [...inFlight].find(([, key]) => key === `${e.tool}\n${detail}`)?.[0]
    if (verdict?.decision === 'ask' && id) {
      const w: Waiting = { kind: 'permission', tool: e.tool, detail, id }
      $.clock.after(ASK_DELAY_MS, () => {
        if (inFlight.has(id)) void startWaiting($, w)
      })
    }
    return verdict
  })

  // Every call in flight (for the ask above), Claude's own question (amber
  // while it waits for the answer), and the main agent's tool: what the crab
  // in the corner acts out.
  on('tool.call', async ($, e, next) => {
    const id = e.tool_use_id
    if (id) inFlight.set(id, `${e.tool}\n${targetOf(e as unknown as Record<string, unknown>)}`)
    try {
      if (e.tool === 'AskUserQuestion' && id) {
        const qs = (e as unknown as { questions?: { question?: unknown }[] }).questions
        const question = typeof qs?.[0]?.question === 'string' ? qs[0].question : ''
        await startWaiting($, { kind: 'answer', tool: e.tool, detail: question, id })
      }
      if (e.agentId === undefined && e.tool !== TOOL && e.tool !== STEP_TOOL)
        await update($, turnA, t => (t && t.endedAt === undefined ? { ...t, actions: t.actions + 1 } : t))
      if (e.agentId !== undefined || e.tool === 'Agent' || e.tool === TOOL || e.tool === STEP_TOOL) return await next(e)
      await update($, activity, () => ({ id, kind: kindOf(e.tool), target: targetOf(e as unknown as Record<string, unknown>) }))
      try {
        return await next(e)
      } finally {
        await update($, activity, prev => (prev?.id === id ? null : prev))
      }
    } finally {
      if (id) {
        inFlight.delete(id)
        await update($, waitingA, w => (w?.id === id ? null : w))
      }
    }
  })

  // Always on, above the other mods in the band: the flow's bar when one runs,
  // else the crab and what Claude is doing.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const f = await read($, flow)

    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    // The band is shared: the bar sits on top, a hairline under it, and what the
    // other mods draw stays below.
    const theirs = await next(e)
    // The band's width in CSS px, from its columns (see pxPerCol).
    const slot = Math.round((e.props.bodyColumns || 100) * pxPerCol(e.surface))
    const list = await read($, agents)
    const running = list.filter(a => a.status === 'running').length
    const act = await read($, activity)
    const mood = moodOf(e.props.isWorking, running, act)
    const status = moodText(mood, running, act)
    const crew = list.length + plannedOf(f, list).length
    // Opens or closes the agents pane; says how many subagents this session ran.
    const crewButton = crew ? (
      <Button key="crab-agents" label={tr().agentsN(crew)} plain onPress={() => void togglePane($)} />
    ) : null
    // The drawing gets the slot minus the buttons beside it (the count, the dismiss) and their gaps.
    const buttons = (crew ? Math.round(textWidth(tr().agentsN(crew), 13)) + 36 : 0) + (f ? 40 : 0)
    const width = Math.max(180, Math.min(1600, slot - Math.max(24, buttons) - 16))
    // Drawings everywhere but the terminal, which draws text (its table has no Svg).
    const vector = e.surface !== 'terminal' && 'Svg' in ui
    const divider =
      vector ? (
        <Box flexShrink={1} minWidth={0}>
          <ui.Svg source={hairline(width)} alt="—" />
        </Box>
      ) : (
        <Text dimColor>{'─'.repeat(Math.max(4, e.props.bodyColumns || 40))}</Text>
      )
    // A drawing with the buttons beside it, on a row that never wraps: the drawing
    // takes its own width up to the room left (its viewBox scales it), and the
    // buttons never shrink.
    const fitRow = (key: string, art: RenderElement, ...side: (RenderElement | null)[]) => (
      <Box key={key} flexDirection="row" flexWrap="nowrap" alignItems="center" gap={1}>
        <Box key={`${key}-art`} flexShrink={1} minWidth={0}>
          {art}
        </Box>
        {side.filter(Boolean).map((b, i) => (
          <Box key={`${key}-b${i}`} flexShrink={0}>
            {b}
          </Box>
        ))}
      </Box>
    )
    const above = (bar: RenderElement) => (
      <Box flexDirection="column">
        {bar}
        {divider}
        {theirs}
      </Box>
    )

    // Claude waiting on the person: an amber row above the rest, while it lasts.
    const waiting = await read($, waitingA)
    const waitText = waiting
      ? [waiting.kind === 'answer' ? tr().waitAnswer : tr().waitPermission, waiting.kind === 'permission' ? [waiting.tool, waiting.detail].filter(Boolean).join(': ') : waiting.detail]
          .filter(Boolean)
          .join(' · ')
      : ''
    const waitRow = !waiting ? null : vector ? (
      fitRow('crab-wait-row', drawing(ui, 'crab-wait', skin(waitSvg(width, waitText), await skinOf($)), waitText, width, H))
    ) : (
      <Text key="crab-wait" color={WAIT} bold wrap="truncate-end">
        ! {waitText}
      </Text>
    )
    const t = await $.clock.now()
    // The turn so far, beside the walking crab: how many tools, how long. Reading
    // `now` redraws the row as the clock ticks.
    await read($, now)
    const turn = await read($, turnA)
    const note = e.props.isWorking && turn && turn.endedAt === undefined ? `${tr().actionsN(turn.actions)} · ${fmtSpan(t - turn.startedAt)}` : ''

    if (f === null) {
      if (waitRow) {
        walks[e.surface] = null
        return above(waitRow)
      }
      if (vector) {
        // At work the crab walks the free part of the row; asleep it keeps still.
        const walk = mood === 'sleep' ? null : nextWalk(walks[e.surface] ?? null, width, mood, status, note, t)
        walks[e.surface] = walk
        const art = walk ? walkSvg(width, walk, status, note) : moodSvg(width, mood, status)
        return above(fitRow('crab-walk-row', drawing(ui, 'crab-walk', skin(art, await skinOf($)), status, width, H), crewButton))
      }
      return above(
        <Box flexDirection="row" gap={1}>
          <Text color={CLAY}>▣</Text>
          <Text wrap="truncate-end" dimColor={mood === 'sleep'}>
            {status}
          </Text>
          {note ? <Text dimColor>{note}</Text> : null}
          {crewButton}
        </Box>,
      )
    }

    // The bar's crab sits in its corner; when the bar goes, the walk sets off from there.
    walks[e.surface] = parked(width - CRAB_W + 1, width, t)
    const percent = `${Math.round(ratio(f) * 100)}%`
    const dismiss = (
      <Button
        key="crab-dismiss"
        label="✕"
        plain
        role="dismiss"
        onPress={async () => {
          await update($, flow, () => null)
          if ((f.source ?? 'tool') === 'tool') await keepBar($, null)
        }}
      />
    )

    // With a flow on, the amber row sits above the bar.
    const withWait = (bar: RenderElement) =>
      waitRow ? (
        <Box flexDirection="column">
          {waitRow}
          {bar}
        </Box>
      ) : (
        bar
      )

    if (vector) {
      const { Svg } = ui
      // A step just taken: the tag glides from where it was.
      const glide = f.moved && t - f.moved.at < GLIDE_MS ? { p: f.moved.from, age: t - f.moved.at } : undefined
      // Just reached 100%: the crab's celebration.
      const party = f.isFinished && f.doneAt !== undefined && t - f.doneAt < PARTY_MS ? t - f.doneAt : undefined
      // Two lines: the title with the buttons at the right, then the bar across
      // the whole band, from the left edge to the crab.
      const barW = Math.max(180, Math.min(1600, slot - 8))
      return above(withWait(
        <Box key="crab-bar-block" flexDirection="column">
          <Box key="crab-bar-head" flexDirection="row" flexWrap="nowrap" alignItems="center" justifyContent="space-between" gap={1}>
            <Box key="crab-bar-title" flexShrink={1} minWidth={0}>
              <Svg key="crab-title" source={skin(titleSvg(f.title, width), await skinOf($))} alt={f.title} />
            </Box>
            <Box key="crab-bar-btns" flexDirection="row" flexWrap="nowrap" alignItems="center" gap={1} flexShrink={0}>
              {crewButton}
              {dismiss}
            </Box>
          </Box>
          {fitRow(
            'crab-bar-row',
            drawing(ui, 'crab-bar', skin(rowSvg(f, barW, mood, (await read($, styleA)).desktop, glide, party), await skinOf($)), `${f.title}: ${label(f)}, ${percent} · ${status}`, barW, rowHeight(f)),
          )}
        </Box>,
      ))
    }

    const cols = e.props.bodyColumns
    const titleW = Math.max(8, Math.min(30, f.title.length + 2, Math.floor(cols / 3)))
    const barW = Math.max(6, Math.min(40, cols - titleW - 32))
    return above(withWait(
      <Box flexDirection="row" gap={2}>
        <Box width={titleW} flexShrink={0}>
          <Text color={f.isFinished ? DONE : ACCENT}>● </Text>
          <Text wrap="truncate-end">{f.title}</Text>
        </Box>
        <Box flexDirection="row" flexShrink={0}>
          {cellTexts(Text, barText(f, barW, (await read($, styleA)).terminal))}
        </Box>
        <Text bold>{label(f)}</Text>
        <Text dimColor>{percent}</Text>
        <Text color={CLAY}>▣</Text>
        {crewButton}
        {dismiss}
      </Box>,
    ))
  })
}

// ===========================================================================
// HUD: model, effort, context, 5-hour and 7-day limits, cost
// ===========================================================================

// Per chat: its context and cost, model and effort. Global: the account's
// limits, shared between chats through a small file every HUD reads.
const chatA = atom({ plugin: 'crabhud', key: 'chat' } as const, null)
const limitsA = atom({ plugin: 'crabhud', key: 'limits' } as const, null)
const modelA = atom({ plugin: 'crabhud', key: 'model' } as const, '')
const effortA = atom({ plugin: 'crabhud', key: 'effort' } as const, null)
const ultraA = atom({ plugin: 'crabhud', key: 'ultracode' } as const, false)
const expandedA = atom({ plugin: 'crabhud', key: 'expanded' } as const, false)
// /crabhud budget: past this many dollars the chat's cost turns amber (null: none).
const budgetA = atom({ plugin: 'crabhud', key: 'budget' } as const, null as number | null)
const hiddenA = atom({ plugin: 'crabhud', key: 'hidden' } as const, false)
const alertedA = atom({ plugin: 'crabhud', key: 'alerted' } as const, [])
// The HUD's language; null until the person picks one on the first run.
const langA = atom({ plugin: 'crabhud', key: 'language' } as const, null)
// The bars' look, per surface (/crabhud style).
const DEFAULT_STYLES: HudStyles = { terminal: 'classic', desktop: 'pixel' }
const styleA = atom({ plugin: 'crabhud', key: 'style' } as const, DEFAULT_STYLES)
// /crabhud theme: the app's whole look follows the app's bar style; off by default.
const themeA = atom({ plugin: 'crabhud', key: 'theme' } as const, false)
// The theme's palette (the app's colors), apart from the style (the backdrop and the glass).
const paletteA = atom({ plugin: 'crabhud', key: 'palette' } as const, DEFAULT_PALETTE as string)
const paletteOf = async ($: EngineInterface): Promise<PaletteId> => asPalette(await read($, paletteA)) ?? DEFAULT_PALETTE
// The theme's background (3.3.0): `auto` follows the bar style, `none` has no scene.
const backdropA = atom({ plugin: 'crabhud', key: 'backdrop' } as const, DEFAULT_BACKDROP as string)
const backdropOf = async ($: EngineInterface): Promise<Backdrop> => asBackdrop(await read($, backdropA)) ?? DEFAULT_BACKDROP
// How much the panels blur the background (3.3.0).
const blurA = atom({ plugin: 'crabhud', key: 'blur' } as const, DEFAULT_BLUR as string)
// The picker in the app opens on one tab at a time (3.3.1): with every card at
// once it came to 345,000 characters, past what the app draws in a pane, and the
// pane stayed blank. 164,000 drew. The test "the picker stays light" holds every
// tab and page under 130,000.
const PICK_TABS = ['bar', 'scene', 'palette', 'blur'] as const
type PickTab = (typeof PICK_TABS)[number]
const pickTabA = atom({ plugin: 'crabhud', key: 'pickerTab' } as const, 'bar' as string)
const pickPageA = atom({ plugin: 'crabhud', key: 'pickerPage' } as const, null as number | null)
const asPickTab = (v: unknown): PickTab => (PICK_TABS as readonly unknown[]).includes(v) ? (v as PickTab) : 'bar'
async function openPicker($: EngineInterface, tab: PickTab, title: string) {
  await update($, pickTabA, () => tab)
  await update($, pickPageA, () => null)
  return $.ui.open({ id: STYLE_PANE, title, focus: true, closeOnEscape: true })
}
const blurOf = async ($: EngineInterface): Promise<Blur> => asBlur(await read($, blurA)) ?? DEFAULT_BLUR
// Every 30 s: the app's HUD reads it, so its reset countdowns stay current.
const tickA = atom({ plugin: 'crabhud', key: 'tick' } as const, 0)
// The compact HUD in a narrow window shows the cost and the reset in turns: it redraws more often.
let hudSwaps = false
const STYLE_PANE = 'crabhud-style'
// The picker's keys, one per style: the digits, then letters past nine.
const STYLE_KEYS = '123456789abcdefg'.slice(0, STYLES.length).split('')
const STYLE_KEYS_HELP = STYLE_KEYS.length > 9 ? `1–9, ${STYLE_KEYS.slice(9).join(', ')}` : STYLE_KEYS.join('/')

const LANGS: readonly HudLang[] = ['en', 'pt-BR']
// Drawn after the name; it also tells the app the command takes words after it.
const ARGS = '[on | off | style | theme on | theme off | palette | scene | blur | sound | language | budget | status | demo]'
const COMMAND = 'Show or hide the HUD (on / off), pick its bar style (style), its language (language), turn sounds on and off (sound), dress the whole app (theme) in its colors (palette), background (scene) and frost (blur), set a budget for the chat (budget), see everything as text (status) or watch a demo (demo)'


// The window autocompaction measures against, as /context shows it: the
// person's autoCompactWindow (the app's setting, settings.json or the
// environment) or else the model's own. Null until the engine answers; then
// the model's window stands in.
let compactWindow: number | null = null

// Asks the engine again, so a change to the setting shows within seconds. A
// summary breakdown is counted locally: no request leaves the machine.
async function pullCompactWindow($: EngineInterface): Promise<void> {
  const u = await $.session.usage({ breakdown: 'summary' }).catch(() => null)
  const window = u?.context.breakdown?.rawMaxTokens
  compactWindow = typeof window === 'number' && window > 0 ? window : null
}

function toChat(u: Pick<SessionUsage, 'context' | 'cost'>): HudChat {
  const tokens = u.context.tokens ?? null
  const window = compactWindow ?? u.context.window
  return {
    ctxTokens: tokens,
    ctxWindow: window,
    ctxPercent: tokens === null ? (u.context.percent ?? null) : Math.round((tokens / window) * 100),
    costUsd: u.cost?.usd ?? null,
  }
}

function toLimits(rateLimits: readonly SessionRateLimit[]): HudLimit[] {
  return rateLimits.map(l => ({
    kind: l.kind,
    percent: l.percentUsed,
    resetsAt: l.resetsAt ? Date.parse(l.resetsAt) || null : null,
  }))
}

// "claude-opus-5-5[1m]" -> "Opus 5.5"; anything else is shown as given.
function prettyModel(id: string): string {
  const clean = id.replace(/\[.*?\]/g, '').trim()
  const m = /(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?!\d)/i.exec(clean)
  if (!m) return clean
  const [, family = '', major = '', minor] = m
  const name = family.charAt(0).toUpperCase() + family.slice(1).toLowerCase()
  return `${name} ${major}${minor ? `.${minor}` : ''}`
}

function fmtLeft(ms: number, now: string): string {
  if (ms <= 0) return now
  const min = Math.floor(ms / 60000)
  const d = Math.floor(min / 1440)
  const h = Math.floor((min % 1440) / 60)
  const m = min % 60
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

// The desktop app's record of this chat (model and effort as picked under the
// chat), found by the session id it carries; null under the terminal.
let record: string | null = null
let recordMtime = 0
// The file the HUDs of every chat share the account's limits through.
let shared: string | null = null
let sharedMtime = 0
// This chat's own last limits reading, to publish only what is new.
let ownLimits = ''

// Writes only when the value moved, so an unchanged poll redraws nothing.
async function setChat($: EngineInterface, value: HudChat): Promise<void> {
  if (JSON.stringify(await read($, chatA)) !== JSON.stringify(value)) await update($, chatA, () => value)
}

async function setModel($: EngineInterface, value: string): Promise<void> {
  if ((await read($, modelA)) !== value) await update($, modelA, () => value)
}

async function setEffort($: EngineInterface, value: string | null): Promise<void> {
  if ((await read($, effortA)) !== value) await update($, effortA, () => value)
}

async function setUltra($: EngineInterface, value: boolean): Promise<void> {
  if ((await read($, ultraA)) !== value) await update($, ultraA, () => value)
}

// Where the desktop app keeps its records, per system: Windows' APPDATA,
// macOS's Application Support, and on Linux the XDG config folder
// (XDG_CONFIG_HOME, ~/.config when unset).
async function findRecord($: EngineInterface): Promise<string | null> {
  const [appData, home, xdgConfig, id] = await Promise.all([
    $.env.get('APPDATA'),
    $.env.get('HOME'),
    $.env.get('XDG_CONFIG_HOME'),
    $.session.id(),
  ])
  const roots = [
    appData && `${appData}/Claude/claude-code-sessions`,
    home && `${home}/Library/Application Support/Claude/claude-code-sessions`,
    xdgConfig && `${xdgConfig}/Claude/claude-code-sessions`,
    home && `${home}/.config/Claude/claude-code-sessions`,
  ].filter((r): r is string => Boolean(r))
  const dirs = async (path: string) =>
    (await $.fs.list(path).catch(() => [])).filter(d => d.kind === 'dir').map(d => `${path}/${d.name}`)
  for (const root of roots) {
    for (const org of await dirs(root)) {
      for (const dir of await dirs(org)) {
        const files = (await $.fs.list(dir).catch(() => []))
          .filter(f => f.kind === 'file' && /^local_.*\.json$/.test(f.name))
        for (const f of files) {
          const head = (await $.fs.read(`${dir}/${f.name}`).catch(() => '')).slice(0, 20000)
          if (head.includes(`"cliSessionId":"${id}"`)) return `${dir}/${f.name}`
        }
      }
    }
  }
  return null
}

async function sharedPath($: EngineInterface): Promise<string | null> {
  const [configDir, home, profile] = await Promise.all([
    $.env.get('CLAUDE_CONFIG_DIR'),
    $.env.get('HOME'),
    $.env.get('USERPROFILE'),
  ])
  const dir = configDir || ((home || profile) && `${home || profile}/.claude`)
  return dir ? `${dir}/crabhud-limits.json` : null
}

const LANG_NAME: Record<HudLang, string> = { en: 'English', 'pt-BR': 'Português (BR)' }
const asLang = (v: unknown): HudLang | null =>
  typeof v === 'string' ? (LANGS.find(l => l.toLowerCase() === v.toLowerCase()) ?? (/^pt/i.test(v) ? 'pt-BR' : /^en/i.test(v) ? 'en' : null)) : null

// The language picked in the HUD (kept across chats), else one set in
// settings (`pluginConfigs.crabhud.options.language`), else none yet: the
// HUD then asks, once.
async function loadLanguage($: EngineInterface): Promise<HudLang | null> {
  const picked = asLang(await $.store.get('language'))
  if (picked) return picked
  const settings = (await $.settings.read().catch(() => ({}))) as {
    pluginConfigs?: Record<string, { options?: Record<string, unknown> }>
  }
  return asLang(settings.pluginConfigs?.crabhud?.options?.language)
}

async function chooseLanguage($: EngineInterface, pick: HudLang): Promise<void> {
  lang = pick === 'pt-BR' ? 'pt' : 'en'
  await update($, langA, () => pick)
  await $.store.set('language', pick)
}

// Toast once per gauge when it crosses 90%; re-arm below 80%.
async function checkAlerts($: EngineInterface) {
  const [chat, limits, now, lang] = await Promise.all([read($, chatA), read($, limitsA), $.clock.now(), read($, langA)])
  const T = TEXT[lang ?? 'en']
  const gauges = [
    { id: 'ctx', percent: chat?.ctxPercent ?? 0, name: T.context, after: '' },
    ...(limits?.limits ?? []).map(l => ({
      id: l.kind,
      // A window whose reset time has passed starts over at zero.
      percent: l.resetsAt !== null && l.resetsAt <= now ? 0 : l.percent,
      name: T.limit[l.kind] ?? l.kind,
      after: l.resetsAt ? T.resets(fmtLeft(l.resetsAt - now, T.now)) : '',
    })),
  ]
  const alerted = await read($, alertedA)
  const fresh = gauges.filter(g => g.percent >= 90 && !alerted.includes(g.id))
  for (const g of fresh) $.ui.toast(`⚠ ${g.name}${T.at(Math.round(g.percent))}${g.after}`)
  const kept = [...alerted.filter(id => (gauges.find(g => g.id === id)?.percent ?? 0) >= 80), ...fresh.map(g => g.id)]
  if (kept.join() !== alerted.join()) await update($, alertedA, () => kept)
}

// How fast each window fills: the readings of the last PACE_SPAN, per window,
// started over when the window resets. A pace needs PACE_MIN of readings.
const PACE_SPAN = 90 * 60000
const PACE_MIN = 10 * 60000
const paceLog = new Map<string, { at: number; percent: number }[]>()
const paceResets = new Map<string, number | null>()
function withPace(limits: readonly HudLimit[], at: number): HudLimit[] {
  return limits.map(l => {
    const sameWindow = paceResets.get(l.kind) === undefined || Math.abs((paceResets.get(l.kind) ?? 0) - (l.resetsAt ?? 0)) < 5 * 60000
    const kept = sameWindow ? (paceLog.get(l.kind) ?? []).filter(s => s.at >= at - PACE_SPAN && s.at < at && s.percent <= l.percent) : []
    const log = [...kept, { at, percent: l.percent }]
    paceLog.set(l.kind, log)
    paceResets.set(l.kind, l.resetsAt)
    const first = log[0]
    const span = first ? at - first.at : 0
    const rate = first && span >= PACE_MIN ? Math.max(0, ((l.percent - first.percent) * 3600000) / span) : null
    return { ...l, rate }
  })
}

// A newer reading of the account's limits: show it and hand it to the
// other chats through the shared file.
async function publish($: EngineInterface, readings: HudLimit[]) {
  const at = await $.clock.now()
  const value: HudLimits = { limits: withPace(readings, at), at }
  await update($, limitsA, () => value)
  shared ??= await sharedPath($)
  if (shared === null) return
  await $.fs.write(shared, JSON.stringify(value)).catch(() => undefined)
  sharedMtime = (await $.fs.stat(shared).catch(() => null))?.mtimeMs ?? sharedMtime
}

// This chat's usage as the engine has it now: context and cost after every
// response (not only at the end of a turn), limits when they moved.
async function applyUsage($: EngineInterface, u: Pick<SessionUsage, 'context' | 'rateLimits' | 'cost'>) {
  const chat = toChat(u)
  await setChat($, chat)
  await addSpend($, chat.costUsd)
  const key = JSON.stringify(u.rateLimits)
  if (key !== ownLimits) {
    ownLimits = key
    if (u.rateLimits.length > 0) await publish($, toLimits(u.rateLimits))
  }
  await checkAlerts($)
}

// Another chat's newer reading of the limits, through the shared file.
async function pullShared($: EngineInterface) {
  shared ??= await sharedPath($)
  if (shared === null) return
  const stat = await $.fs.stat(shared).catch(() => null)
  if (!stat || stat.mtimeMs === sharedMtime) return
  sharedMtime = stat.mtimeMs
  const text = await $.fs.read(shared).catch(() => '')
  let theirs: HudLimits | null = null
  try {
    const v = JSON.parse(text) as HudLimits
    if (Array.isArray(v.limits) && typeof v.at === 'number') theirs = v
  } catch {
    return
  }
  const mine = await read($, limitsA)
  if (theirs && (!mine || theirs.at > mine.at)) {
    const value = { ...theirs, limits: withPace(theirs.limits, theirs.at) }
    await update($, limitsA, () => value)
    await checkAlerts($)
  }
}

// The model and effort picked under the chat reach the engine only at the
// next turn, but the desktop app saves them to this chat's own record at
// once: watch that file (re-read only when its mtime moves).
async function pullRecord($: EngineInterface) {
  if (record === null) return
  const stat = await $.fs.stat(record).catch(() => null)
  if (!stat) {
    record = null
    return
  }
  if (stat.mtimeMs === recordMtime) return
  recordMtime = stat.mtimeMs
  const head = (await $.fs.read(record)).slice(0, 20000)
  const model = /"model"\s*:\s*"([^"]+)"/.exec(head)?.[1]
  const effort = /"effort"\s*:\s*"([^"]+)"/.exec(head)?.[1]
  // Ultracode is a switch of its own over `xhigh` in the app's picker.
  const ultracode = /"sessionSettings"\s*:\s*\{[^}]*"ultracode"\s*:\s*true/.test(head)
  if (model) await setModel($, prettyModel(model))
  if (effort) await setEffort($, effort)
  await setUltra($, ultracode)
}

// The terminal has no such record. What this session picked with /effort (or
// last sent to the model) wins; before that, the effort saved for the model
// in settings. Ultracode is a switch of the session's own, off unless the
// settings start it (`ultracode`, as `--settings` can) or /effort turns it
// on; "Dynamic workflows" in /config only allows it, and is on by default.
let sessionEffort: string | null = null
let sessionUltra: boolean | null = null

// The lines the terminal's /effort leaves: "Set effort level to max (this
// session only) … · Ultracode on", "Effort level set to auto · Ultracode off",
// "Ultracode on (this session only): … Effort stays high." and "Ultracode
// off. Effort stays high.". One that does not name Ultracode leaves it as it
// was. Answers whether the text held such a line.
async function applyEffortLine($: EngineInterface, text: string): Promise<boolean> {
  const set = /Set effort level to (low|medium|high|xhigh|max)\b/i.exec(text)
  const stays = /Ultracode (?:on \(this session only\)|off\.).*?Effort stays (low|medium|high|xhigh|max)\b/is.exec(text)
  if (!set && !stays && !/Effort level set to auto\b/i.test(text)) return false
  const level = (set ?? stays)?.[1]
  if (level) {
    sessionEffort = level.toLowerCase()
    await setEffort($, sessionEffort)
  }
  const ultra = /Ultracode (on|off)\b/i.exec(text)?.[1]
  if (ultra) {
    sessionUltra = ultra.toLowerCase() === 'on'
    await setUltra($, sessionUltra)
  }
  return true
}

// A resumed terminal session: its latest /effort line still applies.
async function effortFromHistory($: EngineInterface): Promise<void> {
  const rows = await $.session.messages().catch(() => [])
  for (let i = rows.length - 1; i >= 0; i--) {
    // Only rows of the session's own making, never the model's words or a
    // tool's output (a file that quotes such a line).
    const row = rows[i]
    if (!row || row.role === 'assistant' || row.toolResults?.length) continue
    if (await applyEffortLine($, JSON.stringify(row))) return
  }
}

async function pullTerminal($: EngineInterface) {
  const [model, rows, settings, envEffort] = await Promise.all([
    $.session.model(),
    $.config.list().catch(() => []),
    $.settings.read().catch(() => ({})),
    $.env.get('CLAUDE_EFFORT'),
  ])
  const pretty = prettyModel(model)
  await setModel($, pretty)
  const s = settings as { effortLevel?: unknown; ultracode?: unknown; modelSettings?: Record<string, { effortLevel?: unknown }> }
  const saved = Object.entries(s.modelSettings ?? {}).find(([id]) => prettyModel(id) === pretty)?.[1]?.effortLevel
  const effort = sessionEffort ?? (typeof saved === 'string' ? saved : null) ?? envEffort ?? (typeof s.effortLevel === 'string' ? s.effortLevel : null)
  if (effort) await setEffort($, effort)
  const workflows = rows.find(r => r.key === 'workflows')?.value
  await setUltra($, (sessionUltra ?? s.ultracode === true) && workflows !== false)
}

// A surface with no Client (a Remote Control viewer: the mobile app, another
// computer) gets the compact row drawn here, still: no animation, since each
// frame would cross the connection. Two lines: a small mark saying the chat
// is remote, then the row, which shrinks to fit and never wraps.
const RC = { green: '#3FB68B', purple: '#8B83E6', amber: '#E9A23B', red: '#E5534B', orange: '#D97757', pink: '#F25F8B' }
const RC_EFFORT: Record<string, string> = { low: '#9AA0A8', medium: '#5AA9E6', high: RC.purple, xhigh: '#C86DD7', max: RC.pink }
// The mark's own colours: the HUD's purple and green, and a cyan of its own;
// each with a deeper tone for a light theme.
const RC_MARK = {
  dark: { symbol: RC.purple, label: '#3CC6D9', on: RC.green },
  light: { symbol: '#6E64D8', label: '#0E8FA3', on: '#2A9A70' },
}
const RC_WORDS = {
  en: { remote: 'Remote Control:', on: 'ON', efforts: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', max: 'Max' } as Record<string, string> },
  'pt-BR': { remote: 'Remote Control:', on: 'ATIVO', efforts: { low: 'Baixo', medium: 'Médio', high: 'Alto', xhigh: 'Extra', max: 'Máx' } as Record<string, string> },
}

// The mark as a small vector line: Text has no size of its own, and the mark
// is meant to read smaller than the row (the ⇄ larger, the words at 11px).
function remoteMark(remote: string, on: string): string {
  const x = 20
  const onX = x + Math.ceil((remote.length + 1) * 6.7)
  const width = onX + Math.ceil(on.length * 6.7) + 2
  const { dark, light } = RC_MARK
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="18" viewBox="0 0 ${width} 18">` +
    `<style>@media (prefers-color-scheme: light){.s{fill:${light.symbol}}.l{fill:${light.label}}.o{fill:${light.on}}}</style>` +
    `<g font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-weight="600">` +
    `<text class="s" x="0" y="14" font-size="15" fill="${dark.symbol}">⇄</text>` +
    `<text class="l" x="${x}" y="13" font-size="11" fill="${dark.label}">${remote}</text>` +
    `<text class="o" x="${onX}" y="13" font-size="11" fill="${dark.on}">${on}</text>` +
    `</g></svg>`
  )
}

function remoteBand(els: { Box: any; Text: any; Svg?: any }, p: HudProps, columns: number) {
  const { Box, Text, Svg } = els
  const W = RC_WORDS[p.lang] ?? RC_WORDS.en
  const T = TEXT[p.lang] ?? TEXT.en
  const tone = (v: number, base: string) => (v >= 90 ? RC.red : v >= 70 ? RC.amber : base)
  const pct = (v: number | null) => (v === null ? '—' : `${Math.round(v)}%`)
  // The HUD's bars in the style picked, still.
  const bar = (v: number | null, n: number, base: string) => (
    <Box flexDirection="row" flexShrink={0}>
      {mergeCells(barCells(p.style, v, n, () => tone(v ?? 0, base), 0, false)).map(c => (
        <Text color={c.c} dimColor={c.dim} backgroundColor={c.bg}>
          {c.t}
        </Text>
      ))}
    </Box>
  )
  const limits = p.limits.map(l => (l.resetsAt !== null && l.resetsAt <= p.now ? { ...l, percent: 0, resetsAt: null } : l))
  const ctxP = p.chat?.ctxPercent ?? null
  const alert = [ctxP ?? 0, ...limits.map(l => l.percent)].some(v => v >= 90)
  const status = p.working ? { t: '✻', c: RC.orange } : alert ? { t: '!', c: RC.red } : { t: '✓', c: RC.green }
  const level = p.effort === null ? null : (W.efforts[p.effort] ?? p.effort)
  const cost = p.chat?.costUsd != null ? `$${p.chat.costUsd.toFixed(2)}` : '$—'
  const resetOf = (l: HudLimit | undefined) =>
    l?.resetsAt != null ? `↻${fmtLeft(l.resetsAt - p.now, T.now).replace(/ /g, '')}` : ''
  const five = limits.find(l => l.kind === 'five_hour')
  const week = limits.find(l => l.kind === 'seven_day')

  // Fit the row to the width, as the HUD's compact row does: shorter bars
  // first, then no reset times, then no effort; the cost is never cut. The
  // groups are parted by the HUD's │, one space each side.
  const SEP = 3
  const headText = [p.model, level, p.ultracode ? 'Ultracode' : null]
  const widthOf = (n: number, resets: boolean, head: boolean) => {
    const gauge = (label: string, v: number | null, after: string) =>
      label.length + (n > 0 ? 1 + n : 0) + 1 + pct(v).length + (resets && after ? 1 + after.length : 0)
    const headW = 2 + (head ? headText : [p.model]).filter(Boolean).join(' ').length
    return headW + gauge('ctx', ctxP, '') + gauge('5h', five?.percent ?? null, resetOf(five)) +
      gauge('7d', week?.percent ?? null, resetOf(week)) + cost.length + SEP * 4
  }
  let fit = { n: 0, resets: false, head: false }
  search: for (const [resets, head, min] of [[true, true, 4], [false, true, 3], [false, false, 3], [false, false, 0]] as const) {
    for (let n = 8; n >= min; n--) {
      if (widthOf(n, resets, head) <= columns) {
        fit = { n, resets, head }
        break search
      }
    }
  }
  const gauge = (label: string, v: number | null, base: string, after: string) => (
    <Box flexDirection="row" columnGap={1} alignItems="center" flexShrink={0}>
      <Text dimColor>{label}</Text>
      {fit.n > 0 ? bar(v, fit.n, base) : []}
      <Text bold>{pct(v)}</Text>
      {fit.resets && after ? <Text dimColor>{after}</Text> : []}
    </Box>
  )
  const sep = () => (
    <Box marginX={1} flexShrink={0}>
      <Text dimColor>│</Text>
    </Box>
  )
  const mark = Svg ? (
    <Svg source={remoteMark(W.remote, W.on)} alt={`${W.remote} ${W.on}`} />
  ) : (
    <Box flexDirection="row" columnGap={1}>
      <Text bold color={RC_MARK.dark.symbol}>⇄</Text>
      <Text color={RC_MARK.dark.label}>{W.remote}</Text>
      <Text bold color={RC_MARK.dark.on}>{W.on}</Text>
    </Box>
  )

  return (
    <Box flexDirection="column" width="100%">
      {mark}
      <Box flexDirection="row" alignItems="center" width="100%">
        <Box flexDirection="row" flexWrap="nowrap" overflow="hidden" flexShrink={1} minWidth={0} alignItems="center">
          <Box flexDirection="row" columnGap={1} alignItems="center" flexShrink={0}>
            <Text color={status.c} bold>{status.t}</Text>
            <Text bold>{p.model}</Text>
            {fit.head && level !== null ? <Text color={(p.effort && RC_EFFORT[p.effort]) || RC.purple}>{level}</Text> : []}
            {fit.head && p.ultracode ? <Text bold color={RC.pink}>Ultracode</Text> : []}
          </Box>
          {sep()}
          {gauge('ctx', ctxP, RC.purple, '')}
          {sep()}
          {gauge('5h', five?.percent ?? null, RC.green, resetOf(five))}
          {sep()}
          {gauge('7d', week?.percent ?? null, RC.green, resetOf(week))}
        </Box>
        {sep()}
        <Box flexShrink={0}>
          <Text bold>{cost}</Text>
        </Box>
      </Box>
    </Box>
  )
}

// Session start, before the other hooks: the command, what was saved, and the clock.
// The mod's register.tsx calls it (one session.start hook for the whole mod).
async function hudStart($: EngineInterface): Promise<void> {
  await $.command.register({ name: 'crabhud', description: COMMAND, argumentHint: ARGS })
  isMacHost = ((await $.env.get('HOME')) ?? '').startsWith('/Users/')

  const [savedExpanded, savedHidden, lang, savedStyle, savedSound, savedBudget, savedTheme, savedPalette, savedBackdrop, savedBlur] = await Promise.all([
    $.store.get('expanded'),
    $.store.get('hidden'),
    loadLanguage($),
    $.store.get('style'),
    $.store.get('sound'),
    $.store.get('budget'),
    $.store.get('theme'),
    $.store.get('palette'),
    $.store.get('backdrop'),
    $.store.get('blur'),
  ])
  if (typeof savedBudget === 'number' && savedBudget > 0) await update($, budgetA, () => savedBudget)
  if (typeof savedExpanded === 'boolean') await update($, expandedA, () => savedExpanded)
  const saved = (savedStyle ?? {}) as Partial<Record<keyof HudStyles, unknown>>
  await update($, styleA, () => ({
    terminal: asStyle(saved.terminal) ?? DEFAULT_STYLES.terminal,
    desktop: asStyle(saved.desktop) ?? DEFAULT_STYLES.desktop,
  }))
  if (typeof savedHidden === 'boolean') await update($, hiddenA, () => savedHidden)
  if (typeof savedSound === 'boolean') await update($, soundA, () => savedSound)
  await update($, langA, () => lang)
  const palette = asPalette(savedPalette)
  if (palette !== null) await update($, paletteA, () => palette)
  const backdrop = asBackdrop(savedBackdrop)
  if (backdrop !== null) await update($, backdropA, () => backdrop)
  const blur = asBlur(savedBlur)
  if (blur !== null) await update($, blurA, () => blur)
  if (savedTheme === true) {
    await update($, themeA, () => true)
    await applyTheme($, (await read($, styleA)).desktop)
    // A pane left open from before the reload takes the see-through background.
    if ((await $.ui.panes()).some(p => p.id === PANE)) void openPane($)
  }

  // What this chat already knows is a baseline, not news: the shared file
  // may hold a fresher reading from another chat.
  await pullCompactWindow($)
  const u = await $.session.usage()
  await setChat($, toChat(u))
  await addSpend($, toChat(u).costUsd)
  await pullSpend($)
  ownLimits = JSON.stringify(u.rateLimits)
  // The first reading also starts the pace log.
  const startedAt = await $.clock.now()
  if (u.rateLimits.length > 0) await update($, limitsA, () => ({ limits: withPace(toLimits(u.rateLimits), startedAt), at: 0 }))
  await pullShared($)

  record = await findRecord($)
  if (record === null) {
    await effortFromHistory($)
    await pullTerminal($)
  } else {
    await pullRecord($)
  }

  // One quarter-second clock: the chat's record each tick (the settings,
  // under the terminal, each second), the shared limits every half second,
  // this chat's usage every second, the autocompact window every ten. Each
  // is a stat or a local read; nothing here reaches the model.
  let tick = 0
  let busy = false
  $.clock.every(250, () => {
    if (busy) return
    busy = true
    tick++
    void (async () => {
      try {
        if (record !== null) await pullRecord($)
        else if (tick % 4 === 0) await pullTerminal($)
        if (tick % 2 === 0) await pullShared($)
        if (tick % 40 === 0) await pullCompactWindow($)
        if (tick % 40 === 20) await pullSpend($)
        if (tick % 4 === 0) await applyUsage($, await $.session.usage())
        if (record === null && tick % 200 === 0) record = await findRecord($)
        if (tick % 120 === 0 || (hudSwaps && tick % 40 === 0)) await update($, tickA, n => n + 1)
      } finally {
        busy = false
      }
    })()
  })
}

type Step = { agentId?: string; effort?: unknown; model: string }

// Before a model request: without the app's record (the terminal), what the request
// carries is what this session runs at.
async function hudBeforeStep($: EngineInterface, e: Step): Promise<void> {
  if (e.agentId === undefined && record === null) {
    if (e.effort !== undefined) {
      sessionEffort = String(e.effort)
      await setEffort($, sessionEffort)
    }
    await setModel($, prettyModel(e.model))
  }
}

// A response just landed: the context and cost moved now, not at the end of the turn.
async function hudAfterStep($: EngineInterface, e: Step): Promise<void> {
  if (e.agentId === undefined) await applyUsage($, await $.session.usage())
}

// Keeps the pick for the session's drawings and for the next sessions.
async function setStyle($: EngineInterface, value: HudStyles): Promise<void> {
  await update($, styleA, () => value)
  await $.store.set('style', value)
  if (await read($, themeA)) await applyTheme($, value.desktop)
}

// The crabhud theme: the palette's colors, the background picked (the bar style's
// scene by default) and the frost. Desktop ignores a theme whose colors it would
// refuse, so that one is not sent.
async function applyTheme($: EngineInterface, style: HudStyle): Promise<string | null> {
  const { look, problems } = themeFor(style, await paletteOf($), await backdropOf($), await blurOf($))
  const no = refusal(problems)
  if (no !== undefined) return no
  try {
    await $.theme.set(look)
  } catch {
    // An older Claude Code has no themes at all.
    return 'this Claude Code has no themes yet; update it'
  }
  return null
}

// Turns the theme on or off (the command and the picker's button) and says so.
async function setTheme($: EngineInterface, isOn: boolean): Promise<string> {
  const T = TEXT[(await read($, langA)) ?? 'en']
  const style = (await read($, styleA)).desktop
  if (isOn) {
    const no = await applyTheme($, style)
    if (no !== null) return T.themeRefused(no)
  } else if (await read($, themeA)) {
    // Only the person's own off clears it: a clear clears any mod's theme.
    await $.theme.clear().catch(() => undefined)
  }
  await update($, themeA, () => isOn)
  await $.store.set('theme', isOn)
  // The agents pane turns see-through with the theme, and back.
  if ((await $.ui.panes()).some(p => p.id === PANE)) void openPane($)
  return `${T.theme(isOn, STYLE_NAMES[style])}${isOn ? `\n${T.themeWhere}` : ''}`
}

// Picks the theme's palette (the command and the picker) and repaints a theme that is on.
async function setPalette($: EngineInterface, id: PaletteId): Promise<void> {
  await update($, paletteA, () => id)
  await $.store.set('palette', id)
  if (await read($, themeA)) await applyTheme($, (await read($, styleA)).desktop)
}

// Picks the theme's background (the command and the picker) and repaints a theme that is on.
async function setBackdrop($: EngineInterface, b: Backdrop): Promise<void> {
  await update($, backdropA, () => b)
  await $.store.set('backdrop', b)
  if (await read($, themeA)) await applyTheme($, (await read($, styleA)).desktop)
}

// Picks how much the panels blur the background, and repaints a theme that is on.
async function setBlur($: EngineInterface, b: Blur): Promise<void> {
  await update($, blurA, () => b)
  await $.store.set('blur', b)
  if (await read($, themeA)) await applyTheme($, (await read($, styleA)).desktop)
}

// The skin for the pane's and the band's drawings: the palette's tones, or none.
async function skinOf($: EngineInterface): Promise<string> {
  return (await read($, themeA)) ? skinCss(await paletteOf($)) : ''
}

// A background's name in the picker and in /crabhud status.
const backdropName = (b: Backdrop, lang: HudLang): string =>
  b === 'auto' ? TEXT[lang].sceneAuto : b === 'none' ? TEXT[lang].sceneNone : isHs(b) ? HS[b].name : STYLE_NAMES[b]

// A palette's swatch in the Colors tab: its accent, then its second color.
const swatchSvg = (id: PaletteId): string => {
  const p = PALETTES[id]
  return `<svg xmlns="http://www.w3.org/2000/svg" width="44" height="14" viewBox="0 0 44 14"><rect width="30" height="14" rx="4" fill="${p.accent}"/><rect x="32" width="12" height="14" rx="4" fill="${p.second}"/></svg>`
}

// The picker's background cards: a live small scene each, kept per palette so a
// redraw of the picker does not draw twelve scenes again.
const THUMB_W = 112
const THUMB_H = 70
// The cards leave the walking crabs out (3.3.1); the backdrop behind the chat
// keeps them. At 112×70 a crab is two pixels tall, yet each scene's crabs weigh
// 30 to 47 KB: with them the picker came to about 1 MB in one message, past
// what the app takes, and the pane did not open.
const NO_CRABS = { crab: () => '', css: '' }
const thumbs = new Map<string, string>()
const thumbOf = (scene: HudStyle, palette: PaletteId): string => {
  const key = `${scene}:${palette}`
  let svg = thumbs.get(key)
  if (svg === undefined) {
    svg = sceneSvg(scene, palette, NO_CRABS)
    thumbs.set(key, svg)
  }
  return svg
}
// "No scene": the palette's page, a dot of its accent.
const plainThumb = (id: PaletteId): string => {
  const p = PALETTES[id]
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${THUMB_W} ${THUMB_H}"><style>.pg{fill:#f4f2ee}@media (prefers-color-scheme: dark){.pg{fill:#1c1a19}}</style><rect class="pg" width="${THUMB_W}" height="${THUMB_H}" rx="8"/><circle cx="${THUMB_W / 2}" cy="${THUMB_H / 2}" r="7" fill="${p.accent}" opacity=".7"/></svg>`
}

// The style picker: each style drawn with a live sample bar, one key each.
// The pick is for the surface the key was pressed on.
async function stylePicker($: EngineInterface, e: RenderInput<'Pane'>): Promise<RenderElement> {
  const els = $.ui.resolve(e)
  const { Box, Button, Text } = els
  const lang: HudLang = (await read($, langA)) ?? 'en'
  const T = TEXT[lang]
  const styles = await read($, styleA)
  const surface = e.surface === 'desktop' ? 'desktop' : 'terminal'
  const current = styles[surface]
  const isTheme = await read($, themeA)
  const palette = await paletteOf($)
  const backdrop = await backdropOf($)
  const blur = await blurOf($)
  const cols = Math.max(40, e.props?.bodyColumns ?? 80)
  const n = Math.max(8, Math.min(16, cols - 50))
  const live = (e.surface === 'terminal' || e.surface === 'desktop') && 'Client' in els
  const base: HudProps = {
    surface,
    lang,
    style: current,
    chat: null,
    limits: [],
    model: '',
    effort: null,
    ultracode: false,
    working: true,
    expanded: false,
    now: await $.clock.now(),
  }
  const sample = (style: HudStyle) => {
    // The app: the sample bar drawn as the band draws it, alive, its colour
    // drifting through the palette in a loop, every row in step.
    if (e.surface === 'desktop' && 'Svg' in els) {
      const { Svg } = els as any
      const w = 160
      const bar = barSvg({ style, x: 1, y: 1, w: w - 2, h: 12, p: 64, colorAt: () => CYCLE[0] ?? RC.purple, head: CYCLE[0] ?? RC.purple, live: true, uid: `s${style}` })
      const stops = [...CYCLE, CYCLE[0]].map((c, k, all) => `${Math.round((k / (all.length - 1)) * 1000) / 10}%{fill:${c}}`).join('')
      const drift = `.pc [fill]:not([fill^="url"]):not([fill="none"]){animation:pc ${CYCLE_S}s ease-in-out infinite}@keyframes pc{${stops}}@media (prefers-reduced-motion: reduce){.pc [fill]{animation:none}}`
      const source = `<svg xmlns="http://www.w3.org/2000/svg" data-preview="${style}" width="${w}" height="14" viewBox="0 0 ${w} 14"><style>${BAR_CSS}${drift}</style><g class="pc">${bar}</g></svg>`
      return <Svg key={`style-preview-${style}`} source={source} alt={`${STYLE_NAMES[style]}: ${STYLE_HINTS[lang][style]}`} width={w} height={14} />
    }
    if (live) {
      const { Client } = els as any
      return <Client key={`style-preview-${style}`} module="./hud-client.tsx" props={{ ...base, style, preview: n }} />
    }
    // Elsewhere, a still bar drawn here.
    return (
      <Box flexDirection="row" flexShrink={0}>
        {mergeCells(barCells(style, 64, n, () => RC.purple, 0, false)).map(c => (
          <Text color={c.c} dimColor={c.dim} backgroundColor={c.bg}>
            {c.t}
          </Text>
        ))}
      </Box>
    )
  }
  const rows = STYLES.map((style, i) => (
    <Box key={`style-row-${style}`} flexDirection="row" columnGap={2} alignItems="center">
      <Box width={12} flexShrink={0}>
        <Button
          key={`style-${style}`}
          label={STYLE_NAMES[style]}
          plain
          hotkey={STYLE_KEYS[i] ?? String(i + 1)}
          onPress={async press => {
            const cur = await read($, styleA)
            const where = press.surface === 'desktop' ? 'desktop' : 'terminal'
            await setStyle($, { ...cur, [where]: style })
          }}
        />
      </Box>
      {sample(style)}
      {/* The app's rows leave the hint out (3.3.1): it never fit beside the bar. */}
      {e.surface === 'desktop' || e.surface === 'mobile' ? null : (
        <Box flexShrink={1} overflow="hidden">
          <Text dimColor wrap="truncate">
            {STYLE_HINTS[lang][style]}
          </Text>
        </Box>
      )}
      <Box width={8} flexShrink={0}>
        <Text color={RC.green}>{style === current ? T.pickNow : ' '}</Text>
      </Box>
    </Box>
  ))
  const isApp = e.surface === 'desktop' || e.surface === 'mobile'
  // The terminal keeps its one list of styles: the theme is the app's.
  if (!isApp) {
    return (
      <Box flexDirection="column" rowGap={0}>
        {rows}
        <Text dimColor>{T.pickHelp(STYLE_KEYS_HELP)}</Text>
      </Box>
    )
  }
  const tab = asPickTab(await read($, pickTabA))
  const tabs = (
    <Box flexDirection="row" columnGap={1} alignItems="center">
      {PICK_TABS.map(t => {
        const label = { bar: T.pickBar, scene: T.pickScene, palette: T.pickPalette, blur: T.pickBlur }[t]
        return <Button key={`pick-tab-${t}`} label={label} {...(t === tab ? {} : { plain: true as const })} onPress={() => void update($, pickTabA, () => t)} />
      })}
    </Box>
  )
  // A card of the picker (3.3.1): a picture and its Button under it, framed,
  // the one in use in the palette's accent. The app takes a press on words
  // only: a Button holds no picture, and a blank Button laid over one (tried in
  // 3.3.1) took no press in the app.
  const accent = PALETTES[palette].accent
  const pickCard = (id: string, isOn: boolean, picture: RenderElement | null | false, button: RenderElement) => (
    <Box key={id} flexDirection="column" rowGap={0} alignItems="stretch" borderStyle="round" {...(isOn ? { borderColor: accent } : { borderDimColor: true })}>
      {picture}
      {button}
    </Box>
  )
  let body: RenderElement
  if (tab === 'scene') {
    // The background cards in three pages: crabhud's scenes in two, split where
    // their weight (it changes with the palette and the bar) comes out even, and
    // Handsher's wallpapers in the third. "Follows the bar" is a light card of
    // its own: the full scene is the bar style's card on the same pages.
    const sourceOf = (b: Backdrop) =>
      b === 'auto' ? autoThumb(styles.desktop, palette, THUMB_W, THUMB_H) : b === 'none' ? plainThumb(palette) : isHs(b) ? hsCard(b) : thumbOf(b, palette)
    const ours: Backdrop[] = ['auto', 'none', ...STYLES]
    const weight = ours.map(b => JSON.stringify(sourceOf(b)).length + 400)
    const total = weight.reduce((a, b) => a + b, 0)
    let cut = 1
    let best = Infinity
    for (let k = 1, left = 0; k < ours.length; k += 1) {
      left += weight[k - 1] ?? 0
      if (Math.max(left, total - left) < best) {
        best = Math.max(left, total - left)
        cut = k
      }
    }
    const pages: Backdrop[][] = [ours.slice(0, cut), ours.slice(cut), [...HS_KEYS]]
    const saved = await read($, pickPageA)
    const here = Math.max(0, pages.findIndex(p => p.includes(backdrop)))
    const at = Math.min(pages.length - 1, Math.max(0, saved ?? here))
    const card = (b: Backdrop) => (
      pickCard(
        `scene-${b}`,
        b === backdrop,
        'Svg' in els && <els.Svg source={sourceOf(b)} alt={backdropName(b, lang)} width={THUMB_W} height={THUMB_H} />,
        <Button key={`scene-btn-${b}`} label={`${b === 'auto' ? T.sceneAutoCard : backdropName(b, lang)}${b === backdrop ? ' ✓' : ''}`} plain onPress={() => void setBackdrop($, b)} />,
      )
    )
    body = (
      <Box flexDirection="column" rowGap={1}>
        <Box flexDirection="row" columnGap={1} alignItems="center">
          {pages.map((_, i) => (
            <Button key={`scene-page-${i}`} label={T.pickScenePage(i)} {...(i === at ? {} : { plain: true as const })} onPress={() => void update($, pickPageA, () => i)} />
          ))}
        </Box>
        <Text dimColor>{at === 2 ? T.pickSceneHintHs : T.pickSceneHint}</Text>
        <Box flexDirection="row" flexWrap="wrap" columnGap={2} rowGap={1}>
          {(pages[at] ?? []).map(card)}
        </Box>
      </Box>
    )
  } else if (tab === 'palette' || tab === 'blur') {
    // Both tabs show the background in use: Colors in a small Claude window
    // beside the list, Blur in three windows, one per blur. Each drawing holds
    // the background once.
    const scene = backdrop === 'none' ? null : backdrop === 'auto' ? thumbOf(styles.desktop, palette) : isHs(backdrop) ? hsCard(backdrop) : thumbOf(backdrop, palette)
    const Svg = 'Svg' in els ? els.Svg : null
    if (tab === 'palette') {
      // The palettes in a column, each its name and its two colors beside it. The
      // app draws a Button's words in its own color (3.3.1: colored cells inside
      // one came out white), so the colors sit beside the name.
      body = (
        <Box flexDirection="column" rowGap={0}>
          {PALETTE_IDS.map(id => (
            <Box key={`palette-${id}`} flexDirection="row" columnGap={2} alignItems="center">
              <Box width={16} flexShrink={0}>
                <Button key={`palette-btn-${id}`} label={PALETTES[id].name[lang]} plain onPress={() => void setPalette($, id)} />
              </Box>
              {'Svg' in els && <els.Svg source={swatchSvg(id)} alt="" width={44} height={14} />}
              <Text color={RC.green}>{id === palette ? T.pickNow : ' '}</Text>
            </Box>
          ))}
        </Box>
      )
    } else {
      body = (
        <Box flexDirection="column" rowGap={1}>
          <Box flexDirection="row" flexWrap="wrap" columnGap={2} rowGap={1}>
            {BLURS.map(b => (
              pickCard(
                `blur-card-${b}`,
                b === blur,
                Svg && <Svg source={blurWindow(scene, palette, b)} alt={`${T.blurName[b]}: ${T.pickBlurHint}`} width={150} height={96} />,
                <Button key={`blur-${b}`} label={`${T.blurName[b]}${b === blur ? ' ✓' : ''}`} plain onPress={() => void setBlur($, b)} />,
              )
            ))}
          </Box>
          <Text dimColor>{scene ? T.pickBlurHint : T.pickBlurNone}</Text>
        </Box>
      )
    }
  } else {
    body = (
      <Box flexDirection="column" rowGap={1}>
        {rows}
        <Text dimColor>{T.pickHelp(STYLE_KEYS_HELP)}</Text>
      </Box>
    )
  }
  return (
    <Box flexDirection="column" rowGap={1}>
      {tabs}
      {body}
      <Box flexDirection="row" columnGap={2} alignItems="center">
        <Button key="style-theme" label={T.themeButton(isTheme)} onPress={() => void setTheme($, !isTheme)} />
        <Text dimColor wrap="truncate">{T.pickTheme}</Text>
      </Box>
    </Box>
  )
}

// /crabhud status: everything the mod shows, as text to read or copy.
async function statusText($: EngineInterface): Promise<string> {
  await showSteps($)
  const lang = (await read($, langA)) ?? 'en'
  const T = TEXT[lang]
  const S = T.status
  const W = WORDS[lang]
  const isTheme = await read($, themeA)
  const [chat, limits, model, effort, ultra, f, list, turn, days, styles, sound, hidden, t] = await Promise.all([
    read($, chatA),
    read($, limitsA),
    read($, modelA),
    read($, effortA),
    read($, ultraA),
    read($, flow),
    read($, agents),
    read($, turnA),
    read($, spendA),
    read($, styleA),
    read($, soundA),
    read($, hiddenA),
    $.clock.now(),
  ])
  const effortText = [effort ? (W.effortNames[effort] ?? effort) : null, ultra ? 'Ultracode' : null].filter(Boolean).join(' · ')
  const lines = [S.head, '']
  lines.push(`${S.model}: ${model || '—'}${effortText ? ` · ${S.effort} ${effortText}` : ''}`)
  if (chat?.ctxPercent != null) {
    const tokens = chat.ctxTokens != null ? ` (${fmtTokens(chat.ctxTokens)} ${S.of} ${fmtTokens(chat.ctxWindow)})` : ''
    lines.push(`${S.context}: ${Math.round(chat.ctxPercent)}%${tokens}`)
  }
  const shown = limits?.limits ?? []
  if (shown.length === 0) lines.push(S.noLimits)
  for (const l of shown) {
    const isReset = l.resetsAt !== null && l.resetsAt <= t
    const left = l.resetsAt && !isReset ? T.resets(fmtLeft(l.resetsAt - t, T.now)).replace(/^ \((.*)\)$/, '$1') : ''
    const p = pace({ ...l, isReset }, t, W, false)
    const parts = [`${isReset ? 0 : Math.round(l.percent)}%`, left, p.rate, p.out].filter(Boolean)
    lines.push(`${T.limit[l.kind] ?? l.kind}: ${parts.join(' · ')}`)
  }
  const { today, month } = spendNow(days, t)
  const budget = await read($, budgetA)
  lines.push(`${S.chat}: ≈${fmtCost(chat?.costUsd ?? 0)}${budget != null ? ` (${S.budget} ${fmtCost(budget)})` : ''} · ${tr().today} ≈${fmtCost(today)} · ${tr().month} ≈${fmtCost(month)}`)
  if (f) {
    const step = !f.isFinished && currentStep(f) ? ` · ${currentStep(f)}` : ''
    lines.push(`${S.bar}: ${f.title} · ${f.isFinished ? S.finished : S.ofSteps(f.done, f.total)}${step}`)
  } else {
    lines.push(`${S.bar}: ${S.noBar}`)
  }
  if (turn) lines.push(`${tr().thisTurn}: ${tr().actionsN(turn.actions)} · ${fmtSpan((turn.endedAt ?? t) - turn.startedAt)}`)
  const running = list.filter(a => a.status === 'running').length
  const planned = plannedOf(f, list).length
  const crew = [running ? `${running} ${S.running}` : '', list.length - running ? `${list.length - running} ${S.done}` : '', planned ? `${planned} ${S.planned}` : ''].filter(Boolean)
  lines.push(`${S.agents}: ${crew.join(' · ') || S.noAgents}`)
  lines.push(`${S.look}: ${STYLE_NAMES[styles.desktop]} ${S.inApp} · ${STYLE_NAMES[styles.terminal]} ${S.inTerminal} · ${sound ? S.soundOn : S.soundOff} · ${isTheme ? `${S.themeOn} (${PALETTES[await paletteOf($)].name[lang]} · ${backdropName(await backdropOf($), lang)} · ${T.blurName[await blurOf($)]})` : S.themeOff} · ${S.language} ${LANG_NAME[lang]}`)
  if (hidden) lines.push('', S.hidden)
  return lines.join('\n')
}

const registerHud: Register = on => {
  // A picker that throws says why, in the pane and in a toast, instead of leaving
  // the pane blank ("crabhud has not drawn in this pane").
  on('ui.render', { component: 'Pane', requestId: STYLE_PANE }, async ($, e) => {
    try {
      return await stylePicker($, e)
    } catch (err) {
      const why = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)
      void $.ui.toast(`crabhud: the style picker failed: ${why.slice(0, 300)}`)
      const { Text } = $.ui.resolve(e)
      return <Text>{`crabhud: the style picker failed.\n${why}`}</Text>
    }
  })

  // The crabhud theme's backdrop: one scene per style, in the palette's colors,
  // with crabs walking behind the chat. It reads only the style and the palette,
  // so the drawing never changes while Claude works: a new source reloads the
  // image, and the backdrop blinked at every step of a flow.
  // The scene's name says which drawing it is (backdrops.ts), so a new pick is a
  // new name and the app never shows a picture it kept from before.
  on('ui.render', { component: 'Backdrop' }, async ($, e, next) => {
    if (e.surface !== 'desktop' && e.surface !== 'mobile') return next(e)
    const named = parseScene(e.props.scene)
    if (named === null) return next(e)
    const { Svg } = $.ui.resolve(e)
    if (isHs(named.scene)) return <Svg source={hsSvg(named.scene)} alt={HS[named.scene].alt} isInteractive />
    const palette = asPalette(named.palette) ?? (await paletteOf($))
    const source = sceneSvg(named.scene, palette, { crab, css: CRAB_CSS })
    return <Svg source={source} alt={`crabhud: ${STYLE_NAMES[named.scene]}`} isInteractive />
  })

  on('session.measure', async ($, e, next) => {
    await applyUsage($, e)

    return next(e)
  })

  // The terminal's /effort writes what it set into the conversation ("Set
  // effort level to max … · Ultracode on"): read it as the row lands. Only
  // rows of the session's own making, never the model's words.
  on('session.append', async ($, e, next) => {
    const isOwn = e.door !== 'response' && e.door !== 'tool-result' && e.door !== 'tool-message'
    if (record === null && e.agentId === undefined && isOwn) {
      const text = e.message.content.map(b => ('text' in b && typeof b.text === 'string' ? b.text : '')).join('\n')
      await applyEffortLine($, text)
    }

    return next(e)
  })

  on('command.run', { command: 'crabhud' }, async ($, e) => {
    const [arg = '', value = ''] = e.args.trim().split(/\s+/)
    if (/^status$/i.test(arg)) return { text: await statusText($) }
    if (/^demo$/i.test(arg)) {
      const T = TEXT[(await read($, langA)) ?? 'en']
      if (/^(off|stop)$/i.test(value)) {
        await stopDemo($)
        return { text: T.demoOff }
      }
      await startDemo($)
      return { text: T.demo }
    }
    if (/^style$/i.test(arg)) {
      const T = TEXT[(await read($, langA)) ?? 'en']
      // A bare `/crabhud style` opens the picker; `/crabhud style dots` sets it on
      // every surface at once.
      if (!value) {
        await openPicker($, 'bar', T.pickTitle)
        return {}
      }
      const style = asStyle(value)
      if (style === null) return { text: T.noStyle(value, STYLES.join(', ')) }
      await setStyle($, { terminal: style, desktop: style })
      return { text: T.style(STYLE_NAMES[style]) }
    }
    if (/^palette$/i.test(arg)) {
      // `/crabhud palette mint` sets the theme's colors; a bare one opens the picker, where they are.
      const T = TEXT[(await read($, langA)) ?? 'en']
      if (!value) {
        await openPicker($, 'palette', T.pickTitle)
        return {}
      }
      const id = asPalette(e.args.trim().slice(arg.length).trim())
      if (id === null) return { text: T.noPalette(value, PALETTE_IDS.join(', ')) }
      await setPalette($, id)
      return { text: T.palette(PALETTES[id].name[(await read($, langA)) ?? 'en'], await read($, themeA)) }
    }
    if (/^(scene|background|fundo)$/i.test(arg)) {
      // `/crabhud scene koipond` sets the background; a bare one opens the picker.
      const lang = (await read($, langA)) ?? 'en'
      const T = TEXT[lang]
      const rest = e.args.trim().slice(arg.length).trim()
      if (!rest) {
        await openPicker($, 'scene', T.pickTitle)
        return {}
      }
      const b = asBackdrop(rest)
      if (b === null) return { text: T.noScene(rest, BACKDROPS.join(', ')) }
      await setBackdrop($, b)
      return { text: T.scene(backdropName(b, lang), await read($, themeA)) }
    }
    if (/^(blur|desfoque)$/i.test(arg)) {
      // `/crabhud blur light`; a bare one opens the picker.
      const lang = (await read($, langA)) ?? 'en'
      const T = TEXT[lang]
      if (!value) {
        await openPicker($, 'blur', T.pickTitle)
        return {}
      }
      const b = asBlur(value)
      if (b === null) return { text: T.noBlur(value, BLURS.join(', ')) }
      await setBlur($, b)
      return { text: T.blur(T.blurName[b], await read($, themeA)) }
    }
    if (/^theme$/i.test(arg)) {
      // `/crabhud theme on` or `off`; a bare `/crabhud theme` flips it.
      const isOn = /^on$/i.test(value) ? true : /^off$/i.test(value) ? false : !(await read($, themeA))
      return { text: await setTheme($, isOn) }
    }
    if (/^budget$/i.test(arg)) {
      // `/crabhud budget 10` sets it (dollars, for this chat's cost); `off` or a bare `budget` clears it.
      const T = TEXT[(await read($, langA)) ?? 'en']
      const usd = !value || /^(off|none|0)$/i.test(value) ? null : Number(value.replace(/^\$/, '').replace(',', '.'))
      if (usd !== null && !(Number.isFinite(usd) && usd > 0)) return { text: T.noBudget(value) }
      await update($, budgetA, () => usd)
      await $.store.set('budget', usd)
      return { text: T.budget(usd) }
    }
    if (/^sounds?$/i.test(arg)) {
      // `/crabhud sound on` or `off`; a bare `/crabhud sound` flips it.
      const isOn = /^on$/i.test(value) ? true : /^off$/i.test(value) ? false : !(await read($, soundA))
      await update($, soundA, () => isOn)
      await $.store.set('sound', isOn)
      return { text: TEXT[(await read($, langA)) ?? 'en'].sound(isOn) }
    }
    if (/^lang(uage)?$/i.test(arg)) {
      // `/crabhud language pt-BR` sets it; a bare `/crabhud language` asks again.
      const lang = asLang(value)
      if (lang === null) {
        await update($, langA, () => null)
        await update($, hiddenA, () => false)
        return { text: 'Pick the HUD language above the prompt.' }
      }
      await chooseLanguage($, lang)
      return { text: TEXT[lang].language(LANG_NAME[lang]) }
    }
    const T = TEXT[(await read($, langA)) ?? 'en']
    const hidden = arg === 'off' ? true : arg === 'on' ? false : !(await read($, hiddenA))
    await update($, hiddenA, () => hidden)
    await $.store.set('hidden', hidden)

    return { text: hidden ? T.hidden : T.shown }
  })

  on('ui.message', async ($, e, next) => {
    const data = e.data as { expanded?: unknown } | null
    if (data && typeof data === 'object' && typeof data.expanded === 'boolean') {
      const value = data.expanded
      await update($, expandedA, () => value)
      await $.store.set('expanded', value)
    }

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, hiddenA))) return next(e)

    const els = $.ui.resolve(e)
    const { Box, Button, Text } = els

    // The band is shared: what the other mods draw stays, above the HUD.
    const theirs = await next(e)
    const below = (hud: RenderElement) =>
      theirs ? (
        <Box flexDirection="column">
          {theirs}
          {hud}
        </Box>
      ) : (
        hud
      )

    // First run: ask for the language, in English, once.
    const lang = await read($, langA)
    if (lang === null) {
      return below(
        <Box flexDirection="row" flexWrap="wrap" alignItems="center" columnGap={2}>
          <Text bold>Choose the HUD language:</Text>
          <Button key="lang-en" label="English" hotkey="1" onPress={() => chooseLanguage($, 'en')} />
          <Button key="lang-pt-BR" label="Português (BR)" hotkey="2" onPress={() => chooseLanguage($, 'pt-BR')} />
          <Text dimColor>You can change it anytime with /crabhud language</Text>
        </Box>,
      )
    }

    const surface = e.surface === 'desktop' ? 'desktop' : 'terminal'
    const props: HudProps = {
      surface,
      lang,
      style: (await read($, styleA))[surface],
      chat: await read($, chatA),
      limits: (await read($, limitsA))?.limits ?? [],
      model: (await read($, modelA)) || '…',
      effort: await read($, effortA),
      ultracode: await read($, ultraA),
      working: e.props.isWorking,
      expanded: await read($, expandedA),
      now: await $.clock.now(),
      budget: await read($, budgetA),
    }
    props.spend = spendNow(await read($, spendA), props.now)

    // The app: the hook draws the HUD as one SVG (bars in the picked style,
    // the spinner and Ultracode's wave in CSS), with ▾/▴ beside it to open
    // and close it.
    if (e.surface === 'desktop' && 'Svg' in els) {
      await read($, tickA)
      const W = Math.max(240, (e.props.bodyColumns || 100) * pxPerCol(e.surface) - 40)
      const hud = hudSvg(props, W, props.expanded)
      hudSwaps = !!hud.swaps
      const toggle = async () => {
        const open = !(await read($, expandedA))
        await update($, expandedA, () => open)
        await $.store.set('expanded', open)
      }
      // W is a guess (about 8 px per column), and some systems draw narrower
      // cells, so the guess can overshoot the band. The drawing gets no width:
      // it takes its own (W) up to the room left, scaled by its viewBox. The row
      // never wraps and ▾/▴ never shrinks, so the toggle stays beside the HUD.
      return below(
        <Box key="hud" flexDirection="row" flexWrap="nowrap" alignItems={props.expanded ? 'flex-start' : 'center'} gap={1}>
          <Box key="hud-art" flexShrink={1} minWidth={0}>
            {drawing(els, 'hud-svg', skin(hud.svg, await skinOf($)), hud.alt, W, hud.height)}
          </Box>
          <Box key="hud-toggle-box" flexShrink={0}>
            <Button key="hud-toggle" label={props.expanded ? '▴' : '▾'} plain onPress={toggle} />
          </Box>
        </Box>,
      )
    }

    // The terminal draws a Client; every other surface (a Remote Control
    // viewer) gets the still row.
    if ((e.surface === 'terminal' || e.surface === 'desktop') && 'Client' in els) {
      const { Client } = els
      return below(<Client key="hud" module="./hud-client.tsx" width="100%" props={props} />)
    }
    return below(remoteBand(els, props, e.props.bodyColumns || 80))
  })
}

// ===========================================================================
// The mod: each part calls next(e) and keeps what the other draws. The engine takes
// one hook per event without a matcher, so the events both parts need are hooked
// here once and call into each.
// ===========================================================================

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    await hudStart($)
    const started = await next(e)
    await progressStart($, options)
    return started
  })

  on('turn.step', async function* ($, e, next) {
    await hudBeforeStep($, e)
    const result = yield* next(e)
    await progressAfterStep($, e, result)
    await hudAfterStep($, e)
    return result
  })

  registerProgress(on, options)
  registerHud(on, options)
}
