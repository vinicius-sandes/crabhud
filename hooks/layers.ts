// A drawing for the app, in layers: a still picture and, over it, what moves.
//
// The app draws an Svg as a picture, and a picture that moves makes the window
// lay out and paint the whole page again on every frame: with a long chat open,
// that alone keeps the app busy and everything in it slow. An `isInteractive`
// Svg is a frame of its own, and there a transform or an opacity moves without
// the page's help. A frame costs only when its source changes (the app then
// loads it anew), so whatever changes often, every text and number, stays in
// the still picture. Pure, no `$`.

/** What moves, by class. Each group is a frame of its own, so one that changes
 *  (a bar's step) does not start the others over. */
const GROUPS: RegExp[] = [
  // The ✻ while Claude works: its frame never changes.
  /^spin$/,
  // The crabs: `run` moves in place, `mv` walks the row.
  /^(?:run|rn|mv)$/,
  // The bars' lights, the rings, the status dots, the sign.
  /^(?:bt\d|bpu|bsw|bmv|rb|rs|live|wp)$/,
]
/** Moves behind the words: Ultracode's wave. */
const UNDER = /^uw$/
/** Pulses stay in the picture too, at their faintest, and the frame lights them
 *  up from there: while a frame loads, the bar keeps its fill. */
const PULSES = /^(?:bt\d|bpu|rb|live)$/
const PULSES_STILL = '.bt0,.bt1,.bt2,.bt3,.live{opacity:.3}.bpu{opacity:.35}.rb{opacity:.72}'
const PULSES_LIVE = ['btw', 'bpu', 'rb', 'p'].map(k => `@keyframes ${k}{0%,100%{opacity:1}50%{opacity:0}}`).join('')
/** Drawn over what moves (the percent tag over a sweep): in the picture and in the frame. */
const TOP = 'tg'

export type Layers = {
  /** Everything that holds still, with every text. */
  still: string
  /** The frames behind the picture, then the ones over it. */
  under: string[]
  over: string[]
}

type El = { tag: string; attrs: string; cls: string[]; kids: Node[] }
type Node = string | El

function parse(src: string): El {
  const root: El = { tag: '', attrs: '', cls: [], kids: [] }
  const open: El[] = [root]
  for (const m of src.matchAll(/<(\/?)([\w:-]+)([^>]*?)(\/?)>|[^<]+/g)) {
    const [text, close, tag, attrs = '', self] = m
    const at = open[open.length - 1] ?? root
    if (tag === undefined) {
      // Blank text matters only between words.
      if (text.trim() || at.tag === 'text' || at.tag === 'tspan') at.kids.push(text)
    } else if (close) open.pop()
    else {
      const el: El = { tag, attrs, cls: /\sclass="([^"]*)"/.exec(attrs)?.[1]?.split(/\s+/) ?? [], kids: [] }
      at.kids.push(el)
      if (!self) open.push(el)
    }
  }
  return root.kids.find((k): k is El => typeof k !== 'string') ?? root
}

const print = (n: Node): string =>
  typeof n === 'string' ? n : n.kids.length ? `<${n.tag}${n.attrs}>${n.kids.map(print).join('')}</${n.tag}>` : `<${n.tag}${n.attrs}/>`

const has = (el: El, re: RegExp): boolean => el.cls.some(c => re.test(c))
const moves = (el: El): boolean => GROUPS.some(g => has(el, g)) || has(el, UNDER)

/** The drawing without what moves; pulses stay. */
const still = (el: El): El => ({
  ...el,
  kids: el.kids.flatMap((k): Node[] => (typeof k === 'string' ? [k] : moves(k) && !has(k, PULSES) ? [] : [still(k)])),
})

/** Only what `group` moves, inside the elements that place it. */
const live = (el: El, group: RegExp): El | null => {
  let any = false
  const kids = el.kids.flatMap((k): Node[] => {
    if (typeof k === 'string') return []
    if (has(k, group)) {
      any = true
      return [k]
    }
    if (k.tag === 'defs' || k.cls.includes(TOP)) return [k]
    const inner = moves(k) ? null : live(k, group)
    if (inner) any = true
    return inner ? [inner] : []
  })
  return any ? { ...el, kids } : null
}

type Rule = { head: string; body: string; rules?: Rule[] }

const parsed = new Map<string, Rule[]>()
function parseCss(css: string): Rule[] {
  const known = parsed.get(css)
  if (known) return known
  const rules: Rule[] = []
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '')
  let from = 0
  for (let i = src.indexOf('{'); i >= 0; i = src.indexOf('{', from)) {
    let depth = 1
    let j = i + 1
    for (; j < src.length && depth; j++) depth += src[j] === '{' ? 1 : src[j] === '}' ? -1 : 0
    const head = src.slice(from, i).trim()
    const body = src.slice(i + 1, j - 1).trim()
    rules.push({ head, body, rules: head.startsWith('@media') ? parseCss(body) : undefined })
    from = j
  }
  if (parsed.size > 200) parsed.clear()
  parsed.set(css, rules)
  return rules
}

/** The rules the classes in `used` call for, and the keyframes those rules name. */
function prune(css: string, used: Set<string>, isStill: boolean): string {
  const names = new Set<string>()
  const keep = (rules: Rule[]): Rule[] =>
    rules.flatMap((r): Rule[] => {
      if (r.head.startsWith('@keyframes')) return [r]
      if (r.rules) {
        const inner = keep(r.rules)
        return inner.length ? [{ ...r, rules: inner }] : []
      }
      const head = r.head.split(',').filter(s => (s.match(/\.[a-zA-Z_][\w-]*/g) ?? []).every(c => used.has(c.slice(1)))).join(',')
      // A picture never moves for good: only what ends (a tag that glides, the confetti).
      const body = isStill ? r.body.replace(/animation:[^;]*\binfinite\b[^;]*;?/g, '') : r.body
      if (!head || !body) return []
      for (const m of body.matchAll(/animation(?:-name)?:([^;]*)/g)) for (const w of m[1]?.match(/[a-zA-Z_][\w-]*/g) ?? []) names.add(w)
      return [{ head, body }]
    })
  const kept = keep(parseCss(css))
  const last = new Map(kept.flatMap(r => (r.head.startsWith('@keyframes') ? [[r.head, r] as const] : [])))
  const text = (r: Rule): string => {
    if (r.rules) return `${r.head}{${r.rules.map(text).join('')}}`
    if (r.head.startsWith('@keyframes') && (last.get(r.head) !== r || !names.has(r.head.slice(10).trim()))) return ''
    return `${r.head}{${r.body}}`
  }
  return kept.map(text).join('')
}

/** One layer's source: its elements, and only the styles and definitions they use. */
function layer(el: El, css: string, isStill: boolean): string {
  const used = new Set<string>()
  const strip = (e: El): El => {
    e.cls.forEach(c => used.add(c))
    return { ...e, kids: e.kids.flatMap((k): Node[] => (typeof k === 'string' ? [k] : k.tag === 'style' ? [] : [strip(k)])) }
  }
  let root = strip(el)
  // Definitions nothing in the layer points at go; one may point at another, so until none does.
  for (let before = ''; ; ) {
    const text = print(root)
    if (text === before) break
    before = text
    const refs = new Set([...text.matchAll(/url\(#([^)]+)\)/g)].map(m => m[1]))
    const tidy = (e: El): El => ({
      ...e,
      kids: e.kids.flatMap((k): Node[] => {
        if (typeof k === 'string') return [k]
        const kid = k.tag === 'defs' ? { ...k, kids: k.kids.filter(d => typeof d !== 'string' && refs.has(/\sid="([^"]*)"/.exec(d.attrs)?.[1] ?? '')) } : tidy(k)
        return (kid.tag === 'defs' || kid.tag === 'g') && !kid.kids.length ? [] : [kid]
      }),
    })
    root = tidy(root)
  }
  const style = prune(css + (isStill ? PULSES_STILL : PULSES_LIVE), used, isStill)
  // The picture keeps the marks (`data-…`) that say what it is. Every layer sits at the
  // top left: they shrink together when the room is short.
  const attrs = isStill ? root.attrs : root.attrs.replace(/\sdata-[\w-]+="[^"]*"/g, '')
  return print({ ...root, attrs: `${attrs} preserveAspectRatio="xMinYMin meet"`, kids: [...(style ? [`<style>${style}</style>`] : []), ...root.kids] })
}

/** `src`, a whole `<svg>` this mod drew, as a still picture and its frames. */
export function layers(src: string): Layers {
  const root = parse(src)
  const css = [...src.matchAll(/<style>([\s\S]*?)<\/style>/g)].map(m => m[1]).join('\n')
  const frames = (groups: RegExp[]) => groups.map(g => live(root, g)).filter(el => el !== null).map(el => layer(el, css, false))
  return { still: layer(still(root), css, true), under: frames([UNDER]), over: frames(GROUPS) }
}
