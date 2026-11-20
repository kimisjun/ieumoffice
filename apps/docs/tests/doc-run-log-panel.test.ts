/**
 * C04 round-2 — the real AiPanel mounted against the document-owned log:
 * the independent SPEC review (r1) demanded these counterexamples be pinned.
 *
 * P1-3 — a receipt alone brings up the shared card (the subscription path
 *        actually re-renders React), and retention release takes the button
 *        away at once.
 * P0  — a replaced document shows none of the old cards, and an old restore
 *        reference cannot touch the new document.
 * P1-1 — the existing card button restores through the existing callback and
 *        both card kinds follow the shared log's verdicts.
 * P1-4 — the transcript reload path maps persisted work metadata to `restored`
 *        records whose cards show as expired (persisting that metadata through
 *        the store is a declared follow-up: the store whitelists fields and is
 *        outside this phase's allowed files).
 */
import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { AiPanel } from '../src/renderer/ai/AiPanel'
import { captureRollbackSnapshot } from '../src/renderer/ai/rollback-snapshot'
import {
  documentRunLog,
  observeDocumentRun,
  resetDocumentRunLog,
  runAsOwnDispatch,
  type DocRunReceiptLike,
} from '../src/renderer/ai/run-changes'
import { noteDocumentSwapped } from '../src/renderer/file-actions'
import { MAX_ROLLBACK_SNAPSHOTS } from '../src/renderer/ai/chat-retention'
import { AI_PROVIDERS, type AiSettings } from '../src/shared/ipc'

const settings: AiSettings = {
  provider: 'anthropic',
  providers: Object.fromEntries(
    AI_PROVIDERS.map((p) => [p.id, { apiKey: '', model: p.defaultModel }]),
  ) as AiSettings['providers'],
}

interface JsonNode {
  type: string
  attrs?: Record<string, unknown>
  content?: JsonNode[]
  text?: string
}
const text = (value: string): JsonNode => ({ type: 'text', text: value })
const para = (value: string): JsonNode => ({
  type: 'docParagraph',
  attrs: { docxIndex: 0 },
  content: [text(value)],
})

function createEditor(): Editor {
  return new Editor({
    element: document.createElement('div'),
    extensions: editorExtensions,
    content: { type: 'doc', content: [para('Origin')] },
  })
}

const texts = (editor: Editor): string[] =>
  editor.state.doc.content.content.map((n) => n.textContent)

/**
 * The work's own change as the external bridge's request produces it: the mark
 * lands in one transaction (like the bridge's executor sets it) and the whole
 * edit runs inside the request's own tagged dispatch run (C04U r9 — the
 * restore point binds to that dispatch, never to the receipt's registration).
 * A fresh call object per request.
 */
function workEdit(editor: Editor, label: string): unknown {
  const call = {}
  runAsOwnDispatch({ surface: 'mcp', call }, () => {
    let pos = 0
    for (let i = 0; i < editor.state.doc.childCount; i++) pos += editor.state.doc.child(i).nodeSize
    const tr = editor.state.tr.insertText(label, pos - 1, pos - 1)
    const last = tr.doc.childCount - 1
    const lastBlock = tr.doc.child(last)
    tr.setNodeMarkup(last, undefined, { ...lastBlock.attrs, aiChanged: true })
    editor.view.dispatch(tr)
  })
  // R9-01: the call object is the request's identity — the receipt carries it
  return call
}

function mount(element: React.ReactElement): { container: HTMLElement; cleanup: () => void } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  act(() => root.render(element))
  return {
    container,
    cleanup: () => {
      act(() => root.unmount())
      container.remove()
    },
  }
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

let restoreProjectApi: (() => void) | null = null
function mockProjectApi(history: unknown[] = []) {
  const win = window as unknown as { projectApi?: unknown }
  const previous = win.projectApi
  win.projectApi = {
    resolveChat: vi.fn(async () => ({ projectId: 'p', chatId: 'c' })),
    loadChat: vi.fn(async () => history),
  }
  restoreProjectApi = () => {
    win.projectApi = previous
  }
}

beforeAll(() => {
  Element.prototype.scrollTo ??= () => {}
})

afterEach(() => {
  restoreProjectApi?.()
  restoreProjectApi = null
  resetDocumentRunLog()
})

const receipt = (over: Partial<DocRunReceiptLike> = {}): DocRunReceiptLike => ({
  runId: 'w1',
  connectionId: 'conn-A',
  documentId: 'test.docx',
  changes: 1,
  state: 'completed',
  snapshot: undefined,
  ...over,
})

const revertButtons = (container: HTMLElement): NodeListOf<HTMLButtonElement> =>
  container.querySelectorAll<HTMLButtonElement>('button[data-action="ai-changes-revert"]')

describe('the panel shows external works through the shared card', () => {
  it('a receipt alone brings the card up, and the existing button restores', async () => {
    mockProjectApi()
    const editor = createEditor()
    const snapshot = captureRollbackSnapshot(editor)
    const { container, cleanup } = mount(
      createElement(AiPanel, { editor, blocks: [], settings, open: true }),
    )
    try {
      await flush()
      expect(container.querySelector('.ai-run-log-record')).toBeNull()

      // the document changed under the bridge's work — its own change carries
      // the mark in one transaction and lands in the request's own tagged
      // dispatch run (C04U r9 attribution contract)
      const call = workEdit(editor, 'Added')
      await act(async () => {
        observeDocumentRun(receipt({ snapshot: snapshot as ProseMirrorNode, dispatch: call }))
      })
      await flush()

      // …and the card is on screen with the existing restore button
      const buttons = revertButtons(container)
      expect(buttons).toHaveLength(1)
      expect(texts(editor).join(' ')).toContain('Added')

      act(() => buttons[0]!.click())
      await flush()
      // the existing callback restored the document; the card is now "taken back"
      expect(texts(editor).join(' ')).not.toContain('Added')
      expect(revertButtons(container)).toHaveLength(0)
      const card = container.querySelector('.ai-run-log-record .ai-run-changes')
      expect(card?.getAttribute('data-state')).toBe('reverted')
    } finally {
      cleanup()
      editor.destroy()
    }
  })

  it('retention release takes the restore buttons away at once', async () => {
    mockProjectApi()
    const editor = createEditor()
    const { container, cleanup } = mount(
      createElement(AiPanel, { editor, blocks: [], settings, open: true }),
    )
    try {
      await flush()
      await act(async () => {
        for (let i = 0; i < MAX_ROLLBACK_SNAPSHOTS + 2; i++) {
          // each work really changed the document in its own tagged dispatch
          // run (C04U r9), and its receipt lands right after — the serialized
          // bridge's order
          const call = workEdit(editor, `W${i}`)
          observeDocumentRun(
            receipt({
              runId: `w${i}`,
              snapshot: {} as ProseMirrorNode,
              changes: 1,
              state: 'completed',
              // R9-01: the receipt carries its own request's call identity
              dispatch: call,
              // C04U (r9, 안2): `changeBinding` is wire compatibility only —
              // the log NEVER reads it; the restore point binds to the
              // request's own tagged dispatch run above
              changeBinding: {
                before: { body: `w${i}-before` },
                after: { body: `w${i}-after` },
              },
            }),
          )
          // one synchronous run of dispatches is one stretch — close this
          // work's stretch before the next work's dispatch opens its own
          await Promise.resolve()
        }
      })
      await flush()
      const records = container.querySelectorAll('.ai-run-log-record')
      expect(records).toHaveLength(MAX_ROLLBACK_SNAPSHOTS + 2)
      // only the newest MAX_ROLLBACK_SNAPSHOTS still offer the restore
      expect(revertButtons(container)).toHaveLength(MAX_ROLLBACK_SNAPSHOTS)
      // the released ones show as expired — never as an actionable card
      const expired = container.querySelectorAll(
        '.ai-run-log-record .ai-run-changes[data-state="expired"]',
      )
      expect(expired).toHaveLength(2)
    } finally {
      cleanup()
      editor.destroy()
    }
  })
})

describe('P0: a replaced document shows none of the old cards', () => {
  it('drops the old records on a document swap and an old reference is inert', async () => {
    mockProjectApi()
    const editor = createEditor()
    const snapshot = captureRollbackSnapshot(editor)
    const first = mount(createElement(AiPanel, { editor, blocks: [], settings, open: true }))
    await flush()
    // the work really changed the document in its own tagged dispatch run
    // (C04U r9) before its receipt lands
    const call = workEdit(editor, 'WorkEdit')
    await act(async () => {
      observeDocumentRun(
        receipt({
          snapshot: snapshot as ProseMirrorNode,
          // R9-01: the receipt carries its own request's call identity
          dispatch: call,
          // C04U (r9, 안2): `changeBinding` is wire compatibility only — the
          // log NEVER reads it
          changeBinding: { before: snapshot, after: { body: 'changed' } },
        }),
      )
    })
    await flush()
    expect(revertButtons(first.container)).toHaveLength(1)
    const oldKey = documentRunLog().records()[0]!.key
    first.cleanup()

    // the same editor/tab opens another document: the generation moves on
    noteDocumentSwapped()
    const second = mount(createElement(AiPanel, { editor, blocks: [], settings, open: true }))
    try {
      await flush()
      // A's card is gone from B…
      expect(second.container.querySelector('.ai-run-log-record')).toBeNull()
      // …and A's restore reference cannot touch B
      expect(documentRunLog().canRevert(oldKey)).toBe(false)
      const before = texts(editor)
      act(() => documentRunLog().revert(oldKey))
      expect(texts(editor)).toEqual(before)
    } finally {
      second.cleanup()
      editor.destroy()
    }
  })
})

describe('r2 P0: a work is bound to the document it was born on', () => {
  it('a late receipt of the old work never resurrects it on the next document', async () => {
    mockProjectApi()
    const editor = createEditor()
    const snapshot = captureRollbackSnapshot(editor)
    const first = mount(createElement(AiPanel, { editor, blocks: [], settings, open: true }))
    await flush()
    // the work really changed the document in its own tagged dispatch run
    // (C04U r9) before its receipt lands
    const call = workEdit(editor, 'WorkEdit')
    await act(async () => {
      observeDocumentRun(
        receipt({
          runId: 'w1',
          snapshot: snapshot as ProseMirrorNode,
          // R9-01: the receipt carries its own request's call identity
          dispatch: call,
          // C04U (r9, 안2): `changeBinding` is wire compatibility only — the
          // log NEVER reads it
          changeBinding: { before: snapshot, after: { body: 'changed' } },
        }),
      )
    })
    await flush()
    expect(revertButtons(first.container)).toHaveLength(1)
    first.cleanup()

    // the same editor opens another document: the generation moves on
    noteDocumentSwapped()
    const second = mount(createElement(AiPanel, { editor, blocks: [], settings, open: true }))
    try {
      await flush()
      expect(second.container.querySelector('.ai-run-log-record')).toBeNull()
      // A's work emits a late receipt AFTER the swap (teardown cancel)
      await act(async () => {
        observeDocumentRun(receipt({ runId: 'w1', changes: 1, state: 'cancelled' }))
      })
      await flush()
      // it must not create a card on B…
      expect(second.container.querySelector('.ai-run-log-record')).toBeNull()
      expect(
        documentRunLog()
          .records()
          .filter((r) => r.documentKey === '1'),
      ).toHaveLength(0)
      // …and the late receipt lands nothing new on B's body
      expect(texts(editor).join(' ')).toContain('Origin')
      expect(texts(editor).join(' ')).not.toContain('Added')
    } finally {
      second.cleanup()
      editor.destroy()
    }
  })
})

describe('P1-4: the transcript reload path restores records without undo points', () => {
  it('shows a reloaded work record as an expired card and marks it restored', async () => {
    mockProjectApi([
      { role: 'user', text: 'earlier question' },
      { role: 'assistant', text: 'earlier answer', runChanges: { state: 'applied', count: 2 } },
    ])
    const editor = createEditor()
    const { container, cleanup } = mount(
      createElement(AiPanel, { editor, blocks: [], settings, open: true }),
    )
    try {
      await flush()
      await flush()
      // the stored work record is back in the document-owned log…
      const restored = documentRunLog()
        .records()
        .filter((r) => r.restore === 'restored')
      expect(restored).toHaveLength(1)
      expect(restored[0]!.snapshot).toBeUndefined()
      expect(documentRunLog().canRevert(restored[0]!.key)).toBe(false)
      // …and its historic card shows the run as expired, with no restore button
      const historicCard = container.querySelector('.ai-msg-historic .ai-run-changes')
      expect(historicCard).not.toBeNull()
      expect(historicCard!.getAttribute('data-state')).toBe('expired')
      expect(revertButtons(container)).toHaveLength(0)
    } finally {
      cleanup()
      editor.destroy()
    }
  })
})
