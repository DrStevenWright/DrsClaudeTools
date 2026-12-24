import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { DraftMode } from '../types'

const PANE = 'prompt-drafter'
// Each session's draft is stored under its own key: this prefix, then its id.
const DRAFT_PREFIX = 'draft:'
// Up to 1.0.0 one draft, a plain string under this key, served every session.
const SHARED_STORE_KEY = 'draft'
// How long a draft is safe from the clean-up. A session has no transcript until
// its first prompt, so a young draft without one may well be in use.
const CLEAN_UP_AFTER_MS = 24 * 60 * 60 * 1000
const MODE_STORE_KEY = 'mode'
// How long typing must pause before the preview (and saved draft) catch up.
const PREVIEW_DELAY_MS = 400
// Rows the Write tab spends on everything but the editor (tabs, toolbar,
// bottom buttons, the version line and the gaps between), with some slack for
// a wrapped toolbar, so the pane never grows past its window and never scrolls
// itself.
const WRITE_OVERHEAD_ROWS = 12

// The installed version, read from this plugin's own plugin.json so it always
// matches what is loaded. Undefined until read, or if it can't be read.
let version: string | undefined

async function loadVersion($: EngineInterface): Promise<string | undefined> {
  if (version !== undefined) return version
  try {
    const manifest = JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`)) as {
      version?: unknown
    }
    if (typeof manifest.version === 'string') version = manifest.version
  } catch {
    // Leave it unknown: the pane works the same without it.
  }
  return version
}

// The draft as the preview and the saved copy know it; mirrored to $.store so
// it comes back when the session is resumed. Typing reaches it after a pause.
const draft = atom({ plugin: 'prompt-drafter', key: 'draft' } as const, '')
// What the editor field is drawn holding. It changes only when the mod itself
// sets the text (a button, Clear, Send, a tab switch, a restored draft), never
// while you type: redrawing the field with new text resets it mid-typing.
// `gen` gives the field a fresh key on each such change, so even the same text
// (Clear on an unsaved draft) is drawn afresh.
const field = atom({ plugin: 'prompt-drafter', key: 'field' } as const, { text: '', gen: 0 })
// The session whose draft this is. /clear gives the conversation a new id with
// the pane still open, and this is how the change is noticed.
const owner = atom({ plugin: 'prompt-drafter', key: 'owner' } as const, '')
// Write: the editor alone, filling the pane. Preview: the rendered draft
// alone. Split: editor with the live preview below it (the pane may scroll).
const mode = atom({ plugin: 'prompt-drafter', key: 'mode' } as const, 'write' as DraftMode)

// The newest text typed into the field, ahead of the debounced `draft`.
let latest: string | undefined
let typingToken = 0

const SNIPPETS = {
  bullet: '- ',
  numbered: '1. ',
  code: '```cpp\n\n```\n',
  heading: '## ',
  quote: '> ',
} as const

const MODES: { mode: DraftMode; label: string }[] = [
  { mode: 'write', label: 'Write' },
  { mode: 'preview', label: 'Preview' },
  { mode: 'split', label: 'Split' },
]

function isMode(value: unknown): value is DraftMode {
  return value === 'write' || value === 'preview' || value === 'split'
}

function appendSnippet(text: string, snippet: string): string {
  if (text.length === 0) return snippet
  const base = text.endsWith('\n') ? text : text + '\n'
  // Markdown carries a quote on until a blank line, so anything other than
  // another quote line added after a quote gets a blank line first.
  const lines = base.split('\n')
  const lastLine = lines[lines.length - 2] ?? ''
  if (/^\s*>/.test(lastLine) && !snippet.startsWith('>')) return base + '\n' + snippet
  return base + snippet
}

// The next item of a numbered list: one past the last line's number (keeping
// its indent) when the draft's last non-empty line is a numbered item, else 1.
function nextNumberedItem(text: string): string {
  const lines = text.split('\n')
  let i = lines.length - 1
  while (i >= 0 && (lines[i] ?? '').trim() === '') i--
  const match = i >= 0 ? /^(\s*)(\d+)[.)]\s/.exec(lines[i] ?? '') : null
  return match ? `${match[1] ?? ''}${Number(match[2]) + 1}. ` : SNIPPETS.numbered
}

// `transcript` is the session's transcript file, '' where it keeps none.
type SavedDraft = { text: string; savedAt: number; transcript: string }

function isSavedDraft(value: unknown): value is SavedDraft {
  const saved = value as Partial<SavedDraft> | null | undefined
  return (
    typeof saved?.text === 'string' &&
    typeof saved.savedAt === 'number' &&
    typeof saved.transcript === 'string'
  )
}

async function writeDraft($: EngineInterface, id: string, text: string): Promise<void> {
  if (text.trim().length === 0) {
    await $.store.delete(DRAFT_PREFIX + id)
    return
  }
  const { transcriptPath } = await $.session.info()
  const saved: SavedDraft = { text, savedAt: await $.clock.now(), transcript: transcriptPath }
  await $.store.set(DRAFT_PREFIX + id, saved)
}

// Whether a session's transcript is still there. Changing a session's folder
// moves the file to another project's folder, so look in all of them.
async function hasTranscript($: EngineInterface, id: string, transcript: string): Promise<boolean> {
  if (await $.fs.exists(transcript)) return true
  const projects = transcript.replace(/[\\/][^\\/]+[\\/][^\\/]+$/, '')
  for (const folder of await $.fs.list(projects)) {
    if (await $.fs.exists(`${projects}/${folder.name}/${id}.jsonl`)) return true
  }
  return false
}

// Delete the drafts of deleted sessions: those whose transcript is gone. When
// in doubt (no transcript kept, a folder that can't be read) the draft stays.
async function cleanUpDrafts($: EngineInterface): Promise<void> {
  const own = DRAFT_PREFIX + (await $.session.id())
  const now = await $.clock.now()
  for (const key of await $.store.keys()) {
    if (!key.startsWith(DRAFT_PREFIX) || key === own) continue
    const saved = await $.store.get(key)
    if (!isSavedDraft(saved) || saved.transcript === '') continue
    if (now - saved.savedAt < CLEAN_UP_AFTER_MS) continue
    if (await hasTranscript($, key.slice(DRAFT_PREFIX.length), saved.transcript)) continue
    await $.store.delete(key)
  }
}

// Save the draft under this session's id. After a /clear that is a new id, and
// the copy under the old one goes: the draft moved along with the person.
async function saveDraft($: EngineInterface, text: string): Promise<void> {
  const id = await $.session.id()
  const previous = await read($, owner)
  await writeDraft($, id, text)
  if (previous === id) return
  await update($, owner, () => id)
  if (previous !== '') await $.store.delete(DRAFT_PREFIX + previous)
}

// Put a text in the draft and the field without saving it.
async function showText($: EngineInterface, text: string): Promise<number> {
  latest = text
  typingToken++
  await update($, draft, () => text)
  const gen = (await read($, field)).gen + 1
  await update($, field, () => ({ text, gen }))
  return gen
}

// Bring the pane in line with the session it is in: show the draft saved for
// it, or, with none saved, keep what is on screen (a /clear) and save it here.
async function settleDraft($: EngineInterface): Promise<void> {
  const id = await $.session.id()
  if ((await read($, owner)) === id) return
  const saved = await $.store.get(DRAFT_PREFIX + id)
  if (isSavedDraft(saved)) {
    await showText($, saved.text)
    await update($, owner, () => id)
  } else {
    await saveDraft($, await currentText($))
  }
}

const editorKey = (gen: number) => `editor-${gen}`

async function currentText($: EngineInterface): Promise<string> {
  return latest ?? (await read($, draft))
}

// Typing: remember the text now, let the preview and the save catch up once
// typing pauses. Nothing the field is drawn from changes, so it is not reset.
function onTyped($: EngineInterface, value: string): void {
  latest = value
  const token = ++typingToken
  void $.clock
    .sleep(PREVIEW_DELAY_MS)
    .then(async () => {
      if (token !== typingToken) return
      await update($, draft, () => value)
      await saveDraft($, value)
    })
    // A wait cut short (the mod reloading, the session ending) just drops it.
    .catch(() => undefined)
}

// The mod sets the text: redraw the field with it and put the focus back.
async function setText($: EngineInterface, value: string): Promise<void> {
  const gen = await showText($, value)
  await saveDraft($, value)
  void $.ui.focus({ requestId: PANE, key: editorKey(gen) }).catch(() => undefined)
}

// Switching tabs: bring the draft and the field up to date with what was typed
// (the field is redrawn when the editor comes back), then change the tab.
async function setMode($: EngineInterface, next: DraftMode): Promise<void> {
  if ((await read($, mode)) === next) return
  await setText($, await currentText($))
  await update($, mode, () => next)
  await $.store.set(MODE_STORE_KEY, next)
}

// Bumped whenever the pane opens or closes. The right-click menu reads it, so
// the menu is asked again then instead of reusing a stale answer.
const paneChanges = atom({ plugin: 'prompt-drafter', key: 'paneChanges' } as const, 0)

async function openPane($: EngineInterface): Promise<void> {
  await $.ui.open({ id: PANE, title: 'Prompt draft', focus: true })
  // The pane opens even if the saved drafts can't be read.
  await settleDraft($).catch(() => undefined)
  await update($, paneChanges, n => n + 1)
}

// Whether the pane is on screen. A pane the person hid (or that sits behind
// another pane's tab) is still open but not shown, and counts as not shown.
async function isPaneShown($: EngineInterface): Promise<boolean> {
  try {
    return (await $.ui.panes()).some(pane => pane.id === PANE && pane.isShown)
  } catch {
    return false
  }
}

// Close the pane for real (not just hide it). Whatever was typed is saved
// first, so nothing is lost.
async function closePane($: EngineInterface): Promise<void> {
  const text = await currentText($)
  typingToken++
  await update($, draft, () => text)
  await saveDraft($, text)
  await $.ui.close({ id: PANE }).catch(() => undefined)
}

function bodyRows(e: { props?: unknown; viewport?: { rows?: number } }): number {
  const scroll = (e.props as { scroll?: { bodyRows?: number } } | undefined)?.scroll
  return scroll?.bodyRows ?? e.viewport?.rows ?? 30
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'draft',
      description: 'Open the prompt drafting pane',
    })

    // This session's own draft, if it is a resumed one.
    await settleDraft($)
    // The one draft that 1.0.0 shared between sessions goes to the first session
    // to start with an empty editor, so that it isn't lost.
    const shared = await $.store.get(SHARED_STORE_KEY)
    if (typeof shared === 'string') {
      const now = await currentText($)
      if (now.trim().length === 0 && shared.trim().length > 0) {
        await showText($, shared)
        await saveDraft($, shared)
      }
      if (now.trim().length === 0 || now === shared) await $.store.delete(SHARED_STORE_KEY)
    }
    await cleanUpDrafts($).catch(() => undefined)
    // The tab last chosen.
    const savedMode = await $.store.get(MODE_STORE_KEY)
    if (isMode(savedMode)) await update($, mode, () => savedMode)

    return next(e)
  })

  // Save what was typed in the last moments. Where another session takes this
  // one's place in the same window, leave it an empty pane to fill.
  on('session.end', async ($, e, next) => {
    if (latest !== undefined) await writeDraft($, e.sessionId, latest)
    if (e.reason === 'resume') {
      await showText($, '')
      await update($, owner, () => '')
    }

    return next(e)
  })

  // The conversation was swapped (resume, /clear, branch): follow it.
  on('session.load', async ($, e, next) => {
    const loaded = await next(e)
    await settleDraft($).catch(() => undefined)

    return loaded
  })

  on('command.run', { command: 'draft' }, async $ => {
    await openPane($)

    const v = await loadVersion($)

    return { text: v ? `Prompt draft pane opened (v${v}).` : 'Prompt draft pane opened.' }
  })

  on('ui.close', async ($, e, next) => {
    const closed = await next(e)
    if (e.id === PANE) await update($, paneChanges, n => n + 1)

    return closed
  })

  // Right-click menu (desktop app): offer to show the pane while it isn't on
  // screen, whether closed or hidden.
  on('ui.render', { component: 'ContextMenu' }, async ($, e, next) => {
    await read($, paneChanges)
    if (await isPaneShown($)) return next(e)

    const { Button, Text } = $.ui.resolve(e)

    return (
      <Button key="prompt-drafter:open" label="Open prompt drafter" onPress={() => void openPane($)}>
        Open prompt drafter <Text dimColor>· Draft and format a prompt before sending it</Text>
      </Button>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Markdown } = $.ui.resolve(e)
    if (!Input) {
      return <Text dimColor>This surface cannot draw a text field.</Text>
    }

    const current = await read($, mode)
    const text = await read($, draft)
    const shown = await read($, field)
    const rows = bodyRows(e)
    const editorRows =
      current === 'split'
        ? Math.max(6, Math.min(20, Math.floor(rows / 2) - 4))
        : Math.max(6, rows - WRITE_OVERHEAD_ROWS)

    const add = (snippet: string | ((current: string) => string)) => () => {
      void currentText($).then(now =>
        setText($, appendSnippet(now, typeof snippet === 'string' ? snippet : snippet(now))),
      )
    }

    const tabs = (
      <Box flexDirection="row" gap={1}>
        {MODES.map(m => (
          <Button
            key={`tab-${m.mode}`}
            label={m.label}
            variant={m.mode === current ? 'primary' : 'secondary'}
            onPress={() => void setMode($, m.mode)}
          />
        ))}
        <Button key="close" label="✕ Close" onPress={() => void closePane($)} />
      </Box>
    )

    const previewBody =
      text.trim().length > 0 ? (
        <Markdown key="preview" text={text} />
      ) : (
        <Text dimColor>Nothing to preview yet.</Text>
      )

    const v = await loadVersion($)
    const footer = v ? <Text dimColor>prompt-drafter v{v}</Text> : null

    if (current === 'preview') {
      return (
        <Box flexDirection="column" gap={1}>
          {tabs}
          {previewBody}
          {footer}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" gap={1}>
        {tabs}

        <Box flexDirection="row" flexWrap="wrap" gap={1}>
          <Button key="bullet" label="• Bullet" onPress={add(SNIPPETS.bullet)} />
          <Button key="numbered" label="1. List" onPress={add(nextNumberedItem)} />
          <Button key="code" label="{ } Code block" onPress={add(SNIPPETS.code)} />
          <Button key="heading" label="# Heading" onPress={add(SNIPPETS.heading)} />
          <Button key="quote" label="❝ Quote" onPress={add(SNIPPETS.quote)} />
        </Box>

        <Input
          key={editorKey(shown.gen)}
          placeholder="Draft your prompt in Markdown. Shift+Enter for a new line."
          value={shown.text}
          rows={editorRows}
          submitLabel="Save"
          autoFocus
          onInput={value => onTyped($, value)}
          onSubmit={value => onTyped($, value)}
        />

        <Box flexDirection="row" gap={1}>
          <Button
            key="send"
            label="Send to prompt box"
            variant="primary"
            onPress={() => {
              void (async () => {
                const now = await currentText($)
                if (now.trim().length === 0) {
                  $.ui.toast('The draft is empty.')
                  return
                }
                const filled = await $.prompt.fill({ text: now, mode: 'replace' })
                if (filled.isFilled) {
                  await setText($, '')
                  $.ui.toast('Draft moved to the prompt box. Review it, then press Enter to send.')
                } else {
                  $.ui.toast(
                    filled.refusal === 'dialog'
                      ? 'A dialog is open; close it and try again.'
                      : 'Could not fill the prompt box. Use Copy instead.',
                  )
                }
              })()
            }}
          />
          <Button
            key="copy"
            label="Copy"
            onPress={press => {
              void (async () => {
                const now = await currentText($)
                const copied = await $.ui.copy({ text: now, surface: press.surface })
                $.ui.toast(copied.isCopied ? 'Draft copied.' : 'Could not copy the draft.')
              })()
            }}
          />
          <Button key="clear" label="Clear" onPress={() => void setText($, '')} />
        </Box>

        {current === 'split' && <Text dimColor>Preview</Text>}
        {current === 'split' && previewBody}
        {footer}
      </Box>
    )
  })
}
