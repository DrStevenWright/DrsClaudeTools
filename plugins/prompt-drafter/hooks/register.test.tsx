import type { FsEntry, On, SessionInfo } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'prompt-drafter',
  component: 'Pane',
  requestId: 'prompt-drafter',
  props: {
    title: 'Prompt draft',
    isFocused: true,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

// The session a test runs in, and a store it can look into. `session.id` may be
// changed under way, as /clear does.
function world(on: On, stored: Record<string, unknown> = {}) {
  const session = { id: 'a', stored }
  on('session.id', () => ({ value: session.id }))
  on('session.info', () => ({
    value: { transcriptPath: transcriptOf(session.id) } as SessionInfo,
  }))
  on('store.get', (_, e) => ({ value: stored[e.key] }))
  on('store.keys', () => ({ value: Object.keys(stored) }))
  on('store.set', (_, e) => {
    stored[e.key] = e.value
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    delete stored[e.key]
    return { value: undefined }
  })
  on('command.register', () => ({ value: { command: 'draft' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  return session
}
const transcriptOf = (id: string) => `C:\\projects\\one\\${id}.jsonl`
const saved = (id: string, text: string) => ({ text, savedAt: 0, transcript: transcriptOf(id) })
const textOf = (value: unknown) => (value as { text: string } | undefined)?.text
const DAY = 24 * 60 * 60 * 1000
const folder = (name: string) => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false }) as FsEntry
const START = { cwd: '/', surface: 'desktop', isInteractive: true } as const

// The parts of a mounted drawing the helpers use, on any surface.
type Mounted = {
  find(query: { type: string; text?: RegExp }): Promise<
    { key: string | undefined; text: string; props: Record<string, unknown> } | undefined
  >
  input(args: { key: string; text: string; kind?: 'change' | 'submit' }): Promise<unknown>
  press(args: { key: string }): Promise<unknown>
}

// The field's key changes whenever the mod sets the text, so look it up.
async function editor(ui: Mounted) {
  const found = await ui.find({ type: 'Input' })
  if (!found?.key) throw new Error('no editor field drawn')
  return { ...found, key: found.key }
}
async function type(ui: Mounted, text: string) {
  const { key } = await editor(ui)
  await ui.input({ key, text, kind: 'change' })
}
async function preview(ui: Mounted) {
  return (await ui.find({ type: 'Markdown' }))?.text
}
const tab = (ui: Mounted, mode: 'write' | 'preview' | 'split') => ui.press({ key: `tab-${mode}` })

test('Write is the default: the editor fills the pane and nothing else scrolls', async ($, on) => {
  world(on)
  const clock = mock.clock(on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect((await editor(ui)).props.rows).toBe(28)
  await type(ui, 'Some text')
  await clock.advance(500)
  expect(await ui.find({ type: 'Markdown' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Nothing to preview/ })).toBeUndefined()
  await ui.unmount()
})

test('Preview shows what was just typed, and Write gets it back', async ($, on) => {
  world(on)
  mock.clock(on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await type(ui, '## Plan\n- step one')
  await tab(ui, 'preview')
  expect(await preview(ui)).toBe('## Plan\n- step one')
  expect(await ui.find({ type: 'Input' })).toBeUndefined()

  await tab(ui, 'write')
  expect((await editor(ui)).props.value).toBe('## Plan\n- step one')
  await ui.unmount()
})

test('the tab chosen is remembered for later sessions', async ($, on) => {
  world(on, { mode: 'preview' })
  mock.clock(on)
  await $.session.start(START)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Input' })).toBeUndefined()
  await ui.unmount()
})

test('Split: typing leaves the field alone; the preview catches up after a pause', async ($, on) => {
  world(on)
  const clock = mock.clock(on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await tab(ui, 'split')

  const before = await editor(ui)
  await type(ui, 'Fix the')
  await type(ui, 'Fix the splash')
  const during = await editor(ui)

  // The field is drawn exactly as before: same key, same value.
  expect(during.key).toBe(before.key)
  expect(during.props.value).toBe(before.props.value)
  expect(await preview(ui)).toBeUndefined()

  await clock.advance(500)
  expect(await preview(ui)).toBe('Fix the splash')
  expect((await editor(ui)).key).toBe(before.key)
  await ui.unmount()
})

test('a toolbar button appends, send fills the prompt box', async ($, on) => {
  const fills: string[] = []
  world(on)
  mock.clock(on)
  on('prompt.fill', (_, e) => {
    fills.push(e.text)
    return { isFilled: true }
  })
  on('ui.toast', () => ({ value: undefined }))

  for (const surface of ['terminal', 'desktop'] as const) {
    fills.length = 0
    const ui = await $.ui.mount({ ...PANE, surface })
    await tab(ui, 'split')

    expect((await ui.find({ type: 'Text', text: /Nothing to preview/ }))?.text).toBe(
      'Nothing to preview yet.',
    )

    // No pause: the button must still see the newest typed text.
    await type(ui, 'Fix the splash')
    await ui.press({ key: 'bullet' })
    expect(await preview(ui)).toBe('Fix the splash\n- ')
    expect((await editor(ui)).props.value).toBe('Fix the splash\n- ')

    await ui.press({ key: 'send' })
    expect(fills).toEqual(['Fix the splash\n- '])
    expect((await ui.find({ type: 'Text', text: /Nothing to preview/ }))?.text).toBe(
      'Nothing to preview yet.',
    )
    expect((await editor(ui)).props.value).toBe('')
    await ui.unmount()
  }
})

test('Clear empties a field that was only typed into', async ($, on) => {
  world(on)
  mock.clock(on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  const before = await editor(ui)
  await type(ui, 'typed but never set by the mod')
  await ui.press({ key: 'clear' })
  const after = await editor(ui)

  expect(after.key).not.toBe(before.key)
  expect(after.props.value).toBe('')
  await ui.unmount()
})

test('the Quote button starts a quoted line', async ($, on) => {
  world(on)
  mock.clock(on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await tab(ui, 'split')

  await type(ui, 'The log said:')
  await ui.press({ key: 'quote' })
  expect(await preview(ui)).toBe('The log said:\n> ')

  // Another button after a quote line ends the quote with a blank line first.
  await type(ui, 'The log said:\n> Error 42')
  await ui.press({ key: 'bullet' })
  expect(await preview(ui)).toBe('The log said:\n> Error 42\n\n- ')

  // A second Quote press keeps the quote going.
  await type(ui, '> a')
  await ui.press({ key: 'quote' })
  expect(await preview(ui)).toBe('> a\n> ')
  await ui.unmount()
})

test('the List button continues the numbering of the list above it', async ($, on) => {
  world(on)
  mock.clock(on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await tab(ui, 'split')

  await type(ui, 'Steps:')
  await ui.press({ key: 'numbered' })
  await type(ui, 'Steps:\n1. First')
  await ui.press({ key: 'numbered' })
  await type(ui, 'Steps:\n1. First\n2. Second\n  7. Nested')
  await ui.press({ key: 'numbered' })

  expect(await preview(ui)).toBe('Steps:\n1. First\n2. Second\n  7. Nested\n  8. ')
  await ui.unmount()
})

const MENU = {
  plugin: 'prompt-drafter',
  component: 'ContextMenu',
  requestId: 'menu-1',
  props: {},
  surface: 'desktop',
} as const

test('the right-click menu offers to open the pane while it is closed', async ($, on) => {
  const opened: string[] = []
  world(on)
  mock.clock(on)
  type Pane = { id: string; title: string; isShown: boolean; isFocused: boolean; isPlaced: boolean }
  let panes: Pane[] = []
  on('ui.panes', () => ({ value: panes }))
  on('ui.open', (_, e) => {
    opened.push(e.id)
    panes = [{ id: e.id, title: 'Prompt draft', isShown: true, isFocused: true, isPlaced: true }]
    return { value: { isPlaced: true } }
  })

  const menu = await $.ui.mount(MENU)
  expect((await menu.find({ type: 'Button', text: /Open prompt drafter/ }))?.key).toBe(
    'prompt-drafter:open',
  )
  await menu.press({ key: 'prompt-drafter:open' })
  expect(opened).toEqual(['prompt-drafter'])
  await menu.unmount()

  // Once the pane is open, the menu leaves the entry out.
  const again = await $.ui.mount({ ...MENU, requestId: 'menu-2' })
  expect(await again.find({ type: 'Button', text: /Open prompt drafter/ })).toBeUndefined()
  await again.unmount()
})

test('the right-click menu also offers the pane while it is hidden', async ($, on) => {
  on('ui.panes', () => ({
    value: [{ id: 'prompt-drafter', title: 'Prompt draft', isShown: false, isFocused: false, isPlaced: true }],
  }))

  const menu = await $.ui.mount(MENU)
  expect((await menu.find({ type: 'Button', text: /Open prompt drafter/ }))?.key).toBe(
    'prompt-drafter:open',
  )
  await menu.unmount()
})

test('Close saves what was typed and closes the pane', async ($, on) => {
  const { stored } = world(on)
  mock.clock(on)
  const closed: string[] = []
  on('ui.close', (_, e) => {
    closed.push(e.id)
    return { value: undefined }
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await type(ui, 'Unsaved words')
  await ui.press({ key: 'close' })

  expect(closed).toEqual(['prompt-drafter'])
  expect(textOf(stored['draft:a'])).toBe('Unsaved words')
  await ui.unmount()
})

test('the pane and /draft show the installed version from plugin.json', async ($, on) => {
  world(on)
  mock.clock(on)
  // The path comes with the platform's separators, so match either.
  on('fs.read', (_, e) => ({
    value: /[\\/]\.claude-plugin[\\/]plugin\.json$/.test(e.path) ? '{"version":"9.8.7"}' : '',
  }))
  on('ui.open', () => ({ value: { isPlaced: true } }))

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /prompt-drafter v/ }))?.text).toBe(
      'prompt-drafter v9.8.7',
    )
    await ui.unmount()
  }

  const ran = await $.command.run({
    command: 'draft',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })
  expect(ran.text).toBe('Prompt draft pane opened (v9.8.7).')
})

test('a resumed session gets its own draft back, not another one', async ($, on) => {
  world(on, { 'draft:a': saved('a', 'Mine'), 'draft:b': saved('b', 'Theirs') })
  mock.clock(on)
  await $.session.start(START)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await editor(ui)).props.value).toBe('Mine')
  await ui.unmount()
})

test('a new session starts empty', async ($, on) => {
  world(on, { 'draft:b': saved('b', 'Theirs') })
  mock.clock(on)
  await $.session.start(START)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await editor(ui)).props.value).toBe('')
  await ui.unmount()
})

test('typing saves this draft and leaves the others alone; Clear removes it', async ($, on) => {
  const { stored } = world(on, { 'draft:b': saved('b', 'Theirs') })
  const clock = mock.clock(on)
  await $.session.start(START)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await type(ui, 'Mine')
  await clock.advance(500)
  expect(textOf(stored['draft:a'])).toBe('Mine')
  expect(textOf(stored['draft:b'])).toBe('Theirs')

  await ui.press({ key: 'clear' })
  expect(Object.keys(stored)).toEqual(['draft:b'])
  await ui.unmount()
})

test('the draft 1.0.0 shared goes to the first session with an empty editor', async ($, on) => {
  const { stored } = world(on, { draft: 'From 1.0.0' })
  mock.clock(on)
  await $.session.start(START)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await editor(ui)).props.value).toBe('From 1.0.0')
  expect(Object.keys(stored)).toEqual(['draft:a'])
  await ui.unmount()
})

test('the draft 1.0.0 shared does not replace a draft the session has', async ($, on) => {
  const { stored } = world(on, { draft: 'From 1.0.0', 'draft:a': saved('a', 'Mine') })
  mock.clock(on)
  await $.session.start(START)

  expect(stored).toEqual({ draft: 'From 1.0.0', 'draft:a': saved('a', 'Mine') })
})

test('/clear keeps the draft on screen and moves it to the new session', async ($, on) => {
  const session = world(on)
  const clock = mock.clock(on)
  await $.session.start(START)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await type(ui, 'Before')
  await clock.advance(500)
  session.id = 'b'
  await type(ui, 'Before and after')
  await clock.advance(500)

  expect(Object.keys(session.stored)).toEqual(['draft:b'])
  expect(textOf(session.stored['draft:b'])).toBe('Before and after')
  await ui.unmount()
})

test('resuming another session in the same window swaps the drafts', async ($, on) => {
  const session = world(on, { 'draft:b': saved('b', 'Theirs') })
  mock.clock(on)
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  // The kit lets no test hook answer that a session was loaded, only a skip, so
  // the swap is the changed id.
  on('session.load', () => {
    session.id = 'b'
    return { skip: 'test' }
  })
  await $.session.start(START)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // Not yet saved when the session ends.
  await type(ui, 'Mine')
  await $.session.end({ reason: 'resume', sessionId: 'a', resume: { id: 'a' } })
  await $.session.load({ id: 'b' })

  expect((await editor(ui)).props.value).toBe('Theirs')
  expect(textOf(session.stored['draft:a'])).toBe('Mine')
  expect(textOf(session.stored['draft:b'])).toBe('Theirs')
  await ui.unmount()
})

test('the drafts of deleted sessions go; those of existing ones stay', async ($, on) => {
  const { stored } = world(on, {
    'draft:kept': saved('kept', 'Its transcript is there'),
    'draft:moved': saved('moved', 'Its transcript is in another folder'),
    'draft:gone': saved('gone', 'Its session was deleted'),
    'draft:new': { ...saved('new', 'No prompt sent yet'), savedAt: DAY },
    'draft:none': { ...saved('none', 'Keeps no transcript'), transcript: '' },
  })
  const clock = mock.clock(on)
  await clock.advance(DAY + 1000)
  on('fs.list', (_, e) => ({
    value: e.path === 'C:\\projects' ? [folder('one'), folder('two')] : [],
  }))
  on('fs.exists', (_, e) => ({
    // The path comes with the platform's separators, so compare without them.
    value: /\bone\Wkept\.jsonl$|\btwo\Wmoved\.jsonl$/.test(e.path),
  }))
  await $.session.start(START)

  expect(Object.keys(stored)).toEqual(['draft:kept', 'draft:moved', 'draft:new', 'draft:none'])
})

test('no draft goes when the transcripts cannot be read', async ($, on) => {
  const { stored } = world(on, { 'draft:b': saved('b', 'Theirs') })
  const clock = mock.clock(on)
  await clock.advance(2 * DAY)
  on('fs.exists', () => ({ value: false }))
  on('fs.list', () => {
    throw new Error('unreadable')
  })
  await $.session.start(START)

  expect(Object.keys(stored)).toEqual(['draft:b'])
})
