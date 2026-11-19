import { afterEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { installMcpBridge } from '../src/renderer/mcp-bridge'
import type { FileActionContext } from '../src/renderer/file-actions'
import type { McpCommandMessage, McpCommandResult } from '../src/shared/ipc'

/**
 * Renderer half of the MCP bridge against a real Tiptap editor: the shell
 * forwards the same commands an external agent sends, and the bridge runs them
 * through the built-in agent's executors.
 */

interface JsonNode {
  type: string
  attrs?: Record<string, unknown>
  content?: JsonNode[]
  text?: string
}

const text = (value: string): JsonNode => ({ type: 'text', text: value })
const heading = (value: string, level = 1): JsonNode => ({
  type: 'docHeading',
  attrs: { docxIndex: null, level },
  content: [text(value)],
})
const para = (value: string): JsonNode => ({
  type: 'docParagraph',
  attrs: { docxIndex: null },
  content: [text(value)],
})

const liveEditors: Editor[] = []

function createEditor(content: JsonNode[]): Editor {
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: editorExtensions,
    content: { type: 'doc', content },
  })
  liveEditors.push(editor)
  return editor
}

afterEach(() => {
  for (const editor of liveEditors.splice(0)) editor.destroy()
})

function install(editor: Editor) {
  let handler: ((message: McpCommandMessage) => void) | undefined
  let notify: ((result: McpCommandResult) => void) | undefined
  window.desktop = {
    onMcpCommand: (callback: (message: McpCommandMessage) => void) => {
      handler = callback
      return () => {
        handler = undefined
      }
    },
    reportMcpResult: (result: McpCommandResult) => notify?.(result),
    signalMcpReady: () => {},
  } as unknown as typeof window.desktop
  const ctx = {
    editor,
    doc: { parsed: { blocks: [] }, isBlank: false },
  } as unknown as FileActionContext
  const uninstall = installMcpBridge({ getCtx: () => ctx })
  let seq = 0
  const send = (
    command: McpCommandMessage['command'],
    payload: unknown,
    expectedRevision?: number,
  ) => {
    const result = new Promise<McpCommandResult>((resolve) => {
      notify = resolve
    })
    handler!({
      requestId: `t-${++seq}`,
      command,
      payload,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    })
    return result
  }
  return { send, uninstall }
}

describe('MCP bridge read_blocks', () => {
  it('returns the full block HTML instead of the clipped preview', async () => {
    const long = 'A sentence that is far longer than a block-list preview. '.repeat(12).trim()
    const editor = createEditor([heading('Title'), para(long)])
    const { send, uninstall } = install(editor)
    try {
      const result = await send('read_blocks', { startBlockIndex: 1, endBlockIndex: 1 })
      expect(result.ok).toBe(true)
      expect((result.result as { text: string }).text).toBe(`<p>${long}</p>`)
    } finally {
      uninstall()
    }
  })

  it('passes the paging offset through and reassembles the range', async () => {
    const long = 'A'.repeat(30_000)
    const editor = createEditor([para(long)])
    const { send, uninstall } = install(editor)
    try {
      const first = await send('read_blocks', { startBlockIndex: 0, endBlockIndex: 0 })
      expect(first.ok).toBe(true)
      const firstText = (first.result as { text: string }).text
      expect(firstText).toContain('truncated')
      const offset = Number(/offset=(\d+)/.exec(firstText)?.[1])
      expect(offset).toBeGreaterThan(0)

      const second = await send('read_blocks', { startBlockIndex: 0, endBlockIndex: 0, offset })
      expect(second.ok).toBe(true)
      expect((second.result as { text: string }).text).toContain('end of range')
    } finally {
      uninstall()
    }
  })

  it('clears the stale-index guard after a successful read', async () => {
    const editor = createEditor([para('Original')])
    const { send, uninstall } = install(editor)
    try {
      const read = await send('read_blocks', { startBlockIndex: 0, endBlockIndex: 0 })
      expect(read.ok).toBe(true)

      // a user edit outside the agent pipeline makes the block indexes stale
      editor.view.dispatch(
        editor.state.tr.insertText(' user edit', editor.state.doc.child(0).content.size + 1),
      )
      const refused = await send('replace_blocks', {
        startBlockIndex: 0,
        endBlockIndex: 0,
        html: '<p>Rewritten</p>',
      })
      expect(refused.ok).toBe(false)
      expect(refused.error).toContain('edited by the user')

      const fresh = await send('read_blocks', { startBlockIndex: 0, endBlockIndex: 0 })
      expect(fresh.ok).toBe(true)
      expect((fresh.result as { text: string }).text).toContain('Original user edit')

      const retried = await send('replace_blocks', {
        startBlockIndex: 0,
        endBlockIndex: 0,
        html: '<p>Rewritten</p>',
      })
      expect(retried.ok).toBe(true)
      expect(editor.state.doc.child(0).textContent).toBe('Rewritten')
    } finally {
      uninstall()
    }
  })

  it('reports an invalid range as an error', async () => {
    const editor = createEditor([para('Only block')])
    const { send, uninstall } = install(editor)
    try {
      const result = await send('read_blocks', { startBlockIndex: 0, endBlockIndex: 5 })
      expect(result.ok).toBe(false)
      expect(result.error).toContain('block index invalid or out of range')
    } finally {
      uninstall()
    }
  })
})

/**
 * C02 — open-document target binding: pre-save content/selection/revision and
 * per-request revision verification (contract: P01 G4/G4obs probes — the write
 * reports the pre-change content/selection/revision it bound to; a write bound
 * to an older revision is refused and leaves the document unchanged).
 */
describe('MCP bridge document-state binding', () => {
  it('read_document reports the pre-save content, the selection range, and the revision', async () => {
    const editor = createEditor([para('Saved state'), para('Second block')])
    // the user selects part of the second block — unsaved, live selection
    editor.commands.setTextSelection({ from: 14, to: 20 })
    const { send, uninstall } = install(editor)
    try {
      const result = await send('read_document', {})
      expect(result.ok).toBe(true)
      const state = result.result as {
        text: string
        revision?: unknown
        selection?: { from: number; to: number; empty: boolean; text: string }
      }
      expect(state.text).toContain('Second block')
      expect(typeof state.revision, 'read_document must report the revision').toBe('number')
      expect(state.selection, 'read_document must report the selection range').toBeDefined()
      expect(state.selection?.from).toBe(14)
      expect(state.selection?.to).toBe(20)
      expect(state.selection?.empty).toBe(false)
      expect(state.selection?.text).toBe('Second')
    } finally {
      uninstall()
    }
  })

  it('read_document reports unsaved edits and a selection that tracks a user change', async () => {
    const editor = createEditor([para('Before')])
    // a real unsaved edit (a user-style transaction outside the agent pipeline)
    editor.view.dispatch(editor.state.tr.insertText(' edited', 7))
    editor.commands.setTextSelection({ from: 1, to: 7 })
    const { send, uninstall } = install(editor)
    try {
      const result = await send('read_document', {})
      expect(result.ok).toBe(true)
      const state = result.result as {
        text: string
        selection?: { text: string }
      }
      // pre-save content: the unsaved edit is in the live read
      expect(state.text).toContain('Before edited')
      // the selection is the real one, not a stub
      expect(state.selection?.text).toBe('Before')
    } finally {
      uninstall()
    }
  })

  it('a write reports the pre-change content, selection and revision it bound to', async () => {
    const editor = createEditor([para('P01-CONTRACT-PRE')])
    editor.commands.setTextSelection({ from: 1, to: 6 })
    const before = JSON.stringify(editor.state.doc.toJSON())
    const { send, uninstall } = install(editor)
    try {
      const result = await send('insert_content', {
        html: '<p>P01-CONTRACT-G4</p>',
        afterBlockIndex: 0,
      })
      expect(result.ok).toBe(true)
      const bound = result.result as {
        revision?: unknown
        preChange?: unknown
        selection?: { from: number; to: number; text: string }
        revisionAfter?: unknown
      }
      expect(bound.revision, 'pre-change revision binding 부재').toBeDefined()
      expect(bound.preChange, '저장 전 내용·선택·revision 결속 부재').toBeDefined()
      expect(JSON.stringify(bound.preChange)).toContain('P01-CONTRACT-PRE')
      expect(JSON.stringify(bound.preChange)).toBe(before)
      expect(bound.selection, '저장 전 선택(selection) 결속 부재').toBeDefined()
      expect(bound.selection?.from).toBe(1)
      expect(bound.selection?.to).toBe(6)
      expect(bound.selection?.text).toBe('P01-C')
      // the write moved the document on: the next request can bind the new state
      expect(bound.revisionAfter).toBeDefined()
      expect(bound.revisionAfter).not.toBe(bound.revision)
    } finally {
      uninstall()
    }
  })

  it('a write bound to a stale revision is refused and leaves the document unchanged', async () => {
    const editor = createEditor([para('P01-CONTRACT-PRE')])
    const { send, uninstall } = install(editor)
    try {
      const read = await send('read_document', {})
      expect(read.ok).toBe(true)
      const seen = (read.result as { revision: number }).revision

      // someone else (the user) edits the document after the caller read it
      editor.view.dispatch(
        editor.state.tr.insertText(' user edit', editor.state.doc.child(0).content.size + 1),
      )
      const afterUserEdit = JSON.stringify(editor.state.doc.toJSON())

      const refused = await send(
        'insert_content',
        { html: '<p>STALE-WRITE</p>', afterBlockIndex: 0 },
        seen,
      )
      expect(refused.ok).toBe(false)
      expect(refused.error).toContain('revision')
      expect(JSON.stringify(editor.state.doc.toJSON())).toBe(afterUserEdit)
    } finally {
      uninstall()
    }
  })

  it('a write carrying the revision its caller last saw lands', async () => {
    const editor = createEditor([para('Bound write')])
    const { send, uninstall } = install(editor)
    try {
      const read = await send('read_document', {})
      expect(read.ok).toBe(true)
      const seen = (read.result as { revision: number }).revision

      const write = await send(
        'insert_content',
        { html: '<p>Fresh</p>', afterBlockIndex: 0 },
        seen,
      )
      expect(write.ok).toBe(true)
      expect(editor.state.doc.textContent).toContain('Fresh')

      // the revision advanced with the write; reusing the old one is stale now
      const stale = await send(
        'insert_content',
        { html: '<p>Again</p>', afterBlockIndex: 1 },
        seen,
      )
      expect(stale.ok).toBe(false)
      expect(stale.error).toContain('revision')
    } finally {
      uninstall()
    }
  })
})
