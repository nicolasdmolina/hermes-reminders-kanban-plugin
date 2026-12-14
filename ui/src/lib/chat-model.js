// The regular Hermes chat's model and effort pills, as words and rules (task chat parity, ticket
// 06). The popup's composer shows the task chat's model and level the way Desktop's composer
// shows a chat's: these are the host's own rules, ported where the SDK does not export them
// (apps/desktop/src/lib/model-status-label.ts, lib/reasoning-effort.ts and the composer's
// composer-utils.ts), so the two pills read the same on the same model.
// Contract: reminders_kanban/api/chat-model-contract.md.
import { classifyLinkError } from './task-link.js'

/**
 * Below this composer width the model pill is its chevron alone and the effort pill goes, as in
 * the regular chat (COMPOSER_COMPACT_PILL_PX, measured on the composer's own width). Below
 * MINIMAL_PX neither shows (COMPOSER_MINIMAL_PX). Native Desktop keeps these at its compact
 * control size: the touch growth is the browser host's, which has no pills here.
 */
export const COMPACT_PILL_PX = 560
export const MINIMAL_PX = 180

/** 'full' | 'compact' | 'none' for a composer `width` px wide. Not measured yet: 'full'. */
export function pillFit(width) {
  if (!(width > 0)) return 'full'
  if (width < MINIMAL_PX) return 'none'
  return width < COMPACT_PILL_PX ? 'compact' : 'full'
}

const PROVIDER_DISPLAY_NAMES = {
  anthropic: 'Anthropic Account',
  'claude-code': 'Anthropic OAuth: Required Extra Usage Credits to Use Subscription',
  'minimax-oauth': 'MiniMax',
  nous: 'Nous Portal',
  'openai-codex': 'ChatGPT or Codex Subscription',
  'qwen-oauth': 'Qwen Code',
  xai: 'xAI',
  'xai-oauth': 'xAI Grok'
}

export function providerDisplayName(provider) {
  const name = String(provider ?? '').trim()
  return PROVIDER_DISPLAY_NAMES[name.toLowerCase()] ?? name
}

const modelBaseId = model => {
  const trimmed = String(model ?? '').trim()
  return trimmed.slice(trimmed.lastIndexOf('/') + 1)
}

const VARIANT_TAGS = [
  [/-fast$/i, 'Fast'],
  [/-flash$/i, 'Flash'],
  [/-thinking$/i, 'Thinking'],
  [/-preview$/i, 'Preview'],
  [/-latest$/i, 'Latest']
]

const titleCase = text => text.replace(/\b\w/g, char => char.toUpperCase()).trim()

const VENDOR_CASING = [
  [/\bDeepseek\b/g, 'DeepSeek'],
  [/\bGlm\b/g, 'GLM'],
  [/\bMinimax\b/g, 'MiniMax'],
  [/\bOpenai\b/g, 'OpenAI'],
  [/\bErnie\b/g, 'ERNIE'],
  [/\bMimo\b/g, 'MiMo'],
  [/\bBge\b/g, 'BGE'],
  [/\bVl\b/g, 'VL'],
  [/\bIt\b/g, 'IT'],
  [/\bFp8\b/g, 'FP8'],
  [/\bAi\b/g, 'AI']
]

const PARAMETER_COUNT = /\b(a?)(\d+(?:\.\d+)?)b\b/gi

const vendorCased = text => VENDOR_CASING.reduce((cased, [pattern, name]) => cased.replace(pattern, name), text.replace(PARAMETER_COUNT, (_, prefix, size) => `${prefix.toUpperCase()}${size}B`))

function prettifyBase(base) {
  if (/^claude-/i.test(base)) {
    return vendorCased(
      titleCase(
        base
          .replace(/^claude-/i, '')
          .replace(/(\d)-(?=\d)/g, '$1.')
          .replace(/-/g, ' ')
      )
    )
  }
  if (/^gpt-/i.test(base)) return base.replace(/^gpt-/i, 'GPT-')
  if (/^gemini-/i.test(base)) return vendorCased(titleCase(base.replace(/^gemini-/i, 'Gemini ').replace(/-/g, ' ')))
  return vendorCased(titleCase(base.replace(/-/g, ' ')))
}

// A variant tag and a local build's quant, in either order.
function splitTrailingTags(base) {
  let variant = ''
  let quant = ''
  for (let progress = true; progress; ) {
    progress = false
    if (!variant) {
      const found = VARIANT_TAGS.find(([pattern]) => pattern.test(base))
      if (found) {
        variant = found[1]
        base = base.replace(found[0], '')
        progress = true
      }
    }
    if (!quant) {
      const match = base.match(/-(?:UD-)?(Q\d(?:_[A-Z0-9]+)*|IQ\d(?:_[A-Z0-9]+)*|F16|BF16)$/i)
      if (match) {
        quant = match[1].split('_')[0].toUpperCase()
        base = base.slice(0, -match[0].length).replace(/-(?:Instruct|Chat)(?:-\d{4})?$/i, '')
        progress = true
      }
    }
  }
  return { base, variant, quant }
}

/** A model id as a name and its grayed tags (the host's modelDisplayParts). */
export function modelDisplayParts(model) {
  let { base, variant, quant } = splitTrailingTags(modelBaseId(model))
  const tags = [variant, quant].filter(Boolean)
  const context = base.match(/\[(\d+[mk])\]$/i)
  if (context) {
    tags.push(context[1].toUpperCase())
    base = base.slice(0, -context[0].length)
  }
  base = base.replace(/-\d{8}$/, '')
  return { name: prettifyBase(base) || String(model ?? '').trim() || 'No model', tag: tags.join(' ') }
}

/** The model pill's label: the name, and after a dot its speed tag or else its variant (the
 *  host's formatModelPillLabel for a live chat). speed: { fast, tier } as the read reports them;
 *  caps: the catalog's capabilities for the model. */
export function modelPillLabel(model, speed = {}, caps = null) {
  const { name } = modelDisplayParts(model)
  const tag = String(model ?? '').trim() ? speedTag(speed, caps) || splitTrailingTags(modelBaseId(model)).variant : ''
  return tag ? `${name} · ${tag}` : name
}

/** The host's pillSpeedTag for a live chat: Fast or Ultrafast while the chat runs at that speed,
 *  unless the catalog says the model lacks it. Literal in the host too. */
export function speedTag({ fast = false, tier = '' } = {}, caps = null) {
  if (!fast) return ''
  if (tier === 'ultrafast') return caps?.ultrafast !== false ? 'Ultrafast' : ''
  return caps?.fast !== false ? 'Fast' : ''
}

/** The speed Hermes keeps on the chat, as a pick names it ('normal' | 'fast' | 'ultrafast'), from
 *  the read's `tier` (Hermes' service tier: 'priority' is Fast). A model switched to one whose
 *  route lacks the tier keeps it, with `fast` false: the menu offers the way back and a pick is
 *  judged by it (pickLanded), while the pill names a speed only where the turn runs at it. */
export const speedOf = settings => ({ priority: 'fast', ultrafast: 'ultrafast' })[settings?.tier] ?? 'normal'

/**
 * How the chat's model offers a Fast switch (the host's resolveFastControl, ticket 09): 'param'
 * where the route takes Hermes' speed switch (the catalog's `fast`; on: the chat keeps Fast),
 * 'variant' where Fast is a `-fast` sibling model to switch to, else 'none'. The way back from a
 * tier the route does not run is speedOptions' reset, never this switch.
 * providerModels: the ids the catalog lists for the chat's provider.
 */
export function fastControl(model, providerModels, paramSupported, fastOn) {
  if (paramSupported) return { kind: 'param', on: Boolean(fastOn) }
  if (/-fast$/i.test(model)) {
    const baseId = model.replace(/-fast$/i, '')
    return providerModels.includes(baseId) ? { kind: 'variant', baseId, fastId: model, on: true } : { kind: 'none' }
  }
  const fastId = `${model}-fast`
  if (providerModels.includes(fastId)) return { kind: 'variant', baseId: model, fastId, on: false }
  return { kind: 'none' }
}

/**
 * The effort menu's speed rows for the model the chat runs on now (ticket 09), from its catalog
 * capabilities (caps) and the speed the chat keeps (pillState's speed): fast (fastControl),
 * ultrafast (the catalog offers it) and reset, the kept speed that model does not run ('fast' or
 * 'ultrafast', else null), which "Use standard speed" takes back. The reset goes by the kept
 * tier's own support alone, so it shows beside a `-fast` sibling's switch, or beside Fast's where
 * only Ultrafast is missing. any: whether there is a speed row at all.
 */
export function speedOptions(model, providerModels, caps, speed) {
  const fast = fastControl(model, providerModels, Boolean(caps?.fast), speed === 'fast')
  const ultrafast = Boolean(caps?.ultrafast)
  const reset = (speed === 'fast' && !caps?.fast) || (speed === 'ultrafast' && !ultrafast) ? speed : null
  return { fast, ultrafast, reset, any: fast.kind !== 'none' || ultrafast || reset !== null }
}

/** Hermes' levels, weakest first ('none', thinking off, is the Thinking switch), and its own
 *  level where nothing names one (@hermes/shared REASONING_EFFORTS, DEFAULT_REASONING_EFFORT). */
export const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
export const DEFAULT_EFFORT = 'medium'

const SHORT = { none: 'Off', minimal: 'Min', low: 'Low', medium: 'Med', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra' }

const normal = value => String(value ?? '').trim().toLowerCase()
const isEffort = value => EFFORTS.includes(value)

/** A level the route does not send as picked ('ultra' sends 'max' on most routes), as Hermes
 *  reports it (wire); nothing is guessed here. null: sent as picked, or unknown. */
export function effortClamp(effort, wire) {
  const picked = normal(effort)
  const sent = normal(wire)
  if (!sent || sent === picked || !isEffort(picked) || !isEffort(sent)) return null
  return { effort: picked, wire: sent }
}

/** The effort pill's label: 'Med', or 'Ultra→Max' for a clamped level. */
export function effortLabel(effort, wire) {
  const clamp = effortClamp(effort, wire)
  if (clamp) return `${SHORT[clamp.effort]}→${SHORT[clamp.wire]}`
  const key = normal(effort)
  return key ? (SHORT[key] ?? effort) : ''
}

/** The level the menu marks: empty inherits `fallback`, 'none' marks nothing, and anything else
 *  Hermes does not list marks its own level. */
export function resolveEffort(effort, fallback = DEFAULT_EFFORT) {
  const value = normal(effort || fallback)
  if (value === 'none') return ''
  return isEffort(value) ? value : DEFAULT_EFFORT
}

/** Thinking is on unless a level says otherwise. */
export const thinkingOn = (effort, fallback = DEFAULT_EFFORT) => normal(effort || fallback) !== 'none'

/** What the two pills show for a chat read ({ model, provider, reasoning, wire, default }) with a
 *  pick still on its way (pending: { model?, provider?, reasoning?, speed? }) drawn over it: one this
 *  popup just sent, as the host paints a pick at once, or one Hermes keeps for the next turn
 *  (waitingPick). effort: the chat's level, else Hermes' own, else Hermes' built-in. */
/**
 * The pick Hermes keeps for the chat's next turn, as the read reports it (settings.pending:
 * { model, provider, reasoning, confirm }), to paint over what the chat runs on: { model?,
 * provider?, reasoning? }. Null when none waits, or when Hermes asked to confirm it as the turn
 * ended (confirm: its token): Hermes keeps no words for that question, so the popup drops the
 * pick and says so, and picking it again shows Hermes' own warning.
 */
export function waitingPick(settings) {
  const waiting = settings?.pending
  if (!waiting || waiting.confirm || !(waiting.model || waiting.reasoning)) return null
  return {
    ...(waiting.model ? { model: waiting.model, provider: waiting.provider ?? '' } : {}),
    ...(waiting.reasoning ? { reasoning: waiting.reasoning } : {})
  }
}

export function pillState(settings, pending = null) {
  const model = pending?.model ?? settings?.model ?? ''
  const provider = pending?.model ? (pending.provider ?? '') : (settings?.provider ?? '')
  const fallback = settings?.default || DEFAULT_EFFORT
  // A model picked without a level takes Hermes' level for it once it lands: the pill waits.
  const effortPending = Boolean(pending?.model && !pending.reasoning)
  const effort = (pending && 'reasoning' in pending && pending.reasoning) || settings?.reasoning || fallback
  // A new level, or one on its way, is sent as picked until Hermes says how the route sends it.
  const wire = pending?.model || pending?.reasoning ? '' : (settings?.wire ?? '')
  // A speed on its way is drawn as picked, as the host paints its switch at once. speed: the one
  // the chat keeps (speedOf); fast: whether the turn runs at it, for the pill's name.
  const speed = pending?.speed ?? speedOf(settings)
  const fast = pending?.speed ? speed !== 'normal' : Boolean(settings?.fast)
  const tier = pending?.speed ? { fast: 'priority', ultrafast: 'ultrafast' }[speed] ?? 'normal' : (settings?.tier ?? '')
  return { model, provider, effort, wire, fallback, effortPending, fast, speed, tier }
}

/** The host's words for the pills (t.shell.statusbar, t.shell.modelOptions, t.shell.modelMenu),
 *  in English where the host has none. */
export const MODEL_COPY = {
  modelTitle: (provider, model) => `Model · ${provider}: ${model}`,
  modelNone: 'none',
  switchModel: 'Switch model',
  refreshModels: 'Refresh models',
  options: 'Options',
  thinking: 'Thinking',
  fast: 'Fast',
  ultrafast: 'Ultrafast',
  useStandardSpeed: 'Use standard speed',
  effort: 'Effort',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra',
  sendsOnRoute: level => `sends ${level} on this route`,
  updateFailed: 'Model option update failed',
  modelSwitchFailed: 'Model switch failed',
  modelSwitchConfirmBody: 'This model switch needs confirmation.',
  pickDeferred: model => `${model} applies from your next message`,
  retry: 'Retry',
  readFailed: "Couldn't read this chat's model"
}

/** The model pill's name (its tooltip and what a screen reader says). */
export function modelPillTitle({ model, provider }, copy = MODEL_COPY) {
  return provider ? copy.modelTitle(providerDisplayName(provider), model || copy.modelNone) : copy.switchModel
}

/** The effort pill's name: 'Effort: Med', the route's own wording for a clamp, or 'Effort' while
 *  the level is not known yet. */
export function effortPillTitle({ effort, wire, effortPending }, copy = MODEL_COPY) {
  if (effortPending) return copy.effort
  const clamp = effortClamp(effort, wire)
  if (clamp) return `${copy.effort}: ${copy[clamp.effort]} (${copy.sendsOnRoute(copy[clamp.wire])})`
  return `${copy.effort}: ${effortLabel(effort, wire)}`
}

/** An effort menu row's words: its name, and the route's wording on the clamped one. */
export function effortRowLabel(level, clamp, copy = MODEL_COPY) {
  return clamp?.effort === level ? `${copy[level]} (${copy.sendsOnRoute(copy[clamp.wire])})` : copy[level]
}

const REFUSED = {
  closed: 'This task was checked off, so its chat keeps its model.',
  no_chat: 'This task has no chat to change.',
  gone: "This task's chat was deleted.",
  unavailable: "Couldn't reach Hermes. Nothing changed.",
  invalid: 'Hermes does not offer that.',
  sign_in: 'You were signed out.'
}
// Hermes' refusal codes that come back as its words, said plainly.
const HERMES_WORDS = { fast_unavailable: "Fast isn't available on this chat's model." }

/**
 * Whether a model read's answer (GET .../chat/model) says Hermes could not be reached for now
 * (refused `unavailable`, or `unavailable_owner`): no answer about the chat, so it is asked again,
 * as a request that failed is. Any other status is the chat's own answer.
 */
export function readUnreachable(answer) {
  return answer?.status === 'unavailable_owner' || (answer?.status === 'refused' && answer.reason === 'unavailable')
}

/** What the popup says of a pick no answer came for that the read after it does not have. */
export const PICK_UNANSWERED = "Hermes didn't answer. The pill shows what the chat runs on now."

/**
 * What a pick's answer (POST .../chat/model) means for the pills, or the error its request threw:
 * { phase: 'applied' | 'deferred' | 'confirm' | 'refused' | 'unconfirmed' | 'superseded',
 * message?, token?, chat?, problem? }. confirm: Hermes wants this model confirmed first, in its
 * words (message), and only a yes to that warning goes back, with its token and the chat that gave
 * it. problem: the words of a refusal (Hermes' own where it gave them). unconfirmed: no answer came
 * (Hermes' or the request's), so the pick may have landed: the read after it says (pickLanded).
 */
export function pickOutcome(answer, error = null) {
  if (error) {
    const kind = classifyLinkError(error)
    if (kind === 'superseded') return { phase: 'superseded' }
    return kind === 'sign_in' ? { phase: 'refused', problem: REFUSED.sign_in } : { phase: 'unconfirmed' }
  }
  const status = answer?.status
  if (status === 'applied' || status === 'deferred') return { phase: status }
  if (status === 'refused' && answer.reason === 'unconfirmed') return { phase: 'unconfirmed' }
  if (status === 'confirm') return { phase: 'confirm', message: answer.message || '', token: answer.token || '', chat: answer.chat || '' }
  if (status === 'refused' && answer.reason === 'failed' && answer.message) return { phase: 'refused', problem: HERMES_WORDS[answer.message] ?? answer.message }
  return { phase: 'refused', problem: REFUSED[answer?.reason] ?? REFUSED[status] ?? "Couldn't change it. Try again." }
}

/**
 * Where a pick no answer came for stands by the read after it (settings, as GET .../chat/model
 * reports them): 'applied' when the chat runs on it, 'deferred' when Hermes keeps it for the next
 * turn, else null (not there, or a waiting model Hermes asks to confirm). pick: what was sent,
 * { model?, provider?, reasoning? } or { speed }, which Hermes applies at once or not at all.
 */
export function pickLanded(settings, pick) {
  if (!settings) return null
  if (pick.speed) return speedOf(settings) === pick.speed ? 'applied' : null
  const is = held => Boolean(held) && (!pick.model || (held.model === pick.model && (held.provider ?? '') === (pick.provider ?? ''))) && (!pick.reasoning || held.reasoning === pick.reasoning)
  if (is(settings)) return 'applied'
  return is(waitingPick(settings) && settings.pending) ? 'deferred' : null
}

/**
 * The picks made for each task (owner, link, occurrence), in any popup this Desktop window opened.
 * newest: the pick no later one replaced, whose notices show. live: the pick whose warning may
 * still open the host's dialog. Desktop shows one confirm at a time and a new one dismisses the
 * open one, so a popup that closes, and a read that names another chat for the task, take that
 * from every pick made so far (quiet). A task's entry goes once its newest pick settles; an older
 * pick settling leaves a newer one's alone.
 */
export function createPickLedger() {
  const entries = new Map()
  let made = 0
  return {
    start(own) {
      made += 1
      entries.set(own, { newest: made, live: made })
      return made
    },
    newest: (own, mine) => entries.get(own)?.newest === mine,
    live: (own, mine) => entries.get(own)?.live === mine,
    quiet(own) {
      const entry = entries.get(own)
      if (entry) entries.set(own, { ...entry, live: 0 })
    },
    settled(own, mine) {
      if (entries.get(own)?.newest === mine) entries.delete(own)
    },
    get size() {
      return entries.size
    }
  }
}
