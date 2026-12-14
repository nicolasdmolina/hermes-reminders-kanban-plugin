// Open in Hermes from the Desktop task popup (real agent chats ticket 05): open the task's own Hermes
// chat in the app. A task with no chat (from before chats) says so in the app and opens its web page
// only on a Desktop without openSession. Pure:
// every host call is passed in, so test/open-chat.test.js drives the whole flow.

export const CHAT_DELETED = 'This chat was deleted in Hermes.'
export const CHAT_UNREACHABLE = "Couldn't open the chat. Hermes isn't answering."
export const CHAT_NONE = "This task started before tasks had chats, so there's no chat to open."
export const CHAT_MOVED = 'This task has a different chat now. Nothing opened.'

// Desktop's own error when another open started first: not a failure of this one.
const SUPERSEDED = /superseded/i

/** The web page for the occurrence on screen (`shown`), or null when the task has none. */
export function pageUrl(url, shown) {
  if (!url) return null
  const page = new URL(url)
  if (shown) page.searchParams.set('occurrence', shown)
  return page.toString()
}

/**
 * host.openSession's options for the task's chat: its profile, and on another Mac's Hermes (the
 * app switched there to show this task, ui/src/delegation/openElsewhere.js) that connection's
 * route, so the chat opens on the Mac that runs it. `connection` is the popup's routed connection.
 */
export function sessionOptions(connection, profile) {
  const options = { profile, awaitHydration: true, expectHistory: true, forceResume: true }
  if (connection && connection !== 'local') options.route = { connectionId: connection, mode: 'remote', profile, targetProfile: profile }
  return options
}

/**
 * What Open in Hermes does with a fresh read of the task's chat (GET …/chat for the occurrence on
 * screen): { kind: 'chat', session } opens the chat in the app; { kind: 'page', url } opens the web
 * page (only on a Desktop without openSession); { kind: 'notice', text } says why not and keeps the
 * popup open (a deleted chat, a task from before chats); null does nothing (a read for another task
 * than the one shown, or nothing to open).
 * expect: the chat (conversation id) a command was handed off for: one that replaced it under the
 * task never opens with that command.
 */
export function openDecision(response, { taskId = null, url = null, shown = null, canOpenSession = true, expect = null } = {}) {
  if (response?.status !== 'resolved') return { kind: 'notice', text: CHAT_UNREACHABLE }
  if (taskId != null && response.task_id !== taskId) return null
  const chat = response.chat
  if (!chat && response.missing) return { kind: 'notice', text: CHAT_DELETED }
  if (expect && chat?.conversation !== expect) return { kind: 'notice', text: CHAT_MOVED }
  if (canOpenSession) return chat?.session ? { kind: 'chat', session: chat.session } : { kind: 'notice', text: CHAT_NONE }
  const page = pageUrl(url, shown)
  return page ? { kind: 'page', url: page } : null
}

/**
 * Puts `draft` in the chat's own box in Hermes (host.composer, the SDK's draft surface) when that
 * box is empty, never over words typed there. True: the box holds it now.
 */
export async function carryDraft(composer, session, draft) {
  try {
    const there = await composer.getDraft(session)
    if (there?.trim()) return there.trim() === draft.trim()
    return (await composer.setDraft(session, draft)) === true
  } catch {
    return false
  }
}

/**
 * The click. read(): the chat route's answer (rejects like ctx.rest). openSession(id, options):
 * host.openSession, or null on a Desktop without it. onNavigate(listener): calls listener when the
 * app leaves the board for the chat, returns an unsubscribe. Closes the popup (onClose) once the
 * app navigates or the open lands. Resolves to the notice to show in the popup, or null.
 * draft: words to leave in the chat's box in Hermes once it opens (a command that runs there),
 * through composer (host.composer); a box already holding words keeps them. expect: the chat the
 * draft was typed for (openDecision).
 *
 * A rejection after the app already went to the chat is Desktop's own to show (its Retry screen),
 * so only one before it becomes a notice. A superseded open (another one started) says nothing.
 */
export async function openTaskChat({ read, openSession, openExternal, onClose, onNavigate, taskId, url, shown, connection, profile, isSuperseded = () => false, draft = null, composer = null, expect = null }) {
  let response
  try {
    response = await read()
  } catch (error) {
    return isSuperseded(error) ? null : CHAT_UNREACHABLE
  }
  const decision = openDecision(response, { taskId, url, shown, canOpenSession: typeof openSession === 'function', expect })
  if (!decision) return null
  if (decision.kind === 'notice') return decision.text
  if (decision.kind === 'page') {
    openExternal(decision.url)
    return null
  }
  let navigated = false
  const stop = onNavigate?.(() => {
    if (navigated) return
    navigated = true
    onClose?.()
  })
  try {
    await openSession(decision.session, sessionOptions(connection, profile))
    if (draft && composer) await carryDraft(composer, decision.session, draft)
    if (!navigated) {
      navigated = true
      onClose?.()
    }
    return null
  } catch (error) {
    if (navigated || SUPERSEDED.test(String(error?.message ?? error))) return null
    return CHAT_UNREACHABLE
  } finally {
    stop?.()
  }
}
