// The task chat preview's turn fold, mirrored from T3 Code (origin/main,
// apps/web/src/components/chat/MessagesTimeline.logic.ts deriveTurnFolds and
// deriveMessagesTimelineRows) with Nicky's tool call visibility, hideSuccessful
// (packages/client-runtime/src/work-log/presentation.ts workEntryHiddenByToolCallVisibility).
// Pure: no host imports. Entries come from GET /task-links/<owner>/<link>/chat
// (reminders_kanban/api/task-chat-contract.md).
//
// Rules, as T3 applies them:
// - Successful finished tool steps are hidden, running or settled. Failed and stopped steps show.
// - While a turn runs nothing folds: a "Working for {timer}" row sits under its prompt, the
//   turn's visible steps follow, then the live step (a running tool's label, or "Thinking").
// - A settled turn folds its work and earlier agent messages into one "Worked for {duration}"
//   row under its prompt. Only its last agent message stays visible (here: its handback when it
//   has one), plus open questions and the failed or running steps after that message.
// - A failed or stopped turn never folds: its steps stay, then why it ended. No fold row when
//   there is nothing to hide. Reasoning is work. A steer splits a settled turn: the work after it
//   folds under its own "Continued for {duration}" row, and the top row keeps the whole time.
// Expansion is the caller's (in memory, keyed by fold id), cleared when a new turn starts.

/** T3's formatDuration (packages/shared/src/orchestrationTimingCopy.ts), from milliseconds. */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0ms'
  if (ms < 1_000) return `${Math.max(1, Math.round(ms))}ms`
  if (ms < 10_000) return `${Math.round(ms / 100) / 10}s`
  const total = Math.round(ms / 1_000)
  if (total < 60) return `${total}s`
  const hours = Math.floor(total / 3_600)
  const minutes = Math.floor((total % 3_600) / 60)
  const seconds = total % 60
  if (hours === 0) return `${minutes}m ${seconds}s`
  if (minutes > 0) return `${hours}h ${minutes}m ${seconds}s`
  return seconds > 0 ? `${hours}h ${seconds}s` : `${hours}h`
}

/** T3's working timer (TimelineWorkGroupRows.logic.ts): whole seconds, then formatDuration. */
export function formatWorkingTimer(elapsedSeconds) {
  const whole = Math.max(0, Math.floor(Number.isFinite(elapsedSeconds) ? elapsedSeconds : 0))
  return whole < 60 ? `${whole}s` : formatDuration(whole * 1_000)
}

const isPrompt = entry => entry.kind === 'user' && !entry.steer
const isSteer = entry => entry.kind === 'user' && entry.steer
const isAgentMessage = entry => entry.kind === 'assistant' || entry.kind === 'handback'
const isQuestion = entry => entry.kind === 'handback' && entry.ask
// hideSuccessful: a tool step that finished without failing is never shown.
const hiddenByVisibility = entry => entry.kind === 'tool' && entry.status === 'completed'
const endOf = entry => (Number.isFinite(entry.endedAt) ? entry.endedAt : entry.at)

/** Entries split at each prompt: [{ prompt, entries, id }], oldest first. */
export function turnsOf(entries) {
  const turns = []
  for (const entry of entries ?? []) {
    if (isPrompt(entry) || !turns.length) {
      const prompt = isPrompt(entry) ? entry : null
      // Consecutive user entries of one prompt (the reminder, then replies it carried) are one prompt.
      const last = turns.at(-1)
      if (prompt && last && last.prompt && !last.entries.length && last.prompt.at === prompt.at && last.request && last.request === prompt.request) {
        last.prompts.push(prompt)
        continue
      }
      turns.push({ id: prompt ? prompt.id : 'turn:start', prompt, prompts: prompt ? [prompt] : [], request: prompt?.request ?? null, entries: [] })
      if (prompt) continue
    }
    turns.at(-1).entries.push(entry)
  }
  return turns
}

function elapsedMs(start, end) {
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) * 1_000 : null
}

const lastEnd = entries => entries.reduce((latest, entry) => (Number.isFinite(endOf(entry)) && (latest == null || endOf(entry) > latest) ? endOf(entry) : latest), null)

/** The entry a settled turn keeps visible: its last handback, else its last agent message. */
function terminalOf(entries) {
  const handback = entries.findLast(entry => entry.kind === 'handback')
  return handback ?? entries.findLast(entry => entry.kind === 'assistant') ?? null
}

/**
 * The hidden entry ids of one settled turn's work (T3 deriveTurnFolds), or an empty set.
 * Before the kept message everything folds but open questions and steers; after it, only
 * finished steps that did not fail fold (and, past a handback, the agent's closing words).
 */
function hiddenIds(entries, terminal) {
  const terminalIndex = terminal ? entries.indexOf(terminal) : entries.length
  const hidden = new Set()
  entries.forEach((entry, index) => {
    if (entry === terminal || isSteer(entry) || isQuestion(entry)) return
    if (index > terminalIndex) {
      const foldableTrailing =
        (entry.kind === 'tool' && entry.status !== 'running' && entry.status !== 'failed') ||
        (terminal?.kind === 'handback' && entry.kind === 'assistant')
      if (!foldableTrailing) return
    }
    hidden.add(entry.id)
  })
  return hidden
}

const visibleStep = entry => entry.kind !== 'tool' || entry.status !== 'running'

/**
 * Rows to render for the chat, oldest first.
 * entries: the route's chat entries. running: Hermes runs the newest turn now.
 * expanded: Set of fold ids the person opened. stops: what the board verified (ADR 004), never
 * the chat's own interruption marker: { verified, latest }. verified: request ids of attempts
 * whose stop Hermes verified; latest: the newest attempt's stop_progress. A stopped turn says
 * "You stopped" only when its own attempt's stop is verified (or, for the newest turn, the newest
 * attempt's); otherwise its end reads as worked time and its cut step has no Stopped mark. While
 * the newest attempt's stop is still `stopping` the board still says Working, so the newest
 * turn reads as running.
 * Each row: { kind, id, ... }:
 *   user { text, at, steer }; assistant { text, at }; handback { text, at, ask };
 *   reasoning { text }; tool { label, status, error }; fold { label, at, expanded, turn };
 *   working { since }; live { label, tool }; stopped { label }; error { text }.
 * Rows a fold hides are left out, or marked `folded: true` while it is open.
 */
const NO_STOPS = { verified: new Set(), latest: null }
const unclaimed = entry => (entry.kind === 'tool' && entry.status === 'stopped' ? { ...entry, status: 'ended' } : entry)

export function foldRows(entries, { running = false, expanded = new Set(), stops = NO_STOPS } = {}) {
  const turns = turnsOf(entries)
  const rows = []
  const stopping = stops.latest === 'stopping'
  turns.forEach((turn, index) => {
    for (const prompt of turn.prompts) if (prompt.text != null) rows.push({ ...prompt, kind: 'user' })
    const shown = turn.entries.filter(entry => !hiddenByVisibility(entry))
    const start = turn.prompt?.at ?? turn.entries[0]?.at ?? null
    const newest = index === turns.length - 1
    const live = (running || stopping) && newest
    if (live) {
      rows.push({ kind: 'working', id: `working:${turn.id}`, since: start })
      for (const entry of shown) if (entry.kind !== 'stopped' && visibleStep(entry)) rows.push(unclaimed(entry))
      const step = shown.findLast(entry => entry.kind === 'tool' && entry.status === 'running')
      rows.push(step ? { kind: 'live', id: `live:${step.id}`, label: step.live || step.label, tool: true } : { kind: 'live', id: `live:${turn.id}`, label: 'Thinking', tool: false })
      return
    }
    const failed = shown.some(entry => entry.kind === 'error')
    const stopped = shown.some(entry => entry.kind === 'stopped')
    if (failed || stopped) {
      const verified = Boolean(turn.request && stops.verified?.has(turn.request)) || (newest && stops.latest === 'verified')
      for (const entry of shown) {
        if (entry.kind === 'stopped') continue
        rows.push(verified ? entry : unclaimed(entry))
      }
      if (stopped && !failed) {
        const ms = elapsedMs(start, lastEnd(turn.entries))
        const label = !verified
          ? (ms != null ? `Worked for ${formatDuration(ms)}` : 'Worked')
          : ms != null ? `You stopped after ${formatDuration(ms)}` : 'You stopped this response'
        rows.push({ kind: 'stopped', id: `stopped:${turn.id}`, label })
      }
      return
    }
    // Steers split the turn into segments; the first segment's fold carries the whole turn's time.
    // A steer before any output does not split, and back-to-back steers split once, after the
    // last of them (T3: "Back-to-back steers split once").
    const segments = [{ steers: [], entries: [] }]
    for (const entry of shown) {
      const current = segments.at(-1)
      if (!isSteer(entry)) current.entries.push(entry)
      else if (segments.length > 1 && !current.entries.length) current.steers.push(entry)
      else if (current.entries.some(item => !isSteer(item))) segments.push({ steers: [entry], entries: [] })
      else current.entries.push(entry)
    }
    const terminal = terminalOf(shown)
    const hidden = hiddenIds(shown, terminal)
    segments.forEach((segment, at) => {
      const steer = segment.steers.at(-1) ?? null
      rows.push(...segment.steers)
      const body = segment.entries
      if (body.some(entry => hidden.has(entry.id))) {
        const id = at === 0 ? `fold:${turn.id}` : `fold:${turn.id}:steer:${steer.id}`
        const ms = at === 0 ? elapsedMs(start, lastEnd(turn.entries)) : elapsedMs(steer.at, lastEnd(body))
        const label = at === 0 ? (ms != null ? `Worked for ${formatDuration(ms)}` : 'Worked') : ms != null ? `Continued for ${formatDuration(ms)}` : 'Continued'
        const open = expanded.has(id)
        rows.push({ kind: 'fold', id, turn: turn.id, label, at: at === 0 ? start : steer.at, expanded: open })
        for (const entry of body) {
          if (!hidden.has(entry.id)) rows.push(entry)
          else if (open) rows.push({ ...entry, folded: true })
        }
      } else {
        rows.push(...body)
      }
    })
  })
  return rows
}

/** The id of the newest turn, so expansion clears when a new one starts. */
export const latestTurnId = entries => turnsOf(entries).at(-1)?.id ?? null

/**
 * The chat as the conversation's thread list, for what is shared with the old thread view:
 * your messages ({ type: 'you', text }) for the pending reply and Hermes' words
 * ({ type: 'hermes', kind }) for what a screen reader hears when they arrive. A finish handback
 * is a result only once the board has it for review (resultReady: Accept is offered); before
 * that it is a note, so no one hears "Result ready" the board cannot back.
 */
export function chatThread(entries, { resultReady = false } = {}) {
  const thread = []
  for (const entry of entries ?? []) {
    if (entry.kind === 'user' && entry.text != null) thread.push({ type: 'you', text: entry.text, at: entry.at, ...(entry.attachments ? { attachments: entry.attachments } : {}) })
    else if (entry.kind === 'handback') thread.push({ type: 'hermes', kind: entry.ask ? 'question' : resultReady ? 'result' : 'note', text: entry.text, at: entry.at })
    else if (entry.kind === 'assistant') thread.push({ type: 'hermes', kind: 'note', text: entry.text, at: entry.at })
  }
  return thread
}

const words = text => String(text ?? '').replace(/\s+/g, ' ').trim()
// The chat caps a long message with "…" (chat_preview TEXT_LIMIT); the board keeps more of it.
const sameResult = (shown, kept) => shown === kept || (shown.endsWith('…') && kept.startsWith(shown.slice(0, -1).trimEnd()))
const isAgent = row => row.kind === 'assistant' || row.kind === 'handback'

/**
 * The folded chat as the conversation shows it, with what only the board knows.
 * lines: the board's own activity lines ({ label, glyph, meta, at, accepted }) that are not in
 * Hermes' chat, an Accept or a stop's cancelled messages. Each closes the turn it happened in:
 * it goes before the first turn that started after it (its prompt, fold or Working row), or last. results: the texts the board took as results (its attempts'
 * summaries), so a reply a typed turn left without a handback counts, and a handback the board
 * never took (plain chat in a Done task) does not. Each result claims one message, never one
 * already marked partial (lib/partial-result.js).
 * Then the thread's labels (task-link.js markAttempts): a message of yours that answers a result
 * asks for changes (asks: 'changes'), and once the task delivered more than once each result
 * says whether it is the latest (round: 'latest' or 'earlier'). An Accept ends the round: what
 * you write after it is plain chat. Board rows are { kind: 'board', id, label, glyph, meta, at }.
 */
export function withBoard(rows, lines = [], results = []) {
  const kept = results.map(words).filter(Boolean)
  const queue = [...lines].sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity))
  const merged = []
  let count = 0
  const board = line => ({ kind: 'board', id: `board:${count++}`, label: line.label, glyph: line.glyph ?? null, meta: line.meta ?? null, at: line.at ?? null, accepted: Boolean(line.accepted) })
  // A board line closes the turn it happened in: it goes before the next turn that started after it.
  const head = row => !row.folded && ((row.kind === 'user' && !row.steer) || row.kind === 'working' || (row.kind === 'fold' && !row.id.includes(':steer:')))
  for (const row of rows) {
    const at = Number.isFinite(row.at) ? row.at : row.since
    while (queue.length && head(row) && Number.isFinite(at) && Number.isFinite(queue[0].at) && at > queue[0].at) merged.push(board(queue.shift()))
    merged.push(row)
  }
  merged.push(...queue.map(board))
  let last = null
  const marked = merged.map(row => {
    if (row.kind === 'board') {
      if (row.accepted) last = null
      return row
    }
    if (row.folded) return row
    if (isAgent(row)) {
      // Each result the board took claims one message, oldest first: the same words said again
      // later (plain chat after an Accept) are not that result, nor is a partial result's.
      const index = (row.kind === 'handback' && row.ask) || row.partial ? -1 : kept.findIndex(text => sameResult(words(row.text), text))
      const result = index !== -1
      if (result) kept.splice(index, 1)
      last = result ? 'result' : 'other'
      return result ? { ...row, result: true } : row
    }
    if (row.kind === 'user' && !row.steer && row.text != null && last === 'result') return { ...row, asks: 'changes' }
    return row
  })
  const delivered = marked.filter(row => row.result)
  if (delivered.length < 2) return marked
  const latest = delivered.at(-1)
  return marked.map(row => (row.result ? { ...row, round: row === latest ? 'latest' : 'earlier' } : row))
}
