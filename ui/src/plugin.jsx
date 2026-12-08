// Hermes Desktop entry for Reminders Kanban. Built into desktop/plugin.js by ui/build.mjs.
// Register each feature here with one line; keep feature code in its own folder.
import { COMPOSER_AREAS, PALETTE_AREA, ROUTES_AREA, SIDEBAR_NAV_AREA, host } from '@hermes/plugin-sdk'

import { bindClient } from './api/client.js'
import { ChatCard } from './chat-card/ChatCard.jsx'
import { newReminderCommand } from './editor/command.js'
import { BoardPage } from './page/BoardPage.jsx'
import { startAttention } from './questions/feed.js'
import { installStyles } from './styles.js'

export const ROUTE = '/reminders-kanban'

export default {
  id: 'reminders-kanban',
  name: 'Reminders Kanban',
  defaultEnabled: false,
  register(ctx) {
    ctx.onDispose(bindClient(ctx))
    installStyles(ctx)
    ctx.onDispose(startAttention(ctx, ROUTE))
    ctx.registerMany([
      { id: 'page', area: ROUTES_AREA, data: { path: ROUTE }, render: () => <BoardPage /> },
      {
        id: 'nav',
        area: SIDEBAR_NAV_AREA,
        order: 52,
        data: { path: ROUTE, label: 'Reminders', codicon: 'checklist' }
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: 'reminders-kanban.open',
          label: 'Open Reminders board',
          keywords: ['reminders', 'kanban', 'board', 'tasks'],
          run: () => host.navigate(ROUTE)
        }
      },
      newReminderCommand(ROUTE),
      { id: 'chat-card', area: COMPOSER_AREAS.top, render: () => <ChatCard /> }
    ])
    // Opened straight onto this page (an app start that restores it, a reload), Hermes read the
    // address before this route existed and took the page for a chat: its tab bar shows and typed
    // letters go to the composer. Re-issuing the address as is makes Hermes read it again. Only the
    // window's first registration decides: a hot reload finds Hermes already right, and re-issuing
    // would bring the page forward over a chat.
    const first = !window.__rkRouteReread
    window.__rkRouteReread = true
    const here = location.hash.slice(1)
    if (first && here.split('?')[0] === ROUTE) host.navigate(here)
  }
}
