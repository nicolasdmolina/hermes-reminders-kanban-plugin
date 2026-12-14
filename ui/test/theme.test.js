// Every plugin color must follow the active Hermes theme: feature code may use host --ui-* / --dt-*
// tokens and the derived --rk-* tokens from src/theme/tokens.css, never a literal color.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('../src', import.meta.url))
// CSS Color 4 named colors (plus the system keywords that paint a fixed color).
const NAMED = new Set(
  `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood
  cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray
  darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen
  darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue
  firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew
  hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan
  lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray
  lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue
  mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred
  midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid
  palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple
  rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue
  slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow
  yellowgreen canvas canvastext linktext visitedtext activetext buttonface buttontext buttonborder field fieldtext
  highlight highlighttext selecteditem selecteditemtext mark marktext graytext accentcolor accentcolortext`.split(/\s+/)
)
const FUNCTIONS = [
  [/#[0-9a-f]{3,8}\b/gi, 'hex color'],
  [/\b(?:rgba?|hsla?|hwb|lab|lch)\(/gi, 'color function'],
  [/(?<![\w-])color\((?!from\b)/gi, 'literal color()'],
  [/\b(?:oklch|oklab)\((?!from\b)/gi, 'literal oklch/oklab (derive with `oklch(from var(--token) ...)` instead)']
]

const files = dir =>
  readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? files(join(dir, entry.name)) : /\.(css|jsx?|tsx?)$/.test(entry.name) ? [join(dir, entry.name)] : []
  )
const strip = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

/** Literal colors in one file's text: functions anywhere, named colors in CSS values or JS strings. */
export function literalColors(text, css) {
  const found = []
  const clean = strip(text)
  for (const [pattern, kind] of FUNCTIONS) for (const match of clean.matchAll(pattern)) found.push(`${kind} "${match[0]}"`)
  // CSS: every declaration value (custom properties included). JS: inline style values (a color
  // property's string, or a one-word string such as a '--rk-tone' value); other strings are copy.
  const values = css
    ? [...clean.matchAll(/[\w-]+\s*:\s*([^;{}]+)/g)].map(m => [m[1], true])
    : [
        ...[...clean.matchAll(/['"]?(?:--[\w-]+|[\w-]*(?:color|background|border|outline|fill|stroke|shadow)[\w-]*)['"]?\s*:\s*(['"`])((?:(?!\1).)*)\1/gi)].map(m => [m[2], true]),
        ...[...clean.matchAll(/(['"`])((?:(?!\1).)*)\1/g)].map(m => [m[2], false])
      ]
  for (const [value, styled] of values) {
    // Drop token names but keep var() fallbacks, which paint when the token is missing.
    const words = value.replace(/var\(\s*--[\w-]+\s*,?/g, ' ').match(/(?<![\w-])[a-z]+(?![\w-(])/gi) ?? []
    for (const word of words) if (NAMED.has(word.toLowerCase()) && (styled || words.length === 1)) found.push(`named color "${word}" in "${value.trim()}"`)
  }
  return found
}

test('ui/src has no literal colors', () => {
  const found = files(SRC).flatMap(file => literalColors(readFileSync(file, 'utf8'), file.endsWith('.css')).map(f => `${file.slice(SRC.length + 1)}: ${f}`))
  assert.deepEqual(found, [], 'use host tokens or the derived --rk-* tokens in src/theme/tokens.css')
})

test('the guard catches every literal form and allows token derivations', () => {
  const css = `.a { color: #60a5fa; --rk-tone: red; background: rebeccapurple; border-color: color(display-p3 1 0 0);
    outline-color: rgb(0 0 0); fill: oklch(0.5 0.1 10); }`
  assert.equal(literalColors(css, true).length, 6)
  const ok = `.b { color: var(--ui-yellow); --rk-x: oklch(from var(--ui-blue) min(l, 0.6) c h); background: color-mix(in srgb, var(--ui-green) 8%, transparent); border: 1px solid currentColor; text-align: left; display: grid; }`
  assert.deepEqual(literalColors(ok, true), [])
  assert.ok(literalColors(`style={{ '--rk-tone': 'red' }}`, false).length >= 1)
  assert.ok(literalColors(`style={{ border: "1px solid red" }}`, false).length >= 1)
  assert.equal(literalColors(`.a { color: var(--missing, red) }`, true).length, 1)
  assert.deepEqual(literalColors(`const label = 'Gold plan'; const tone = 'var(--rk-agent)'`, false), [])
})

test('derived tokens start from host tokens only', () => {
  const tokens = strip(readFileSync(join(SRC, 'theme', 'tokens.css'), 'utf8'))
  const referenced = [...tokens.matchAll(/var\((--[\w-]+)/g)].map(m => m[1])
  assert.deepEqual(referenced.filter(name => !/^--(?:ui|dt|rk)-|^--foreground$/.test(name)), [])
  // Every derived ink is bounded for readability, and the bounds exist for each surface and mode.
  const derived = [...tokens.matchAll(/(--rk-[\w-]+):\s*oklch\(from[^;]*;/g)]
  assert.ok(derived.length > 0)
  for (const [declaration, name] of derived) assert.match(declaration, /clamp\(var\(--rk-(ink|mark)-lo\), l, var\(--rk-\1-hi\)\)/, name)
  for (const selector of [
    ':root',
    ':root.dark',
    '.rk-card,\n.rk-rail,\n.rk-column-count,\n.rk-snooze-clock,\n.rk-snoozed-toggle,\n.rk-snoozed-row',
    ':root.dark .rk-card,\n:root.dark .rk-rail,\n:root.dark .rk-column-count,\n:root.dark .rk-snooze-clock,\n:root.dark .rk-snoozed-toggle,\n:root.dark .rk-snoozed-row',
    '.rk-row,\n.rk-list-head',
    ':root.dark .rk-row,\n:root.dark .rk-list-head',
    '.rk-pill,\n.rk-meta-pill,\n.rk-user-bubble,\n.rk-composer,\n.rk-tl-notice,\n.rk-file-tile',
    ":root.dark .rk-pill,\n:root.dark .rk-meta-pill,\n:root.dark .rk-user-bubble,\n:root.dark .rk-composer,\n:root.dark .rk-tl-notice,\n:root.dark .rk-file-tile,\n.rk-dash[data-mode='dark'] .rk-pill,\n.rk-dash[data-mode='dark'] .rk-meta-pill,\n.rk-dash[data-mode='dark'] .rk-user-bubble,\n.rk-dash[data-mode='dark'] .rk-composer,\n.rk-dash[data-mode='dark'] .rk-tl-notice,\n.rk-dash[data-mode='dark'] .rk-file-tile",
    ".rk-view-trigger,\n.rk-view-action,\n.rk-lists-trigger,\n.rk-list-toggle,\n.rk-layout-switch,\n.rk-header [data-rk-new],\n.rk-notice-actions > button,\n.rk-card-actions > button,\n.rk-agent-actions > button[data-variant='secondary']",
    ":root.dark .rk-view-trigger,\n:root.dark .rk-view-action,\n:root.dark .rk-lists-trigger,\n:root.dark .rk-list-toggle,\n:root.dark .rk-layout-switch,\n:root.dark .rk-header [data-rk-new],\n:root.dark .rk-notice-actions > button,\n:root.dark .rk-card-actions > button,\n:root.dark .rk-agent-actions > button[data-variant='secondary']"
  ]) {
    const block = new RegExp(`(^|\\n)${selector.replace(/[.\[\]]/g, '\\$&').replace(/\n/g, '\\n')} \\{([^}]*)\\}`).exec(tokens)?.[2] ?? ''
    for (const bound of ['--rk-ink-lo', '--rk-ink-hi', '--rk-ink-c', '--rk-mark-lo', '--rk-mark-hi']) assert.match(block, new RegExp(`${bound}:`), `${selector} ${bound}`)
  }
})

test("the task dialog's quiet host buttons take the plugin's bounded ink (ticket 218)", () => {
  // Hermes's text and ghost buttons fall under 4.5:1 in some themes; these sit in the plugin's dialog.
  const panel = readFileSync(join(SRC, 'task-link', 'TaskPanel.jsx'), 'utf8')
  const css = strip(readFileSync(join(SRC, 'task-link', 'task-link.css'), 'utf8'))
  for (const [name, label] of [['rk-tl-details-toggle', 'Notes and details'], ['rk-tl-open', 'Open in Hermes']]) {
    assert.match(panel, new RegExp(`<Button[^<]*className="${name}"[^<]*>\\s*${label}`), label)
    assert.match(css, new RegExp(`\\.${name}[^{]*\\{\\s*color: var\\(--rk-text-secondary\\);`), label)
    assert.match(css, new RegExp(`\\.${name}:hover[^{]*\\{\\s*color: var\\(--rk-text-primary\\);`), `${label} on hover`)
  }
})

test("a link in a Hermes message takes the plugin's bounded link ink (#243)", () => {
  // The host draws a message's Markdown, and its link ink is not checked against the task dialog:
  // 1.35:1 in Cyberpunk light, 2.5 to 3.28:1 in Slate, Mono, Ember and Midnight light.
  const css = strip(readFileSync(join(SRC, 'task-link', 'task-link.css'), 'utf8'))
  assert.match(css, /\.rk-msg-prose \.aui-md a \{\s*color: var\(--rk-agent-text\);/)
})

test('every host control the plugin draws paints a readable ink, disabled ones too (#231)', () => {
  // The host's inks are not checked against the surface under them, and it fades a disabled control
  // to half opacity: 1.24 to 4.23:1 before this. theme/controls.css keeps the host's own ink and
  // moves its luminance only where it falls under 4.5:1, so it must cover every control the plugin
  // draws, at zero specificity on plugin surfaces.
  const styles = readFileSync(join(SRC, 'styles.js'), 'utf8')
  assert.match(styles, /const sheets = \[tokens, controls\]/, 'controls.css mounts right after the tokens, before feature sheets')
  const css = strip(readFileSync(join(SRC, 'theme', 'controls.css'), 'utf8'))
  const rules = [...css.matchAll(/([^{}]+)\{((?:[^{}]|\{[^}]*\})*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }))
  const SCOPE = /^:where\(\[class\^='rk-'\], \[class\*=' rk-'\]\)\s/m
  const jsx = files(SRC).filter(file => /\.jsx$/.test(file)).map(file => readFileSync(file, 'utf8'))
  const variants = new Set(
    jsx.flatMap(text =>
      [...text.matchAll(/<Button\b([^>]*)>/g)].flatMap(([, attrs]) => {
        const variant = /\bvariant=(?:"(\w+)"|\{([^}]*)\})/.exec(attrs)
        if (!variant) return ['default']
        if (variant[1]) return [variant[1]]
        const named = [...variant[2].matchAll(/'(\w+)'/g)].map(m => m[1])
        return /\bundefined\b/.test(variant[2]) ? [...named, 'default'] : named
      })
    )
  )
  assert.ok(variants.has('ghost') && variants.has('secondary') && variants.has('default'))
  const readable = rules.find(r => /--rk-readable:/.test(r.body))
  assert.ok(readable, 'one rule builds the readable ink')
  assert.match(readable.selector, SCOPE)
  // A host trigger (menu, dialog, tooltip) renames the button's data-slot, so triggers count too.
  for (const slot of ["[data-slot='button']", "[data-slot$='-trigger'][data-variant]", 'input', 'textarea', "[data-slot='select-trigger']"]) {
    assert.ok(readable.selector.includes(slot), `the readable ink is built for ${slot}`)
  }
  for (const variant of variants) {
    const rule = rules.find(r => r.selector.includes(`[data-variant='${variant}']`) && !/:disabled|:hover/.test(r.selector) && /(^|;)\s*color:/.test(r.body))
    assert.ok(rule, `no ink for the host's ${variant} button on plugin surfaces`)
    assert.match(rule.selector, SCOPE, `${variant}: scoped to plugin surfaces`)
    assert.match(rule.selector, /\) :where\(:is\(\[data-slot='button'\], \[data-slot\$='-trigger'\]\)/, `${variant}: zero specificity, triggers included`)
    assert.match(rule.body, /--rk-host-ink: var\(--(?:ui|dt)-[\w-]+\);/, `${variant}: the host's own ink`)
    assert.match(rule.body, /color: var\(--rk-readable\);/, `${variant}: made readable`)
  }
  // The fills Hermes paints (button.tsx) ride along: the primary's own, and a hovered button's.
  assert.ok(rules.some(r => r.selector.includes("[data-variant='default']") && !/:hover|:disabled/.test(r.selector) && /--rk-host-fill: var\(--dt-primary\);/.test(r.body)), 'the primary fill')
  assert.ok(rules.some(r => r.selector.includes("[data-variant='default']:hover") && /--rk-host-fill: color-mix\(in srgb, var\(--dt-primary\) 90%, transparent\);/.test(r.body)), 'the hovered primary fill')
  assert.ok(rules.some(r => /:hover\)$/.test(r.selector) && r.selector.includes("[data-variant='ghost']") && /--rk-host-fill: var\(--chrome-action-hover\);/.test(r.body)), 'the hovered quiet fill')
  const disabled = rules.find(r => r.selector.endsWith(":is([data-slot='button'], [data-slot$='-trigger'][data-variant]):disabled"))
  assert.ok(disabled, 'a rule for every disabled host button, inside a trigger too')
  assert.match(disabled.body, /opacity: 1;/)
  assert.match(disabled.body, /color: var\(--rk-readable\);/)
  // A highlighted menu row: Hermes's own :focus rule is unlayered, so this one matches its weight,
  // and a feature that repaints the row names its fill.
  assert.ok(readable.selector.includes("[data-slot='dropdown-menu-item']"), 'the readable ink is built for menu rows')
  const row = rules.find(r => r.selector.endsWith(":is([data-slot='dropdown-menu-item']):is(:focus, [data-highlighted])"))
  assert.ok(row, 'a rule for a highlighted menu row')
  assert.match(row.selector, SCOPE)
  assert.match(row.body, /--rk-host-ink: var\(--ui-text-primary\);/)
  assert.match(row.body, /--rk-host-fill: var\(--ui-bg-tertiary\);/)
  assert.match(row.body, /color: var\(--rk-readable\);/)
  for (const file of files(SRC).filter(file => file.endsWith('.css'))) {
    for (const [, selector, body] of strip(readFileSync(file, 'utf8')).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (/\[data-highlighted\]/.test(selector) && /(^|;)\s*background:/.test(body)) {
        assert.match(body, /--rk-host-fill:[^;]+;\s*background: var\(--rk-host-fill\);/, `${file.slice(SRC.length + 1)}: a highlighted row names its fill`)
      }
    }
  }

  // Fields: Input, Textarea, the Select trigger, and the board's search.
  const slots = new Set(
    jsx.flatMap(text => [...text.matchAll(/<(Input|Textarea|SelectTrigger)\b/g)].map(([, name]) => ({ Input: 'input', Textarea: 'textarea', SelectTrigger: 'select-trigger' })[name]))
  )
  assert.ok(slots.has('input') && slots.has('textarea'))
  for (const slot of slots) {
    const ink = rules.find(r => r.selector.includes(`[data-slot='${slot}']`) && /--rk-host-ink: var\(--dt-muted-foreground\);/.test(r.body))
    assert.ok(ink, `${slot}: the host's muted ink for its hint`)
    const hint = rules.find(r => r.selector.includes(`[data-slot='${slot}']`) && /::placeholder|\[data-placeholder\]/.test(r.selector))
    assert.ok(hint, `no hint ink for the host's ${slot} on plugin surfaces`)
    assert.match(hint.selector, SCOPE, `${slot}: scoped to plugin surfaces`)
    assert.match(hint.body, /color: var\(--rk-readable\);/, `${slot}: a readable hint`)
    const off = rules.find(r => r.selector.includes(`[data-slot='${slot}']`) && r.selector.endsWith(':disabled'))
    assert.ok(off, `no rule for a disabled ${slot}`)
    assert.match(off.body, /opacity: 1;/)
    assert.match(off.body, /color: var\(--rk-readable\);/)
  }
  const page = strip(readFileSync(join(SRC, 'page', 'page.css'), 'utf8'))
  assert.match(page, /\.rk-search \{[^}]*opacity: 1;/, 'the board search is not faded')
  assert.match(page, /\.rk-search input::placeholder \{\s*color: var\(--rk-readable\);/, 'the board search hint is readable')
})
