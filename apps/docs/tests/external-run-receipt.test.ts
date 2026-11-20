import { afterEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { installMcpBridge, type ExternalRunReceipt } from '../src/renderer/mcp-bridge'
import { executeTool } from '../src/renderer/ai/tools'
import { restoreRollbackSnapshot } from '../src/renderer/ai/rollback-snapshot'
import {
  attachDocTransactionFeed,
  createDocRunLog,
  docWithoutAiMarks,
  type DocRunRecord,
  type DocRunReceiptLike,
  observeDocumentRun,
  resetDocumentRunLog,
  runAsOwnDispatch,
} from '../src/renderer/ai/run-changes'
import { AiPanel } from '../src/renderer/ai/AiPanel'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { AI_PROVIDERS, type AiSettings } from '../src/shared/ipc'
import type { FileActionContext } from '../src/renderer/file-actions'
import type { McpCommandMessage, McpCommandResult, McpRunSummary } from '../src/shared/ipc'

/**
 * C03 — external work units (runs): connection / document / work / request kept
 * apart, work lifetime (start, change, complete, fail, cancel, partial apply),
 * one existing rollback snapshot registered before the first real change, and
 * reads/dry-runs excluded from change accounting.
 *
 * Contract: PRODUCT_PLAN §3 + PLAN C03 row. The receipt context here is what
 * C04 later binds to the document-owned log and change cards.
 */

interface JsonNode {
  type: string
  attrs?: Record<string, unknown>
  content?: JsonNode[]
  text?: string
}

const text = (value: string): JsonNode => ({ type: 'text', text: value })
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

interface SendOptions {
  expectedRevision?: number
  runId?: string
  runEnd?: 'complete' | 'cancel'
  connectionId?: string
}

interface Harness {
  send: (
    command: McpCommandMessage['command'],
    payload: unknown,
    options?: SendOptions,
  ) => Promise<McpCommandResult>
  /** every receipt reported so far (live objects; duplicates collapse) */
  runs: () => ExternalRunReceipt[]
  uninstall: () => void
}

function install(
  editor: Editor,
  options: {
    documentId?: () => string
    filePath?: string | null
    /** also called at every receipt emission (the C04 log's live seam) */
    onRun?: (receipt: ExternalRunReceipt) => void
  } = {},
): Harness {
  const events: ExternalRunReceipt[] = []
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
    doc: {
      parsed: { blocks: [] },
      isBlank: false,
      filePath: options.filePath ?? null,
      fileName: 'test.docx',
    },
  } as unknown as FileActionContext
  const uninstall = installMcpBridge({
    getCtx: () => ctx,
    ...(options.documentId ? { documentId: options.documentId } : {}),
    onRun: (receipt: ExternalRunReceipt) => {
      events.push(receipt)
      options.onRun?.(receipt)
    },
  })
  let seq = 0
  const send = async (
    command: McpCommandMessage['command'],
    payload: unknown,
    opts: SendOptions = {},
  ): Promise<McpCommandResult> => {
    const result = new Promise<McpCommandResult>((resolve) => {
      notify = resolve
    })
    // every request is its own turn (production: one IPC message is one task),
    // so the transaction feed sees its dispatches as their own stretch, apart
    // from any person's edits in between
    await new Promise((resolve) => setTimeout(resolve, 0))
    handler!({
      requestId: `t-${++seq}`,
      command,
      payload,
      ...(opts.expectedRevision === undefined ? {} : { expectedRevision: opts.expectedRevision }),
      ...(opts.runId === undefined ? {} : { runId: opts.runId }),
      ...(opts.runEnd === undefined ? {} : { runEnd: opts.runEnd }),
      ...(opts.connectionId === undefined ? {} : { connectionId: opts.connectionId }),
    })
    return result
  }
  return {
    send,
    runs: () => [...new Set(events)],
    uninstall,
  }
}

const runOf = (result: McpCommandResult): McpRunSummary | undefined =>
  (result.result as { run?: McpRunSummary } | undefined)?.run ??
  (result as unknown as { run?: McpRunSummary }).run

/** C03 — PRODUCT_PLAN §3 item 1: connection, document, work and request stay apart. */
describe('external work units: connection / document / work / request', () => {
  it('the same runId on two connections stays two separate works', async () => {
    const editor = createEditor([para('Origin')])
    const h = install(editor, { documentId: () => 'doc-A' })
    try {
      const a = await h.send(
        'insert_content',
        { html: '<p>From A</p>', afterBlockIndex: 0 },
        { runId: 'w1', connectionId: 'conn-A' },
      )
      const b = await h.send(
        'insert_content',
        { html: '<p>From B</p>', afterBlockIndex: 0 },
        { runId: 'w1', connectionId: 'conn-B' },
      )
      expect(a.ok).toBe(true)
      expect(b.ok).toBe(true)
      const runs = h.runs()
      expect(runs, 'one runId on two connections must stay two works').toHaveLength(2)
      expect(runs.map((r) => r.connectionId).sort()).toEqual(['conn-A', 'conn-B'])
      for (const run of runs) {
        expect(run.runId).toBe('w1')
        expect(run.documentId).toBe('doc-A')
        expect(run.requestIds).toHaveLength(1)
      }
      expect(runOf(a)?.connectionId).toBe('conn-A')
      expect(runOf(b)?.connectionId).toBe('conn-B')
    } finally {
      h.uninstall()
    }
  })

  it('one connection keeps its requests attributed per work', async () => {
    const editor = createEditor([para('Origin')])
    const h = install(editor, { documentId: () => 'doc-A' })
    try {
      const first = await h.send(
        'insert_content',
        { html: '<p>One</p>', afterBlockIndex: 0 },
        { runId: 'w1', connectionId: 'conn-A' },
      )
      const second = await h.send(
        'insert_content',
        { html: '<p>Two</p>', afterBlockIndex: 0 },
        { runId: 'w2', connectionId: 'conn-A' },
      )
      const runs = h.runs()
      expect(runs).toHaveLength(2)
      expect(runs[0].runId).toBe('w1')
      expect(runs[0].requestIds).toEqual(['t-1'])
      expect(runs[1].runId).toBe('w2')
      expect(runs[1].requestIds).toEqual(['t-2'])
      expect(runOf(first)?.runId).toBe('w1')
      expect(runOf(second)?.runId).toBe('w2')
    } finally {
      h.uninstall()
    }
  })

  it('the document identity is part of the attribution and two documents never mix', async () => {
    const editorA = createEditor([para('Doc A')])
    const editorB = createEditor([para('Doc B')])
    const a = install(editorA, { documentId: () => 'doc-A' })
    const b = install(editorB, { documentId: () => 'doc-B' })
    try {
      const ra = await a.send(
        'insert_content',
        { html: '<p>Into A</p>', afterBlockIndex: 0 },
        { runId: 'w1', connectionId: 'conn-A' },
      )
      const rb = await b.send(
        'insert_content',
        { html: '<p>Into B</p>', afterBlockIndex: 0 },
        { runId: 'w1', connectionId: 'conn-A' },
      )
      expect(ra.ok).toBe(true)
      expect(rb.ok).toBe(true)
      expect(runOf(ra)?.documentId).toBe('doc-A')
      expect(runOf(rb)?.documentId).toBe('doc-B')
      expect(a.runs()).toHaveLength(1)
      expect(b.runs()).toHaveLength(1)
      expect(a.runs()[0].documentId).toBe('doc-A')
      expect(b.runs()[0].documentId).toBe('doc-B')
    } finally {
      a.uninstall()
      b.uninstall()
    }
  })

  it('the document identity falls back to the context document itself', async () => {
    const editor = createEditor([para('Filed')])
    const h = install(editor, { filePath: '/tmp/report.docx' })
    try {
      const result = await h.send(
        'insert_content',
        { html: '<p>Edit</p>', afterBlockIndex: 0 },
        { runId: 'w0', connectionId: 'conn-A' },
      )
      expect(result.ok).toBe(true)
      expect(runOf(result)?.documentId).toBe('/tmp/report.docx')
    } finally {
      h.uninstall()
    }
  })
})

/** C03 — reads and dry-runs are excluded from change accounting. */
describe('reads and dry-runs record no change and no snapshot', () => {
  it('a read or dry-run without a work id is not a work at all', async () => {
    const editor = createEditor([para('Quiet')])
    const h = install(editor, { documentId: () => 'doc-A' })
    try {
      const read = await h.send('read_document', {})
      const blocks = await h.send('read_blocks', { startBlockIndex: 0, endBlockIndex: 0 })
      const dry = await h.send('apply_ops', {
        ops: [{ op: 'findReplace', find: 'Quiet', replace: 'Q' }],
        dryRun: true,
      })
      expect(read.ok || !read.ok).toBe(true) // outcome irrelevant: no work either way
      expect(blocks.ok || !blocks.ok).toBe(true)
      expect(dry.ok || !dry.ok).toBe(true)
      expect(runOf(read)).toBeUndefined()
      expect(runOf(dry)).toBeUndefined()
      // a real edit beside them is the only work in town
      const write = await h.send('insert_content', { html: '<p>Real</p>', afterBlockIndex: 0 })
      expect(write.ok).toBe(true)
      const runs = h.runs()
      expect(runs, 'only the mutating call opens a work').toHaveLength(1)
      expect(runs[0].requestIds).toEqual(['t-4'])
    } finally {
      h.uninstall()
    }
  })

  it('reads and dry-runs inside a work never change the document and never register a snapshot', async () => {
    const editor = createEditor([para('Quiet')])
    const h = install(editor, { documentId: () => 'doc-A' })
    try {
      await h.send('read_document', {}, { runId: 'r1', connectionId: 'conn-A' })
      await h.send(
        'read_blocks',
        { startBlockIndex: 0, endBlockIndex: 0 },
        { runId: 'r1', connectionId: 'conn-A' },
      )
      await h.send(
        'apply_ops',
        { ops: [{ op: 'findReplace', find: 'Quiet', replace: 'Q' }], dryRun: true },
        { runId: 'r1', connectionId: 'conn-A' },
      )
      const close = await h.send(
        'read_document',
        {},
        { runId: 'r1', connectionId: 'conn-A', runEnd: 'complete' },
      )
      expect(close.ok).toBe(true)
      const runs = h.runs()
      expect(runs).toHaveLength(1)
      expect(runs[0].changes).toBe(0)
      expect(runs[0].snapshot).toBeNull()
      expect(runs[0].state).toBe('completed')
      expect(runs[0].requestIds).toHaveLength(4)
    } finally {
      h.uninstall()
    }
  })
})

/** C03 — PRODUCT_PLAN §3 item 3: one existing snapshot before the first change; the work continues. */
describe('rollback snapshot registration', () => {
  it('registers the existing snapshot once before the first change and keeps the same work going', async () => {
    const editor = createEditor([para('Origin')])
    const h = install(editor, { documentId: () => 'doc-A' })
    try {
      const first = await h.send(
        'insert_content',
        { html: '<p>First edit</p>', afterBlockIndex: 0 },
        { runId: 'w2', connectionId: 'conn-A' },
      )
      expect(first.ok).toBe(true)
      const snapshotAfterFirst = h.runs()[0].snapshot
      expect(
        snapshotAfterFirst,
        'the work must register a rollback snapshot before its first change',
      ).toBeTruthy()

      const second = await h.send(
        'insert_content',
        { html: '<p>Second edit</p>', afterBlockIndex: 1 },
        { runId: 'w2', connectionId: 'conn-A' },
      )
      expect(second.ok).toBe(true)
      const runs = h.runs()
      expect(runs, 'both calls continue the same work').toHaveLength(1)
      expect(runs[0].changes).toBe(2)
      expect(runs[0].snapshot, 'the snapshot is registered once and never re-captured').toBe(
        snapshotAfterFirst,
      )

      // the registered node is the real pre-first-change state: the existing
      // restore function takes the document back past BOTH edits
      restoreRollbackSnapshot(editor, runs[0].snapshot!)
      expect(editor.state.doc.textContent).toBe('Origin')
    } finally {
      h.uninstall()
    }
  })
})

/** C03 — work lifetime: start, change, complete, fail, cancel, partial apply. */
describe('work lifetime', () => {
  it('started: a refused write leaves the work open with no change', async () => {
    const editor = createEditor([para('Bound')])
    const h = install(editor, { documentId: () => 'doc-A' })
    try {
      const read = await h.send('read_document', {}, { runId: 'w3', connectionId: 'conn-A' })
      expect(read.ok).toBe(true)
      const seen = (read.result as { revision: number }).revision
      editor.view.dispatch(
        editor.state.tr.insertText(' user edit', editor.state.doc.child(0).content.size + 1),
      )
      const refused = await h.send(
        'insert_content',
        { html: '<p>Stale</p>', afterBlockIndex: 0 },
        { runId: 'w3', connectionId: 'conn-A', expectedRevision: seen },
      )
      expect(refused.ok).toBe(false)
      expect(runOf(refused)?.state, 'the refused write is attributed to its open work').toBe(
        'started',
      )
      const runs = h.runs()
      expect(runs).toHaveLength(1)
      expect(runs[0].state).toBe('started')
      expect(runs[0].changes).toBe(0)
      expect(runs[0].snapshot, 'a refused write never registers a snapshot').toBeNull()
    } finally {
      h.uninstall()
    }
  })

  it('changed then completed by an explicit end', async () => {
    const editor = createEditor([para('Origin')])
    const h = install(editor, { documentId: () => 'doc-A' })
    try {
      const edit = await h.send(
        'insert_content',
        { html: '<p>Edit</p>', afterBlockIndex: 0 },
        { runId: 'w4', connectionId: 'conn-A' },
      )
      expect(edit.ok).toBe(true)
      expect(runOf(edit)?.state).toBe('changed')
      expect(runOf(edit)?.changes).toBe(1)
      const close = await h.send(
        'read_document',
        {},
        { runId: 'w4', connectionId: 'conn-A', runEnd: 'complete' },
      )
      expect(close.ok).toBe(true)
      expect(runOf(close)?.state).toBe('completed')
      const runs = h.runs()
      expect(runs).toHaveLength(1)
      expect(runs[0].state).toBe('completed')
      expect(runs[0].changes).toBe(1)
    } finally {
      h.uninstall()
    }
  })

  it('failed: a general client call is its own work and a failing one records no change', async () => {
    const editor = createEditor([para('Origin')])
    const h = install(editor, { documentId: () => 'doc-A' })
    try {
      const bad = await h.send('insert_content', {}) // missing "html"
      expect(bad.ok).toBe(false)
      const runs = h.runs()
      expect(runs, 'one call is one work — never guess-grouped').toHaveLength(1)
      expect(runs[0].state).toBe('failed')
      expect(runs[0].changes).toBe(0)
      expect(runs[0].snapshot).toBeNull()
      expect(runs[0].requestIds).toEqual(['t-1'])
      expect(runOf(bad)?.state).toBe('failed')
    } finally {
      h.uninstall()
    }
  })

  it('cancelled: an explicit cancel closes the work and executes nothing', async () => {
    const editor = createEditor([para('Origin')])
    const h = install(editor, { documentId: () => 'doc-A' })
    try {
      const edit = await h.send(
        'insert_content',
        { html: '<p>Kept</p>', afterBlockIndex: 0 },
        { runId: 'w5', connectionId: 'conn-A' },
      )
      expect(edit.ok).toBe(true)
      const cancel = await h.send(
        'insert_content',
        { html: '<p>MUST NOT LAND</p>', afterBlockIndex: 1 },
        { runId: 'w5', connectionId: 'conn-A', runEnd: 'cancel' },
      )
      expect(cancel.ok).toBe(true)
      expect(runOf(cancel)?.state).toBe('cancelled')
      expect(editor.state.doc.textContent).not.toContain('MUST NOT LAND')
      const runs = h.runs()
      expect(runs).toHaveLength(1)
      expect(runs[0].state).toBe('cancelled')
      expect(runs[0].changes).toBe(1)
    } finally {
      h.uninstall()
    }
  })

  it('cancelled: tearing the bridge down mid-work cancels the open work', async () => {
    const editor = createEditor([para('Origin')])
    const h = install(editor, { documentId: () => 'doc-A' })
    await h.send(
      'insert_content',
      { html: '<p>Half</p>', afterBlockIndex: 0 },
      { runId: 'w6', connectionId: 'conn-A' },
    )
    h.uninstall()
    const runs = h.runs()
    expect(runs).toHaveLength(1)
    expect(runs[0].state).toBe('cancelled')
    expect(runs[0].changes).toBe(1)
  })

  it('partially-applied: changes landed but the work ends in failure', async () => {
    const editor = createEditor([para('Origin')])
    const h = install(editor, { documentId: () => 'doc-A' })
    try {
      const edit = await h.send(
        'insert_content',
        { html: '<p>Applied</p>', afterBlockIndex: 0 },
        { runId: 'w7', connectionId: 'conn-A' },
      )
      expect(edit.ok).toBe(true)
      const badClose = await h.send(
        'insert_content',
        {},
        { runId: 'w7', connectionId: 'conn-A', runEnd: 'complete' }, // missing "html"
      )
      expect(badClose.ok).toBe(false)
      expect(runOf(badClose)?.state).toBe('partially-applied')
      const runs = h.runs()
      expect(runs).toHaveLength(1)
      expect(runs[0].state).toBe('partially-applied')
      expect(runs[0].changes).toBe(1)
    } finally {
      h.uninstall()
    }
  })

  it('a finished work refuses late requests instead of mixing them in', async () => {
    const editor = createEditor([para('Origin')])
    const h = install(editor, { documentId: () => 'doc-A' })
    try {
      await h.send(
        'insert_content',
        { html: '<p>Done</p>', afterBlockIndex: 0 },
        { runId: 'w8', connectionId: 'conn-A', runEnd: 'complete' },
      )
      const late = await h.send(
        'insert_content',
        { html: '<p>Late</p>', afterBlockIndex: 1 },
        { runId: 'w8', connectionId: 'conn-A' },
      )
      expect(late.ok).toBe(false)
      expect(late.error).toContain('already finished')
      expect(editor.state.doc.textContent).not.toContain('Late')
      const runs = h.runs()
      expect(runs).toHaveLength(1)
      expect(runs[0].state).toBe('completed')
      expect(runs[0].requestIds).toEqual(['t-1'])
    } finally {
      h.uninstall()
    }
  })
})

/** C03 — PRODUCT_PLAN §3 item 4: general clients get one work per call, no guess-grouping. */
describe('general clients: one atomic call is one work', () => {
  it('separate calls are never grouped and a batch counts as one work', async () => {
    const editor = createEditor([para('Origin')])
    const h = install(editor, { documentId: () => 'doc-A' })
    try {
      await h.send('insert_content', { html: '<p>One</p>', afterBlockIndex: 0 })
      await h.send('insert_content', { html: '<p>Two</p>', afterBlockIndex: 1 })
      await h.send('apply_ops', {
        ops: [
          { op: 'findReplace', find: 'One', replace: 'Uno' },
          { op: 'findReplace', find: 'Two', replace: 'Dos' },
        ],
      })
      const runs = h.runs()
      expect(runs, 'three calls are three works — an atomic batch is one').toHaveLength(3)
      for (const run of runs) expect(run.requestIds).toHaveLength(1)
      expect(new Set(runs.map((r) => r.runId)).size).toBe(3)
      expect(runs[2].changes, 'the batch is one work step').toBe(1)
    } finally {
      h.uninstall()
    }
  })
})

/**
 * C03 — the calling party: each MCP client connection gets one stable identity
 * and per-call ids (mcp-server.ts; the tool layer forwards them into the run
 * contract).
 */
describe('MCP server connection identity', () => {
  it('each client connection gets a stable connection id and distinct call ids', async () => {
    const { McpServerService } = await import('../../shell/src/main/mcp/mcp-server')
    type Call = { connectionId?: string; callId?: number }
    const factoryConnections: Array<{ connectionId?: string }> = []
    const calls: Call[] = []
    const service = new McpServerService({
      port: 0,
      toolsFactory: (connection: { connectionId?: string }) => {
        factoryConnections.push(connection)
        return [
          {
            name: 'probe',
            description: 'probe tool',
            handler: (_args: Record<string, unknown>, call?: Call) => {
              calls.push(call ?? {})
              return { echo: true }
            },
          },
        ]
      },
    })
    await service.start(0)
    const url = new URL(`http://127.0.0.1:${service.getPort()}/mcp`)
    const clientA = new Client({ name: 'client-a', version: '0.0.0' })
    const clientB = new Client({ name: 'client-b', version: '0.0.0' })
    try {
      await clientA.connect(new StreamableHTTPClientTransport(url))
      await clientB.connect(new StreamableHTTPClientTransport(url))
      await clientA.callTool({ name: 'probe', arguments: {} })
      await clientA.callTool({ name: 'probe', arguments: {} })
      await clientB.callTool({ name: 'probe', arguments: {} })

      expect(calls).toHaveLength(3)
      expect(factoryConnections).toHaveLength(2)
      for (const call of calls) {
        expect(call.connectionId, 'every tool call carries its connection identity').toBeTruthy()
        expect(typeof call.callId).toBe('number')
      }
      expect(calls[0].connectionId).toBe(calls[1].connectionId)
      expect(calls[0].connectionId).not.toBe(calls[2].connectionId)
      expect(calls[0].callId).not.toBe(calls[1].callId)
      expect(factoryConnections[0].connectionId).toBe(calls[0].connectionId)
      expect(factoryConnections[1].connectionId).toBe(calls[2].connectionId)
    } finally {
      await clientA.close()
      await clientB.close()
      await service.stop()
    }
  })
})

/**
 * C04U — the undo-history policy on the external path (POLICY-UNDO
 * DECISION.json "후속 편집이 있으면 해당 AI 작업의 전체 되돌리기 차단"): an
 * external work's card refuses the automatic full rollback after a later human
 * edit and keeps the document; with no later edits the existing snapshot
 * restore runs unchanged. The work's own changes (its receipts) are not later
 * edits. 정책 재정렬(2026-11-20): this refusal is the undo-history editors'
 * policy (기존 구현 유지); the snapshot-kind documents never refuse — see "the
 * snapshot-editor policy on external works" below.
 */
describe('the POLICY-UNDO gate on external works (undo-history policy)', () => {
  it("refuses the external work's full rollback after a later edit and keeps the document", async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      await h.send(
        'insert_content',
        { html: '<p>Added</p>', afterBlockIndex: 0 },
        { runId: 'w1', runEnd: 'complete' },
      )
      const record = log.records()[0]!
      expect(record.changes!.state).toBe('applied')

      // a person edits the document after the work's changes
      editor.commands.insertContentAt(1, 'A person typed ')

      // the card handler asks once — refused means the existing restore never runs
      expect(log.refuseRevert(record.key, editor.state.doc)).toBe(true)
      expect(log.records()[0]!.changes!.state).toBe('refused')
      expect(editor.state.doc.textContent).toContain('A person typed')
    } finally {
      h.uninstall()
      detachLog()
    }
  })

  it('reuses the existing snapshot restore when nothing was edited after the work', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      await h.send(
        'insert_content',
        { html: '<p>Added</p>', afterBlockIndex: 0 },
        { runId: 'w1', runEnd: 'complete' },
      )
      const record = log.records()[0]!

      expect(log.refuseRevert(record.key, editor.state.doc)).toBe(false)
      restoreRollbackSnapshot(editor, record.snapshot as ProseMirrorNode)
      log.revert(record.key)
      expect(editor.state.doc.textContent).toBe('Origin')
      expect(log.records()[0]!.changes!.state).toBe('reverted')
    } finally {
      h.uninstall()
      detachLog()
    }
  })

  it("refuses the full rollback after a person's edit that lands before the work's closing receipt", async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      await h.send('insert_content', { html: '<p>Added</p>', afterBlockIndex: 0 }, { runId: 'w1' })
      const record = log.records()[0]!

      // a person edits AFTER the work's last real change ...
      editor.commands.insertContentAt(1, 'A person typed ')
      // ... and only then the work closes with no further change
      await h.send('read_document', {}, { runId: 'w1', runEnd: 'complete' })

      // the closing receipt must not swallow the person's edit into the work
      expect(log.refuseRevert(record.key, editor.state.doc)).toBe(true)
      expect(editor.state.doc.textContent).toContain('A person typed')
    } finally {
      h.uninstall()
      detachLog()
    }
  })

  it('a late receipt never revives a released document reference (the refusal stands)', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      await h.send('insert_content', { html: '<p>Added</p>', afterBlockIndex: 0 }, { runId: 'w1' })
      const record = log.records()[0]!
      editor.commands.insertContentAt(1, 'A person typed ')

      // the refusal is final: the reason stays, the reference is released
      expect(log.refuseRevert(record.key, editor.state.doc)).toBe(true)
      expect(log.records()[0]!.ownState).toBeUndefined()

      // a late real change (after a fresh read) must not revive the reference
      await h.send('read_document', {}, { runId: 'w1' })
      await h.send('insert_content', { html: '<p>More</p>', afterBlockIndex: 1 }, { runId: 'w1' })
      const after = log.records().find((entry) => entry.key === record.key)!
      expect(after.landed).toBe(2) // the work's own change landed (grew)
      expect(after.changes!.state).toBe('refused') // the refusal reason is kept
      expect(after.ownState).toBeUndefined() // the released reference stays released
    } finally {
      h.uninstall()
      detachLog()
    }
  })

  it("refuses the full rollback when a failed request's revision heuristic would swallow a person's edit (stalled download)", async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    // the image download this work's insert_picture waits on (test-owned seam)
    let started!: () => void
    const startedP = new Promise<void>((resolve) => (started = resolve))
    let failDownload!: (value: null) => void
    ;(window.desktop as { fetchImage?: unknown }).fetchImage = () => {
      started()
      return new Promise((resolve) => (failDownload = resolve as never))
    }
    try {
      await h.send('insert_content', { html: '<p>Added</p>', afterBlockIndex: 0 }, { runId: 'w1' })
      const record = log.records()[0]!

      // the work asks for a picture and the download stalls ...
      const picture = h.send(
        'insert_picture',
        { url: 'https://example.com/pic.png', afterBlockIndex: 0 },
        { runId: 'w1' },
      )
      await startedP
      // ... a person types while it waits ...
      editor.commands.insertContentAt(1, 'A person typed ')
      // ... and the download fails: this request left no change of its own
      failDownload(null)
      await picture

      // the failed request's revision heuristic must not absorb the person's
      // edit into the work (it attributed the revision movement as a change)
      await h.send('read_document', {}, { runId: 'w1', runEnd: 'complete' })
      expect(log.refuseRevert(record.key, editor.state.doc)).toBe(true)
      expect(log.records().find((entry) => entry.key === record.key)!.changes!.state).toBe(
        'refused',
      )
      expect(editor.state.doc.textContent).toContain('A person typed')
    } finally {
      h.uninstall()
      detachLog()
    }
  })
})

/**
 * C04U r4 (C04U-R3-01/02) — the later-edit reference follows only the
 * work-attributed transaction's before/after body proof. Change-count growth
 * and success reports alone never advance it: a same-string replacement
 * reports a change while leaving the body — and a person's edit in between —
 * untouched, and a failed request's revision heuristic may count a person's
 * concurrent edit as the work's change. Past failures that left no change are
 * not that: they never block a normal first change's reference.
 */
describe('the later-edit reference follows the work-attributed change proof', () => {
  it('refuses the full rollback after a same-string replace that reports a change but leaves the body unchanged', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      // (a) the work makes one real change
      await h.send('insert_content', { html: '<p>Added</p>', afterBlockIndex: 0 }, { runId: 'w1' })
      const record = log.records()[0]!
      // (b) a person types elsewhere in the document
      editor.commands.insertContentAt(1, 'A person typed ')
      const bodyBefore = editor.state.doc.textContent
      const structureBefore = editor.state.doc
      // (c) the work reads the document again and replaces its own paragraph's
      //     text with the very same string: the request succeeds and counts a
      //     change although the body is byte-identical afterwards
      await h.send('read_document', {}, { runId: 'w1' })
      const replaced = await h.send(
        'apply_ops',
        { ops: [{ op: 'findReplace', find: 'Added', replace: 'Added' }] },
        { runId: 'w1', runEnd: 'complete' },
      )
      expect(replaced.ok).toBe(true)
      expect(editor.state.doc.textContent).toBe(bodyBefore) // the body is unchanged
      // R4-05: the counted growth is asserted directly, and the whole
      // structure (marks excluded) is compared — not just the text
      expect(log.records().find((entry) => entry.key === record.key)!.landed).toBe(2)
      expect(docWithoutAiMarks(editor.state.doc).toJSON()).toEqual(
        docWithoutAiMarks(structureBefore).toJSON(),
      )

      // the counted no-op must not absorb the person's edit into the work:
      // the card refuses with its reason and the document keeps the person's text
      expect(log.refuseRevert(record.key, editor.state.doc)).toBe(true)
      expect(log.records().find((entry) => entry.key === record.key)!.changes!.state).toBe(
        'refused',
      )
      // R4-05: the card callback observes this too — with the refusal latched
      // the shared card offers no restore at all (nothing to invoke)
      expect(log.canRevert(record.key)).toBe(false)
      expect(editor.state.doc.textContent).toContain('A person typed')
    } finally {
      h.uninstall()
      detachLog()
    }
  })

  it('restores normally when a past failure changed nothing (a failed request before the first change)', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      // the work's first request fails before touching the document (no html)
      const failed = await h.send('insert_content', { afterBlockIndex: 0 }, { runId: 'w1' })
      expect(failed.ok).toBe(false)
      // the retry makes the first real change and the work closes right away
      await h.send(
        'insert_content',
        { html: '<p>Added</p>', afterBlockIndex: 0 },
        { runId: 'w1', runEnd: 'complete' },
      )
      const record = log.records()[0]!
      // no person or other task edited: the existing snapshot restore runs
      expect(log.refuseRevert(record.key, editor.state.doc)).toBe(false)
      restoreRollbackSnapshot(editor, record.snapshot as ProseMirrorNode)
      log.revert(record.key)
      expect(editor.state.doc.textContent).toBe('Origin')
      expect(log.records()[0]!.changes!.state).toBe('reverted')
    } finally {
      h.uninstall()
      detachLog()
    }
  })

  it('keeps a card born from a failure heuristic blocked (its "change" may be a person edit)', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    let started!: () => void
    const startedP = new Promise<void>((resolve) => (started = resolve))
    let failDownload!: (value: null) => void
    ;(window.desktop as { fetchImage?: unknown }).fetchImage = () => {
      started()
      return new Promise((resolve) => (failDownload = resolve as never))
    }
    try {
      // the very first request of the work stalls on a download ...
      const picture = h.send(
        'insert_picture',
        { url: 'https://example.com/pic.png', afterBlockIndex: 0 },
        { runId: 'w1' },
      )
      await startedP
      // ... a person types while it waits ...
      editor.commands.insertContentAt(1, 'A person typed ')
      // ... and the download fails: the revision heuristic counts the person's
      // edit as the work's first "change", which is the card's only change
      failDownload(null)
      await picture
      await h.send('read_document', {}, { runId: 'w1', runEnd: 'complete' })

      const record = log.records()[0]!
      // a card born from the failure heuristic proves nothing: it stays blocked
      expect(record.landed).toBe(1)
      expect(record.ownState).toBeUndefined()
      expect(log.refuseRevert(record.key, editor.state.doc)).toBe(true)
      expect(editor.state.doc.textContent).toContain('A person typed')
    } finally {
      h.uninstall()
      detachLog()
    }
  })
})

/**
 * The changeBinding seam of `DocRunReceiptLike`: RETAINED FOR WIRE
 * COMPATIBILITY with receipts that carry the bridge's pre-change capture —
 * the log NEVER reads it (a window-spanning binding is not the request's
 * execution span and is never restore evidence). Attribution runs on DISPATCH
 * TAGGING: the work's request wraps its own mutation in `runAsOwnDispatch`
 * with a fresh per-request mcp call, and only that call's tagged dispatch run
 * in the journal is ever adopted as the work's change (the reference follows
 * its proven before/after). The fixtures below still set `changeBinding` on
 * purpose — to document that its presence changes nothing; it never stands in
 * as evidence.
 */
describe('the work-attributed change binding (changeBinding)', () => {
  const receiptStart = (): DocRunReceiptLike => ({
    runId: 'w1',
    connectionId: 'c1',
    documentId: 'd1',
    changes: 0,
    failures: 0,
    state: 'started',
    snapshot: null,
  })

  /**
   * a foreign/person move: one UNTAGGED transaction dispatch — never the
   * work's evidence, whatever window it lands in (person marks a person-side
   * edit)
   */
  const move = (
    log: ReturnType<typeof createDocRunLog>,
    from: unknown,
    to: unknown,
    person = false,
  ): unknown => {
    log.noteTransaction(from, to, true, person)
    return to
  }

  /**
   * the work's own move: one request's synchronous dispatch segment carries a
   * FRESH per-request mcp call tag (`runAsOwnDispatch`) — the journal's tagged
   * run is the ONLY evidence the log adopts (the receipt's `changeBinding` is
   * wire-compat only and never read). Returns the call object so the test can
   * hand it to the receipt as its `dispatch` identity (R9-01: a receipt
   * without its own call identity adopts nothing).
   */
  const workMove = (
    log: ReturnType<typeof createDocRunLog>,
    from: unknown,
    to: unknown,
  ): { call: unknown; doc: unknown } => {
    const call: unknown = {}
    runAsOwnDispatch({ surface: 'mcp', call }, () => log.noteTransaction(from, to, true))
    return { call, doc: to }
  }

  it('a foreign edit before the work transaction keeps the block even when the transaction really changed the body', () => {
    let doc: unknown = { text: 'v1' }
    const log = createDocRunLog()
    const receipt = receiptStart()
    // the C03 registration rides along and is never restore evidence — the
    // first change places the record from its own tagged dispatch run
    receipt.snapshot = { text: 'v1' }
    receipt.changes = 1
    receipt.state = 'changed'
    // wire-compat only: kept to show the log ignores it — the tagged dispatch
    // run below is the sole evidence
    receipt.changeBinding = { before: { text: 'v1' }, after: { text: 'v2' } }
    const firstMove = workMove(log, doc, { text: 'v2' })
    doc = firstMove.doc
    receipt.dispatch = firstMove.call
    log.observe(receipt)
    const record = log.records()[0]!

    // a foreign edit lands after the work's last real change ...
    doc = move(log, doc, { text: 'v2 typed' })
    // ... and only then a later own change lands — really changing the body,
    // tagged with its own fresh per-request call
    receipt.changes = 2
    receipt.changeBinding = { before: { text: 'v2 typed' }, after: { text: 'v3 typed' } }
    const laterMove = workMove(log, doc, { text: 'v3 typed' })
    doc = laterMove.doc
    receipt.dispatch = laterMove.call
    log.observe(receipt)

    // the later success must not clear the block: the foreign edit in between
    // is a later edit for this card
    expect(log.refuseRevert(record.key, doc)).toBe(true)
  })

  it('never advances the reference from count growth alone (no binding, no proof)', () => {
    let doc: unknown = { text: 'v1' }
    const log = createDocRunLog()
    const receipt = receiptStart()
    receipt.snapshot = { text: 'v1' }
    receipt.changes = 1
    receipt.state = 'changed'
    // the first proven change REALLY places the reference (its tagged dispatch
    // run is the evidence), so the non-advancement below tests real
    // non-advancement — not two undefineds comparing equal
    const firstMove = workMove(log, doc, { text: 'v2' })
    doc = firstMove.doc
    receipt.dispatch = firstMove.call
    log.observe(receipt)
    const record = log.records()[0]!
    const reference = record.ownState

    // a person edits after the work's change, then a later request of the
    // work reports another change with no tagged dispatch at all (count
    // growth only — and a changeBinding would be no proof either): its own
    // call identity finds no tagged dispatch of its own
    doc = move(log, doc, { text: 'v2 typed' }, true)
    receipt.changes = 2
    receipt.dispatch = {}
    log.observe(receipt)

    // unproven growth never moves the reference (fail-closed): the person's
    // edit keeps the rollback blocked
    expect(log.records()[0]!.ownState).toBe(reference)
    expect(log.refuseRevert(record.key, doc)).toBe(true)
  })

  it('advances the reference on the proven before/after of the work transaction', () => {
    let doc: unknown = { text: 'v1' }
    const log = createDocRunLog()
    const receipt = receiptStart()
    receipt.snapshot = { text: 'v1' }
    receipt.changes = 1
    receipt.state = 'changed'
    // wire-compat only: kept to show the log ignores it — the tagged dispatch
    // run below is the sole evidence
    receipt.changeBinding = { before: { text: 'v1' }, after: { text: 'v2' } }
    const firstMove = workMove(log, doc, { text: 'v2' })
    doc = firstMove.doc
    receipt.dispatch = firstMove.call
    log.observe(receipt)
    const record = log.records()[0]!

    // the work's next own change lands in its own tagged dispatch segment
    // (a fresh per-request call) — its before/after is the journal run the
    // log follows
    receipt.changes = 2
    receipt.changeBinding = { before: { text: 'v2' }, after: { text: 'v3' } }
    const nextMove = workMove(log, doc, { text: 'v3' })
    doc = nextMove.doc
    receipt.dispatch = nextMove.call
    log.observe(receipt)

    // no person or task edited in between: the reference follows the proven change
    expect(log.records()[0]!.ownState).toEqual({ text: 'v3' })
    expect(log.refuseRevert(record.key, doc)).toBe(false)
  })
})

/**
 * C04U r5 (C04U-R4-01) — a failed request registers the work's snapshot before
 * it validates, so the registered snapshot may predate a person's input. The
 * restore point is never that stale node: the record restores to the state
 * immediately before the work's first real change (the transaction stretch's
 * before), so a person's input that landed before that change survives the
 * full rollback.
 */
describe('the restore point is never a stale registered snapshot (C04U-R4-01)', () => {
  it("a person's input before the work's first change survives the full rollback", async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    // the editor DOM lives in the document (like production), so the feed's
    // document-level person listeners see the input event below
    document.body.append(editor.view.dom)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      // (a) the work's first mutating request fails before touching the
      //     document: the bridge registered its snapshot before the URL check
      const failed = await h.send(
        'insert_picture',
        { url: 'not-an-image-url', afterBlockIndex: 0 },
        { runId: 'w1' },
      )
      expect(failed.ok).toBe(false)
      // (b) a person types before the work's first real change — real typing
      //     arrives as the editor's own input event, which the transaction
      //     feed attributes to a person; the programmatic edit below stands in
      //     for the keystrokes inside that event's own task
      editor.view.dom.dispatchEvent(new Event('input', { bubbles: true }))
      editor.commands.insertContentAt(1, 'A person typed ')
      // (c) the work reads and lands its first real change, then closes
      await h.send('read_document', {}, { runId: 'w1' })
      await h.send(
        'insert_content',
        { html: '<p>Added</p>', afterBlockIndex: 0 },
        { runId: 'w1', runEnd: 'complete' },
      )
      const record = log.records()[0]!

      // the card's full rollback runs (no later edits) and restores to just
      // before the first change: the input survives, only the work goes back
      expect(log.refuseRevert(record.key, editor.state.doc)).toBe(false)
      restoreRollbackSnapshot(editor, record.snapshot as ProseMirrorNode)
      log.revert(record.key)
      expect(editor.state.doc.textContent).toContain('Origin')
      expect(editor.state.doc.textContent).toContain('A person typed')
      expect(editor.state.doc.textContent).not.toContain('Added')
    } finally {
      h.uninstall()
      detachLog()
    }
  })
})

/**
 * The user's policy realignment (2026-11-20, USER_DECISION_POLICY_ALIGNMENT.json
 * over the maintainer's ADR 0151): on a snapshot-kind document (word/DOCX) an
 * external work's card is never refused for later edits — the existing restore
 * runs and takes the later content back with the turn, the same cascade as the
 * built-in path. The refusal stays the undo-history editors' policy.
 */
describe('the snapshot-editor policy on external works (ADR 0151 정책 재정렬)', () => {
  it('runs the existing restore after a later edit and takes the work back with no refusal', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    log.setRevertPolicy('snapshot')
    const detachLog = attachDocTransactionFeed(editor, log)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      await h.send(
        'insert_content',
        { html: '<p>Added</p>', afterBlockIndex: 0 },
        { runId: 'w1', runEnd: 'complete' },
      )
      const record = log.records()[0]!

      // a person edits the document after the work's changes
      editor.commands.insertContentAt(1, 'A person typed ')

      // snapshot editors never take later edits as a refusal reason: the
      // existing restore runs and the card settles on 되돌림
      expect(log.refuseRevert(record.key, editor.state.doc)).toBe(false)
      restoreRollbackSnapshot(editor, record.snapshot as ProseMirrorNode)
      log.revert(record.key)
      expect(editor.state.doc.textContent).toBe('Origin')
      expect(log.records()[0]!.changes!.state).toBe('reverted')
    } finally {
      h.uninstall()
      detachLog()
    }
  })
})

/**
 * C04U-R6 (r6 SPEC P0 반례) — an unproven restore point is never published as
 * an actionable reference. A card born from the failure heuristic ("its change
 * may be a person's concurrent edit") must carry NO restore point at all — not
 * even in snapshot policy, where the refusal gate never fires and only the
 * missing reference keeps the pre-wait input safe.
 */
describe('an unproven restore point is never actionable (C04U-R6)', () => {
  it('a failure-heuristic birth publishes no restore point — the snapshot policy cannot wipe the input', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    let started!: () => void
    const startedP = new Promise<void>((resolve) => (started = resolve))
    let failDownload!: (value: null) => void
    ;(window.desktop as { fetchImage?: unknown }).fetchImage = () => {
      started()
      return new Promise((resolve) => (failDownload = resolve as never))
    }
    try {
      // the very first request of the work stalls on a download ...
      const picture = h.send(
        'insert_picture',
        { url: 'https://example.com/pic.png', afterBlockIndex: 0 },
        { runId: 'w1' },
      )
      await startedP
      // ... a person types while it waits ...
      editor.commands.insertContentAt(1, 'A person typed ')
      // ... and the download fails: the revision heuristic counts the person's
      // edit as the work's first "change", which is the card's only change
      failDownload(null)
      await picture
      await h.send('read_document', {}, { runId: 'w1', runEnd: 'complete' })

      // the snapshot policy never refuses …
      log.setRevertPolicy('snapshot')
      const record = log.records()[0]!
      expect(log.refuseRevert(record.key, editor.state.doc)).toBe(false)
      // … but the unproven registration is never an actionable restore point,
      // so the restore callback cannot run and the input cannot be wiped
      expect(record.snapshot).toBeUndefined()
      expect(log.canRevert(record.key)).toBe(false)
      expect(editor.state.doc.textContent).toContain('A person typed')
    } finally {
      h.uninstall()
      detachLog()
    }
  })
})

/**
 * C04U r7 (C04U-R7-01) — an unproven registration is never published. A failed
 * mutating request registers the work's snapshot before it validates, and a
 * later request can report a change with no body evidence at all (a same-string
 * replacement). The card born from that report carries NO restore point: the
 * stale registration — which predates the person's input — is never made
 * actionable, in any policy.
 */
describe('an unproven registration is never published (C04U-R7-01)', () => {
  it("a change reported with no body evidence publishes no restore point over a person's input", async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    // the editor DOM lives in the document (like production), so the feed's
    // document-level person listeners see the input event below
    document.body.append(editor.view.dom)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      // (a) the work's first mutating request fails before touching the
      //     document: the bridge registered its snapshot before the URL check
      const failed = await h.send(
        'insert_picture',
        { url: 'not-an-image-url', afterBlockIndex: 0 },
        { runId: 'w1' },
      )
      expect(failed.ok).toBe(false)
      // (b) a person types before any real change
      editor.view.dom.dispatchEvent(new Event('input', { bubbles: true }))
      editor.commands.insertContentAt(1, 'A person typed ')
      // (c) the work reports a change whose body evidence is nothing new —
      //     a same-string replacement counts a change in the bridge
      const replaced = await h.send(
        'apply_ops',
        { ops: [{ op: 'findReplace', find: 'Origin', replace: 'Origin' }] },
        { runId: 'w1', runEnd: 'complete' },
      )
      expect(replaced.ok).toBe(true)
      const record = log.records()[0]!
      // the stale registration is never the restore point: no rollback can
      // reach back over the person's input, in any policy
      log.setRevertPolicy('snapshot')
      expect(record.snapshot).toBeUndefined()
      expect(log.canRevert(record.key)).toBe(false)
      expect(editor.state.doc.textContent).toContain('A person typed')
    } finally {
      h.uninstall()
      detachLog()
    }
  })
})

/**
 * C04U r9 (안2 — coordinator USER DECISION PATTERN 2026-11-20: "approve dispatch
 * tagging for complete restore-point attribution") — the external work's
 * restore point binds to the REQUEST'S REAL BODY DISPATCH, never to the span
 * since the previous receipt (the reviewer's "이전 영수증부터의 구간은 개별 요청의
 * 실행 구간이 아니다"). A same-string replace reports a change while the body
 * stays unchanged — no dispatch-bound body change, no restore point, and a
 * native-menu edit in the span can never be deleted. A real request change
 * gets its restore point right before its own dispatch, keeping every earlier
 * edit (ribbon, native menu, other works) — the capability restored by the
 * dispatch tagging follow-up.
 */
describe('the external restore point binds to the request\u2019s real body dispatch (C04U \uc5482)', () => {
  it('a native-menu edit inside the receipt span is never a restore point and survives', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      // (a) the work's first mutating request fails after registering its snapshot
      const failed = await h.send(
        'insert_picture',
        { url: 'not-an-image-url', afterBlockIndex: 0 },
        { runId: 'w1' },
      )
      expect(failed.ok).toBe(false)
      // (b) a native-menu page break lands: a program edit with NO person mark
      editor.commands.insertContentAt(1, 'PAGE BREAK ')
      // (c) the work reads the latest document and replaces a string with
      //     itself: the bridge reports a change while the body stays unchanged
      const replaced = await h.send(
        'apply_ops',
        { ops: [{ op: 'findReplace', find: 'Origin', replace: 'Origin' }] },
        { runId: 'w1', runEnd: 'complete' },
      )
      expect(replaced.ok).toBe(true)
      const record = log.records()[0]!
      log.setRevertPolicy('snapshot')
      // the request's actual body dispatch is the only restore evidence — the
      // same-string replace changed no body, so NO restore point is issued and
      // the native-menu edit can never be deleted
      expect(record.snapshot).toBeUndefined()
      expect(log.canRevert(record.key)).toBe(false)
      expect(editor.state.doc.textContent).toContain('PAGE BREAK')
    } finally {
      h.uninstall()
      detachLog()
    }
  })

  it('the request\u2019s own body dispatch is the work\u2019s restore point', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      await h.send(
        'apply_ops',
        { ops: [{ op: 'findReplace', find: 'Origin', replace: 'Changed' }] },
        { runId: 'w1', runEnd: 'complete' },
      )
      const record = log.records()[0]!
      // the capability the dispatch tagging follow-up restores: the work's
      // real change carries its restore point, right before its own dispatch
      expect(record.snapshot).toBeDefined()
      expect(log.canRevert(record.key)).toBe(true)
      expect(log.refuseRevert(record.key, editor.state.doc)).toBe(false)
      restoreRollbackSnapshot(editor, record.snapshot as ProseMirrorNode)
      log.revert(record.key)
      expect(editor.state.doc.textContent).toBe('Origin')
      expect(log.records()[0]!.changes!.state).toBe('reverted')
    } finally {
      h.uninstall()
      detachLog()
    }
  })

  it('a program edit during the request\u2019s wait survives the work\u2019s rollback', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    // the download this work's insert_picture waits on (test-owned seams) —
    // set AFTER install() replaces window.desktop
    let started!: () => void
    const startedP = new Promise<void>((resolve) => (started = resolve))
    let finishDownload!: (value: { base64: string }) => void
    // the decoder completes like a real one (jsdom decodes nothing)
    const RealImage = globalThis.Image
    class FakeImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      naturalWidth = 4
      naturalHeight = 4
      set src(_value: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
    ;(globalThis as { Image?: unknown }).Image = FakeImage
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    ;(window.desktop as { fetchImage?: unknown }).fetchImage = () => {
      started()
      return new Promise((resolve) => (finishDownload = resolve as never))
    }
    try {
      // the work asks for a picture and the download stalls ...
      const picture = h.send(
        'insert_picture',
        { url: 'https://example.com/pic.png', afterBlockIndex: 0 },
        { runId: 'w1', runEnd: 'complete' },
      )
      await startedP
      // ... a native-menu page break lands while it waits (program edit, no
      // person mark, no dispatch tag) ...
      editor.commands.insertContentAt(1, 'PAGE BREAK ')
      // ... then the download completes and the picture insert lands
      // 1x1 png
      finishDownload({
        base64:
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      })
      await picture
      const record = log.records()[0]!
      log.setRevertPolicy('snapshot')
      // the restore point sits right before the picture insert — the program
      // edit before it survives the rollback
      expect(record.snapshot).toBeDefined()
      expect(log.canRevert(record.key)).toBe(true)
      restoreRollbackSnapshot(editor, record.snapshot as ProseMirrorNode)
      log.revert(record.key)
      expect(editor.state.doc.textContent).toContain('PAGE BREAK')
    } finally {
      ;(globalThis as { Image?: unknown }).Image = RealImage
      h.uninstall()
      detachLog()
    }
  })
})

/**
 * C04U r9 (C04U-R9-01) — a receipt adopts ONLY the dispatch of its OWN request.
 * The reviewer's counterexample: a serialized bridge runs B's first insert, A's
 * failing picture request, a person's edit and a read, B's second insert, then
 * A's same-string replace. A reports one change while the body (marks aside) is
 * unchanged — yet A must never reach B's unclaimed evidence (B's own reference
 * could not follow past the person's edit): A gets NO restore point, and 'B
 * second' can never be deleted through A's card. Every receipt path — failed,
 * unchanged, completed, cancelled — is scoped to its own call the same way.
 */
describe('a receipt never adopts another work\\u2019s dispatch (C04U-R9-01)', () => {
  it('a same-string replace never claims the other work\\u2019s unclaimed edit as its restore point', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    // the editor DOM lives in the document (like production), so the feed's
    // document-level person listeners see the input event below
    document.body.append(editor.view.dom)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      // B's first paragraph lands
      await h.send(
        'insert_content',
        { html: '<p>B first</p>', afterBlockIndex: 0 },
        { runId: 'w-B', connectionId: 'cB' },
      )
      // A's picture request fails on its bad URL (its snapshot registration is
      // no evidence — the card is born only from proven dispatch)
      const failed = await h.send(
        'insert_picture',
        { url: 'not-an-image-url', afterBlockIndex: 0 },
        { runId: 'w-A', connectionId: 'cA' },
      )
      expect(failed.ok).toBe(false)
      // a person edits, and the work reads the latest document
      editor.view.dom.dispatchEvent(new Event('input', { bubbles: true }))
      editor.commands.insertContentAt(1, 'A person typed ')
      await h.send('read_document', {}, { runId: 'w-A', connectionId: 'cA' })
      // B's second paragraph lands and its work completes — B's own reference
      // cannot follow past the person's edit, so B's second stretch stays
      // unclaimed by B
      await h.send(
        'insert_content',
        { html: '<p>B second</p>', afterBlockIndex: 1 },
        { runId: 'w-B', connectionId: 'cB', runEnd: 'complete' },
      )
      // A replaces a string with itself and completes: one reported change,
      // the body unchanged (marks aside)
      await h.send(
        'apply_ops',
        { ops: [{ op: 'findReplace', find: 'Origin', replace: 'Origin' }] },
        { runId: 'w-A', connectionId: 'cA', runEnd: 'complete' },
      )

      const aRecord = log.records().find((r) => r.runId === 'w-A')
      expect(aRecord, 'the reported change still shows the work').toBeDefined()
      // the work's own dispatch changed no body — no restore evidence, so no
      // restore point and no revert through its card
      expect(aRecord!.snapshot).toBeUndefined()
      expect(log.canRevert(aRecord!.key)).toBe(false)
      // and nothing of the other work's 'B second' can be deleted through A
      expect(editor.state.doc.textContent).toContain('B second')
    } finally {
      h.uninstall()
      detachLog()
    }
  })

  it('a work\\u2019s own real change is its restore point, never the other work\\u2019s unclaimed edit', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    document.body.append(editor.view.dom)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      await h.send(
        'insert_content',
        { html: '<p>B first</p>', afterBlockIndex: 0 },
        { runId: 'w-B', connectionId: 'cB' },
      )
      const failed = await h.send(
        'insert_picture',
        { url: 'not-an-image-url', afterBlockIndex: 0 },
        { runId: 'w-A', connectionId: 'cA' },
      )
      expect(failed.ok).toBe(false)
      // a person edit ends B's own contiguous run: B's second stretch below is
      // never B's reference evidence and stays unclaimed
      editor.view.dom.dispatchEvent(new Event('input', { bubbles: true }))
      editor.commands.insertContentAt(1, 'A person typed ')
      // the work reads the latest document (fresh block indexes)
      await h.send('read_document', {})
      const bSecond = await h.send(
        'insert_content',
        { html: '<p>B second</p>', afterBlockIndex: 1 },
        { runId: 'w-B', connectionId: 'cB' },
      )
      expect(bSecond.ok).toBe(true)
      // A's own real change lands afterwards
      const aReal = await h.send(
        'insert_content',
        { html: '<p>A real</p>', afterBlockIndex: 2 },
        { runId: 'w-A', connectionId: 'cA', runEnd: 'complete' },
      )
      expect(aReal.ok).toBe(true)

      const aRecord = log.records().find((r) => r.runId === 'w-A')
      // A's restore point sits right before ITS OWN dispatch — the state that
      // already contains 'B second' and the person's input
      expect(aRecord!.snapshot).toBeDefined()
      expect(log.canRevert(aRecord!.key)).toBe(true)
      restoreRollbackSnapshot(editor, aRecord!.snapshot as ProseMirrorNode)
      log.revert(aRecord!.key)
      const text = editor.state.doc.textContent
      expect(text).toContain('B second')
      expect(text).toContain('A person typed')
      expect(text).not.toContain('A real')
    } finally {
      h.uninstall()
      detachLog()
    }
  })
})

/**
 * C04U r9 (C04U-R9-02) — the record's place in the history and its restore
 * point bind to the SAME order: the tagged-confirmed first real body change.
 * The reviewer's counterexample: a built-in run's picture tool starts (its
 * record is born), an external work inserts 'External B', then the picture
 * lands. The built-in turn's change came LAST, so reverting it must keep the
 * external card applied with its own restore point, and reverting the external
 * work must take the later built-in turn back with it — body and both card
 * states fixed together, in both directions.
 */
describe('record order binds to the first real change (C04U-R9-02)', () => {
  /** the reviewer's interleaving: builtin A stalls on a download, external B lands, A's picture lands */
  async function interleave(): Promise<{
    editor: Editor
    log: ReturnType<typeof createDocRunLog>
    h: Harness
    detachLog: () => void
    aKey: string
    bKey: string
    aRecord: () => DocRunRecord
    bRecord: () => DocRunRecord
  }> {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    let started!: () => void
    const startedP = new Promise<void>((resolve) => (started = resolve))
    let finishDownload!: (value: { base64: string }) => void
    const RealImage = globalThis.Image
    class FakeImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      naturalWidth = 4
      naturalHeight = 4
      set src(_value: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
    ;(globalThis as { Image?: unknown }).Image = FakeImage
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    ;(window.desktop as { fetchImage?: unknown }).fetchImage = () => {
      started()
      return new Promise((resolve) => (finishDownload = resolve as never))
    }
    try {
      // the built-in run's tool starts (its pending record is placed) …
      const callA = {
        id: 'builtin-chat',
        name: 'insert_picture',
        input: { url: 'https://example.com/pic.png', afterBlockIndex: 0 },
      }
      const aKey = log.beginBuiltin().key
      const beforeA = editor.state.doc
      const aExec = executeTool(editor, callA, { bullet: null, ordered: null })
      await startedP
      // … the external work lands its paragraph while the download waits …
      const bInsert = await h.send(
        'insert_content',
        { html: '<p>External B</p>', afterBlockIndex: 0 },
        { runId: 'w-B', connectionId: 'cB', runEnd: 'complete' },
      )
      expect(bInsert.ok).toBe(true)
      // … and the picture finally lands (the panel's tool-executed order)
      finishDownload({
        base64:
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      })
      await aExec
      ;(globalThis as { Image?: unknown }).Image = RealImage
      log.updateBuiltin(aKey, { state: 'applied' })
      log.noteOwnChange(aKey, beforeA, callA)
      const bKey = log.records().find((r) => r.runId === 'w-B')!.key
      return {
        editor,
        log,
        h,
        detachLog,
        aKey,
        bKey,
        aRecord: () => log.records().find((r) => r.key === aKey)!,
        bRecord: () => log.records().find((r) => r.key === bKey)!,
      }
    } catch (error) {
      ;(globalThis as { Image?: unknown }).Image = RealImage
      h.uninstall()
      detachLog()
      throw error
    }
  }

  it('reverting the later built-in turn keeps the earlier external work and its restore point', async () => {
    const { editor, log, h, detachLog, aKey, bRecord, aRecord } = await interleave()
    try {
      // the later turn is the later record: its first change is what its
      // place in the history follows
      const keys = log.records().map((r) => r.key)
      expect(keys.indexOf(aKey)).toBeGreaterThan(keys.indexOf(bRecord().key))
      // reverting the built-in turn keeps 'External B' and the external card
      restoreRollbackSnapshot(editor, aRecord().snapshot as ProseMirrorNode)
      log.revert(aKey)
      expect(editor.state.doc.textContent).toContain('External B')
      expect(bRecord().changes!.state).toBe('applied')
      expect(log.canRevert(bRecord().key)).toBe(true)
    } finally {
      h.uninstall()
      detachLog()
    }
  })

  it('reverting the earlier external work takes the later built-in turn back with it', async () => {
    const { editor, log, h, detachLog, aKey, aRecord, bRecord } = await interleave()
    try {
      // the external work's restore point is from before its own paragraph —
      // restoring it takes the picture (which landed after) back too
      restoreRollbackSnapshot(editor, bRecord().snapshot as ProseMirrorNode)
      log.revert(bRecord().key)
      expect(editor.state.doc.textContent).toBe('Origin')
      // the later built-in card is taken back with it, its restore point
      // discarded: the wiped future can never be re-inserted through A
      expect(aRecord().changes!.state).toBe('reverted')
      expect(log.canRevert(aKey)).toBe(false)
    } finally {
      h.uninstall()
      detachLog()
    }
  })
})

/**
 * C04U r10 (C04U-R10-01) — attribution is not reference advancement. Every
 * exactly-tagged real body change is recorded as the work's own seq whether or
 * not the undo-history reference could follow it across another work's
 * dispatch. The reviewer's counterexample (no body aliasing): A1 → B1 → read
 * → A2 → revert B. A2 is A's own real change, so A's turn straddles B's
 * restore point — A must end up 'partial' and never offer its full rollback,
 * and a person's input before B must survive everything.
 */
describe('every tagged real change is the work\\u2019s seq even when the reference cannot follow (C04U-R10-01)', () => {
  it('reverting the middle work marks the straddling work partial and blocks its full rollback', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    document.body.append(editor.view.dom)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      // A's first change lands …
      await h.send(
        'insert_content',
        { html: '<p>A1</p>', afterBlockIndex: 0 },
        { runId: 'w-A', connectionId: 'cA' },
      )
      // … B's whole turn lands in between …
      await h.send(
        'insert_content',
        { html: '<p>B1</p>', afterBlockIndex: 1 },
        { runId: 'w-B', connectionId: 'cB', runEnd: 'complete' },
      )
      // … A reads the latest body (no undo alias — a real gap) …
      await h.send('read_document', {}, { runId: 'w-A', connectionId: 'cA' })
      // … and A's second change lands after B's dispatch
      await h.send(
        'insert_content',
        { html: '<p>A2</p>', afterBlockIndex: 2 },
        { runId: 'w-A', connectionId: 'cA', runEnd: 'complete' },
      )
      const aKey = log.records().find((r) => r.runId === 'w-A')!.key
      const bKey = log.records().find((r) => r.runId === 'w-B')!.key

      // reverting B restores just before 'B1': A's earlier change survives in
      // the body and A's later change is taken back with B
      restoreRollbackSnapshot(editor, log.restoreRef(bKey) as ProseMirrorNode)
      log.revert(bKey)
      const text = editor.state.doc.textContent
      expect(text).toContain('A1')
      expect(text).not.toContain('B1')
      expect(text).not.toContain('A2')
      // A's turn straddles B's restore point: partially taken back, and the
      // card never offers a one-click full revert again
      const aRecord = log.records().find((r) => r.key === aKey)!
      const bRecord = log.records().find((r) => r.key === bKey)!
      expect(bRecord.changes!.state).toBe('reverted')
      expect(aRecord.changes!.state).toBe('partial')
      expect(log.canRevert(aKey)).toBe(false)
    } finally {
      h.uninstall()
      detachLog()
    }
  })

  it('a person\\u2019s input before the middle work survives and the straddling work cannot wipe it', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const detachLog = attachDocTransactionFeed(editor, log)
    document.body.append(editor.view.dom)
    const h = install(editor, { onRun: (receipt) => log.observe(receipt) })
    try {
      await h.send(
        'insert_content',
        { html: '<p>A1</p>', afterBlockIndex: 0 },
        { runId: 'w-A', connectionId: 'cA' },
      )
      // a person types before B's turn
      editor.view.dom.dispatchEvent(new Event('input', { bubbles: true }))
      editor.commands.insertContentAt(1, 'KEEP-')
      // B reads the latest body first (the stale guard), then lands
      await h.send('read_document', {}, { runId: 'w-B', connectionId: 'cB' })
      await h.send(
        'insert_content',
        { html: '<p>B1</p>', afterBlockIndex: 1 },
        { runId: 'w-B', connectionId: 'cB', runEnd: 'complete' },
      )
      await h.send('read_document', {}, { runId: 'w-A', connectionId: 'cA' })
      await h.send(
        'insert_content',
        { html: '<p>A2</p>', afterBlockIndex: 2 },
        { runId: 'w-A', connectionId: 'cA', runEnd: 'complete' },
      )
      const aKey = log.records().find((r) => r.runId === 'w-A')!.key
      const bKey = log.records().find((r) => r.runId === 'w-B')!.key

      restoreRollbackSnapshot(editor, log.restoreRef(bKey) as ProseMirrorNode)
      log.revert(bKey)
      let text = editor.state.doc.textContent
      expect(text).toContain('KEEP-')
      expect(text).toContain('A1')
      expect(text).not.toContain('B1')
      expect(text).not.toContain('A2')
      // the panel's reference-check-then-restore sequence is gated on
      // canRevert: a partially-taken-back card never activates it, so the
      // person's input can never be wiped through A's card
      if (log.canRevert(aKey)) {
        restoreRollbackSnapshot(editor, log.restoreRef(aKey) as ProseMirrorNode)
        log.revert(aKey)
      }
      text = editor.state.doc.textContent
      expect(text).toContain('KEEP-')
      expect(text).toContain('A1')
    } finally {
      h.uninstall()
      detachLog()
    }
  })
})

/** one tagged edit of a synthetic work (the bridge's request dispatch shape) */
function taggedEdit(editor: Editor, label: string): unknown {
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
  return call
}

/** the receipt the singleton log sees (document-bound like the bridge's) */
function receiptLike(over: Partial<DocRunReceiptLike>): DocRunReceiptLike {
  return {
    runId: 'w1',
    connectionId: 'conn-A',
    documentId: 'test.docx',
    changes: 1,
    state: 'completed',
    snapshot: undefined,
    ...over,
  }
}

/**
 * C04U r12 (C04U-R11-02) — two REAL panel callbacks (the shared card's own
 * revert button in the mounted AiPanel) move body and card states together.
 * Synthetic tagged receipts build C1→A1→B1→A2: reverting B partially takes A
 * back, then reverting C takes A's remaining change back too — the A card
 * must read 되돌림 (reverted) and never hang at 일부만 되돌림 (partial).
 */
describe('the real panel buttons move body and card states together (C04U-R11-02)', () => {
  it('a partial card becomes reverted when an earlier panel revert takes its remaining changes', async () => {
    window.projectApi = {
      resolveChat: async () => ({ projectId: 'p', chatId: 'c' }),
      loadChat: async () => [],
    } as unknown as typeof window.projectApi
    Element.prototype.scrollTo ??= () => {}
    const editor = createEditor([para('Origin')])
    document.body.append(editor.view.dom)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const settings: AiSettings = {
      provider: 'anthropic',
      providers: Object.fromEntries(
        AI_PROVIDERS.map((p) => [p.id, { apiKey: '', model: p.defaultModel }]),
      ) as AiSettings['providers'],
    }
    act(() => root.render(createElement(AiPanel, { editor, blocks: [], settings, open: true })))
    const flush = async (): Promise<void> => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }
    const cardStates = (): (string | null)[] =>
      [...container.querySelectorAll('.ai-run-log-record .ai-run-changes')].map((el) =>
        el.getAttribute('data-state'),
      )
    const buttons = (): NodeListOf<HTMLButtonElement> =>
      container.querySelectorAll<HTMLButtonElement>('button[data-action="ai-changes-revert"]')
    try {
      await flush()
      // synthetic tagged receipts: C1 → A1 → B1 → A2 (one task boundary each)
      await act(async () => {
        const callC = taggedEdit(editor, 'C1')
        observeDocumentRun(receiptLike({ runId: 'w-C', connectionId: 'cC', dispatch: callC }))
        await Promise.resolve()
        const callA1 = taggedEdit(editor, 'A1')
        observeDocumentRun(receiptLike({ runId: 'w-A', connectionId: 'cA', dispatch: callA1 }))
        await Promise.resolve()
        const callB = taggedEdit(editor, 'B1')
        observeDocumentRun(receiptLike({ runId: 'w-B', connectionId: 'cB', dispatch: callB }))
        await Promise.resolve()
        const callA2 = taggedEdit(editor, 'A2')
        observeDocumentRun(receiptLike({ runId: 'w-A', connectionId: 'cA', dispatch: callA2 }))
      })
      await flush()
      expect(cardStates()).toEqual(['applied', 'applied', 'applied'])

      // FIRST real panel callback: B's card button
      expect(buttons()).toHaveLength(3)
      await act(async () => buttons()[2]!.click())
      await flush()
      expect(editor.state.doc.textContent).toBe('OriginC1A1')
      expect(cardStates()).toEqual(['applied', 'partial', 'reverted'])
      expect(buttons()).toHaveLength(1)

      // SECOND real panel callback: C's card button — A's remaining change is
      // in the restore scope too, so the A card must move to 되돌림
      await act(async () => buttons()[0]!.click())
      await flush()
      expect(editor.state.doc.textContent).toBe('Origin')
      expect(cardStates()).toEqual(['reverted', 'reverted', 'reverted'])
      expect(buttons()).toHaveLength(0)
    } finally {
      act(() => root.unmount())
      container.remove()
      delete (window as { projectApi?: unknown }).projectApi
      resetDocumentRunLog()
      editor.destroy()
    }
  })
})
