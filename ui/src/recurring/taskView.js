// The task the dialog's conversation shows, for footer actions that depend on it (ticket 21's
// Run again needs to know whether Hermes ever ran it). TaskConversation provides it.
import { createContext } from 'react'

export const TaskViewContext = createContext(null)

// A partial result's Ask for changes (lib/partial-result.js) for an occurrence's footer: opens the
// task's Hermes chat. Null when the dialog shows no partial result it can open a chat for.
export const AskForChangesContext = createContext(null)
