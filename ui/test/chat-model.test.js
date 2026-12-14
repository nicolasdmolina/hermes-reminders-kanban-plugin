// The task chat's model and effort pills as words and rules (ticket 06): the regular chat's own,
// ported from apps/desktop/src/lib/model-status-label.ts and lib/reasoning-effort.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { COMPACT_PILL_PX, createPickLedger, DEFAULT_EFFORT, effortClamp, effortLabel, effortPillTitle, effortRowLabel, EFFORTS, fastControl, MINIMAL_PX, modelDisplayParts, modelPillLabel, modelPillTitle, pickLanded, pickOutcome, pillFit, pillState, providerDisplayName, resolveEffort, speedOf, speedOptions, speedTag, thinkingOn, waitingPick } from '../src/lib/chat-model.js'

test('the model pill names a model as the regular chat does', () => {
  const cases = {
    'claude-sonnet-5-5': 'Sonnet 5.5',
    'anthropic/claude-opus-5-5': 'Opus 5.5',
    'claude-haiku-4-5-20251001': 'Haiku 4.5',
    'claude-opus-4-8-fast': 'Opus 4.8 · Fast',
    'claude-sonnet-5[1m]': 'Sonnet 5',
    'gpt-5.2-codex': 'GPT-5.2-codex',
    'gemini-2.5-pro': 'Gemini 2.5 Pro',
    'gemini-3-flash-preview': 'Gemini 3 Flash · Preview',
    'glm-5.2': 'GLM 5.2',
    'deepseek-v4.1-flash': 'DeepSeek V4.1 · Flash',
    'qwen3-235b-a22b': 'Qwen3 235B A22B',
    'Qwen3-8B-Instruct-UD-Q4_K_XL': 'Qwen3 8B',
    'hermes-default': 'Hermes Default',
    '': 'No model'
  }
  for (const [model, label] of Object.entries(cases)) assert.equal(modelPillLabel(model), label, model)
  // The tags the catalog rows show beside the name: a quant and a context window too.
  assert.deepEqual(modelDisplayParts('claude-sonnet-5[1m]'), { name: 'Sonnet 5', tag: '1M' })
  assert.deepEqual(modelDisplayParts('Qwen3-8B-Instruct-UD-Q4_K_XL-flash'), { name: 'Qwen3 8B', tag: 'Flash Q4' })
})

test('the model pill is named for its provider and model, as the regular chat names it', () => {
  assert.equal(modelPillTitle({ model: 'claude-sonnet-5-5', provider: 'anthropic' }), 'Model · Anthropic Account: claude-sonnet-5-5')
  assert.equal(modelPillTitle({ model: 'hermes-default', provider: 'nous' }), 'Model · Nous Portal: hermes-default')
  assert.equal(modelPillTitle({ model: '', provider: 'openrouter' }), 'Model · openrouter: none')
  assert.equal(modelPillTitle({ model: 'x', provider: '' }), 'Switch model')
  assert.equal(providerDisplayName(' XAI-OAuth '), 'xAI Grok')
})

test('the effort pill shows the short level, a clamp as both ends, and waits while unknown', () => {
  assert.deepEqual(EFFORTS, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
  const short = Object.fromEntries(['none', ...EFFORTS].map(level => [level, effortLabel(level)]))
  assert.deepEqual(short, { none: 'Off', minimal: 'Min', low: 'Low', medium: 'Med', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra' })
  assert.equal(effortLabel('ultra', 'max'), 'Ultra→Max')
  assert.equal(effortLabel('high', 'high'), 'High')
  assert.equal(effortClamp('ultra', ''), null) // the route's level unknown: nothing is guessed
  assert.equal(effortPillTitle({ effort: 'high', wire: '' }), 'Effort: High')
  assert.equal(effortPillTitle({ effort: 'ultra', wire: 'max' }), 'Effort: Ultra (sends Max on this route)')
  assert.equal(effortPillTitle({ effort: 'high', effortPending: true }), 'Effort')
  assert.equal(effortRowLabel('ultra', effortClamp('ultra', 'max')), 'Ultra (sends Max on this route)')
  assert.equal(effortRowLabel('high', effortClamp('ultra', 'max')), 'High')
})

test('the effort menu marks the chat level, nothing for thinking off, and Hermes own level for none', () => {
  assert.equal(resolveEffort('high'), 'high')
  assert.equal(resolveEffort('none'), '')
  assert.equal(resolveEffort('', 'low'), 'low')
  assert.equal(resolveEffort('turbo'), DEFAULT_EFFORT)
  assert.equal(thinkingOn('none'), false)
  assert.equal(thinkingOn('', 'none'), false)
  assert.equal(thinkingOn('', 'high'), true)
})

test('the pills show the chat read, with a pick on its way drawn over it', () => {
  const read = { model: 'hermes-default', provider: 'nous', reasoning: 'ultra', wire: 'max', default: 'low' }
  assert.deepEqual(pillState(read), { model: 'hermes-default', provider: 'nous', effort: 'ultra', wire: 'max', fallback: 'low', effortPending: false, fast: false, speed: 'normal', tier: '' })
  // No level from the chat or the task: Hermes' own, else its built-in.
  assert.equal(pillState({ ...read, reasoning: null }).effort, 'low')
  assert.equal(pillState({ ...read, reasoning: null, default: null }).effort, 'medium')
  // A model on its way without a level: its level is Hermes' to say, so the effort pill waits.
  assert.deepEqual(pillState(read, { model: 'claude-sonnet-5-5', provider: 'anthropic' }), { model: 'claude-sonnet-5-5', provider: 'anthropic', effort: 'ultra', wire: '', fallback: 'low', effortPending: true, fast: false, speed: 'normal', tier: '' })
  // A model picked at a level, and a level alone.
  assert.equal(pillState(read, { model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'high' }).effort, 'high')
  assert.deepEqual(pillState(read, { reasoning: 'low' }), { model: 'hermes-default', provider: 'nous', effort: 'low', wire: '', fallback: 'low', effortPending: false, fast: false, speed: 'normal', tier: '' })
  assert.equal(pillState(null).model, '')
})

test("a pick Hermes keeps for the next turn is painted from Hermes' read, never one it asks to confirm", () => {
  const read = { model: 'hermes-default', provider: 'nous', reasoning: 'high' }
  assert.equal(waitingPick(read), null)
  assert.equal(waitingPick({ ...read, pending: null }), null)
  const waiting = { model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'medium', confirm: null }
  assert.deepEqual(waitingPick({ ...read, pending: waiting }), { model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'medium' })
  // A level alone.
  assert.deepEqual(waitingPick({ ...read, pending: { model: null, provider: null, reasoning: 'low', confirm: null } }), { reasoning: 'low' })
  // Hermes asked to confirm it when the turn ended, keeping no words for it: the popup drops it.
  assert.equal(waitingPick({ ...read, pending: { ...waiting, confirm: 'tok-b' } }), null)
})

test('the compact rule is the regular chat composer width rule', () => {
  assert.equal(COMPACT_PILL_PX, 560)
  assert.equal(MINIMAL_PX, 180)
  assert.equal(pillFit(0), 'full') // not measured yet
  assert.equal(pillFit(700), 'full')
  assert.equal(pillFit(560), 'full')
  assert.equal(pillFit(559), 'compact')
  assert.equal(pillFit(490), 'compact') // the popup at 520px wide
  assert.equal(pillFit(180), 'compact')
  assert.equal(pillFit(179), 'none')
})

test('a pick answer says what happened, in Hermes words where it refused', () => {
  assert.deepEqual(pickOutcome({ status: 'applied', launch: null }), { phase: 'applied' })
  assert.deepEqual(pickOutcome({ status: 'deferred', launch: null }), { phase: 'deferred' })
  // A warning carries Hermes' token: only a yes to that warning goes back with it.
  assert.deepEqual(pickOutcome({ status: 'confirm', message: 'Costs more.', token: 'tok-1', chat: 'local-1' }), { phase: 'confirm', message: 'Costs more.', token: 'tok-1', chat: 'local-1' })
  assert.deepEqual(pickOutcome({ status: 'refused', reason: 'failed', message: 'Unknown model.' }), { phase: 'refused', problem: 'Unknown model.' })
  assert.equal(pickOutcome({ status: 'refused', reason: 'closed' }).problem, 'This task was checked off, so its chat keeps its model.')
  assert.equal(pickOutcome({ status: 'refused', reason: 'no_chat' }).problem, 'This task has no chat to change.')
  assert.equal(pickOutcome({ status: 'refused', reason: 'unavailable' }).problem, "Couldn't reach Hermes. Nothing changed.")
  // No answer: the pick may have landed, and the next read says (pickLanded).
  assert.deepEqual(pickOutcome({ status: 'refused', reason: 'unconfirmed' }), { phase: 'unconfirmed' })
  assert.deepEqual(pickOutcome(null, new Error('timed out')), { phase: 'unconfirmed' })
  assert.equal(pickOutcome(null, Object.assign(new Error('401: no'), { statusCode: 401 })).problem, 'You were signed out.')
  assert.deepEqual(pickOutcome(null, Object.assign(new Error('x'), { name: 'SupersededError' })), { phase: 'superseded' })
})

test('a pick with no answer is judged by the read after it: on the chat, waiting for the next turn, or not there', () => {
  const read = { model: 'hermes-default', provider: 'nous', reasoning: 'high', pending: null }
  const sonnet = { model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'medium' }
  assert.equal(pickLanded({ ...read, ...sonnet }, sonnet), 'applied')
  assert.equal(pickLanded({ ...read, pending: { ...sonnet, confirm: null } }, sonnet), 'deferred')
  assert.equal(pickLanded(read, sonnet), null)
  // Another provider's model of that name, or one Hermes asks to confirm, is not this pick.
  assert.equal(pickLanded({ ...read, ...sonnet, provider: 'openrouter' }, sonnet), null)
  assert.equal(pickLanded({ ...read, pending: { ...sonnet, confirm: 'tok-b' } }, sonnet), null)
  // A level alone.
  assert.equal(pickLanded(read, { reasoning: 'high' }), 'applied')
  assert.equal(pickLanded({ ...read, pending: { model: null, provider: null, reasoning: 'low', confirm: null } }, { reasoning: 'low' }), 'deferred')
  assert.equal(pickLanded(read, { reasoning: 'low' }), null)
  assert.equal(pickLanded(null, sonnet), null)
})

test("the window's pick ledger keeps a task's entry only while its newest pick is unsettled", () => {
  const picks = createPickLedger()
  const older = picks.start('task-a')
  const newer = picks.start('task-a')
  assert.equal(picks.newest('task-a', newer), true)
  assert.equal(picks.live('task-a', older), false, 'a newer pick takes the dialog')
  picks.settled('task-a', older)
  assert.equal(picks.live('task-a', newer), true, 'an older pick settling never clears a newer one')
  assert.equal(picks.size, 1)
  picks.settled('task-a', newer)
  assert.equal(picks.size, 0, 'the newest pick settled: nothing is kept')
  assert.equal(picks.live('task-a', newer), false)
  // A popup closing (or another chat) takes the dialog, and makes no entry where there was none.
  picks.quiet('task-b')
  assert.equal(picks.size, 0)
  const mine = picks.start('task-b')
  picks.quiet('task-b')
  assert.equal(picks.live('task-b', mine), false)
  assert.equal(picks.newest('task-b', mine), true, 'its notices still show')
  picks.settled('task-b', mine)
  assert.equal(picks.size, 0)
})

// -- Speed (ticket 09) ----------------------------------------------------------------------

test("the model pill names the chat's speed as the host's does: Fast, Ultrafast, or the model's own tag", () => {
  assert.equal(modelPillLabel('gpt-5.5', { fast: true, tier: 'priority' }), 'GPT-5.5 · Fast')
  assert.equal(modelPillLabel('gpt-5.5', { fast: true, tier: 'ultrafast' }, { fast: true, ultrafast: true }), 'GPT-5.5 · Ultrafast')
  assert.equal(modelPillLabel('gpt-5.5', { fast: false, tier: 'normal' }), 'GPT-5.5')
  // A tier the catalog says the model lacks is not claimed.
  assert.equal(speedTag({ fast: true, tier: 'ultrafast' }, { ultrafast: false }), '')
  assert.equal(speedTag({ fast: true, tier: 'priority' }, { fast: false }), '')
  assert.equal(speedTag({ fast: true, tier: 'priority' }, null), 'Fast')
  assert.equal(speedTag(), '')
  assert.equal(modelPillLabel('gpt-5.5'), modelPillLabel('gpt-5.5', {}), 'no speed: as before')
})

test("the tier Hermes keeps on the chat is one of the three speeds a pick names, whether or not the route runs it", () => {
  assert.equal(speedOf({ fast: false, tier: null }), 'normal')
  assert.equal(speedOf({ fast: false, tier: '' }), 'normal')
  assert.equal(speedOf({ fast: true, tier: 'priority' }), 'fast')
  assert.equal(speedOf({ fast: true, tier: 'ultrafast' }), 'ultrafast')
  // A model switched to one whose route lacks the tier: Hermes keeps it, and reports fast false.
  assert.equal(speedOf({ fast: false, tier: 'priority' }), 'fast')
  assert.equal(speedOf({ fast: false, tier: 'ultrafast' }), 'ultrafast')
  // Hermes' other tiers are no speed a pick names.
  assert.equal(speedOf({ fast: false, tier: 'auto' }), 'normal')
  assert.equal(speedOf(null), 'normal')
})

test('a tier kept where the route no longer runs it is the speed the menu offers to reset, never a badge', () => {
  const read = { model: 'hermes-default', provider: 'nous', reasoning: 'high', wire: 'high', fast: false, tier: 'priority' }
  const shown = pillState(read)
  assert.deepEqual([shown.speed, shown.fast, shown.tier], ['fast', false, 'priority'])
  assert.equal(modelPillLabel(read.model, shown), modelPillLabel(read.model), 'no Fast badge: the turn runs at standard speed')
  assert.deepEqual(speedOptions(read.model, [read.model], null, shown.speed), { fast: { kind: 'none' }, ultrafast: false, reset: 'fast', any: true })
  assert.deepEqual(pillState(read, { speed: 'normal' }).speed, 'normal')
})

test('the reset is offered by whether the model runs the kept tier itself, beside whatever else it offers', () => {
  // Kept on Fast where Fast is a -fast sibling model: the tier does nothing there, so both.
  assert.deepEqual(speedOptions('grok-4', ['grok-4', 'grok-4-fast'], { reasoning: true }, 'fast'), {
    fast: { kind: 'variant', baseId: 'grok-4', fastId: 'grok-4-fast', on: false }, ultrafast: false, reset: 'fast', any: true })
  // Kept on Ultrafast where only Fast runs: Fast's switch, off, and the reset.
  assert.deepEqual(speedOptions('gpt-5.4-mini', ['gpt-5.4-mini'], { fast: true }, 'ultrafast'), {
    fast: { kind: 'param', on: false }, ultrafast: false, reset: 'ultrafast', any: true })
  // Each tier the model runs: no reset.
  assert.deepEqual(speedOptions('gpt-5.5', ['gpt-5.5'], { fast: true, ultrafast: true }, 'ultrafast'), {
    fast: { kind: 'param', on: false }, ultrafast: true, reset: null, any: true })
  assert.deepEqual(speedOptions('gpt-5.5', ['gpt-5.5'], { fast: true }, 'fast'), {
    fast: { kind: 'param', on: true }, ultrafast: false, reset: null, any: true })
  // Standard speed is never reset; a model with no speed has no rows.
  assert.deepEqual(speedOptions('hermes-default', ['hermes-default'], { reasoning: true }, 'normal'), {
    fast: { kind: 'none' }, ultrafast: false, reset: null, any: false })
})

test("Fast is offered as the host offers it: Hermes' switch or a -fast sibling model", () => {
  assert.deepEqual(fastControl('gpt-5.5', ['gpt-5.5'], true, false), { kind: 'param', on: false })
  assert.deepEqual(fastControl('gpt-5.5', ['gpt-5.5'], true, true), { kind: 'param', on: true })
  assert.deepEqual(fastControl('grok-4', ['grok-4', 'grok-4-fast'], false, false), { kind: 'variant', baseId: 'grok-4', fastId: 'grok-4-fast', on: false })
  assert.deepEqual(fastControl('grok-4-fast', ['grok-4', 'grok-4-fast'], false, false), { kind: 'variant', baseId: 'grok-4', fastId: 'grok-4-fast', on: true })
  // A standalone -fast model has no slower one to go back to.
  assert.deepEqual(fastControl('grok-4-fast', ['grok-4-fast'], false, false), { kind: 'none' })
  // No switch and no sibling: none, kept on Fast or not (the way back is speedOptions' reset).
  assert.deepEqual(fastControl('hermes-default', ['hermes-default'], false, true), { kind: 'none' })
  assert.deepEqual(fastControl('hermes-default', ['hermes-default'], false, false), { kind: 'none' })
})

test('a speed on its way is drawn as picked, and keeps the level the route sends', () => {
  const read = { model: 'gpt-5.5', provider: 'openai-codex', reasoning: 'ultra', wire: 'max', fast: false, tier: '' }
  assert.deepEqual(pillState(read, { speed: 'fast' }), { model: 'gpt-5.5', provider: 'openai-codex', effort: 'ultra', wire: 'max', fallback: 'medium', effortPending: false, fast: true, speed: 'fast', tier: 'priority' })
  assert.equal(pillState(read, { speed: 'ultrafast' }).tier, 'ultrafast')
  // Over a model waiting for the next turn: that model stays drawn, sent as it will be.
  assert.deepEqual(pillState(read, { model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'low', speed: 'fast' }), { model: 'claude-sonnet-5-5', provider: 'anthropic', effort: 'low', wire: '', fallback: 'medium', effortPending: false, fast: true, speed: 'fast', tier: 'priority' })
  assert.deepEqual([pillState({ ...read, fast: true, tier: 'priority' }, { speed: 'normal' }).fast, pillState({ ...read, fast: true, tier: 'priority' }).fast], [false, true])
})

test('a speed pick no answer came for landed when the read runs at that speed; Hermes refusing Fast is said plainly', () => {
  assert.equal(pickLanded({ fast: true, tier: 'priority' }, { speed: 'fast' }), 'applied')
  assert.equal(pickLanded({ fast: false, tier: '' }, { speed: 'normal' }), 'applied')
  assert.equal(pickLanded({ fast: true, tier: 'priority' }, { speed: 'ultrafast' }), null)
  assert.equal(pickLanded({ fast: false, pending: { model: 'x', provider: 'y' } }, { speed: 'fast' }), null, 'never a waiting model')
  // Use standard speed is judged by the tier Hermes keeps, not by whether the route runs it.
  assert.equal(pickLanded({ fast: false, tier: 'priority' }, { speed: 'normal' }), null)
  assert.equal(pickLanded({ fast: false, tier: null }, { speed: 'normal' }), 'applied')
  assert.deepEqual(pickOutcome({ status: 'refused', reason: 'failed', message: 'fast_unavailable' }), { phase: 'refused', problem: "Fast isn't available on this chat's model." })
})
