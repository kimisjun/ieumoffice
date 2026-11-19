import { afterEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { installMcpBridge, type ExternalRunReceipt } from '../src/renderer/mcp-bridge'
import { restoreRollbackSnapshot } from '../src/renderer/ai/rollback-snapshot'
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
  send: (command: McpCommandMessage['command'], payload: unknown, options?: SendOptions) => Promise<McpCommandResult>
  /** every receipt reported so far (live objects; duplicates collapse) */
  runs: () => ExternalRunReceipt[]
  uninstall: () => void
}

function install(
  editor: Editor,
  options: { documentId?: () => string; filePath?: string | null } = {},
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
    onRun: (receipt: ExternalRunReceipt) => events.push(receipt),
  })
  let seq = 0
  const send = (
    command: McpCommandMessage['command'],
    payload: unknown,
    opts: SendOptions = {},
  ): Promise<McpCommandResult> => {
    const result = new Promise<McpCommandResult>((resolve) => {
      notify = resolve
    })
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
      await h.send('read_blocks', { startBlockIndex: 0, endBlockIndex: 0 }, { runId: 'r1', connectionId: 'conn-A' })
      await h.send(
        'apply_ops',
        { ops: [{ op: 'findReplace', find: 'Quiet', replace: 'Q' }], dryRun: true },
        { runId: 'r1', connectionId: 'conn-A' },
      )
      const close = await h.send('read_document', {}, { runId: 'r1', connectionId: 'conn-A', runEnd: 'complete' })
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
      expect(snapshotAfterFirst, 'the work must register a rollback snapshot before its first change').toBeTruthy()

      const second = await h.send(
        'insert_content',
        { html: '<p>Second edit</p>', afterBlockIndex: 1 },
        { runId: 'w2', connectionId: 'conn-A' },
      )
      expect(second.ok).toBe(true)
      const runs = h.runs()
      expect(runs, 'both calls continue the same work').toHaveLength(1)
      expect(runs[0].changes).toBe(2)
      expect(runs[0].snapshot, 'the snapshot is registered once and never re-captured').toBe(snapshotAfterFirst)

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
      expect(runOf(refused)?.state, 'the refused write is attributed to its open work').toBe('started')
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
      const close = await h.send('read_document', {}, { runId: 'w4', connectionId: 'conn-A', runEnd: 'complete' })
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
