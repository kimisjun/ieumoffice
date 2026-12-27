/**
 * The external document-READ seam of the real MCP bridge (U02 read-only dock
 * candidate): a SUCCESSFUL external read of the current document is what opens
 * the agent dock, and only under an AUTHORITATIVE identity.
 *
 * What is pinned (all through the real `installMcpBridge` + a real editor, the
 * same harness shape as external-run-receipt.test.ts):
 *  - a successful read under a real shell-issued connection id reports exactly
 *    one access (`access: 'read'`), bound to the document instance epoch the
 *    request STARTED on (never the emission-time value);
 *  - a successful mutating call reports `access: 'work'` (DESIGN §0.2: reads
 *    and work are first access alike) — the read-only DOCK still shows no
 *    change card and no input (that is the pane's contract, not this seam's);
 *  - a denied/failed read reports NOTHING (failures open nothing);
 *  - no conveyed identity (the shell's deferred forwarding today) or the
 *    bridge's `anonymous` fallback reports NOTHING — a guessed identity never
 *    becomes a client identity;
 *  - without an instance binding (no `documentEpoch` provider) reports NOTHING
 *    — an unbound access belongs to no document.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { installMcpBridge } from '../src/renderer/mcp-bridge'
import type {
  ExternalConnectionEndReport,
  ExternalDocumentAccessReport,
} from '../src/renderer/agent-dock/agent-dock-store'
import type { FileActionContext } from '../src/renderer/file-actions'
import type { McpCommandMessage, McpCommandResult } from '../src/shared/ipc'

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
  connectionId?: string
}

interface Harness {
  send: (
    command: McpCommandMessage['command'],
    payload: unknown,
    options?: SendOptions,
  ) => Promise<McpCommandResult>
  /** every read/work access reported on the dock seam */
  accesses: () => ExternalDocumentAccessReport[]
  /** every connection-end reported on the dock seam */
  ends: () => ExternalConnectionEndReport[]
  /** deliver one per-session terminal (the shell's docs:mcp-connection-end relay) */
  endSession: (connectionId: string, reason?: 'disconnect' | 'expiry') => void
  uninstall: () => void
}

function install(
  editor: Editor,
  options: {
    /** the document instance epoch provider (absent = unbound requests) */
    documentEpoch?: () => string
  } = {},
): Harness {
  const access: ExternalDocumentAccessReport[] = []
  const ends: ExternalConnectionEndReport[] = []
  let handler: ((message: McpCommandMessage) => void) | undefined
  let notify: ((result: McpCommandResult) => void) | undefined
  let endHandler:
    ((message: { connectionId: string; reason: 'disconnect' | 'expiry' }) => void) | undefined
  window.desktop = {
    onMcpCommand: (callback: (message: McpCommandMessage) => void) => {
      handler = callback
      return () => {
        handler = undefined
      }
    },
    onMcpConnectionEnd: (
      callback: (message: { connectionId: string; reason: 'disconnect' | 'expiry' }) => void,
    ) => {
      endHandler = callback
      return () => {
        endHandler = undefined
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
      filePath: '/tmp/seam.docx',
      fileName: 'seam.docx',
    },
  } as unknown as FileActionContext
  const uninstall = installMcpBridge({
    getCtx: () => ctx,
    ...(options.documentEpoch ? { documentEpoch: options.documentEpoch } : {}),
    onDocumentAccess: (report) => access.push(report),
    onConnectionEnd: (report) => ends.push(report),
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
    await new Promise((resolve) => setTimeout(resolve, 0))
    handler!({
      requestId: `s-${++seq}`,
      command,
      payload,
      ...(opts.connectionId === undefined ? {} : { connectionId: opts.connectionId }),
    })
    return result
  }
  return {
    send,
    accesses: () => [...access],
    ends: () => [...ends],
    endSession: (connectionId, reason = 'disconnect') => {
      endHandler?.({ connectionId, reason })
    },
    uninstall,
  }
}

describe('external document-read seam (real bridge, real editor)', () => {
  it('a successful read under an authoritative connection id reports one access', async () => {
    const editor = createEditor([para('Body')])
    const h = install(editor, { documentEpoch: () => 'gen-7' })
    try {
      const result = await h.send('read_document', {}, { connectionId: 'conn-alpha' })
      expect(result.ok).toBe(true)
      const accesses = h.accesses()
      expect(accesses).toHaveLength(1)
      expect(accesses[0]).toEqual({
        connectionId: 'conn-alpha',
        documentKey: 'gen-7',
        documentEpoch: 'gen-7',
        ok: true,
        access: 'read',
      })
    } finally {
      h.uninstall()
    }
  })

  it('read_blocks reports the same read access', async () => {
    const editor = createEditor([para('One'), para('Two')])
    const h = install(editor, { documentEpoch: () => 'gen-7' })
    try {
      const result = await h.send(
        'read_blocks',
        { startBlockIndex: 0, endBlockIndex: 1 },
        { connectionId: 'conn-alpha' },
      )
      expect(result.ok).toBe(true)
      expect(h.accesses()).toHaveLength(1)
      expect(h.accesses()[0]!.access).toBe('read')
    } finally {
      h.uninstall()
    }
  })

  it('the reported epoch is the instance the request STARTED on, not the emission-time one', async () => {
    // a provider that advances on every read: if the bridge bound the fact to
    // the EMISSION-time epoch it would report gen-2, gen-3, …
    const epochs = ['gen-1', 'gen-2', 'gen-3']
    let calls = 0
    const editor = createEditor([para('Body')])
    const h = install(editor, { documentEpoch: () => epochs[Math.min(calls++, 2)]! })
    try {
      const result = (await h.send('read_document', {}, { connectionId: 'conn-alpha' })) as {
        ok: boolean
      }
      expect(result.ok).toBe(true)
      // the fact stays bound to the START epoch — the store's stale-epoch gate
      // is what drops a superseded instance's fact, never a re-attribution
      expect(h.accesses()[0]!.documentEpoch).toBe('gen-1')
      expect(calls).toBe(1)
    } finally {
      h.uninstall()
    }
  })

  it('a denied/failed read reports nothing', async () => {
    const editor = createEditor([para('Body')])
    const h = install(editor, { documentEpoch: () => 'gen-7' })
    try {
      const result = await h.send(
        'read_blocks',
        // an invalid range: the shared executor refuses it
        { startBlockIndex: 5, endBlockIndex: 9 },
        { connectionId: 'conn-alpha' },
      )
      expect(result.ok).toBe(false)
      expect(h.accesses()).toEqual([])
    } finally {
      h.uninstall()
    }
  })

  it('no conveyed identity (the shell’s deferred forwarding today) reports nothing', async () => {
    const editor = createEditor([para('Body')])
    const h = install(editor, { documentEpoch: () => 'gen-7' })
    try {
      const result = await h.send('read_document', {})
      expect(result.ok).toBe(true)
      expect(h.accesses()).toEqual([])
    } finally {
      h.uninstall()
    }
  })

  it('the anonymous fallback attribution is never identity — reports nothing', async () => {
    const editor = createEditor([para('Body')])
    const h = install(editor, { documentEpoch: () => 'gen-7' })
    try {
      await h.send('read_document', {}, { connectionId: 'anonymous' })
      await h.send('read_document', {}, { connectionId: '  ' })
      expect(h.accesses()).toEqual([])
    } finally {
      h.uninstall()
    }
  })

  it('without an instance binding the read is unbound — reports nothing', async () => {
    const editor = createEditor([para('Body')])
    const h = install(editor)
    try {
      const result = await h.send('read_document', {}, { connectionId: 'conn-alpha' })
      expect(result.ok).toBe(true)
      expect(h.accesses()).toEqual([])
    } finally {
      h.uninstall()
    }
  })

  it('a successful external write is first access too — reported as work, not read', async () => {
    const editor = createEditor([para('Body')])
    const h = install(editor, { documentEpoch: () => 'gen-7' })
    try {
      const result = await h.send(
        'insert_content',
        { html: '<p>From outside</p>', afterBlockIndex: 0 },
        { connectionId: 'conn-alpha' },
      )
      expect(result.ok).toBe(true)
      const accesses = h.accesses()
      expect(accesses).toHaveLength(1)
      expect(accesses[0]!.access).toBe('work')
    } finally {
      h.uninstall()
    }
  })

  it('bridge teardown ends every connection this document saw (history stays in the store)', async () => {
    const editor = createEditor([para('Body')])
    const h = install(editor, { documentEpoch: () => 'gen-7' })
    await h.send('read_document', {}, { connectionId: 'conn-alpha' })
    await h.send('read_document', {}, { connectionId: 'conn-beta' })
    h.uninstall()
    expect(h.ends()).toEqual([
      {
        connectionId: 'conn-alpha',
        reason: 'disconnect',
        documentKey: 'gen-7',
        documentEpoch: 'gen-7',
      },
      {
        connectionId: 'conn-beta',
        reason: 'disconnect',
        documentKey: 'gen-7',
        documentEpoch: 'gen-7',
      },
    ])
  })
})

/**
 * U02R — the per-session terminal relay and the instance lifecycle around it:
 * a session's ACTUAL close ends exactly that connection, bound to the LATEST
 * instance epoch it touched (never the stale first one across a document
 * swap), terminals are never duplicated or invented, and a completion that
 * lands AFTER its connection's terminal is rejected (fail-closed: a terminal
 * connection id is never revived).
 */
describe('U02R per-session terminal relay (real bridge, real editor)', () => {
  it('a session terminal ends exactly the connection it names — on the LATEST epoch it touched', async () => {
    // the document is swapped mid-connection: the provider advances gen-1 → gen-2
    const epochs = ['gen-1', 'gen-2']
    let calls = 0
    const editor = createEditor([para('Body')])
    const h = install(editor, { documentEpoch: () => epochs[Math.min(calls++, 1)]! })
    try {
      await h.send('read_document', {}, { connectionId: 'conn-alpha' })
      await h.send('read_document', {}, { connectionId: 'conn-alpha' })
      // the facts stay bound to the epochs their requests STARTED on
      expect(h.accesses().map((a) => a.documentEpoch)).toEqual(['gen-1', 'gen-2'])
      h.endSession('conn-alpha')
      // the close is bound to the LATEST APPLICABLE epoch — the stale first
      // epoch would leave the swapped instance's presence unclosed
      expect(h.ends()).toEqual([
        {
          connectionId: 'conn-alpha',
          reason: 'disconnect',
          documentKey: 'gen-2',
          documentEpoch: 'gen-2',
        },
      ])
    } finally {
      h.uninstall()
    }
  })

  it('a terminal for a connection this document never saw reports nothing (fail closed)', async () => {
    const editor = createEditor([para('Body')])
    const h = install(editor, { documentEpoch: () => 'gen-7' })
    try {
      h.endSession('conn-stranger')
      h.endSession('anonymous')
      h.endSession('')
      expect(h.ends()).toEqual([])
    } finally {
      h.uninstall()
    }
  })

  it('a completion that lands after its connection terminal is rejected — no late access', async () => {
    const editor = createEditor([para('Body')])
    const h = install(editor, { documentEpoch: () => 'gen-7' })
    try {
      await h.send('read_document', {}, { connectionId: 'conn-alpha' })
      h.endSession('conn-alpha')
      // a read still in flight at the terminal completes afterwards: the
      // REQUEST still answers its caller, but its access is never reported
      const late = await h.send('read_document', {}, { connectionId: 'conn-alpha' })
      expect(late.ok).toBe(true)
      expect(h.accesses()).toHaveLength(1)
      // and the terminal is reported exactly once, before the late completion
      expect(h.ends()).toEqual([
        {
          connectionId: 'conn-alpha',
          reason: 'disconnect',
          documentKey: 'gen-7',
          documentEpoch: 'gen-7',
        },
      ])
    } finally {
      h.uninstall()
    }
  })

  it('a terminal is never duplicated: teardown adds nothing for an already-ended connection', async () => {
    const editor = createEditor([para('Body')])
    const h = install(editor, { documentEpoch: () => 'gen-7' })
    await h.send('read_document', {}, { connectionId: 'conn-alpha' })
    await h.send('read_document', {}, { connectionId: 'conn-beta' })
    h.endSession('conn-alpha')
    h.uninstall()
    // alpha ended by its actual close, beta at the document going away —
    // two connections, one terminal each
    expect(h.ends()).toEqual([
      {
        connectionId: 'conn-alpha',
        reason: 'disconnect',
        documentKey: 'gen-7',
        documentEpoch: 'gen-7',
      },
      {
        connectionId: 'conn-beta',
        reason: 'disconnect',
        documentKey: 'gen-7',
        documentEpoch: 'gen-7',
      },
    ])
  })
})
