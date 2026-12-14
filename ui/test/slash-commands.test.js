// The slash drawer's rules (ticket 08), ported from the regular Hermes chat composer (0.23.6):
// when it opens, what it lists and in which order, which row a key takes, and what a command
// sent from the box does with its answer.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { acceptedBy, acceptIndex, commandOutcome, completion, helpText, slashCommand, slashItems, slashQuery, slashSubmit, UNKNOWN, unlisted, WITH_FILES } from '../src/lib/slash-commands.js'

// What the menu route answers for the task's chat (chat-commands-contract.md).
const MENU = {
  commands: [
    { name: 'title', about: 'Set a title for the current session', aliases: [], run: 'title', takes: true, category: 'Session' },
    { name: 'stop', about: 'Interrupt the running turn', aliases: [], run: 'stop', takes: false, category: 'Session' },
    { name: 'queue', about: 'Queue a prompt for the next turn', aliases: ['q'], run: 'queue', takes: true, category: 'Session' },
    { name: 'steer', about: 'Inject a message after the next tool call', aliases: ['s'], run: 'steer', takes: true, category: 'Session' },
    { name: 'status', about: 'Show session, model, token, and context info', aliases: [], run: 'output', takes: false, category: 'Info' },
    { name: 'context', about: 'Show detailed context window view', aliases: ['ctx'], run: 'output', takes: false, category: 'Info' },
    { name: 'usage', about: 'Show token usage and rate limits', aliases: [], run: 'output', takes: false, category: 'Info' },
    { name: 'help', about: 'Show the commands you can use here', aliases: [], run: 'help', takes: false, category: 'Info' }
  ],
  skills: [
    { name: 'tidy', about: 'Tidy a folder', usage: 5, origin: 'user' },
    { name: 'plan', about: 'Write a plan first', usage: 2, origin: 'user' },
    { name: 'arxiv', about: 'Search papers', usage: 0, origin: 'bundled' },
    { name: 'stats', about: 'Count things', usage: 0, origin: 'user' }
  ],
  warning: null
}
const names = items => items.map(item => `${item.group}:${item.name}`)

test('the drawer opens on a slash at the start and closes once the command has words', () => {
  assert.equal(slashQuery('/'), '')
  assert.equal(slashQuery('/sta'), 'sta')
  assert.equal(slashQuery('/status '), null, 'a space starts the words: no command here has options to pick')
  assert.equal(slashQuery('/etc/hosts'), null, 'a path is not a command')
  assert.equal(slashQuery('say /status'), null, 'only at the start')
  assert.equal(slashQuery(' /status'), null)
  assert.equal(slashQuery('/a\nb'), null)
})

test('a command is Hermes\' SLASH_COMMAND_RE at the start of the box', () => {
  assert.deepEqual(slashCommand('/status'), { name: 'status', words: '' })
  assert.deepEqual(slashCommand('/Title  Fence job '), { name: 'title', words: 'Fence job' })
  assert.deepEqual(slashCommand('  /plan fix the gate\n'), { name: 'plan', words: 'fix the gate' })
  assert.deepEqual(slashCommand('/'), { name: '', words: '' })
  assert.equal(slashCommand('/etc/hosts is broken'), null, 'a path goes as words')
  assert.equal(slashCommand('paint /status'), null)
})

test('a command never goes out with files, and a bare slash runs nothing', () => {
  assert.equal(slashSubmit('paint the fence'), null)
  assert.deepEqual(slashSubmit(' /status '), { kind: 'run', text: '/status' })
  assert.deepEqual(slashSubmit('/status', { attached: 1 }), { kind: 'notice', text: WITH_FILES })
  assert.equal(slashSubmit('/etc/hosts', { attached: 1 }), null, 'words with files are a message')
  assert.equal(slashSubmit('/').kind, 'notice')
})

test("a bare slash browses Hermes' categories, then skills most used first, without unused bundled ones", () => {
  assert.deepEqual(names(slashItems(MENU, '')), [
    'Session:title', 'Session:stop', 'Session:queue', 'Session:steer',
    'Info:status', 'Info:context', 'Info:usage', 'Info:help',
    'Skills:tidy', 'Skills:plan', 'Skills:stats'
  ])
  const [first] = slashItems(MENU, '')
  assert.deepEqual(first, { kind: 'command', name: 'title', about: 'Set a title for the current session', aliases: [], group: 'Session' })
  assert.deepEqual(slashItems(null, ''), [], 'nothing before the list lands')
})

test('a typed query ranks an exact name or alias, then name prefixes, alias prefixes, and names holding it', () => {
  assert.deepEqual(names(slashItems(MENU, 'st')), ['Commands:stop', 'Commands:steer', 'Commands:status', 'Skills:stats'])
  assert.deepEqual(names(slashItems(MENU, 'stat')), ['Commands:status', 'Skills:stats'])
  assert.deepEqual(names(slashItems(MENU, 'q')), ['Commands:queue'], 'an alias finds its command')
  assert.deepEqual(names(slashItems(MENU, 'ctx')), ['Commands:context'])
  assert.deepEqual(names(slashItems(MENU, 'ARX')), ['Skills:arxiv'], 'typed, a bundled skill is found')
  assert.deepEqual(names(slashItems(MENU, 'ee')), ['Commands:steer'], 'a name holding it comes last')
  assert.deepEqual(slashItems(MENU, 'new'), [], 'nothing the popup does not run')
})

test("Enter and Space take a row only as Hermes' implicitSlashAcceptIndex says; Tab takes the highlight", () => {
  const typed = query => slashItems(MENU, query)
  // An arrowed highlight wins.
  assert.equal(acceptIndex('st', typed('st'), 2, true), 2)
  // Nothing typed: Enter sends the slash as it is.
  assert.equal(acceptIndex('', typed(''), 0, false), null)
  // The exact name, wherever the highlight is.
  assert.equal(acceptIndex('stats', typed('stats'), 0, false), 0)
  assert.equal(acceptIndex('status', typed('stat'), 1, false), 0)
  // The highlighted row while its name starts with the query.
  assert.equal(acceptIndex('st', typed('st'), 1, false), 1)
  // The only row that starts with it.
  assert.equal(acceptIndex('tid', typed('tid'), 0, false), 0)
  // Two prefixes and a highlight that does not match: the key does what it would without a drawer.
  assert.equal(acceptIndex('ste', [{ name: 'help' }, { name: 'steer' }, { name: 'stem' }], 0, false), null)
  assert.equal(acceptIndex('/ST ', typed('st'), 0, false), 0, 'the slash, case and a trailing space are ignored')

  const state = (query, active = 0, explicit = false) => ({ query, items: typed(query), active, explicit })
  assert.equal(acceptedBy('Tab', state('', 3)), 3)
  assert.equal(acceptedBy('Enter', state('')), null)
  assert.equal(acceptedBy('Enter', state('', 3, true)), 3)
  assert.equal(acceptedBy(' ', state('')), null, 'Space on a bare slash is a space')
  assert.equal(acceptedBy(' ', state('tid')), 0)
  assert.equal(acceptedBy('a', state('tid')), null)
  assert.equal(acceptedBy('Tab', state('zzz')), null)
  assert.equal(completion({ name: 'status' }), '/status ')
})

test('a name Hermes knows, typed whole, is never taken over by a longer row (S9)', () => {
  // /model is not in the popup's drawer (the pills do it), and a skill model-audit is.
  const items = [{ name: 'model-audit' }, { name: 'models-tidy' }]
  const known = ['model', 'model-audit', 'models-tidy', 'new']
  assert.equal(acceptIndex('model', items, 0, false, known), null, 'Enter sends /model as typed')
  assert.equal(acceptIndex('MODEL', items, 0, false, known), null)
  assert.equal(acceptIndex('model', items, 0, false, []), 0, 'without the list the highlight still completes, as before')
  assert.equal(acceptIndex('model', items, 1, true, known), 1, 'an arrowed row still wins')
  assert.equal(acceptIndex('model-audit', items, 1, false, known), 0, 'an exact row still wins')
  assert.equal(acceptIndex('model_audit', items, 1, false, known), 0, "Hermes' folding: _ is -")
  assert.equal(acceptIndex('mod', items, 0, false, known), 0, 'a part of a name still completes')
  assert.equal(acceptedBy(' ', { query: 'model', items, active: 0, explicit: false, known }), null, 'Space types a space after it')
  assert.equal(acceptedBy('Enter', { query: 'new', items: [{ name: 'news' }], active: 0, explicit: false, known }), null, 'a command that runs only in Hermes too')

  // What the drawer lists, by name or alias, is not in the list: /q still takes /queue's row.
  const menu = { ...MENU, known: ['q', 'queue', 'Model', 'tidy', 'new', 'ctx'] }
  assert.deepEqual(unlisted(menu), ['Model', 'new'])
  assert.deepEqual(unlisted(null), [])
  assert.equal(acceptedBy('Enter', { query: 'q', items: slashItems(MENU, 'q'), active: 0, explicit: false, known: unlisted(menu) }), 0)
})

test('Enter on an alias typed whole takes its command, never a longer row the alias starts (S9)', () => {
  const menu = { ...MENU, skills: [...MENU.skills, { name: 'ctx-check', about: 'Check context', usage: 3, origin: 'user' }] }
  const items = slashItems(menu, 'ctx')
  assert.deepEqual(names(items), ['Commands:context', 'Skills:ctx-check'])
  assert.deepEqual(items[0].aliases, ['ctx'], 'a row keeps its aliases for the key to read')
  assert.equal(acceptIndex('ctx', items, 0, false), 0)
  assert.equal(acceptIndex('ctx', items, 1, false), 0, 'the alias wins over a highlighted row it starts')
  assert.equal(acceptIndex('CTX ', items, 1, false), 0, "Hermes' folding")
  assert.equal(acceptIndex('ctx', items, 1, true), 1, 'an arrowed row still wins')
  const known = unlisted({ ...menu, known: ['context', 'ctx', 'ctx-check'] })
  assert.equal(acceptedBy('Enter', { query: 'ctx', items, active: 0, explicit: false, known }), 0)
  assert.equal(acceptedBy(' ', { query: 'ctx', items, active: 0, explicit: false, known }), 0)
  // A skill named as the alias is its own row, as Hermes lists it.
  const named = [{ name: 'context', aliases: ['ctx'] }, { name: 'ctx', aliases: [] }]
  assert.equal(acceptIndex('ctx', named, 0, false), 1)
})

test("/help prints the popup's commands the way Hermes prints its list", () => {
  assert.equal(
    helpText({ ...MENU, commands: MENU.commands.slice(0, 2).concat(MENU.commands.slice(4, 5)), warning: 'skill discovery failed: x' }),
    [
      'Session:',
      '  /title             Set a title for the current session',
      '  /stop              Interrupt the running turn',
      '',
      'Info:',
      '  /status            Show session, model, token, and context info',
      '',
      '4 skill commands available.',
      'warning: skill discovery failed: x'
    ].join('\n')
  )
  assert.equal(helpText({ commands: [], skills: [] }), 'No commands available.')
})

test("a run's answer: what shows, what goes out, and what keeps the box", () => {
  assert.deepEqual(commandOutcome({ status: 'ran', kind: 'output', command: '/status', text: 'Model: x' }), { status: 'ran', kind: 'output', command: '/status', text: 'Model: x' })
  // /queue and /steer: the words, which the box sends as its own message.
  assert.deepEqual(commandOutcome({ status: 'ran', kind: 'popup', command: '/queue', run: 'queue', words: 'then blue' }), { status: 'ran', kind: 'popup', command: '/queue', run: 'queue', words: 'then blue' })
  assert.equal(commandOutcome({ status: 'refused', reason: 'moved' }).text, 'This task has a different chat now. Nothing ran.')
  assert.equal(commandOutcome({ status: 'ran', kind: 'hermes', command: '/new' }).kind, 'hermes')
  assert.equal(commandOutcome({ status: 'ran', kind: 'popup', command: '/stop', run: 'stop', words: '' }).run, 'stop')
  assert.deepEqual(commandOutcome({ status: 'ran', kind: 'unknown', command: '/nope' }), { kind: 'notice', text: UNKNOWN('nope') })
  assert.equal(UNKNOWN('nope'), 'Unknown command: /nope (use /help)', "Hermes' own words")
  assert.deepEqual(commandOutcome({ status: 'refused', reason: 'failed', message: 'Title too long' }), { kind: 'notice', text: 'Title too long' })
  assert.deepEqual(commandOutcome({ status: 'refused', reason: 'unconfirmed' }), { kind: 'notice', text: "Hermes didn't answer. It may have run." })
  assert.equal(commandOutcome({ status: 'refused', reason: 'unavailable' }).text, "Couldn't reach Hermes. Nothing ran.")
  assert.equal(commandOutcome({ status: 'refused', reason: 'gone' }).text, 'This chat was deleted in Hermes.')
  assert.equal(commandOutcome({ status: 'wrong_owner' }).text, "Couldn't reach Hermes. Nothing ran.")
  // A request that failed: refused before it ran, signed out, or lost on the way (it may have run).
  assert.equal(commandOutcome(null, new Error('422: bad body')).text, "Couldn't reach Hermes. Nothing ran.")
  assert.equal(commandOutcome(null, new Error('401: sign in')).text, 'You were signed out.')
  assert.deepEqual(commandOutcome(null, new Error('network down')), { kind: 'notice', text: "Hermes didn't answer. It may have run." })
  assert.equal(commandOutcome(null, Object.assign(new Error('late'), { name: 'SupersededError' })), null)
})
