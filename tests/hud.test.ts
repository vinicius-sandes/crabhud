import { expect, mock, test } from 'claude-code/testing'
import { WORDS, pace } from '../hooks/hud-words'
import { PALETTE_IDS, PALETTES } from '../hooks/palettes'
import { vivid } from '../hooks/theme'
import { HS, HS_KEYS, hsSvg } from '../hooks/backdrops'
import { STYLE_NAMES } from '../hooks/bar-styles'

// The test runner has a console; the engine's types leave it out.
declare const console: { log: (...args: unknown[]) => void }

const now = Date.now()
const reading = (fivePct: number, weekPct: number) => ({
  context: { tokens: 312000, window: 1000000, percent: 31 },
  rateLimits: [
    { kind: 'five_hour', percentUsed: fivePct, resetsAt: new Date(now + 160 * 60000).toISOString() },
    { kind: 'seven_day', percentUsed: weekPct, resetsAt: new Date(now + 31 * 3600000).toISOString() },
  ],
  cost: { usd: 4.32 },
  changed: ['context', 'rateLimits', 'cost'] as ('context' | 'rateLimits' | 'cost')[],
})
const measure = reading(20, 58)
const SHARED = '/home/me/.claude/crabhud-limits.json'

// What the mods beneath draw in the band; nothing unless a test says so.
let beneath: ((ui: any) => unknown) | null = null

const BAND = {
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 12, bodyColumns: 100 },
} as const

// The world beneath the plugin: a clock, a store, an environment, and a small
// disk in memory (the engine hands paths over in the platform's spelling).
function world(
  on: any,
  env: Record<string, string> = {},
  files: Map<string, string> = new Map(),
  store: Record<string, unknown> | null = { language: 'en' },
  settings: Record<string, unknown> = {},
) {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
  for (const [p, text] of [...files]) {
    files.delete(p)
    files.set(norm(p), text)
  }
  const mtimes = new Map<string, number>()
  let writes = 1
  const clock = mock.clock(on, { now })
  if (store) mock.store(on, store)
  on('settings.read', () => ({ value: settings }) as any)
  beneath = null
  // The engine's own band is empty here; a test's mods beneath draw into it.
  on('ui.render', (($: any, e: any) => {
    const ui = $.ui.resolve(e)
    return beneath ? beneath(ui) : ui.Box({})
  }) as any)
  mock.env(on, { HOME: '/home/me', ...env })
  on('session.measure', (_$: unknown, e: { changed: string[] }) => ({ changed: e.changed }))
  on('fs.read', ((_$: unknown, e: { path: string }) =>
    files.has(norm(e.path)) ? { value: files.get(norm(e.path)) } : { deny: 'no such file' }) as any)
  on('fs.write', ((_$: unknown, e: { path: string; text: string }) => {
    files.set(norm(e.path), e.text)
    mtimes.set(norm(e.path), ++writes)
    return { value: undefined }
  }) as any)
  on('fs.stat', ((_$: unknown, e: { path: string }) => {
    const text = files.get(norm(e.path))
    return text === undefined
      ? { deny: 'no such file' }
      : { value: { kind: 'file', size: text.length, mtimeMs: mtimes.get(norm(e.path)) ?? 1 } }
  }) as any)
  on('fs.list', ((_$: unknown, e: { path: string }) => {
    const dir = `${norm(e.path)}/`
    const kinds = new Map<string, string>()
    for (const p of files.keys()) {
      if (!p.startsWith(dir)) continue
      const [name = '', ...rest] = p.slice(dir.length).split('/')
      kinds.set(name, rest.length > 0 ? 'dir' : 'file')
    }
    return { value: [...kinds].map(([name, kind]) => ({ name, kind, size: 0 })) }
  }) as any)
  // Another chat writing to the shared file (a new text, a newer mtime), and
  // the clock the plugin's timers run on.
  const otherChatWrites = (path: string, text: string) => {
    files.set(norm(path), text)
    mtimes.set(norm(path), ++writes)
  }
  return { otherChatWrites, clock }
}

// What the HUD says: in the app, the drawing's alt; in the terminal, its Texts.
async function shown(ui: any): Promise<string> {
  const svg = await hudSvg(ui)
  if (svg) return String(svg.props.alt)
  const texts = await ui.findAll({ type: 'Text', in: 'hud' })
  return texts.map((t: { text: string }) => t.text).join('')
}

// A drawing of the app whole: its picture (known by a mark in it, or by how its alt
// starts) and the frames that move behind it and over it.
async function whole(ui: any, mark: string): Promise<string> {
  const all = (await ui.findAll({ type: 'Svg' })) as any[]
  const at = all.findIndex(s => !s.props.isInteractive && (String(s.props.source).includes(mark) || String(s.props.alt).startsWith(mark)))
  const isFrame = (i: number) => !!all[i]?.props.isInteractive
  let [from, to] = [at, at]
  while (isFrame(from - 1)) from--
  while (isFrame(to + 1)) to++
  return all.slice(from, to + 1).map(s => String(s.props.source)).join('\n')
}

// The app's HUD: one Svg the hook draws, and its ▾/▴ Button.
async function hudSvg(ui: any): Promise<any> {
  return (await ui.findAll({ type: 'Svg' })).find((s: any) => String(s.props.source).includes('data-hud='))
}
// The drawing's own size, from its markup: the Svg gets no width, so the app
// draws it at this size, or narrower when the band has less room.
function hudSize(svg: any): { width: number; height: number } {
  const tag = String(svg.props.source).match(/<svg[^>]*>/)?.[0] ?? ''
  return { width: Number(tag.match(/ width="([\d.]+)"/)?.[1]), height: Number(tag.match(/ height="([\d.]+)"/)?.[1]) }
}
// Sizes the terminal's Client; the app's drawing takes the band's width.
async function fit(ui: any, size: { columns: number; rows: number; in: string }): Promise<void> {
  if ((await ui.findAll({ type: 'Client' })).length) await ui.resize(size)
}
async function toggleHud(ui: any): Promise<void> {
  await ui.press({ key: 'hud-toggle' })
  await ui.redraw()
}
const styleOf = async (ui: any) => String((await hudSvg(ui))?.props.source).match(/data-style="(\w+)"/)?.[1]

// session.start with an engine beneath it: what a chat sees when it opens.
async function start($: any, on: any, usage: (e: any) => unknown = () => ({ startedAt: 0, ...measure })) {
  on('session.start', (_$: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: {} }) as any)
  on('tool.register', ((_$: unknown, e: any) => ({ value: { tool: `mcp__crabhud__${e.name}` } })) as any)
  on('session.usage', ((_$: unknown, e: any) => ({ value: usage(e) })) as any)
  on('session.model', () => ({ value: 'claude-opus-5-5' }) as any)
  on('session.id', () => ({ value: 'sess-1' }) as any)
  await $.session.start({ cwd: 'C:/x', surface: 'desktop', isInteractive: true })
}

test('desktop: the HUD is one drawing, its bars at the readings', async ($, on) => {
  world(on)
  panes(on)
  await start($, on)
  await $.session.measure(measure)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(await ui.findAll({ type: 'Client' })).toHaveLength(0)
  const closed = await hudSvg(ui)
  console.log(`desktop closed: ${closed.props.alt}`)
  for (const s of ['ctx 31%', '5h 20%', '7d 58%', '$4.32']) expect(closed.props.alt).toContain(s)
  expect(hudSize(closed).width <= 100 * 8).toBe(true)
  // The px-per-column guess can overshoot the band (narrower cells on some
  // systems), so the drawing shrinks and ▾/▴ never does, on a row that never wraps.
  expect(closed.props.width).toBeUndefined()
  expect((await ui.find({ type: 'Box', key: 'hud' }))?.props.flexWrap).toBe('nowrap')
  expect((await ui.find({ type: 'Box', key: 'hud-art' }))?.props).toMatchObject({ flexShrink: 1, minWidth: 0 })
  expect((await ui.find({ type: 'Box', key: 'hud-toggle-box' }))?.props.flexShrink).toBe(0)
  expect((await ui.find({ key: 'hud-toggle' }))?.props.label).toBe('▾')
  await toggleHud(ui)
  const open = await hudSvg(ui)
  // Open: each bar carries its percent on a tag, and the drawing is taller.
  for (const p of ['31%', '20%', '58%']) expect(String(open.props.source)).toContain(`>${p}</text>`)
  expect(hudSize(open).height > hudSize(closed).height).toBe(true)
  expect((await ui.find({ key: 'hud-toggle' }))?.props.label).toBe('▴')
  await ui.unmount()
})

test("another chat's newer limits reading wins; this chat's context stays its own", async ($, on) => {
  const { otherChatWrites, clock } = world(on)
  await start($, on)
  // A response in this chat: its reading goes out to the other chats.
  await $.session.measure(reading(92, 58))
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(await shown(ui)).toContain('92%')
  // Then another chat, later, sees the 5-hour window at 97%.
  otherChatWrites(SHARED, JSON.stringify({
    limits: [
      { kind: 'five_hour', percent: 97, resetsAt: now + 100 * 60000 },
      { kind: 'seven_day', percent: 60, resetsAt: now + 31 * 3600000 },
    ],
    at: now + 60000,
  }))
  await clock.advance(600)
  await ui.redraw()
  const line = await shown(ui)
  console.log(`after another chat: ${line}`)
  expect(line).toContain('97%')
  expect(line).toContain('31%')
  await ui.unmount()
})

test('the first run asks for the language, once, in English', async ($, on) => {
  world(on, {}, new Map(), {})
  await start($, on)
  await $.session.measure(measure)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'crabhud', surface, ...BAND } as any)
    const ask = (await ui.findAll({ type: 'Text' })).map((t: any) => t.text).join(' ')
    console.log(`${surface} first run: ${ask}`)
    expect(ask).toContain('Choose the HUD language')
    expect(ask).toContain('/crabhud language')
    expect(await ui.find({ key: 'lang-en' })).toBeDefined()
    if (surface === 'desktop') {
      await ui.press({ key: 'lang-pt-BR' })
      await ui.redraw()
      await toggleHud(ui)
      const open = await shown(ui)
      console.log(`after picking: ${open}`)
      expect(open).toContain('contexto')
      expect(await ui.find({ key: 'lang-en' })).toBeUndefined()
    }
    await ui.unmount()
  }
  // Once picked, a new drawing does not ask again.
  const again = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(await again.find({ key: 'lang-en' })).toBeUndefined()
  await again.unmount()
})

test('labels follow the picked language', async ($, on) => {
  world(on, {}, new Map(), { language: 'pt-BR' })
  await start($, on)
  await $.session.measure(measure)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  await toggleHud(ui)
  const open = await shown(ui)
  console.log(`pt-BR expanded: ${open}`)
  expect(open).toContain('contexto')
  // The ↻ already reads "resets": only the time follows it.
  expect(open).toContain('↻ 2h')
  expect(open).not.toContain('reseta em')
  await ui.unmount()
})

test('ultracode shimmers behind the band and stays readable', async ($, on) => {
  // The desktop app's record of this chat, with Ultracode switched on, where
  // the Mac app keeps it: under APPDATA, the record was found only when the
  // tests ran on Windows (on a Mac the mod never got that variable).
  const files = new Map<string, string>()
  files.set('/home/me/Library/Application Support/Claude/claude-code-sessions/org/acct/local_1.json', JSON.stringify({
    cliSessionId: 'sess-1',
    model: 'claude-opus-5-5',
    effort: 'xhigh',
    sessionSettings: { ultracode: true },
  }))
  world(on, {}, files)
  panes(on)
  await start($, on)
  await $.session.measure(measure)
  // The app: the wave and the label's gradient are in the drawing, moved by CSS.
  const app = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  const drawing = await hudSvg(app)
  console.log(`desktop ultracode: ${drawing.props.alt}`)
  expect(drawing.props.alt).toContain('Ultracode')
  expect(drawing.props.alt).toContain('$4.32')
  expect(await whole(app, 'data-hud=')).toContain('class="uw"')
  expect(String(drawing.props.source)).toContain('#F25F8B')
  await app.unmount()
  for (const surface of ['terminal'] as const) {
    const ui = await $.ui.mount({ plugin: 'crabhud', surface, ...BAND } as any)
    await fit(ui, { columns: 100, rows: 1, in: 'hud' })
    const a = await shown(ui)
    await (ui as any).advance(1000)
    const b = await shown(ui)
    console.log(`${surface} ultracode: ${b}`)
    expect(b).toContain('Ultracode')
    // The cost: at 100 columns, with the 7-day pace on the row, it takes turns
    // with the 5-hour reset by the wall clock, which a test cannot hold; at 120
    // everything fits and it stays.
    const wide = await $.ui.mount({ plugin: 'crabhud', surface, ...BAND } as any)
    await fit(wide, { columns: 120, rows: 1, in: 'hud' })
    expect(await shown(wide)).toContain('$4.32')
    await wide.unmount()
    expect(a === b).toBe(false)
    // The bars take the Ultracode palette: several colours, and they flow.
    const barColors = async () =>
      (await ui.findAll({ type: 'Text', in: 'hud' }))
        .filter((t: any) => /^[█▓▒⣁-⣿○◔◑◕●]+$/.test(t.text) && t.props.color)
        .map((t: any) => String(t.props.color))
    const c1 = await barColors()
    await (ui as any).advance(400)
    const c2 = await barColors()
    expect(new Set(c1).size > 1).toBe(true)
    expect(c1.join() === c2.join()).toBe(false)
    await ui.unmount()
  }
})

test('compact fits every width and the cost is never cut', async ($, on) => {
  world(on)
  await start($, on)
  await $.session.measure(measure)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  for (const columns of [140, 100, 80, 60, 45]) {
    await fit(ui, { columns, rows: 1, in: 'hud' })
    const line = await shown(ui)
    console.log(`terminal ${columns}: ${line} (${line.length})`)
    // With room for the resets the cost is always there; without, it takes turns with the
    // 5-hour reset, ten seconds each, by the real clock (the terminal's countdown runs on it).
    if (line.includes('↻ 1d') || columns >= 100) expect(line).toContain('$4.32')
    else expect(line).toMatch(/\$4\.32|5h ↻ \d/)
    expect(line.length <= columns).toBe(true)
  }
  await ui.unmount()
  // The app: the drawing fits the band, and the cost (or the reset it takes turns with) ends inside it.
  for (const bodyColumns of [160, 100, 70, 45]) {
    const app = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND, props: { ...BAND.props, bodyColumns } } as any)
    const d = await hudSvg(app)
    const src = String(d.props.source)
    const costX = Number(src.match(/x="([\d.]+)"[^>]*>(?:\$4\.32|5h ↻ [^<]+)<\/text>/)?.[1])
    const width = hudSize(d).width
    console.log(`desktop ${bodyColumns}: width ${width}, cost at ${costX}`)
    expect(width <= bodyColumns * 8).toBe(true)
    expect(costX + 40 <= width).toBe(true)
    await app.unmount()
  }
})

test('compact: the terminal spinner turns in a box of fixed width, so the row never moves; the app ✻ turns in place', async ($, on) => {
  world(on)
  await start($, on)
  await $.session.measure(measure)
  const status = async (ui: any) => {
    const box = await ui.find({ type: 'Box', key: 'status', in: 'hud' })
    return { width: box?.props.width, glyph: box?.text }
  }
  // Idle: the ✓, in the same box the spinner will turn in.
  const idle = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  await fit(idle, { columns: 100, rows: 1, in: 'hud' })
  const ready = await status(idle)
  await idle.unmount()
  expect(ready.glyph).toBe('✓')

  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND, props: { ...BAND.props, isWorking: true } } as any)
  await fit(ui, { columns: 100, rows: 1, in: 'hud' })
  const frames = []
  for (let i = 0; i < 6; i++) {
    frames.push(await status(ui))
    await (ui as any).advance(200)
  }
  console.log(`terminal spinner: ${frames.map(f => `${f.glyph}@${f.width}`).join(' ')}`)
  expect(new Set(frames.map(f => f.glyph)).size > 1).toBe(true)
  expect(frames.every(f => typeof f.width === 'number' && f.width === ready.width)).toBe(true)
  await ui.unmount()
  // The app: the ✻ turns in CSS around its own centre (drawn, not typed, so it does
  // not bob); idle, a check.
  const appIdle = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(await whole(appIdle, 'data-hud=')).not.toContain('class="spin"')
  await appIdle.unmount()
  const appBusy = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND, props: { ...BAND.props, isWorking: true } } as any)
  const busy = await whole(appBusy, 'data-hud=')
  expect(busy).toContain('class="spin"')
  expect(busy).not.toContain('transform-box:fill-box;transform-origin:center;animation:hs')
  await appBusy.unmount()
})

test('a click anywhere expands, another collapses', async ($, on) => {
  world(on)
  await start($, on)
  await $.session.measure(measure)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  await fit(ui, { columns: 100, rows: 4, in: 'hud' })
  await (ui as any).pointer({ type: 'down', x: 40, y: 0, button: 'left', in: 'hud' })
  const open = await shown(ui)
  console.log(`terminal expanded: ${open}`)
  expect(open).toContain('context')
  expect(open).toContain('↻ 2h')
  expect(open).toContain('account')
  await (ui as any).pointer({ type: 'down', x: 5, y: 2, button: 'left', in: 'hud' })
  expect(await shown(ui)).not.toContain('context')
  await ui.unmount()
  // The app: the ▾ beside the drawing opens it, the ▴ closes it, and the pick stays.
  const app = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  await toggleHud(app)
  const appOpen = await shown(app)
  console.log(`desktop expanded: ${appOpen}`)
  for (const s of ['context', '↻ 2h', 'account']) expect(appOpen).toContain(s)
  await app.unmount()
  const again = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(await shown(again)).toContain('context')
  await toggleHud(again)
  expect(await shown(again)).not.toContain('context')
  await again.unmount()
})

test('terminal: effort from settings and /effort; xhigh purple, max every colour', async ($, on) => {
  world(on, {}, new Map(), { language: 'en', expanded: true }, { modelSettings: { 'claude-opus-5-5': { effortLevel: 'high' } } })
  on('config.list', () => ({ value: [] }) as any)
  let effortLine = ''
  on('session.messages', () => ({ value: [{ type: 'system', content: effortLine }] }) as any)
  // What the terminal's /effort leaves in the conversation, read as a session opens.
  const effortRow = () => $.session.start({ cwd: 'C:/x', surface: 'terminal', isInteractive: true })
  await start($, on)
  await $.session.measure(measure)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  await fit(ui, { columns: 140, rows: 1, in: 'hud' })
  const barColors = async () =>
    (await ui.findAll({ type: 'Text', in: 'hud' }))
      .filter((t: any) => /[█○◔◑◕●]/.test(t.text) && t.props.color)
      .map((t: any) => String(t.props.color))
  const RAINBOW = ['#F25F8B', '#F08A4B', '#E9C46A', '#3FB68B', '#5AA9E6', '#8B83E6', '#C86DD7']

  // The effort saved for the model, before anything else is known; no theme.
  const high = await shown(ui)
  console.log(`terminal high: ${high}`)
  expect(high).toContain('High')
  expect(new Set(await barColors()).size).toBe(2) // the purple ctx bar, the green limits

  // /effort picks max with Ultracode: every colour, and it says so.
  effortLine = 'Set effort level to max (this session only): Maximum capability · Ultracode on'
  await effortRow()
  await (ui as any).advance(400)
  const max = await shown(ui)
  console.log(`terminal max: ${max}`)
  expect(max).toContain('Max · Ultracode')
  const maxColors = new Set(await barColors())
  expect(maxColors.size > 2).toBe(true)
  expect([...maxColors].every(c => RAINBOW.includes(c) || c === '#E5534B')).toBe(true)

  // xhigh: purple only. A line that does not name Ultracode keeps it on.
  effortLine = 'Set effort level to xhigh (saved as your default for new sessions)'
  await effortRow()
  await (ui as any).advance(400)
  const xhigh = await shown(ui)
  console.log(`terminal xhigh: ${xhigh}`)
  expect(xhigh).toContain('Extra · Ultracode')
  const purple = ['#6E64D8', '#8B83E6', '#A58BEB', '#BBA8F2']
  expect([...new Set(await barColors())].every(c => purple.includes(c))).toBe(true)
  await ui.unmount()
})

test('linux: the record under XDG_CONFIG_HOME, the shared limits under ~/.claude', async ($, on) => {
  // A Linux home: no APPDATA, a custom XDG config folder holding the app's
  // record of this chat.
  const files = new Map<string, string>()
  files.set('/home/me/.cfg/Claude/claude-code-sessions/org/acct/local_1.json', JSON.stringify({
    cliSessionId: 'sess-1',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    sessionSettings: { ultracode: false },
  }))
  world(on, { XDG_CONFIG_HOME: '/home/me/.cfg' }, files)
  await start($, on)
  await $.session.measure(reading(25, 58))
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  await fit(ui, { columns: 120, rows: 1, in: 'hud' })
  const line = await shown(ui)
  console.log(`linux: ${line}`)
  expect(line).toContain('Sonnet 5.5')
  expect(line).toContain('Medium')
  // The limits went out to the other chats through ~/.claude.
  expect(JSON.parse(files.get(SHARED) ?? 'null')?.limits?.[0]?.percent).toBe(25)
  await ui.unmount()
})

for (const lang of ['en', 'pt-BR'] as const) {
  test(`a Remote Control viewer (no Client) gets two still lines, marked remote (${lang})`, async ($, on) => {
    world(on, {}, new Map(), { language: lang })
    await start($, on)
    await $.session.measure(measure)
    const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'mobile', ...BAND, props: { ...BAND.props, isWorking: true } } as any)
    expect(await ui.findAll({ type: 'Client' })).toHaveLength(0)
    // Under the crab's row: the mark alone, small, its last word green.
    const mark = (await ui.findAll({ type: 'Svg' })).find((s: any) => String(s.props.alt).startsWith('Remote Control'))
    const word = lang === 'en' ? 'ON' : 'ATIVO'
    expect(mark?.props.alt).toBe(`Remote Control: ${word}`)
    expect(String(mark?.props.source)).toContain(`fill="#3FB68B">${word}</text>`)
    expect(String(mark?.props.source)).toContain('font-size="11"')
    // Then the row, on one line, never wrapping.
    const line = (await ui.findAll({ type: 'Text' })).map((t: { text: string }) => t.text).join(' ')
    console.log(`mobile ${lang}: ${line}`)
    expect(line).not.toContain('Remote Control')
    for (const s of ['Opus 5.5', 'ctx', '31%', '5h', '20%', '↻', '7d', '58%', '$4.32', '✻']) expect(line).toContain(s)
    await ui.unmount()
    // The computer running the chat keeps its own HUD, with no remote mark.
    const home = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
    expect(await hudSvg(home)).toBeDefined()
    expect((await home.findAll({ type: 'Svg' })).filter((s: any) => String(s.props.alt).startsWith('Remote Control'))).toHaveLength(0)
    await home.unmount()
  })
}

test('the remote row shrinks to a narrow width and keeps the cost', async ($, on) => {
  world(on)
  await start($, on)
  await $.session.measure(measure)
  for (const bodyColumns of [100, 70, 50]) {
    const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'mobile', ...BAND, props: { ...BAND.props, bodyColumns } } as any)
    const texts = (await ui.findAll({ type: 'Text' })).map((t: { text: string }) => t.text)
    console.log(`mobile ${bodyColumns}: ${texts.join(' ')}`)
    // Laid out: one cell between a group's pieces, three around each │.
    const drawn: any = await ui.drawn()
    const row = drawn.children[1]
    const width = (el: any): number => {
      if (typeof el === 'string') return el.length
      const kids = (el.children ?? []).map(width).reduce((a: number, b: number) => a + b, 0)
      const gap = (el.props?.columnGap ?? 0) * Math.max(0, (el.children ?? []).length - 1)
      return kids + gap + 2 * (el.props?.marginX ?? 0)
    }
    console.log(`  laid out ${width(row)} of ${bodyColumns}`)
    expect(width(row) <= bodyColumns).toBe(true)
    expect(texts.join('')).toContain('$4.32')
    expect(texts.filter(t => t === '│')).toHaveLength(4)
    await ui.unmount()
  }
})

test("another mod's row in the band stays beside the HUD", async ($, on) => {
  world(on)
  await start($, on)
  await $.session.measure(measure)
  beneath = ui => ui.Text({ key: 'other-mod', children: ['other: 2/5'] })
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect((await ui.find({ type: 'Text', text: /other: 2\/5/ }))?.text).toBe('other: 2/5')
  expect(await shown(ui)).toContain('31%')
  await ui.unmount()
})

test('the context gauge measures against the autocompact window, and follows it', async ($, on) => {
  const { clock } = world(on)
  // The engine's /context figures: autoCompactWindow set to 400k, later 200k.
  let compact = 400000
  await start($, on, (e: { breakdown?: string }) => ({
    startedAt: 0,
    ...measure,
    context: { ...measure.context, ...(e.breakdown ? { breakdown: { rawMaxTokens: compact } } : {}) },
  }))
  await $.session.measure(measure)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  await toggleHud(ui)
  const at400 = await shown(ui)
  console.log(`autocompact at 400k: ${at400}`)
  expect(at400).toContain('312k / 400k')
  expect(at400).toContain('78%')
  // The setting changes: within ten seconds the gauge follows.
  compact = 200000
  await clock.advance(10_000)
  await ui.redraw()
  const at200 = await shown(ui)
  console.log(`autocompact at 200k: ${at200}`)
  expect(at200).toContain('312k / 200k')
  expect(at200).toContain('156%')
  await ui.unmount()
})

test('terminal, fresh install: no saved effort, no desktop record → not Ultracode', async ($, on) => {
  // A first run under CLAUDE_CONFIG_DIR: nothing saved, no app record on
  // Linux, and "Dynamic workflows" on by default; that switch is not Ultracode.
  world(on, { CLAUDE_CONFIG_DIR: '/home/me/app/.work/claude' })
  on('config.list', () => ({ value: [{ key: 'workflows', label: 'Dynamic workflows', kind: 'boolean', value: true }] }) as any)
  // The model's own words may quote an /effort line: never read as one.
  let history: unknown[] = [
    { role: 'assistant', text: 'Set effort level to max (this session only) · Ultracode on', toolUses: [] },
  ]
  on('session.messages', () => ({ value: history }) as any)
  on('turn.step', async function* (_$: unknown, e: any) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] }
  } as any)
  await start($, on)
  await $.session.measure(measure)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  await fit(ui, { columns: 140, rows: 1, in: 'hud' })
  const fresh = await shown(ui)
  console.log(`terminal fresh: ${fresh}`)
  expect(fresh).toContain('Opus 5.5')
  expect(fresh).not.toContain('Ultracode')

  // The first request carries the session's real effort (the footer's "medium").
  const step = $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1 } as any)
  for await (const _ of step);
  await (ui as any).advance(1200)
  const first = await shown(ui)
  console.log(`terminal after a request: ${first}`)
  expect(first).toContain('Medium')
  expect(first).not.toContain('Ultracode')

  // `/effort ultracode on` and `off` leave lines of their own, read as a
  // session opens.
  const said = async (text: string) => {
    history = [{ role: 'user', text, toolUses: [] }]
    await $.session.start({ cwd: 'C:/x', surface: 'terminal', isInteractive: true })
    await (ui as any).advance(1200)
    return shown(ui)
  }
  const on1 = await said('Ultracode on (this session only): standing dynamic workflows. Effort stays medium.')
  console.log(`terminal ultracode on: ${on1}`)
  expect(on1).toContain('Medium · Ultracode')
  const off = await said('Ultracode off. Effort stays medium.')
  console.log(`terminal ultracode off: ${off}`)
  expect(off).toContain('Medium')
  expect(off).not.toContain('Ultracode')
  await ui.unmount()
})

test('terminal: Ultracode set in settings (--settings) shows from the start', async ($, on) => {
  world(on, {}, new Map(), { language: 'en' }, { ultracode: true })
  on('config.list', () => ({ value: [{ key: 'workflows', label: 'Dynamic workflows', kind: 'boolean', value: true }] }) as any)
  on('session.messages', () => ({ value: [] }) as any)
  await start($, on)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  await fit(ui, { columns: 140, rows: 1, in: 'hud' })
  expect(await shown(ui)).toContain('Ultracode')
  await ui.unmount()
})

// ---- Bar styles (/crabhud style) ----

const PICKER = {
  component: 'Pane',
  requestId: 'crabhud-style',
  props: { title: 'HUD style', isFocused: true, bodyColumns: 90, placement: 'inline' },
} as const

// The bar cells the HUD draws, in its compact row.
// The engine's answers the style tests need beyond the world: the open
// panes (none) and opening one.
function panes(on: any, opened: any[] = []) {
  on('ui.panes', () => ({ value: [] }) as any)
  on('ui.open', ((_$: unknown, e: any) => {
    opened.push(e)
    return { value: { isPlaced: true } }
  }) as any)
  return opened
}

// The bars' glyphs: in the terminal, those it drew; in the app, whose drawing
// names its style, a sample of that style's.
const SAMPLE_GLYPHS: Record<string, string> = { pixel: '⣿⣀', segments: '▰▱', line: '━─', solid: ' ', dots: '●○', spark: '▇▁', classic: '█·', wave: '≈·', stripes: '▞░', neon: '━┄', glass: '▄ ', stairs: '▃▇' }
const ALL_STYLES = ['pixel', 'segments', 'line', 'solid', 'dots', 'spark', 'classic', 'wave', 'stripes', 'neon', 'glass', 'stairs']
async function barGlyphs(ui: any): Promise<string> {
  const style = await styleOf(ui)
  if (style) return SAMPLE_GLYPHS[style] ?? ''
  return (await shown(ui)).replace(/[^█▓▒·▰▱━╸─●◐◉○▁▂▃▄▅▆▇⣀-⣿≈≋~▞░┄ ]/g, '')
}

test('/crabhud style <name> sets the bars on every surface and keeps the pick', async ($, on) => {
  // Expanded: the closed HUD draws rings, the bars are in the open one.
  world(on, {}, new Map(), { language: 'en', expanded: true })
  panes(on)
  await start($, on)
  await $.session.measure(measure)
  const said = await $.command.run({ command: 'crabhud', args: 'style segments' } as any)
  expect(said.text).toBe('HUD style: Segments.')
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'crabhud', surface, ...BAND } as any)
    await fit(ui, { columns: 120, rows: 1, in: 'hud' })
    const g = await barGlyphs(ui)
    console.log(`${surface} segments: ${g}`)
    expect(g).toContain('▰')
    expect(g).toContain('▱')
    expect(g).not.toContain('█')
    await ui.unmount()
  }
  const bad = await $.command.run({ command: 'crabhud', args: 'style plaid' } as any)
  expect(bad.text).toContain('No style "plaid"')
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  await fit(ui, { columns: 120, rows: 1, in: 'hud' })
  expect(await barGlyphs(ui)).toContain('▰')
  await ui.unmount()
})

test('a saved style comes back with the next session', async ($, on) => {
  world(on, {}, new Map(), { language: 'en', expanded: true, style: { terminal: 'line', desktop: 'dots' } })
  panes(on)
  await start($, on)
  await $.session.measure(measure)
  const term = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  await fit(term, { columns: 120, rows: 1, in: 'hud' })
  expect(await barGlyphs(term)).toContain('━')
  await term.unmount()
  const desk = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  await fit(desk, { columns: 120, rows: 1, in: 'hud' })
  expect(await barGlyphs(desk)).toContain('●')
  await desk.unmount()
})

test('/crabhud style opens the picker: twelve live previews (Client in the terminal, Svg in the app), a key each, the pick per surface', async ($, on) => {
  world(on, {}, new Map(), { language: 'en', expanded: true })
  const opened = panes(on)
  await start($, on)
  await $.session.measure(measure)
  await $.command.run({ command: 'crabhud', args: 'style' } as any)
  expect(opened.at(-1)).toMatchObject({ id: 'crabhud-style', focus: true, closeOnEscape: true })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'crabhud', surface, ...PICKER } as any)
    // The terminal previews through the Client; the app draws each sample as an Svg.
    const previews = surface === 'terminal'
      ? (await ui.findAll({ type: 'Client' })).map((c: any) => c.props.props.style)
      : (await ui.findAll({ type: 'Svg' })).map((c: any) => String(c.props.source).match(/data-preview="(\w+)"/)?.[1]).filter(Boolean)
    expect(previews).toEqual(ALL_STYLES)
    if (surface === 'desktop') expect(await ui.findAll({ type: 'Client' })).toHaveLength(0)
    const words = (await ui.findAll({ type: 'Text' })).map((t: any) => t.text).join(' ')
    expect(words).toContain('← now')
    expect(words).toContain('Press 1–9, a, b, c')
    // Key 5, Dots: for this surface only.
    await ui.press({ key: 'style-dots' })
    await ui.unmount()
    // Dots now on the surface the key was pressed on; the other keeps its
    // default (classic's blocks in the terminal, pixel's braille on the
    // desktop) until its own pick.
    for (const where of ['terminal', 'desktop'] as const) {
      const band = await $.ui.mount({ plugin: 'crabhud', surface: where, ...BAND } as any)
      await fit(band, { columns: 120, rows: 1, in: 'hud' })
      const g = await barGlyphs(band)
      const picked = where === 'terminal' || surface === 'desktop'
      expect(g.includes('●')).toBe(picked)
      expect(/[█⣀-⣿]/.test(g)).toBe(!picked)
      await band.unmount()
    }
  }
})

// The background tab's three pages: crabhud's scenes in two, Handsher's in the third.
const SCENE_PAGES = [0, 1, 2]

// The background tab: every page's card labels, page by page.
async function sceneLabels(ui: any): Promise<string[][]> {
  const pages: string[][] = []
  for (const i of SCENE_PAGES) {
    await ui.press({ key: `scene-page-${i}` })
    pages.push((await ui.findAll({ type: 'Button' })).map((b: any) => String(b.props.label)))
  }
  return pages
}

// Turns to the background tab's page that draws the card.
async function sceneCard(ui: any, key: string) {
  for (const i of SCENE_PAGES) {
    await ui.press({ key: `scene-page-${i}` })
    if (await ui.find({ key })) return
  }
}

test('the picker shows the theme in tabs: 22 background cards over pages, the colors and the blur; a card re-dresses the app', async ($, on) => {
  world(on, {}, new Map(), { language: 'en' })
  panes(on)
  const looks: any[] = []
  on('theme.set', ((_$: unknown, e: any) => {
    looks.push(e)
    return { value: { isDrawn: true, requestId: 'look' } }
  }) as any)
  await start($, on)
  await $.command.run({ command: 'crabhud', args: 'theme on' } as any)
  await $.command.run({ command: 'crabhud', args: 'style' } as any)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...PICKER } as any)
  const first = (await ui.findAll({ type: 'Button' })).map((b: any) => String(b.props.label))
  for (const w of ['Bar', 'Background', 'Colors', 'Blur', 'Pixel', 'Stairs']) expect(first).toContain(w)
  expect(first).not.toContain('No scene')
  await ui.press({ key: 'pick-tab-scene' })
  const pages = await sceneLabels(ui)
  const ours = ['Bar scene ✓', 'No scene', ...ALL_STYLES.map(st => STYLE_NAMES[st as keyof typeof STYLE_NAMES])]
  for (const c of ours) expect([...pages[0]!, ...pages[1]!]).toContain(c)
  // The third page holds Handsher's wallpapers, and only them.
  for (const k of HS_KEYS) expect(pages[2]).toContain(HS[k].name)
  for (const c of ours) expect(pages[2]).not.toContain(c)
  expect(pages[2]).toContain("Handsher's wallpapers")
  await sceneCard(ui, 'scene-btn-jellyfish')
  const before = looks.length
  await ui.press({ key: 'scene-btn-jellyfish' })
  expect(looks.length).toBe(before + 1)
  expect(looks.at(-1).backdrop.scene).toBe('crabhud-hs-jellyfish-2')
  await ui.press({ key: 'pick-tab-blur' })
  expect((await ui.findAll({ type: 'Button' })).map((b: any) => String(b.props.label))).toContain('Sharp ✓')
  await ui.press({ key: 'blur-light' })
  expect(looks.at(-1).backdrop.glass.blur).toBe(8)
  // Blur draws the background in use: the jellyfish's card, now.
  const svgs = async () => (await ui.findAll({ type: 'Svg' })).map((v: any) => ({ source: String(v.props.source), alt: String(v.props.alt) }))
  expect((await svgs()).some(v => v.source.includes('feGaussianBlur stdDeviation="8"'))).toBe(true)
  // Each blur is a card: its window and its Button, framed; the one in use in the accent.
  for (const b of ['sharp', 'light', 'medium']) expect(await ui.find({ key: `blur-${b}` })).toBeTruthy()
  expect(JSON.stringify(await ui.drawn())).toContain('"borderStyle":"round"')
  await ui.press({ key: 'pick-tab-palette' })
  expect(await ui.find({ key: 'palette-btn-mint' })).toBeTruthy()
  // Each palette shows its colors beside its name.
  expect((await svgs()).some(v => v.source.includes('#1FD18C'))).toBe(true)
  await ui.unmount()
  // /crabhud scene opens the background tab, on the page of the background in use.
  await $.command.run({ command: 'crabhud', args: 'scene' } as any)
  const again = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...PICKER } as any)
  expect((await again.findAll({ type: 'Button' })).map((b: any) => String(b.props.label))).toContain('Jellyfish ✓')
  await again.unmount()
  // Every one of Handsher's wallpapers, with the band, stays under the app's 128 KB.
  for (const k of HS_KEYS) expect(hsSvg(k).length).toBeLessThan(131072)
})

// 3.3.0's picker drew all its cards at once: 345,000 characters in one pane, and
// the app showed it blank ("crabhud has not drawn in this pane"), with no error
// anywhere. 164,000 drew. The test harness has no such ceiling, so it is held
// here: each tab, and each page of the backgrounds, as the app receives it.
test('the picker stays light: every tab and page under 130,000 characters, in every palette, bar style and background', async ($, on) => {
  world(on, {}, new Map(), { language: 'pt-BR', theme: true, style: { terminal: 'classic', desktop: 'dots' } })
  panes(on)
  on('theme.set', ((_$: unknown, _e: unknown) => ({ value: { isDrawn: true, requestId: 'look' } })) as any)
  await start($, on)
  const check = async (tabs = ['bar', 'scene', 'palette', 'blur']) => {
    await $.command.run({ command: 'crabhud', args: 'style' } as any)
    const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...PICKER } as any)
    for (const tab of tabs) {
      await ui.press({ key: `pick-tab-${tab}` })
      for (const page of tab === 'scene' ? SCENE_PAGES : [0]) {
        if (tab === 'scene') await ui.press({ key: `scene-page-${page}` })
        expect(JSON.stringify(await ui.drawn()).length).toBeLessThan(130_000)
      }
    }
    await ui.unmount()
  }
  for (const palette of PALETTE_IDS) {
    await $.command.run({ command: 'crabhud', args: `palette ${palette}` } as any)
    await check()
  }
  for (const style of ALL_STYLES) {
    await $.command.run({ command: 'crabhud', args: `style ${style}` } as any)
    await check()
  }
  // Blur draws the background in use, three times: each background, in the palette
  // and bar style left from above (graphite, stairs).
  for (const scene of ['none', ...ALL_STYLES, ...HS_KEYS]) {
    await $.command.run({ command: 'crabhud', args: `scene ${scene}` } as any)
    await check(['blur'])
  }
})

test('every style draws a full-width bar at 0%, 64% and 100%', async ($, on) => {
  world(on)
  panes(on)
  await start($, on)
  for (const style of ALL_STYLES) {
    await $.command.run({ command: 'crabhud', args: `style ${style}` } as any)
    for (const surface of ['terminal', 'desktop'] as const) {
      for (const pct of [0, 64, 100]) {
        await $.session.measure(reading(pct, pct))
        const ui = await $.ui.mount({ plugin: 'crabhud', surface, ...BAND } as any)
        await fit(ui, { columns: 140, rows: 1, in: 'hud' })
        const line = await shown(ui)
        expect(line).toContain('$4.32')
        expect(line).toContain(`${pct}%`)
        await ui.unmount()
      }
    }
  }
})

test('the Remote Control row draws the picked style too', async ($, on) => {
  world(on)
  panes(on)
  await start($, on)
  await $.session.measure(measure)
  await $.command.run({ command: 'crabhud', args: 'style segments' } as any)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'mobile', ...BAND } as any)
  const line = (await ui.findAll({ type: 'Text' })).map((t: { text: string }) => t.text).join('')
  console.log(`remote segments: ${line}`)
  expect(line).toContain('▰')
  expect(line).not.toContain('█')
  await ui.unmount()
})

// ---- The progress bar and the agents panel in the picked styles ----

// The flow as an orchestrator reports it: two groups, 5 of 14 steps done.
const PROGRESS = {
  tool: 'mcp__crabhud__progress',
  title: 'Sample project',
  done: 5,
  groups: [
    { name: 'start', steps: Array.from({ length: 8 }, (_, i) => `b${i}`) },
    { name: 'middle', steps: Array.from({ length: 6 }, (_, i) => `i${i}`) },
  ],
}

const PANEL = {
  component: 'Pane',
  requestId: 'crabhud-agents',
  props: { title: 'Agents', isFocused: false, bodyColumns: 60, placement: 'side' },
} as const

// The bar's own drawing (its alt reads "title: tag…"), not the title's line above it.
const progressRow = async (ui: any) => (await ui.findAll({ type: 'Svg' })).find((s: any) => String(s.props.alt).startsWith('Sample project:'))
const allText = async (ui: any) => (await ui.findAll({ type: 'Text' })).map((t: any) => t.text).join('')

test('the progress bar takes the app style in the app and the terminal style in the terminal', async ($, on) => {
  world(on, {}, new Map(), { language: 'en', style: { terminal: 'dots', desktop: 'segments' } })
  panes(on)
  await start($, on)
  await ($.tool as any).call(PROGRESS)
  const app = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  const src = String((await progressRow(app))?.props.source)
  expect(src).toContain('data-style="segments"')
  // Each group keeps its colour along the bar, and the count sits on the tag.
  expect(src).toContain('#3B7FF5')
  expect(src).toContain('#A259E6')
  expect(src).toContain('5/14')
  await app.unmount()
  const term = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  const line = await allText(term)
  console.log(`terminal progress (dots): ${line}`)
  expect(line).toContain('●')
  expect(line).toContain('○')
  expect(line).not.toContain('░')
  await term.unmount()
})

test("the panel's step list reads down each column and numbers every step of the flow", async ($, on) => {
  world(on)
  panes(on)
  await start($, on)
  await ($.tool as any).call(PROGRESS)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...PANEL } as any)
  const list = (await ui.findAll({ type: 'Svg' })).find((s: any) => String(s.props.alt).includes('B0'))
  const alt = String(list?.props.alt)
  console.log(`panel steps: ${alt}`)
  expect(alt).toContain('✓ 1. B0')
  expect(alt).toContain('→ 6. B5')
  expect(alt).toContain('○ 14. I5')
  const src = String(list?.props.source)
  expect(src).toContain('>14.</text>')
  const at = (step: string) => {
    const m = src.match(new RegExp(`x="([\\d.]+)" y="([\\d.]+)"[^>]*>${step}</text>`))
    return { x: Number(m?.[1]), y: Number(m?.[2]) }
  }
  // Two columns in this width: B0-B3 down the first, B4-B7 down the second (the mod capitalises each step).
  expect(at('B1').x).toBe(at('B0').x)
  expect(at('B1').y > at('B0').y).toBe(true)
  expect(at('B4').x > at('B3').x).toBe(true)
  expect(at('B4').y).toBe(at('B0').y)
  await ui.unmount()
})

// The bar as PROGRESS leaves it, kept on disk for chat sess-1.
const KEPT = {
  title: 'Sample project',
  total: 14,
  done: 5,
  running: 0,
  phase: 'delegate',
  isFinished: false,
  tasks: [],
  step: '',
  groups: [
    { name: 'start', steps: Array.from({ length: 8 }, (_, i) => `B${i}`), short: Array(8).fill('') },
    { name: 'middle', steps: Array.from({ length: 6 }, (_, i) => `I${i}`), short: Array(6).fill('') },
  ],
  source: 'tool',
}

test('the bar is kept on disk for its chat as it moves, and dropped when the person closes it', async ($, on) => {
  // A store the test can look into.
  const store: Record<string, any> = { language: 'en' }
  world(on, {}, new Map(), null)
  on('store.get', ((_$: unknown, e: { key: string }) => ({ value: store[e.key] })) as any)
  on('store.set', ((_$: unknown, e: { key: string; value: unknown }) => {
    store[e.key] = JSON.parse(JSON.stringify(e.value))
    return { value: undefined }
  }) as any)
  on('store.delete', ((_$: unknown, e: { key: string }) => {
    delete store[e.key]
    return { value: undefined }
  }) as any)
  on('store.keys', () => ({ value: Object.keys(store) }) as any)
  panes(on)
  await start($, on)
  await ($.tool as any).call(PROGRESS)
  expect(store.bars['sess-1'].flow.title).toBe('Sample project')
  expect(store.bars['sess-1'].flow.done).toBe(5)
  const app = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  await app.press({ key: 'crab-dismiss' })
  expect(store.bars['sess-1'].flow).toBe(null)
  // A lone step forward after that draws nothing.
  await ($.tool as any).call({ tool: PROGRESS.tool, done: 6 } as any)
  await app.unmount()
  const term = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  expect(await allText(term)).not.toContain('Sample project')
  await term.unmount()
})

test('a reopened chat finds its bar again, and a lone done carries on from it', async ($, on) => {
  world(on, {}, new Map(), { language: 'en', bars: { 'sess-1': { flow: KEPT, at: now } } })
  panes(on)
  await start($, on)
  const before = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  const line = await allText(before)
  expect(line).toContain('Sample project')
  expect(line).toContain('36%')
  await before.unmount()
  await ($.tool as any).call({ tool: PROGRESS.tool, done: 6 } as any)
  const after = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  const moved = await allText(after)
  expect(moved).toContain('Sample project')
  expect(moved).toContain('43%')
  expect(moved).not.toContain('crab-flow')
  await after.unmount()
})

test('a lone done with no bar anywhere draws no empty bar and asks for the plan again', async ($, on) => {
  world(on)
  panes(on)
  await start($, on)
  const r = await ($.tool as any).call({ tool: PROGRESS.tool, done: 3 } as any)
  expect(JSON.stringify(r)).toContain('groups')
  const term = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  expect(await allText(term)).not.toContain('crab-flow')
  await term.unmount()
})

test('every style draws the progress bar, unfinished and finished', async ($, on) => {
  world(on)
  panes(on)
  await start($, on)
  for (const style of ALL_STYLES) {
    await $.command.run({ command: 'crabhud', args: `style ${style}` } as any)
    for (const done of [5, 14]) {
      await ($.tool as any).call({ ...PROGRESS, done } as any)
      const app = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
      expect(String((await progressRow(app))?.props.source)).toContain(`data-style="${style}"`)
      await app.unmount()
      const term = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
      const line = await allText(term)
      expect(line).toContain('Sample project')
      expect(line).toContain(done === 14 ? '100%' : '36%')
      await term.unmount()
    }
  }
})

test("the panel's bars follow the styles too: the app's in the app, the terminal's in the terminal", async ($, on) => {
  world(on, {}, new Map(), { language: 'en', style: { terminal: 'segments', desktop: 'line' } })
  panes(on)
  on('agent.spawn', () => ({ agentId: 'agent-1', model: 'claude-fable-5-1' }) as any)
  await start($, on)
  await $.agent.spawn({ tool_use_id: 'tu-1', prompt: 'review', description: 'Review register.tsx', subagentType: 'crab-fable' } as any)
  const app = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...PANEL } as any)
  const card = (await app.findAll({ type: 'Svg' })).find((s: any) => String(s.props.alt).startsWith('Review'))
  expect(String(card?.props.source)).toContain('data-style="line"')
  await app.unmount()
  const term = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...PANEL } as any)
  const text = await allText(term)
  console.log(`terminal panel (segments): ${text}`)
  expect(text).toContain('Review register.tsx')
  expect(text).toContain('▱')
  expect(text).not.toContain('░')
  await term.unmount()
})

test('a card finished over a minute ago shrinks to one line; a failed one keeps its full card', async ($, on) => {
  const { clock } = world(on)
  panes(on)
  let n = 0
  on('agent.spawn', () => ({ agentId: `agent-${++n}`, model: 'claude-sonnet-5-5' }) as any)
  on('turn.complete', () => ({ text: 'Done.' }) as any)
  await start($, on)
  await $.agent.spawn({ tool_use_id: 'tu-1', prompt: 'a', description: 'Rename the helpers', subagentType: 'crab-light' } as any)
  await $.agent.spawn({ tool_use_id: 'tu-2', prompt: 'b', description: 'Chase the flaky test', subagentType: 'crab-heavy' } as any)
  await $.turn.complete({ agentId: 'agent-1', reason: 'answer', answer: 'Done.', turnId: 'a1' } as any)
  await $.turn.complete({ agentId: 'agent-2', reason: 'error', answer: '', turnId: 'a2' } as any)
  const heights = async () => {
    const app = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...PANEL } as any)
    const cards = (await app.findAll({ type: 'Svg' })) as any[]
    const h = (name: string) => cards.find(c => String(c.props.alt).startsWith(name))?.props.height
    const out = [h('Rename'), h('Chase')]
    await app.unmount()
    return out
  }
  expect(await heights()).toEqual([66, 66])
  await clock.advance(61_000)
  await $.agent.spawn({ tool_use_id: 'tu-3', prompt: 'c', description: 'Write the notes', subagentType: 'crab-light' } as any)
  expect(await heights()).toEqual([26, 66])
  const term = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...PANEL } as any)
  const text = await allText(term)
  console.log(`terminal panel, one shrunk: ${text}`)
  // One time format all over the panel: 45s, 14m48s, 1h05m.
  expect(text).toMatch(/Rename the helpers✓≈\$0\.00 0s/)
  expect(text).not.toMatch(/\d:\d\d/)
  await term.unmount()
})

// ---- Phase 3: the walking crab, waiting on the person, sounds, the limits' pace, the gliding tag ----

const WORKING_BAND = { ...BAND, props: { ...BAND.props, isWorking: true } } as const
const svgWith = async (ui: any, mark: string) => (await ui.findAll({ type: 'Svg' })).find((s: any) => String(s.props.source).includes(mark))

test('at work the crab walks the free part of the row; asleep it keeps still', async ($, on) => {
  world(on)
  panes(on)
  await start($, on)
  const busy = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...WORKING_BAND } as any)
  const walk = await svgWith(busy, 'data-walk=')
  expect(String(walk?.props.source)).toContain('data-walk="think"')
  // The smoke behind it, and its clothes on the way.
  expect(await whole(busy, 'data-walk=')).toContain('class="sm0')
  expect(await whole(busy, 'data-walk=')).toContain('c-m-think walk')
  await busy.unmount()
  const idle = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(await svgWith(idle, 'data-walk=')).toBeUndefined()
  await idle.unmount()
})

test('a new mood sets the crab off from where it stood, never from the start', async ($, on) => {
  const { clock } = world(on)
  panes(on)
  // Mid-read, the row as the person sees it.
  let reading = ''
  on('tool.call', (async () => {
    const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...WORKING_BAND } as any)
    reading = await whole(ui, 'data-walk=')
    await ui.unmount()
    return { result: 'ok' }
  }) as any)
  on('turn.start', ((_$: unknown, e: any) => ({ turnId: e.turnId })) as any)
  await start($, on)
  await $.turn.start({ text: 'go', turnId: 'x' } as any)
  const first = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...WORKING_BAND } as any)
  const thinking = await whole(first, 'data-walk=')
  await first.unmount()
  expect(thinking).toContain('data-walk="think"')
  // Where the thinking crab stands 5 s in: its loop's stop 1 (it stops there from 14% to 50% of 16 s).
  const stop1Of = (src: string) => Number(src.match(/@keyframes mv\{0%\{transform:translateX\((\d+)px\)\}/)?.[1])
  const stop1 = stop1Of(thinking)
  // The first scene has no costume to change from.
  expect(thinking).not.toContain('@keyframes cin')
  await clock.advance(5000)
  await ($.tool as any).call({ tool: 'Read', tool_use_id: 'r1', file_path: '/a.ts' } as any)
  expect(reading).toContain('data-walk="analyze"')
  // It runs off from right where the thinking crab stood, not from the new loop's start,
  // and the new costume fades in.
  const way = Number(reading.match(/@keyframes rn\{from\{transform:translateX\((-?\d+)px\)\}/)?.[1])
  expect(stop1Of(reading) + way).toBe(stop1)
  expect(reading).toContain('@keyframes cin')
})

test("Claude's question turns the row amber until it is answered", async ($, on) => {
  const { clock } = world(on)
  panes(on)
  on('tool.call', (async () => {
    await clock.sleep(5000)
    return { result: 'answered' }
  }) as any)
  await start($, on)
  const asked = ($.tool as any).call({ tool: 'AskUserQuestion', tool_use_id: 'q1', questions: [{ question: 'Which style?' }] } as any)
  await clock.settle()
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...WORKING_BAND } as any)
  const wait = await svgWith(ui, 'data-wait=')
  expect(String(wait?.props.alt)).toMatch(/waiting for your answer/)
  expect(String(wait?.props.alt)).toContain('Which style?')
  await ui.unmount()
  await clock.advance(5000)
  await asked
  const after = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...WORKING_BAND } as any)
  expect(await svgWith(after, 'data-wait=')).toBeUndefined()
  await after.unmount()
})

test('a permission prompt that stands turns the row amber; in the terminal too', async ($, on) => {
  const { clock } = world(on)
  panes(on)
  // In a test nobody can answer an ask, so the engine's own check of a call turns
  // an ask into a deny at once: the call is let through, and the ask comes as a
  // query about it while it runs, as the mode's dialog would.
  on('tool.check', ((_$: unknown, e: any) => ({ decision: e.tool_use_id ? 'allow' : 'ask' })) as any)
  on('tool.call', (async () => {
    await clock.sleep(5000)
    return { result: 'ran' }
  }) as any)
  await start($, on)
  const ran = ($.tool as any).call({ tool: 'Bash', tool_use_id: 'b1', command: 'npm test' } as any)
  await clock.settle()
  await $.tool.check({ tool: 'Bash', input: { command: 'npm test' } } as any)
  await clock.advance(700)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...WORKING_BAND } as any)
  const text = await allText(ui)
  await ui.unmount()
  await clock.advance(5000)
  await ran
  expect(text).toMatch(/waiting for your permission/)
  expect(text).toContain('Bash: npm test')
})

test('sounds are off by default; /crabhud sound on plays the chime when Claude waits', async ($, on) => {
  const { clock } = world(on)
  panes(on)
  const played: string[] = []
  on('audio.play', ((_$: unknown, e: any) => {
    played.push(String(e.clip.asset))
    return { value: undefined }
  }) as any)
  on('tool.call', (async () => {
    await clock.sleep(1000)
    return { result: 'ok' }
  }) as any)
  await start($, on)
  const ask = (id: string) => ($.tool as any).call({ tool: 'AskUserQuestion', tool_use_id: id, questions: [{ question: 'Ok?' }] } as any)
  let p = ask('q1')
  await clock.advance(1000)
  await p
  expect(played).toEqual([])
  const r = await $.command.run({ command: 'crabhud', args: 'sound on' } as any)
  expect(String((r as any).text)).toContain('Sounds on')
  p = ask('q2')
  await clock.advance(1000)
  await p
  expect(played).toEqual(['sounds/wait.wav'])
})

// It walks the clock twenty minutes ahead, which takes a few seconds on its own.
test("the HUD shows how fast a limit fills, amber when it runs out before its reset", { timeoutMs: 15000 }, async ($, on) => {
  const { clock } = world(on)
  panes(on)
  await start($, on)
  await $.session.measure(measure)
  await clock.advance(20 * 60000)
  // 20 minutes later the 5-hour window went from 20% to 40%: +60%/h, out in 1h, before its reset.
  await $.session.measure(reading(40, 58))
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  const alt = await shown(ui)
  expect(alt).toContain('+60%/h')
  expect(alt).toContain('runs out in 1h')
  await ui.unmount()
})

test('/crabhud budget turns the cost amber past it, keeps the pick, and the open HUD sums today and the month', async ($, on) => {
  world(on, {}, new Map(), { language: 'en', expanded: true })
  panes(on)
  await start($, on)
  await $.session.measure(measure)
  const set = await $.command.run({ command: 'crabhud', args: 'budget 4' } as any)
  expect(set.text).toContain('$4.00')
  // The first reading is the baseline; what the chat spends after it counts for today.
  await $.session.measure({ ...measure, cost: { usd: 5 } })
  const app = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  const src = String((await hudSvg(app))?.props.source)
  // $5.00 is past $4: amber; the last line has the day's and month's spend and the budget.
  expect(src).toMatch(/fill="#E9A23B" font-weight="600">\$5\.00/)
  expect(src).toContain('today ≈$0.68 · month ≈$0.68 · budget $4.00')
  await app.unmount()
  const bad = await $.command.run({ command: 'crabhud', args: 'budget lots' } as any)
  expect(bad.text).toContain('not an amount')
  const off = await $.command.run({ command: 'crabhud', args: 'budget off' } as any)
  expect(off.text).toContain('No budget')
  const later = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(String((await hudSvg(later))?.props.source)).not.toMatch(/fill="#E9A23B" font-weight="600">\$5\.00/)
  await later.unmount()
})

test('a step forward makes the progress tag glide from where it was', async ($, on) => {
  const { clock } = world(on)
  panes(on)
  await start($, on)
  await ($.tool as any).call(PROGRESS)
  await clock.advance(5000)
  await ($.tool as any).call({ ...PROGRESS, done: 6 } as any)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(String((await progressRow(ui))?.props.source)).toContain('@keyframes bgp')
  await ui.unmount()
  await clock.advance(1000)
  const later = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(String((await progressRow(later))?.props.source)).not.toContain('@keyframes bgp')
  await later.unmount()
})

// ---- Portraits from data: a crabhud-portraits.json in a folder under ~/.claude/mods/ ----

const TEAM_PORTRAITS = JSON.stringify({
  crabhud: 1,
  groups: { prep: '#E46FB0' },
  portraits: {
    barista: {
      agents: ['barista-team'],
      color: '#8B5A2B',
      css: ['.la,.lb{animation:none}', '.cup{animation:blink 1s steps(1) infinite}', 'body{}</style><script>', '@import url(x)'],
      pixels: [
        [7, 10, 16, 12, '#D97757'],
        [9, 12, 2, 2, '#1F1E1D'],
        [7, 22, 2, 4, '#D97757', 'la'],
        [22, 14, 4, 5, 'role', 'fr cup'],
        [0, 0, 'x', 1, 'red'],
      ],
    },
    fable: { agents: ['other-fable'], color: '#000000', pixels: [] },
  },
})

async function teamCard($: any, on: any, files: Map<string, string>) {
  world(on, {}, files)
  panes(on)
  on('agent.spawn', () => ({ agentId: 'agent-1', model: 'claude-opus-5-5' }) as any)
  await start($, on)
  await $.agent.spawn({ tool_use_id: 'tu-1', prompt: 'brew', description: 'Brew the coffee', subagentType: 'barista-team' } as any)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...PANEL } as any)
  const source = await whole(ui, 'Brew')
  await ui.unmount()
  return source
}

test('a portraits file under ~/.claude/mods dresses its agents; its bad parts are left out', async ($, on) => {
  const source = await teamCard($, on, new Map([['/home/me/.claude/mods/my-team/crabhud-portraits.json', TEAM_PORTRAITS]]))
  expect(source).toContain('c-barista')
  expect(source).toContain('#8B5A2B')
  // Its motion, scoped to it; what could break out of the drawing never gets in.
  expect(source).toContain('.c-barista.run .cup{animation:blink')
  expect(source).not.toContain('<script>')
  expect(source).not.toContain('@import')
  // A costume of the mod's own is never replaced.
  expect(source).not.toContain('#000000')
})

test('without a portraits file every agent wears the plain crab', async ($, on) => {
  const source = await teamCard($, on, new Map())
  expect(source).toContain('c-other')
  expect(source).not.toContain('c-barista')
})

test("a portraits file's group colours colour the progress bar", async ($, on) => {
  world(on, {}, new Map([['/home/me/.claude/mods/my-team/crabhud-portraits.json', TEAM_PORTRAITS]]))
  panes(on)
  await start($, on)
  await ($.tool as any).call({ ...PROGRESS, groups: [{ name: 'Prep', steps: ['a', 'b'] }, ...PROGRESS.groups] } as any)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(String((await progressRow(ui))?.props.source)).toContain('#E46FB0')
  await ui.unmount()
})

// ---- Phase 5: the bar from Claude's own list or plan, the celebration, rings, the panel's numbers, status, demo ----

const rowOf = async (ui: any, title: string) => (await ui.findAll({ type: 'Svg' })).find((s: any) => String(s.props.alt).startsWith(`${title}:`))
// The engine beneath answering every tool: a task id for TaskCreate, a plan for ExitPlanMode.
function tools(on: any, plan = '') {
  let n = 0
  on('tool.call', ((_$: unknown, e: any) =>
    e.tool === 'TaskCreate' ? { result: { task: { id: String(++n), subject: e.subject } } } : e.tool === 'ExitPlanMode' ? { result: { plan } } : { result: 'ok' }) as any)
}

test("Claude's own task list draws the bar: the step in progress, short, on the tag", async ($, on) => {
  world(on)
  panes(on)
  tools(on)
  await start($, on)
  await ($.tool as any).call({
    tool: 'TodoWrite',
    tool_use_id: 't1',
    todos: [
      { content: 'Read the HUD code', status: 'completed', activeForm: 'Reading the HUD code' },
      { content: 'Draw the rings', status: 'in_progress', activeForm: 'Writing the ring drawing for the HUD' },
      { content: 'Run the tests', status: 'pending', activeForm: 'Running the tests' },
    ],
  } as any)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  const alt = String((await rowOf(ui, 'Tasks'))?.props.alt)
  expect(alt).toContain('Writing the ring · 1/3')
  await ui.unmount()
  // A skill's own bar (the progress tool) wins over the list.
  await ($.tool as any).call(PROGRESS)
  await ($.tool as any).call({ tool: 'TodoWrite', tool_use_id: 't2', todos: [{ content: 'Other', status: 'in_progress', activeForm: 'Other' }] } as any)
  const after = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(await progressRow(after)).toBeDefined()
  expect(await rowOf(after, 'Tasks')).toBeUndefined()
  await after.unmount()
})

test('TaskCreate and TaskUpdate draw the bar too; a deleted task leaves it', async ($, on) => {
  world(on)
  panes(on)
  tools(on)
  await start($, on)
  for (const subject of ['Sketch', 'Build', 'Check']) await ($.tool as any).call({ tool: 'TaskCreate', tool_use_id: subject, subject, description: subject } as any)
  await ($.tool as any).call({ tool: 'TaskUpdate', tool_use_id: 'u1', taskId: '1', status: 'completed' } as any)
  await ($.tool as any).call({ tool: 'TaskUpdate', tool_use_id: 'u2', taskId: '2', status: 'in_progress', activeForm: 'Building the bar' } as any)
  await ($.tool as any).call({ tool: 'TaskUpdate', tool_use_id: 'u3', taskId: '3', status: 'deleted' } as any)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(String((await rowOf(ui, 'Tasks'))?.props.alt)).toContain('Building the bar · 1/2')
  await ui.unmount()
})

test('an approved plan draws its steps on the bar; the answer that ends the turn finishes it', async ($, on) => {
  world(on)
  panes(on)
  tools(on, '# Plan: Ring HUD\n\nWhy we do it.\n\n1. **Draw** the rings — in SVG\n2. Update the tests\n3. README\n')
  on('turn.start', ((_$: unknown, e: any) => ({ turnId: e.turnId })) as any)
  on('turn.complete', () => ({ text: 'Done.' }) as any)
  await start($, on)
  await $.turn.start({ text: 'go', turnId: 'x' } as any)
  await ($.tool as any).call({ tool: 'ExitPlanMode', tool_use_id: 'p1', plan: '' } as any)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  const row = await rowOf(ui, 'Ring HUD')
  expect(String(row?.props.alt)).toContain('0/3')
  await ui.unmount()
  await $.turn.complete({ reason: 'answer', answer: 'Done.', turnId: 'x' } as any)
  const done = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(String((await rowOf(done, 'Ring HUD'))?.props.alt)).toContain('100%')
  await done.unmount()
})

test('at 100% the crab celebrates (and the fanfare plays with sounds on); a list bar then leaves on its own', async ($, on) => {
  const { clock } = world(on)
  panes(on)
  tools(on)
  const played: string[] = []
  on('audio.play', ((_$: unknown, e: any) => {
    played.push(String(e.clip.asset))
    return { value: undefined }
  }) as any)
  await start($, on)
  await $.command.run({ command: 'crabhud', args: 'sound on' } as any)
  const todos = (last: string) => [
    { content: 'One', status: 'completed', activeForm: 'One' },
    { content: 'Two', status: last, activeForm: 'Two' },
  ]
  await ($.tool as any).call({ tool: 'TodoWrite', tool_use_id: 'a', todos: todos('in_progress') } as any)
  await ($.tool as any).call({ tool: 'TodoWrite', tool_use_id: 'b', todos: todos('completed') } as any)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  const src = String((await rowOf(ui, 'Tasks'))?.props.source)
  expect(src).toContain('class="jp"')
  expect(src).toContain('@keyframes cf0')
  await ui.unmount()
  expect(played).toEqual(['sounds/finish.wav'])
  await clock.advance(3000)
  const later = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(String((await rowOf(later, 'Tasks'))?.props.source)).not.toContain('class="jp"')
  await later.unmount()
  await clock.advance(8000)
  const gone = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(await rowOf(gone, 'Tasks')).toBeUndefined()
  await gone.unmount()
})

test('while Claude answers, the row counts its actions and time beside the crab; the panel keeps them', async ($, on) => {
  const { clock } = world(on)
  panes(on)
  tools(on)
  on('turn.start', ((_$: unknown, e: any) => ({ turnId: e.turnId })) as any)
  await start($, on)
  await $.turn.start({ text: 'go', turnId: 'x' } as any)
  for (const id of ['r1', 'r2', 'r3']) await ($.tool as any).call({ tool: 'Read', tool_use_id: id, file_path: '/a.ts' } as any)
  await clock.advance(72_000)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...WORKING_BAND } as any)
  const walk = String((await svgWith(ui, 'data-walk='))?.props.source)
  expect(walk).toContain('3 actions · 1m12s')
  await ui.unmount()
  const pane = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...PANEL } as any)
  expect(await allText(pane)).toContain('This answer: 3 actions · 1m12s')
  await pane.unmount()
})

test('the closed HUD draws a ring per reading: in the app and in the terminal', async ($, on) => {
  world(on)
  panes(on)
  await start($, on)
  await $.session.measure(measure)
  const app = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  const src = String((await hudSvg(app))?.props.source)
  expect(src.match(/class="rt"/g)?.length).toBe(3)
  expect(src).toContain('class="rb"')
  await app.unmount()
  const term = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  await fit(term, { columns: 140, rows: 1, in: 'hud' })
  const line = await shown(term)
  // ctx 31% and 5h 20% are a quarter ring, 7d 58% a half.
  expect(line).toContain('◔')
  expect(line).toContain('◑')
  await term.unmount()
})

test("today's and this month's spend stay in the open HUD, not in the panel", async ($, on) => {
  const d = new Date(now)
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  // Another chat already spent $2.00 today.
  world(on, {}, new Map(), { language: 'en', spend: { days: { [day]: 2 }, last: { other: 2 } } })
  panes(on)
  await start($, on)
  // This chat stood at $4.32 when it opened (counted before), then spent 68 cents.
  await $.session.measure({ ...measure, cost: { usd: 5 } })
  const pane = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...PANEL } as any)
  const text = await allText(pane)
  expect(text).not.toContain('Today')
  expect(text).not.toContain('This month')
  await pane.unmount()
  // The open HUD sums them, over the chats.
  const hud = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...BAND } as any)
  await fit(hud, { columns: 100, rows: 6, in: 'hud' })
  await (hud as any).pointer({ type: 'down', x: 40, y: 0, button: 'left', in: 'hud' })
  const open = await shown(hud)
  expect(open).toContain('today ≈$2.68')
  expect(open).toContain('month ≈$2.68')
  await hud.unmount()
})

test('/crabhud status sums it all up as text', async ($, on) => {
  world(on)
  panes(on)
  await start($, on)
  await $.session.measure(measure)
  const r = (await $.command.run({ command: 'crabhud', args: 'status' } as any)) as any
  const text = String(r.text)
  expect(text).toContain('Model: Opus 5.5')
  expect(text).toContain('Context: 31%')
  expect(text).toContain('5-hour limit: 20%')
  expect(text).toContain('This chat: ≈$4.32')
  expect(text).toContain('Bar: none now')
  expect(text).toContain('Agents: none yet')
})

test('/crabhud demo plays sample bars and agents, then puts everything back', async ($, on) => {
  const { clock } = world(on)
  panes(on)
  await start($, on)
  await ($.tool as any).call(PROGRESS)
  const r = (await $.command.run({ command: 'crabhud', args: 'demo' } as any)) as any
  expect(String(r.text)).toContain('Demo')
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(String((await rowOf(ui, 'crabhud demo'))?.props.alt)).toContain('0/6')
  await ui.unmount()
  await clock.advance(9000)
  const mid = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(String((await rowOf(mid, 'crabhud demo'))?.props.alt)).toContain('3/6')
  expect(await svgWith(mid, 'data-wait=')).toBeDefined()
  await mid.unmount()
  const pane = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...PANEL } as any)
  expect(await allText(pane)).toContain('Draw the rings')
  await pane.unmount()
  await clock.advance(12_000)
  const end = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  expect(await rowOf(end, 'crabhud demo')).toBeUndefined()
  expect(await progressRow(end)).toBeDefined()
  await end.unmount()
  const after = await $.ui.mount({ plugin: 'crabhud', surface: 'terminal', ...PANEL } as any)
  expect(await allText(after)).not.toContain('Draw the rings')
  await after.unmount()
})

test('/crabhud theme dresses the app: a background apart from the bar, the palette the colors, the blur the frost, and the backdrop holds still', async ($, on) => {
  world(on)
  panes(on)
  const looks: any[] = []
  let cleared = 0
  on('theme.set', ((_$: unknown, e: any) => {
    looks.push(e)
    return { value: { isDrawn: true, requestId: 'look' } }
  }) as any)
  on('theme.clear', (() => {
    cleared++
    return { value: { isDrawn: false, reason: 'cleared' } }
  }) as any)
  await start($, on)
  // Off by default: nothing is sent at the start.
  expect(looks.length).toBe(0)

  const on1 = (await $.command.run({ command: 'crabhud', args: 'theme on' } as any)) as any
  expect(String(on1.text)).toContain('crabhud theme on')
  expect(looks.length).toBe(1)
  // By default the background follows the bar style, sharp: blur 4 at 55%, no tint of its own.
  expect(looks[0].backdrop.scene).toBe('crabhud-pixel-claude-2')
  expect(looks[0].backdrop.glass).toEqual({ blur: 4, opacity: 0.55 })
  expect(Object.keys(looks[0].colors).length).toBeGreaterThan(0)

  // A new style brings its scene along; the colors stay the palette's.
  await $.command.run({ command: 'crabhud', args: 'style glass' } as any)
  expect(looks.length).toBe(2)
  expect(looks[1].backdrop.scene).toBe('crabhud-glass-claude-2')
  expect(JSON.stringify(looks[1].colors)).toBe(JSON.stringify(looks[0].colors))

  // A palette changes the colors, by its id or its name, and the scene's name with them.
  const pal = (await $.command.run({ command: 'crabhud', args: 'palette mint' } as any)) as any
  expect(String(pal.text)).toContain('Mint on black')
  expect(looks.length).toBe(3)
  expect(looks[2].backdrop.scene).toBe('crabhud-glass-mint-2')
  expect(JSON.stringify(looks[2].colors)).not.toBe(JSON.stringify(looks[1].colors))
  expect(String(((await $.command.run({ command: 'crabhud', args: 'palette nope' } as any)) as any).text)).toContain('No palette')

  // The backdrop: the scene its name says, with crabs and no band or veil of its own (the app lays its veil),
  // the same drawing while a flow moves.
  const back = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', component: 'Backdrop', props: { scene: 'crabhud-glass-mint-2', plugin: 'crabhud' } } as any)
  const first = String((await back.findAll({ type: 'Svg' }))[0]?.props.source)
  expect(String((await back.findAll({ type: 'Svg' }))[0]?.props.alt)).toContain('Glass')
  expect(first).toContain('c-')
  expect(first).not.toContain('rdBand')
  expect(first).not.toContain('url(#bgVeil)')
  expect(first).not.toMatch(/fill="url\(#bg(GA|GB|GlowLow)\)"/)
  expect(first.length).toBeLessThan(131072)
  await ($.tool as any).call(PROGRESS)
  await ($.tool as any).call({ tool: PROGRESS.tool, done: 6 } as any)
  expect(String((await back.findAll({ type: 'Svg' }))[0]?.props.source)).toBe(first)
  await back.unmount()

  // A background of its own, apart from the bar: one of crabhud's or one of Handsher's,
  // which keeps his window's tone under the glass.
  await $.command.run({ command: 'crabhud', args: 'scene dots' } as any)
  expect(looks.at(-1).backdrop.scene).toBe('crabhud-dots-mint-2')
  const koi = (await $.command.run({ command: 'crabhud', args: 'scene Koi Pond' } as any)) as any
  expect(String(koi.text)).toContain('Koi Pond')
  expect(looks.at(-1).backdrop.scene).toBe('crabhud-hs-koiPond-2')
  expect(looks.at(-1).backdrop.glass.tint).toBeUndefined()
  expect(looks.at(-1).overrideColorScheme).toBe('dark')
  await $.command.run({ command: 'crabhud', args: 'scene clouds' } as any)
  expect(looks.at(-1).overrideColorScheme).toBe('light')
  const hs = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', component: 'Backdrop', props: { scene: 'crabhud-hs-clouds-2', plugin: 'crabhud' } } as any)
  expect(String((await hs.findAll({ type: 'Svg' }))[0]?.props.source)).not.toContain('rdBand')
  await hs.unmount()
  // Someone else's scene is left alone.
  const other = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', component: 'Backdrop', props: { scene: 'aw-clouds-4', plugin: 'ascii-wallpapers', glass: false } } as any)
  expect((await other.findAll({ type: 'Svg' })).length).toBe(0)
  await other.unmount()
  // No scene: the palette's colors alone.
  await $.command.run({ command: 'crabhud', args: 'scene none' } as any)
  expect(looks.at(-1).backdrop).toBeUndefined()
  expect(String(((await $.command.run({ command: 'crabhud', args: 'scene nope' } as any)) as any).text)).toContain('No background')
  // The blur, by its name.
  await $.command.run({ command: 'crabhud', args: 'scene auto' } as any)
  await $.command.run({ command: 'crabhud', args: 'blur medium' } as any)
  expect(looks.at(-1).backdrop.glass.blur).toBe(14)
  expect(String(((await $.command.run({ command: 'crabhud', args: 'blur nope' } as any)) as any).text)).toContain('No blur')

  const status = String(((await $.command.run({ command: 'crabhud', args: 'status' } as any)) as any).text)
  expect(status).toContain('theme on')
  expect(status).toContain('Follows the bar')
  expect(status).toContain('Medium')
  const off = (await $.command.run({ command: 'crabhud', args: 'theme off' } as any)) as any
  expect(String(off.text)).toContain('theme off')
  expect(cleared).toBe(1)
  // Off, a new style, palette, background or blur leaves the app's look alone.
  const sent = looks.length
  await $.command.run({ command: 'crabhud', args: 'style dots' } as any)
  await $.command.run({ command: 'crabhud', args: 'palette ocean' } as any)
  await $.command.run({ command: 'crabhud', args: 'scene moonlit' } as any)
  await $.command.run({ command: 'crabhud', args: 'blur light' } as any)
  expect(looks.length).toBe(sent)
})

test('the accent words take the strong level: the palette hue, readable on the page', async () => {
  // As in the approved table (the "Forte" column).
  expect(vivid(PALETTES.magenta.accent, 'dark')).toBe('#ef91fd')
  expect(vivid(PALETTES.magenta.accent, 'light')).toBe('#a604be')
  expect(vivid(PALETTES.claude.accent, 'dark')).toBe('#fdac91')
  expect(vivid(PALETTES.claude.accent, 'light')).toBe('#be3204')
  for (const id of PALETTE_IDS) {
    const a = PALETTES[id].accent
    expect(vivid(a, 'dark')).not.toBe(a)
    expect(vivid(a, 'light')).toMatch(/^#[0-9a-f]{6}$/)
  }
})

// ---- 3.3.0: the band end to end, the tag in whole words, the 7-day pace, the panel's top ----

test('on a Mac the band takes 8.8 px a column, and every row of it can shrink', async ($, on) => {
  const widthAt = async (home: string) => {
    world(on, { HOME: home }, new Map(), { language: 'en' })
    panes(on)
    await start($, on)
    await ($.tool as any).call(PROGRESS)
    const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
    const row = await progressRow(ui)
    // No size on the Svg: the app draws it at its own width, or narrower.
    expect(row.props.width).toBeUndefined()
    const art = await ui.find({ type: 'Box', key: 'crab-bar-row-art' })
    expect(art?.props.flexShrink).toBe(1)
    expect(art?.props.minWidth).toBe(0)
    const box = await ui.find({ type: 'Box', key: 'crab-bar-row' })
    expect(box?.props.flexWrap).toBe('nowrap')
    const w = hudSize(row).width
    await ui.unmount()
    return w
  }
  // 100 columns at 8.8 px, less 8: the bar has its own line, the buttons sit on the title's.
  expect(await widthAt('/Users/me')).toBe(872)
})

test('the bar names its groups whole or not at all, and the tag keeps the step whole', async ($, on) => {
  world(on, {}, new Map(), { language: 'en' })
  panes(on)
  await start($, on)
  await ($.tool as any).call({
    tool: 'mcp__crabhud__progress',
    title: 'A long title for a small job that goes on',
    done: 2,
    groups: [
      { name: 'Setup', steps: ['one', 'two'] },
      { name: 'Audit', steps: ['Manual changes and notes', 'check'] },
      { name: 'B-roll', steps: ['x'] },
      { name: 'Motion', steps: ['y', 'z'] },
      { name: 'Apply', steps: Array.from({ length: 7 }, (_, i) => `a${i}`) },
    ],
  } as any)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...BAND } as any)
  const src = String((await rowOf(ui, 'A long title for a small job that goes on'))?.props.source)
  // Away from a Mac (HOME under /home) the band counts 8 px a column: 800 less 8.
  expect(hudSize(await rowOf(ui, 'A long title for a small job that goes on')).width).toBe(792)
  // The title has its own line, whole, with the buttons at its right; the bar draws none.
  const title = (await ui.findAll({ type: 'Svg' })).find((x: any) => x.props.alt === 'A long title for a small job that goes on')
  expect(String(title?.props.source)).toContain('>A long title for a small job that goes on<')
  const head = await ui.find({ type: 'Box', key: 'crab-bar-head' })
  expect(head?.props.flexWrap).toBe('nowrap')
  expect(JSON.stringify(head)).toContain('crab-dismiss')
  // Every group gets its name under the bar now that it runs end to end.
  for (const n of ['Setup', 'B-roll', 'Motion', 'Apply']) expect(src).toContain(`>${n}<`)
  const texts = [...src.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map(m => m[1] ?? '')
  console.log(`bar texts: ${texts.join(' | ')}`)
  // Never a lone "…", nor a name cut to fewer than four letters.
  expect(texts.some(t => t === '…' || /^.{0,3}…$/.test(t))).toBe(false)
  // The group in progress, in bold with its count; the others by name alone.
  expect(src).toMatch(/font-weight="600"[^>]*>Audit 0\/2</)
  expect(texts).not.toContain('Setup 2/2')
  // The step on the tag, whole.
  expect(src).toContain('Manual changes and notes · 2/14')
  // The title has no dot before it, and the percent is gone from the drawing (the alt keeps it).
  expect(src).not.toMatch(/>\d+%</)
  expect(String((await rowOf(ui, 'A long title for a small job that goes on'))?.props.alt)).toMatch(/\d+%/)
  await ui.unmount()
})

test("the 7-day pace is the window's own average, and waits six hours", () => {
  const w = WORDS.en
  const t = Date.now()
  const week = 7 * 24 * 3600000
  // Open 3 days, 30% used: 10%/day, and it lasts past the reset (no "runs out").
  const calm = pace({ kind: 'seven_day', percent: 30, resetsAt: t + week - 3 * 24 * 3600000, rate: 9 }, t, w, false)
  expect(calm.rate).toBe('+10%/day')
  expect(calm.out).toBe('')
  // Open 2 days, 60% used: 30%/day runs out in 1d 8h, before the reset in 5 days.
  const fast = pace({ kind: 'seven_day', percent: 60, resetsAt: t + week - 2 * 24 * 3600000, rate: 1 }, t, w, false)
  expect(fast.rate).toBe('+30%/day')
  expect(fast.out).toBe('runs out in 1d 8h')
  // Under six hours old: no pace yet, whatever the last 90 minutes said.
  expect(pace({ kind: 'seven_day', percent: 5, resetsAt: t + week - 5 * 3600000, rate: 4 }, t, w, false).rate).toBe('')
  // The 5-hour window keeps the last 90 minutes.
  expect(pace({ kind: 'five_hour', percent: 20, resetsAt: t + 3600000, rate: 12 }, t, w, false).rate).toBe('+12%/h')
})

test('the panel: no tiles, the crew on the usage line, Collapse on the top row', async ($, on) => {
  world(on, {}, new Map(), { language: 'en' })
  panes(on)
  on('agent.spawn', () => ({ agentId: 'agent-1', model: 'claude-sonnet-5-5' }) as any)
  await start($, on)
  await ($.tool as any).call(PROGRESS)
  await $.agent.spawn({ tool_use_id: 'tu-1', prompt: 'a', description: 'Write the notes', subagentType: 'crab-light' } as any)
  const pane = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...PANEL } as any)
  const svgs = await pane.findAll({ type: 'Svg' })
  const all = svgs.map((x: any) => String(x.props.source)).join('')
  expect(all).not.toContain('class="tile"')
  // One agent, said in the singular.
  const usage = svgs.find((x: any) => String(x.props.source).includes('1 agent ·'))
  expect(usage).toBeDefined()
  // The tokens are read aloud only.
  expect(String(usage?.props.alt)).toContain('tokens')
  expect(String(usage?.props.source)).not.toContain('tokens')
  // The flow's title and Collapse share the first row.
  const head = await pane.find({ type: 'Box', key: 'head' })
  expect(head?.props.flexWrap).toBe('nowrap')
  expect(JSON.stringify(head)).toContain('Collapse')
  // The group's count sits right after its name.
  expect(all).toMatch(/>start<\/tspan><tspan[^>]*> 5\/8</)
  await pane.unmount()
})

// ---- What moves is a frame of its own, never a picture (see hooks/layers.ts) ----

const svgsOf = async (ui: any) => (await ui.findAll({ type: 'Svg' })) as any[]
const framesOf = async (ui: any) => (await svgsOf(ui)).filter(s => s.props.isInteractive)
const sources = (svgs: any[]) => svgs.map(s => String(s.props.source))

test('in the app nothing that keeps moving is drawn as a picture, in any style', async ($, on) => {
  world(on)
  panes(on)
  on('agent.spawn', () => ({ agentId: 'agent-1', model: 'claude-opus-5-5' }) as any)
  await start($, on)
  await $.session.measure(measure)
  await $.agent.spawn({ tool_use_id: 'tu-1', prompt: 'x', description: 'Cook the eggs', subagentType: 'crab-medium' } as any)
  await ($.tool as any).call({ tool: 'mcp__crabhud__step', done: 1, total: 4, agentId: 'agent-1' } as any)
  const check = async (what: string, view: any) => {
    const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...view } as any)
    const all = await svgsOf(ui)
    for (const s of all) {
      const src = String(s.props.source)
      if (s.props.isInteractive) {
        // The app sizes a frame by these props alone, and loads it anew when its alt changes.
        expect([what, s.props.alt, s.props.width > 0, s.props.height > 0]).toEqual([what, '', true, true])
        expect(src).toContain('animation:')
        expect(src).not.toContain('<text class="t"')
        // One animation to an element: two of one property on it keep the main thread busy.
        const lists = [...src.replace(/\([^()]*\)/g, '').matchAll(/animation:([^;}]*)/g)].map(m => m[1] ?? '')
        expect([what, lists.filter(l => l.includes(','))]).toEqual([what, []])
      } else expect([what, /animation:[^;}]*infinite/.test(src)]).toEqual([what, false])
    }
    await ui.unmount()
    return all.filter(s => s.props.isInteractive).length
  }
  for (const style of ALL_STYLES) {
    await $.command.run({ command: 'crabhud', args: `style ${style}` } as any)
    await ($.tool as any).call(PROGRESS)
    const bar = await check(`${style}: bar`, WORKING_BAND)
    const panel = await check(`${style}: panel`, PANEL)
    // The bar's crab and the spinner at least; the card's crab and its status dot.
    expect([style, bar >= 2, panel >= 2]).toEqual([style, true, true])
  }
})

test('a redraw keeps the frames: the clock, the note and the readings change the pictures only', async ($, on) => {
  const { clock } = world(on)
  panes(on)
  tools(on)
  on('turn.start', ((_$: unknown, e: any) => ({ turnId: e.turnId })) as any)
  await start($, on)
  await $.session.measure(measure)
  await $.turn.start({ text: 'go', turnId: 'x' } as any)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...WORKING_BAND } as any)
  const look = async () => ({ frames: await framesOf(ui), text: String((await svgWith(ui, 'data-walk='))?.props.source) })
  const before = await look()
  expect(before.frames.length >= 2).toBe(true)
  await clock.advance(7000)
  await ui.redraw()
  const after = await look()
  // The row's words moved on ("0s", then "7s"); its frames, their size and their order did not.
  expect(after.text === before.text).toBe(false)
  expect(after.frames.map((s: any) => s.props)).toEqual(before.frames.map((s: any) => s.props))
  await ui.unmount()
})

test("a subagent's step redraws its own card; the others wait for the panel's slower clock", async ($, on) => {
  const { clock } = world(on)
  panes(on)
  let n = 0
  on('agent.spawn', () => ({ agentId: `agent-${++n}`, model: 'claude-opus-5-5' }) as any)
  await start($, on)
  await $.agent.spawn({ tool_use_id: 'tu-1', prompt: 'a', description: 'Cook the eggs', subagentType: 'crab-medium' } as any)
  await $.agent.spawn({ tool_use_id: 'tu-2', prompt: 'b', description: 'Chase the test', subagentType: 'crab-heavy' } as any)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...PANEL } as any)
  const card = async (name: string) => String((await svgsOf(ui)).find(s => String(s.props.alt).startsWith(name))?.props.source)
  const [cook, chase, frames] = [await card('Cook'), await card('Chase'), sources(await framesOf(ui))]
  await clock.advance(3000)
  await ($.tool as any).call({ tool: 'mcp__crabhud__step', done: 0, total: 4, note: 'whisking', agentId: 'agent-1' } as any)
  await ui.redraw()
  expect(await card('Cook')).toContain('whisking')
  expect(cook).not.toContain('whisking')
  expect(await card('Chase')).toBe(chase)
  await clock.advance(3000)
  await ui.redraw()
  expect(await card('Chase')).toContain('5s')
  // The crabs went on through all of it.
  const crabs = (all: string[]) => all.filter(s => s.includes(' run"'))
  expect(crabs(sources(await framesOf(ui)))).toEqual(crabs(frames))
  await ui.unmount()
})

test('a card carries only its own styles', async ($, on) => {
  world(on)
  panes(on)
  on('agent.spawn', () => ({ agentId: 'agent-1', model: 'claude-opus-5-5' }) as any)
  await start($, on)
  await $.agent.spawn({ tool_use_id: 'tu-1', prompt: 'x', description: 'Cook the eggs', subagentType: 'crab-medium' } as any)
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...PANEL } as any)
  const src = await whole(ui, 'Cook')
  expect(src).toContain('.c-medium.run .egg{')
  expect(src).not.toContain('.c-heavy')
  expect(src).not.toContain('@keyframes scan')
  console.log(`card: ${src.length} characters in all`)
  expect(src.length < 10_000).toBe(true)
  await ui.unmount()
})

test("many subagents' numbers reach the panel together, on its clock; an ending brings its own at once", async ($, on) => {
  const { clock } = world(on)
  panes(on)
  let n = 0
  on('agent.spawn', () => ({ agentId: `agent-${++n}`, model: 'claude-opus-5-5' }) as any)
  on('turn.complete', () => ({ text: 'Done.' }) as any)
  on('turn.step', async function* (_$: unknown, e: any) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], usage: { model: 'claude-opus-5-5', input_tokens: 1000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }
  } as any)
  await start($, on)
  for (const [i, name] of ['Cook the eggs', 'Chase the test'].entries()) await $.agent.spawn({ tool_use_id: `tu-${i}`, prompt: 'x', description: name, subagentType: 'crab-medium' } as any)
  const step = async (agentId: string) => {
    for await (const _ of $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1, agentId } as any));
  }
  const ui = await $.ui.mount({ plugin: 'crabhud', surface: 'desktop', ...PANEL } as any)
  const card = async (name: string) => String((await svgsOf(ui)).find(s => String(s.props.alt).startsWith(name))?.props.source)
  await clock.advance(1000)
  const before = await card('Cook')
  for (let i = 0; i < 3; i++) await step('agent-1')
  await step('agent-2')
  // Three responses in, the card still stands as it was: nothing was drawn again for them.
  expect(await card('Cook')).toBe(before)
  await clock.advance(5000)
  await ui.redraw()
  const after = await card('Cook')
  expect(after === before).toBe(false)
  // Its cost is the three responses' sum ($4 per million in, 1000 tokens each).
  const cost = async (name: string) => Number((await card(name)).match(/≈\$([\d.]+)/)?.[1])
  expect(await cost('Cook')).toBe(0.01)
  // What waits when a subagent ends comes with its end, and nothing is counted twice.
  for (let i = 0; i < 5; i++) await step('agent-1')
  await $.turn.complete({ agentId: 'agent-1', reason: 'answer', answer: 'Done.', turnId: 'a1' } as any)
  await ui.redraw()
  expect(await cost('Cook')).toBe(0.03)
  await clock.advance(5000)
  await ui.redraw()
  expect(await cost('Cook')).toBe(0.03)
  // Woken up after it was done, it shows at work right away.
  await step('agent-1')
  await ui.redraw()
  expect((await svgsOf(ui)).some(s => String(s.props.alt).startsWith('Cook') && String(s.props.alt).endsWith('running'))).toBe(true)
  await ui.unmount()
})
