// An Apple list's color, as the board data carries it (`lists[].color`: uppercase #RRGGBB in sRGB,
// or null), becomes the name of a --rk-list-* token in tokens.css. The value itself never reaches a
// style: the dot paints the host palette color the token derives.

// The host palette, each entry with the OKLCH hue of Apple's color of the same name. Apple's colors
// then land on their namesakes; the host swatches' own hues would not do that (its red sits at 12°
// and its orange at 40°, so Apple's red at 29° would read as orange).
const PALETTE = [
  { token: '--rk-list-red', hue: 29 },
  { token: '--rk-list-orange', hue: 63 },
  { token: '--rk-list-yellow', hue: 90 },
  { token: '--rk-list-green', hue: 147 },
  { token: '--rk-list-cyan', hue: 234 },
  { token: '--rk-list-blue', hue: 257 },
  { token: '--rk-list-purple', hue: 312 }
]
export const LIST_NEUTRAL = '--rk-list-neutral'
export const LIST_TOKENS = [...PALETTE.map(entry => entry.token), LIST_NEUTRAL]
// OKLCH chroma under which a color reads as gray. Apple's graphite list color is about 0.015.
const GRAY_CHROMA = 0.03

/** The --rk-list-* token nearest an Apple list color; the neutral token for gray, null or unreadable input. */
export function listColorToken(color) {
  const hex = typeof color === 'string' ? /^#([0-9a-f]{6})$/i.exec(color)?.[1] : null
  if (!hex) return LIST_NEUTRAL
  const { chroma, hue } = chromaAndHue(parseInt(hex, 16))
  if (chroma < GRAY_CHROMA) return LIST_NEUTRAL
  const apart = entry => {
    const d = Math.abs(entry.hue - hue) % 360
    return Math.min(d, 360 - d)
  }
  return PALETTE.reduce((best, entry) => (apart(entry) < apart(best) ? entry : best)).token
}

// sRGB to OKLCH chroma and hue (Björn Ottosson's OKLab matrices).
function chromaAndHue(rgb) {
  const linear = channel => {
    const v = channel / 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  const [r, g, b] = [(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255].map(linear)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const okA = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const okB = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  return { chroma: Math.hypot(okA, okB), hue: ((Math.atan2(okB, okA) * 180) / Math.PI + 360) % 360 }
}
