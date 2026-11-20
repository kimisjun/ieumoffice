/**
 * C04 — the document-owned run log: the built-in panel's log/changes/restore
 * references reorganized into one record both paths load. External works arrive
 * through the C03 `onRun` seam (`observeDocumentRun`), the existing
 * AiChangesCard restores through the existing rollback callback, the record
 * survives the connection going away, and record expiry (retention release) is
 * a different state from an app restart.
 *
 * Contract: PRODUCT_PLAN §4 + PLAN C04 row. No new undo policy here (C04U).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { installMcpBridge } from '../src/renderer/mcp-bridge'
import { restoreRollbackSnapshot } from '../src/renderer/ai/rollback-snapshot'
import {
  attachDocTransactionFeed,
  createDocRunLog,
  documentRunLog,
  observeDocumentRun,
  resetDocumentRunLog,
  runAsOwnDispatch,
  runChangesState,
} from '../src/renderer/ai/run-changes'
import { MAX_ROLLBACK_SNAPSHOTS } from '../src/renderer/ai/chat-retention'
import type { FileActionContext } from '../src/renderer/file-actions'
import type { McpCommandMessage, McpCommandResult } from '../src/shared/ipc'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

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
  resetDocumentRunLog()
  for (const editor of liveEditors.splice(0)) editor.destroy()
})

interface SendOptions {
  runId?: string
  runEnd?: 'complete' | 'cancel'
  connectionId?: string
  /** the revision this write was last bound to (C02 G-B per-request check) */
  expectedRevision?: number
}

interface Harness {
  send: (
    command: McpCommandMessage['command'],
    payload: unknown,
    options?: SendOptions,
  ) => Promise<McpCommandResult>
  uninstall: () => void
}

function install(
  editor: Editor,
  log: ReturnType<typeof createDocRunLog>,
  options: { documentId?: () => string } = {},
): Harness {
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
      filePath: null,
      fileName: 'test.docx',
    },
  } as unknown as FileActionContext
  // C04U (r8): the harness wires the log's transaction feed before any work
  // can run — the production panel does exactly this (R7-01: a restore point
  // is published only on transaction evidence, never on the registration)
  const detachFeed = attachDocTransactionFeed(editor, log)
  const uninstallBridge = installMcpBridge({
    getCtx: () => ctx,
    ...(options.documentId ? { documentId: options.documentId } : {}),
    onRun: (receipt) => log.observe(receipt),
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
      ...(opts.runId === undefined ? {} : { runId: opts.runId }),
      ...(opts.runEnd === undefined ? {} : { runEnd: opts.runEnd }),
      ...(opts.connectionId === undefined ? {} : { connectionId: opts.connectionId }),
      ...(opts.expectedRevision === undefined ? {} : { expectedRevision: opts.expectedRevision }),
    })
    return result
  }
  return {
    send,
    uninstall: () => {
      uninstallBridge()
      detachFeed()
    },
  }
}

const texts = (editor: Editor): string[] =>
  editor.state.doc.content.content.map((n) => n.textContent)

/** the panel's existing restore callback: the rollback point + the record's verdict */
function restoreWith(log: ReturnType<typeof createDocRunLog>, editor: Editor, key: string): void {
  const record = log.records().find((r) => r.key === key)!
  restoreRollbackSnapshot(editor, record.snapshot as ProseMirrorNode)
  log.revert(key)
}

describe('the document-owned run log loads external works', () => {
  it('records one confirmed work with its connection/document/request identity', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const h = install(editor, log)
    try {
      await h.send(
        'insert_content',
        { html: '<p>Added</p>', afterBlockIndex: 0 },
        { runId: 'w1', connectionId: 'conn-A', runEnd: 'complete' },
      )
      const records = log.records()
      expect(records).toHaveLength(1)
      const record = records[0]!
      expect(record.origin).toBe('external')
      expect(record.runId).toBe('w1')
      expect(record.connectionId).toBe('conn-A')
      expect(record.documentId).toBe('test.docx')
      expect(record.workState).toBe('completed')
      expect(record.changes?.state).toBe('applied')
      expect(record.snapshot).toBeDefined()
      expect(record.restore).toBe('live')
    } finally {
      h.uninstall()
    }
  })

  it('shows no record and no card for reads, dry-runs and change-less works', async () => {
    const editor = createEditor([para('Quiet')])
    const log = createDocRunLog()
    const h = install(editor, log)
    try {
      await h.send('read_document', {})
      await h.send('read_blocks', { startBlockIndex: 0, endBlockIndex: 0 })
      await h.send('apply_ops', { ops: [], dryRun: true })
      // a conveyed work whose requests never changed the document
      await h.send('read_document', {}, { runId: 'r1', connectionId: 'conn-A' })
      await h.send('read_document', {}, { runId: 'r1', connectionId: 'conn-A', runEnd: 'complete' })
      expect(log.records()).toHaveLength(0)
    } finally {
      h.uninstall()
    }
  })

  it('keeps one work one record across requests, and two connections two records', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const h = install(editor, log)
    try {
      await h.send(
        'insert_content',
        { html: '<p>One</p>', afterBlockIndex: 0 },
        { runId: 'w1', connectionId: 'conn-A' },
      )
      await h.send(
        'insert_content',
        { html: '<p>Two</p>', afterBlockIndex: 0 },
        { runId: 'w1', connectionId: 'conn-A', runEnd: 'complete' },
      )
      await h.send(
        'insert_content',
        { html: '<p>Three</p>', afterBlockIndex: 0 },
        { runId: 'w1', connectionId: 'conn-B' },
      )
      const records = log.records()
      expect(records).toHaveLength(2)
      const same = records.find((r) => r.connectionId === 'conn-A')!
      expect(same.workState).toBe('completed')
      expect(records.find((r) => r.connectionId === 'conn-B')!.workState).toBe('changed')
    } finally {
      h.uninstall()
    }
  })
})

describe('the existing card and restore callback serve the log', () => {
  it('takes the document back to before the work and a new work can run afterwards', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const h = install(editor, log)
    try {
      await h.send(
        'insert_content',
        { html: '<p>Added</p>', afterBlockIndex: 0 },
        { runId: 'w1', connectionId: 'conn-A', runEnd: 'complete' },
      )
      expect(texts(editor)).toContain('Added')
      const record = log.records()[0]!
      // the card state the existing AiChangesCard reads
      expect(runChangesState(record.changes!, record.snapshot)).toBe('applied')
      expect(log.canRevert(record.key)).toBe(true)

      restoreWith(log, editor, record.key)
      expect(texts(editor)).not.toContain('Added')
      const after = log.records().find((r) => r.key === record.key)!
      expect(after.changes?.state).toBe('reverted')
      expect(after.snapshot).toBeUndefined()
      expect(log.canRevert(after.key)).toBe(false)
      // the card is no longer actionable and no longer claims an undo point
      expect(runChangesState(after.changes!, after.snapshot)).toBe('reverted')

      // re-work after the restore: the existing stale-index rule still applies —
      // a restore moves every block index, so the client rebinds with a read first
      const rebound = await h.send('read_document', {})
      expect(rebound.ok, rebound.error).toBe(true)
      const rework = await h.send(
        'insert_content',
        { html: '<p>Second</p>', afterBlockIndex: 0 },
        { runId: 'w2', connectionId: 'conn-A', runEnd: 'complete' },
      )
      expect(rework.ok, rework.error).toBe(true)
      expect(log.records()).toHaveLength(2)
      expect(texts(editor)).toContain('Second')
    } finally {
      h.uninstall()
    }
  })

  it('refuses a write bound to the pre-restore revision until the client reads again', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const h = install(editor, log)
    try {
      const first = await h.send(
        'insert_content',
        { html: '<p>Added</p>', afterBlockIndex: 0 },
        { runId: 'w1', connectionId: 'conn-A', runEnd: 'complete' },
      )
      expect(first.ok, first.error).toBe(true)
      const bound = (first.result as { revisionAfter: number }).revisionAfter
      const record = log.records()[0]!
      restoreWith(log, editor, record.key)
      expect(texts(editor)).not.toContain('Added')
      // the restore moved on from the revision this write was bound to: the
      // existing per-request rule refuses it BEFORE anything changes
      const refused = await h.send(
        'insert_content',
        { html: '<p>Stale</p>', afterBlockIndex: 0 },
        { runId: 'w2', connectionId: 'conn-A', runEnd: 'complete', expectedRevision: bound },
      )
      expect(refused.ok).toBe(false)
      // …and the document and the log are exactly as they were
      expect(texts(editor).join(' ')).not.toContain('Stale')
      expect(log.records()).toHaveLength(1)
      expect(log.records()[0]!.changes?.state).toBe('reverted')
      // the existing rebind (read_document) lets a new work through
      const rebound = await h.send('read_document', {})
      expect(rebound.ok, rebound.error).toBe(true)
      const rework = await h.send(
        'insert_content',
        { html: '<p>Second</p>', afterBlockIndex: 0 },
        { runId: 'w3', connectionId: 'conn-A', runEnd: 'complete' },
      )
      expect(rework.ok, rework.error).toBe(true)
      expect(log.records()).toHaveLength(2)
    } finally {
      h.uninstall()
    }
  })

  it('keeps the record and a valid restore reference after the connection goes away', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const h = install(editor, log)
    await h.send(
      'insert_content',
      { html: '<p>Kept</p>', afterBlockIndex: 0 },
      { runId: 'w1', connectionId: 'conn-A' },
    )
    // the connection drops mid-work: bridge teardown cancels the open work…
    h.uninstall()
    const records = log.records()
    // …but the document-owned record and its restore reference survive
    expect(records).toHaveLength(1)
    expect(records[0]!.workState).toBe('cancelled')
    expect(records[0]!.restore).toBe('live')
    expect(log.canRevert(records[0]!.key)).toBe(true)
    restoreWith(log, editor, records[0]!.key)
    expect(texts(editor)).not.toContain('Kept')
    expect(log.records()[0]!.changes?.state).toBe('reverted')
  })
})

describe('record expiry is not an app restart', () => {
  it('releases old restore references at the retention cap as "released"', async () => {
    const editor = createEditor([para('Origin')])
    const log = createDocRunLog()
    const h = install(editor, log)
    try {
      const total = MAX_ROLLBACK_SNAPSHOTS + 2
      for (let i = 0; i < total; i++) {
        await h.send(
          'insert_content',
          { html: `<p>P${i}</p>`, afterBlockIndex: 0 },
          { runId: `w${i}`, connectionId: 'conn-A', runEnd: 'complete' },
        )
      }
      const records = log.records()
      expect(records).toHaveLength(total)
      // the newest MAX_ROLLBACK_SNAPSHOTS keep their restore reference
      const live = records.filter((r) => r.restore === 'live')
      expect(live).toHaveLength(MAX_ROLLBACK_SNAPSHOTS)
      const released = records.filter((r) => r.restore === 'released')
      expect(released).toHaveLength(total - MAX_ROLLBACK_SNAPSHOTS)
      for (const record of released) {
        expect(record.snapshot).toBeUndefined()
        expect(log.canRevert(record.key)).toBe(false)
        // the card shows the run as expired — never as an actionable undo
        expect(runChangesState(record.changes!, record.snapshot)).toBe('expired')
      }
    } finally {
      h.uninstall()
    }
  })

  it('marks records reloaded after an app restart "restored", a state of their own', () => {
    const log = createDocRunLog()
    log.loadStored([
      { key: 'builtin:1', origin: 'builtin', changes: { state: 'applied', count: 2 } },
    ])
    const record = log.records()[0]!
    expect(record.restore).toBe('restored')
    // not conflated with retention expiry
    expect(record.restore).not.toBe('released')
    expect(record.snapshot).toBeUndefined()
    expect(log.canRevert(record.key)).toBe(false)
    // and it never pretends to be actionable
    expect(runChangesState(record.changes!, record.snapshot)).toBe('expired')
  })
})

describe('the built-in path loads the same record', () => {
  it('records a built-in run and its rollback marks the same verdicts', () => {
    const log = createDocRunLog()
    const snapshot = {} as ProseMirrorNode
    // the run's own change lands as this call's tagged dispatch run — the
    // restore point follows the dispatch proof (C04U r9), never the
    // registration's snapshot parameter
    const call = {}
    runAsOwnDispatch({ surface: 'builtin', call }, () =>
      log.noteTransaction({ body: 'first-before' }, { body: 'first-after' }, true),
    )
    const record = log.loadBuiltin({ state: 'applied', count: 1 }, snapshot)
    log.noteOwnChange(record.key, { body: 'first-before' }, call)
    expect(record.origin).toBe('builtin')
    expect(log.records()).toHaveLength(1)
    expect(log.canRevert(record.key)).toBe(true)
    log.revert(record.key)
    const after = log.records()[0]!
    expect(after.changes?.state).toBe('reverted')
    expect(after.snapshot).toBeUndefined()
    // a later run taken back with it (the existing afterRollback rule)
    const laterCall = {}
    runAsOwnDispatch({ surface: 'builtin', call: laterCall }, () =>
      log.noteTransaction({ body: 'later-before' }, { body: 'later-after' }, true),
    )
    const later = log.loadBuiltin({ state: 'applied', count: 1 }, {} as ProseMirrorNode)
    log.noteOwnChange(later.key, { body: 'later-before' }, laterCall)
    const earlier = log.records()[0]!
    void earlier
    log.revert(record.key)
    expect(log.records().find((r) => r.key === later.key)!.changes?.state).toBe('reverted')
  })

  it('exposes one document-side log for the bridge seam and the panel', () => {
    resetDocumentRunLog()
    const log = documentRunLog()
    expect(documentRunLog()).toBe(log)
    observeDocumentRun({
      runId: 'w1',
      connectionId: 'conn-A',
      documentId: 'test.docx',
      changes: 1,
      state: 'completed',
      snapshot: {},
    })
    expect(log.records()).toHaveLength(1)
    resetDocumentRunLog()
    expect(documentRunLog().records()).toHaveLength(0)
  })
})

describe('the panel wires the log to the existing card', () => {
  const read = (rel: string) =>
    readFileSync(join(__dirname, '..', rel), 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/\s+/g, ' ')
  const panel = read('src/renderer/ai/AiPanel.tsx')

  it('loads the built-in run into the document-owned log next to the existing take', () => {
    expect(panel).toContain('const runChanges = takeRunChanges()')
    expect(panel).toContain('documentRunLog()')
    expect(panel).toContain('.loadBuiltin(')
  })

  it('shows external records through the shared card with the existing restore callback', () => {
    expect(panel).toContain("record.origin === 'external'")
    expect(panel).toContain('restoreRollbackSnapshot(')
    expect(panel).toContain('<AiChangesCard')
  })
})
