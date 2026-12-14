/** Hermes' reasoning ladder, weakest first ('none' is thinking off). Only levels on it are offered. */
export const LADDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']

const matches = (row, provider) => {
  const wanted = String(provider ?? '').trim().toLowerCase()
  const names = [row?.slug, ...(row?.aliases ?? [])].map(name => String(name ?? '').toLowerCase())
  return names.includes(wanted)
}

/** Whether a saved model ({ model, provider }) is one Hermes lists now: a provider row whose
 *  slug or alias matches lists it, and not among its unavailable ones. The same rule as
 *  agent_settings.available in Python; ui/test/fixtures/model-availability.json holds both. */
export function modelAvailable(catalog, model) {
  if (!catalog || !model?.model) return false
  return (catalog.providers ?? []).some(row => matches(row, model.provider) && (row.models ?? []).includes(model.model) && !(row.unavailable_models ?? []).includes(model.model))
}

export function capabilitiesOf(catalog, model) {
  if (!catalog || !model?.model) return null
  for (const row of catalog.providers ?? []) {
    if (matches(row, model.provider) && row.capabilities?.[model.model]) return row.capabilities[model.model]
  }
  return null
}

export function defaultModel(catalog) {
  return catalog?.model ? { model: catalog.model, provider: catalog.provider ?? '' } : null
}

export function effectiveModel(saved, catalog) {
  if (!saved) return { model: defaultModel(catalog), stale: false }
  if (!catalog) return { model: saved, stale: false }
  return modelAvailable(catalog, saved) ? { model: saved, stale: false } : { model: defaultModel(catalog), stale: true }
}

/** The reasoning levels the row offers, weakest first: exactly Hermes' route levels for this model
 *  (GET /agent-settings/efforts), 'none' only when the model can turn thinking off, nothing when
 *  Hermes says the model has no reasoning. null while the route's levels are unknown: the row
 *  then shows loading or unavailable, never a guessed ladder. */
export function reasoningLevels(efforts, capabilities) {
  if (capabilities && capabilities.reasoning === false) return []
  if (!Array.isArray(efforts) || !efforts.length) return null
  const offNone = !capabilities?.can_disable_reasoning
  return LADDER.filter(level => efforts.includes(level) && !(level === 'none' && offNone))
}

export function effectiveLevel(saved, levels) {
  if (!saved || !levels) return saved ?? null
  if (levels.includes(saved)) return saved
  const candidates = levels.filter(level => level !== 'none')
  if (!candidates.length) return null
  const at = LADDER.indexOf(saved)
  const below = candidates.filter(level => LADDER.indexOf(level) < at)
  return below.length ? below[below.length - 1] : candidates[0]
}

/** Every model Hermes lists, named as the model menu names its rows: { provider (the row's slug), model }. */
/** The model ids the catalog lists for a provider (its slug or an alias), as the host's
 *  catalogProviderMatches finds that provider's row. */
export function providerModels(catalog, provider) {
  const row = (catalog?.providers ?? []).find(row => matches(row, provider))
  return Array.isArray(row?.models) ? row.models : []
}

export function catalogModels(catalog) {
  return (catalog?.providers ?? []).flatMap(row => (Array.isArray(row?.models) ? row.models : []).map(model => ({ provider: String(row?.slug ?? ''), model })))
}

/** The level a task on this model starts with when this Mac's Reasoning is `saved` and the task
 *  names none: the saved level as the model takes it. efforts: the model's route levels; null when
 *  Hermes cannot say (the level then goes as saved); undefined while unanswered (nothing is shown,
 *  never a guess). null = no level to show. */
export function startLevel(saved, efforts, capabilities) {
  if (!saved || efforts === undefined || capabilities?.reasoning === false) return null
  return efforts === null ? saved : effectiveLevel(saved, reasoningLevels(efforts, capabilities))
}

export const modelName = model => String(model?.model ?? '').split('/').pop()

/** A task's own model as the chip and the card show it: its name, then its reasoning level when
 *  the task names one. null when the task has no model of its own. */
export function taskModelLabel(pick, effortLabel = level => level) {
  if (!pick?.model) return null
  return pick.reasoning ? `${modelName(pick)} · ${effortLabel(pick.reasoning)}` : modelName(pick)
}

/** Lists automatic starts come from, among the board's (ids). null saved = Same as board. */
export function pickedLists(saved, boardIds) {
  const board = boardIds ?? []
  if (saved == null) return board
  const chosen = new Set(saved)
  return board.filter(id => chosen.has(id))
}

export function pickupListsLabel(saved, boardIds) {
  if (saved == null) return 'Same as board'
  const picked = pickedLists(saved, boardIds)
  if (!picked.length) return 'No lists selected'
  if (picked.length === (boardIds ?? []).length) return 'All lists'
  return picked.length === 1 ? '1 list' : `${picked.length} lists`
}

export function toggleList(saved, boardIds, id) {
  const current = new Set(pickedLists(saved, boardIds))
  if (current.has(id)) current.delete(id)
  else current.add(id)
  return (boardIds ?? []).filter(list => current.has(list))
}

export function notPicked(card, saved, boardIds) {
  if (saved == null || !card || card.agent || card.elsewhere || !card.imported_ready || card.column === 'Done' || card.source?.completed || card.source?.rules?.length) return false
  return !pickedLists(saved, boardIds).includes(card.source?.calendarId)
}

export function markNotPicked(cards, saved, boardIds, readyLabel = null) {
  if (saved == null && !(cards ?? []).some(card => card?.agent?.pickupHeld)) return cards
  return (cards ?? []).map(card => {
    if (card?.agent?.pickupHeld) {
      const heldWhy = pickupHeldWhy(card, { saved, boardIds, readyLabel }) ?? 'other'
      return { ...card, agent: { ...card.agent, heldWhy } }
    }
    return notPicked(card, saved, boardIds) ? { ...card, notPicked: true } : card
  })
}

/** The Reasoning row on a loaded route: { interactive, level (what a new task sends; null =
 *  Default), note: 'stale' | 'clamped' | null }. A saved model Hermes no longer lists starts on the
 *  default with no saved reasoning, so nothing chosen here would be sent: the row is not
 *  interactive until an available model (or the default) is chosen. */
export function reasoningRowState({ saved, stale, levels }) {
  if (stale) return { interactive: false, level: null, note: 'stale' }
  const level = effectiveLevel(saved, levels)
  return { interactive: true, level, note: saved && levels && level !== saved ? 'clamped' : null }
}

/** Why pickup holds this card, when the board can tell: its list is not picked, or its Ready label
 *  came off. null otherwise (the dialog then says only that pickup no longer covers it). */
export function pickupHeldWhy(card, { saved, boardIds, readyLabel }) {
  if (!card?.agent?.pickupHeld) return null
  if (saved != null && !pickedLists(saved, boardIds).includes(card.source?.calendarId)) return 'list'
  if (readyLabel && !String(card.source?.title ?? '').startsWith(readyLabel)) return 'label'
  return null
}

/** The dialog's line for a held card. */
export const PICKUP_HELD_WHY = {
  list: "Its list isn't picked for pickup, so Hermes won't start it by itself.",
  label: "Its Ready label came off, so Hermes won't start it by itself.",
  other: "Pickup doesn't cover it anymore, so Hermes won't start it by itself."
}
