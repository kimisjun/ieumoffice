import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { OpenDocumentTab } from '../../src/shared/tabs-api'
import { McpServerService } from '../../src/main/mcp/mcp-server'
import {
  closeSavePath,
  createOpenDocumentTools,
  createTargetBindingRegistry,
  documentFormat,
  isBindingHandle,
  resolveOpenDocument,
  type OpenDocumentsControl,
  type OpenDocumentsDeps,
  type TargetBindingRegistry,
} from '../../src/main/mcp/tools/open-documents-tools'

/**
 * `open_documents` over a real MCP session: the list/read/save/close actions
 * against a fake control, plus the pure helpers (target resolution, the default
 * save path an untitled dirty document is written to before closing).
 */

let service: McpServerService | undefined
let client: Client | undefined
let dir: string

async function freePort(): Promise<number> {
  const { createServer } = await import('node:http')
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolvePort(port))
    })
  })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'genoffice-mcp-open-docs-'))
})

afterEach(async () => {
  await client?.close()
  client = undefined
  await service?.stop()
  service = undefined
  await rm(dir, { recursive: true, force: true })
})

async function startService(
  control?: OpenDocumentsControl,
  extra: Partial<OpenDocumentsDeps> = {},
): Promise<void> {
  const port = await freePort()
  service = new McpServerService({
    port,
    tools: createOpenDocumentTools({
      defaultSaveDir: () => dir,
      ...(control ? { control } : {}),
      ...extra,
    }),
  })
  await service.start()
  client = new Client({ name: 'open-documents-test', version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)))
}

/** callTool's result carries the payload on `.content`; accept either shape */
function textOf(result: unknown): string {
  const content = (result as { content?: unknown })?.content ?? result
  const parts = Array.isArray(content) ? content : [content]
  return parts.map((part) => (part as { text?: string } | undefined)?.text ?? '').join('')
}

/** the handler serializes its return value as JSON text */
function jsonOf(result: unknown): Record<string, unknown> {
  return JSON.parse(textOf(result)) as Record<string, unknown>
}

/** a document as the tab manager reports it */
function doc(overrides: Partial<OpenDocumentTab> & { id: string }): OpenDocumentTab {
  return {
    kind: 'markdown',
    title: 'notes.md',
    active: false,
    dirty: false,
    ...overrides,
  } as OpenDocumentTab
}

/** the six-open-document scenario: three the user opened, one per family edge case */
const DOCUMENTS: OpenDocumentTab[] = [
  doc({ id: 't1', kind: 'docs', title: 'one.docx', filePath: 'C:/docs/one.docx', dirty: true }),
  doc({ id: 't2', kind: 'sheets', title: 'two.xlsx', filePath: 'C:/docs/two.xlsx' }),
  doc({
    id: 't3',
    kind: 'slides',
    title: 'three.pptx',
    filePath: 'C:/docs/three.pptx',
    dirty: true,
  }),
  doc({ id: 't4', kind: 'markdown', title: 'four.md', filePath: 'C:/docs/four.md' }),
  doc({ id: 't5', kind: 'html', title: 'five.html', filePath: 'C:/docs/five.html' }),
  doc({ id: 't6', kind: 'pdf', title: 'six.pdf', filePath: 'C:/docs/six.pdf' }),
  doc({ id: 't7', kind: 'docs', title: 'Untitled', dirty: true, active: true }),
  doc({
    id: 't8',
    kind: 'mindmap',
    title: 'plan.xmind',
    filePath: 'C:/maps/plan.xmind',
    dirty: true,
  }),
  doc({ id: 't9', kind: 'epub', title: 'novel.epub', filePath: 'C:/books/novel.epub' }),
]

function controlOf(overrides: Partial<OpenDocumentsControl> = {}): OpenDocumentsControl {
  return {
    list: vi.fn(async () => DOCUMENTS),
    read: vi.fn(async (tab: OpenDocumentTab) => ({ content: `live:${tab.id}` })),
    close: vi.fn(async () => ({})),
    save: vi.fn(async () => ({ savedPath: 'C:/docs/four.md' })),
    ...overrides,
  }
}

describe('resolveOpenDocument', () => {
  it('matches by exact tab id first', () => {
    expect(resolveOpenDocument(DOCUMENTS, 't3')?.id).toBe('t3')
  })

  it('matches by path, including a path spelled differently', () => {
    const other = resolve(DOCUMENTS[0]!.filePath!)
    expect(resolveOpenDocument(DOCUMENTS, other)?.id).toBe('t1')
  })

  it('returns undefined when nothing matches', () => {
    expect(resolveOpenDocument(DOCUMENTS, 'C:/docs/nope.docx')).toBeUndefined()
  })
})

describe('closeSavePath', () => {
  it('reuses the document path when it has one', () => {
    expect(closeSavePath(DOCUMENTS[0]!, () => dir)).toBe('C:/docs/one.docx')
  })

  it('reports a Word tab holding an .odt as format "odt"', () => {
    const odt = doc({ id: 'o1', kind: 'docs', title: 'form.odt', filePath: 'C:/docs/Form.ODT' })
    expect(documentFormat(odt)).toBe('odt')
    expect(documentFormat(doc({ id: 'u', kind: 'docs', title: 'Untitled' }))).toBe('docx')
  })

  it('reuses an ODT document path as it is', () => {
    const odt = doc({ id: 'o1', kind: 'docs', title: 'form.odt', filePath: 'C:/docs/form.odt' })
    expect(closeSavePath(odt, () => 'C:/unused')).toBe('C:/docs/form.odt')
  })

  it('falls back to the default folder for an untitled document, with its extension', () => {
    const target = closeSavePath(DOCUMENTS[6]!, () => dir)
    expect(target.startsWith(resolve(dir))).toBe(true)
    expect(target.endsWith('.docx')).toBe(true)
  })

  it('never hands back a path that already exists', async () => {
    const { writeFile } = await import('node:fs/promises')
    const first = closeSavePath(DOCUMENTS[6]!, () => dir)
    await writeFile(first, 'x')
    // a second untitled close must not overwrite the first
    expect(closeSavePath(DOCUMENTS[6]!, () => dir)).not.toBe(first)
  })

  // Regression: the extension used to come from generateExtension(), which only
  // answers for families that have a headless create_* tool — so closing an
  // untitled html document threw instead of resolving a target. Every family
  // must resolve its own save extension here.
  it.each([
    ['docs', '.docx'],
    ['sheets', '.xlsx'],
    ['slides', '.pptx'],
    ['markdown', '.md'],
    ['html', '.html'],
    ['pdf', '.pdf'],
    ['mindmap', '.xmind'],
  ] as const)('resolves an untitled %s document to a %s target', (kind, ext) => {
    const untitled = doc({ id: `untitled-${kind}`, kind, title: `untitled ${kind}`, dirty: true })
    const target = closeSavePath(untitled, () => dir)
    expect(target.startsWith(resolve(dir))).toBe(true)
    expect(target.endsWith(ext)).toBe(true)
  })
})

describe('open_documents tool', () => {
  it('lists every open document with type, path and unsaved state', async () => {
    await startService(controlOf())
    const result = jsonOf(
      await client!.callTool({ name: 'open_documents', arguments: { action: 'list' } }),
    )
    const documents = result.documents as Array<Record<string, unknown>>
    expect(documents).toHaveLength(DOCUMENTS.length)

    const first = documents[0]!
    expect(first.id).toBe('t1')
    expect(first.type).toBe('Word document')
    expect(first.path).toBe('C:/docs/one.docx')
    expect(first.saved).toBe(true)
    expect(first.dirty).toBe(true)

    expect(first.format).toBe('docx')

    // an untitled document reports no path and saved:false
    const untitled = documents.find((d) => d.id === 't7')!
    expect(untitled.path).toBeNull()
    expect(untitled.saved).toBe(false)
    expect(untitled.active).toBe(true)
    // a never-saved Word tab is kept as the family's own format
    expect(untitled.format).toBe('docx')

    // the family vocabulary carries through for every kind
    const types = Object.fromEntries(documents.map((d) => [d.id, d.type]))
    expect(types).toMatchObject({
      t2: 'spreadsheet',
      t3: 'presentation',
      t4: 'Markdown document',
      t5: 'HTML page',
      t6: 'PDF document',
      t8: 'mind map',
      t9: 'e-book',
    })
    // a book tab keeps its own kind and format
    expect(documents.find((d) => d.id === 't9')).toMatchObject({
      kind: 'epub',
      format: 'epub',
      path: 'C:/books/novel.epub',
      saved: true,
      dirty: false,
    })
    // a mind map tab keeps its own kind
    expect(documents.find((d) => d.id === 't8')).toMatchObject({
      kind: 'mindmap',
      path: 'C:/maps/plan.xmind',
      saved: true,
      dirty: true,
    })
  })

  it('reads one document by path and reports its live content', async () => {
    const read = vi.fn(async (tab: OpenDocumentTab) => ({ content: `live:${tab.id}` }))
    await startService(controlOf({ read }))
    const result = jsonOf(
      await client!.callTool({
        name: 'open_documents',
        arguments: { action: 'read', target: 'C:/docs/four.md' },
      }),
    )
    expect(result.id).toBe('t4')
    expect(result.dirty).toBe(false)
    expect(result.content).toEqual({ content: 'live:t4' })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('reads a mind map as the outline text its control returns', async () => {
    const outline = '# Sheet 1\n\n- Plan\n  - unsaved topic\n'
    const read = vi.fn(async () => outline)
    await startService(controlOf({ read }))
    const result = jsonOf(
      await client!.callTool({
        name: 'open_documents',
        arguments: { action: 'read', target: 'C:/maps/plan.xmind' },
      }),
    )
    expect(result).toEqual({
      id: 't8',
      type: 'mind map',
      kind: 'mindmap',
      title: 'plan.xmind',
      path: 'C:/maps/plan.xmind',
      dirty: true,
      content: outline,
    })
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ id: 't8', kind: 'mindmap' }),
      // U02: the read also carries the call's attribution
      expect.anything(),
    )
  })

  it('reads an untitled document by its tab id', async () => {
    await startService(controlOf())
    const result = jsonOf(
      await client!.callTool({
        name: 'open_documents',
        arguments: { action: 'read', target: 't7' },
      }),
    )
    expect(result.id).toBe('t7')
    expect(result.path).toBeNull()
  })

  it('saves an open document in place, reporting where it landed and leaving it open', async () => {
    const save = vi.fn(async () => ({ savedPath: 'C:/docs/four.md' }))
    await startService(controlOf({ save }))
    const result = jsonOf(
      await client!.callTool({
        name: 'open_documents',
        arguments: { action: 'save', target: 'C:/docs/four.md' },
      }),
    )
    expect(result.saved).toBe(true)
    expect(result.savedTo).toBe('C:/docs/four.md')
    // saving is not closing: no `closed` flag, and the control's save was the one called
    expect(result.closed).toBeUndefined()
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: 't4' }))
  })

  it('refuses to save a PDF, naming the reason', async () => {
    await startService(controlOf())
    const result = await client!.callTool({
      name: 'open_documents',
      arguments: { action: 'save', target: 'C:/docs/six.pdf' },
    })
    expect(result.isError).toBe(true)
    expect(textOf(result.content)).toContain('viewer')
  })

  it('closes with save by default, reporting where it was saved', async () => {
    const close = vi.fn(async () => ({ savedPath: 'C:/docs/three.pptx' }))
    await startService(controlOf({ close }))
    const result = jsonOf(
      await client!.callTool({
        name: 'open_documents',
        arguments: { action: 'close', target: 'C:/docs/three.pptx' },
      }),
    )
    expect(result.closed).toBe(true)
    expect(result.savedTo).toBe('C:/docs/three.pptx')
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ id: 't3' }), { unsaved: 'save' })
  })

  it('passes discard through and flags that changes were dropped', async () => {
    const close = vi.fn(async () => ({}))
    await startService(controlOf({ close }))
    const result = jsonOf(
      await client!.callTool({
        name: 'open_documents',
        arguments: { action: 'close', target: 't3', unsaved: 'discard' },
      }),
    )
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ id: 't3' }), {
      unsaved: 'discard',
    })
    expect(result.discardedUnsavedChanges).toBe(true)
  })

  it('refuses to read a PDF, naming the reason', async () => {
    await startService(controlOf())
    const result = await client!.callTool({
      name: 'open_documents',
      arguments: { action: 'read', target: 'C:/docs/six.pdf' },
    })
    expect(result.isError).toBe(true)
    expect(textOf(result.content)).toContain('viewer')
  })

  it('reads an open book, its unsaved edits included', async () => {
    const read = vi.fn(async (tab: OpenDocumentTab) => `# Chapter 1 of ${tab.title}`)
    await startService(controlOf({ read }))
    const result = await client!.callTool({
      name: 'open_documents',
      arguments: { action: 'read', target: 'C:/books/novel.epub' },
    })
    expect(result.isError).toBeFalsy()
    expect(textOf(result.content)).toContain('# Chapter 1 of novel.epub')
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ id: 't9', kind: 'epub' }),
      // U02: the read also carries the call's attribution
      expect.anything(),
    )
  })

  it('lists an open HWP document and reads its live content', async () => {
    const hwp = doc({ id: 't8', kind: 'hwp', title: 'eight.hwpx', filePath: 'C:/docs/eight.hwpx' })
    const read = vi.fn(async () => '제목\n구분 | 연락처')
    await startService(controlOf({ list: vi.fn(async () => [hwp]), read }))
    const listed = await client!.callTool({ name: 'open_documents', arguments: { action: 'list' } })
    expect(textOf(listed.content)).toContain('HWP document')
    const result = await client!.callTool({
      name: 'open_documents',
      arguments: { action: 'read', target: 'C:/docs/eight.hwpx' },
    })
    expect(result.isError).toBeFalsy()
    expect(textOf(result.content)).toContain('구분 | 연락처')
    expect(read).toHaveBeenCalledWith(
      hwp,
      // U02: the read also carries the call's attribution
      expect.anything(),
    )
  })

  it('lists an unknown target as an error that names what is open', async () => {
    await startService(controlOf())
    const result = await client!.callTool({
      name: 'open_documents',
      arguments: { action: 'close', target: 'C:/docs/missing.docx' },
    })
    expect(result.isError).toBe(true)
    const message = textOf(result.content)
    expect(message).toContain('no open document matches')
    expect(message).toContain('C:/docs/one.docx')
  })

  it('requires a target for read, save and close', async () => {
    await startService(controlOf())
    for (const action of ['read', 'save', 'close']) {
      const result = await client!.callTool({ name: 'open_documents', arguments: { action } })
      expect(result.isError).toBe(true)
      expect(textOf(result.content)).toContain('needs a target')
    }
  })

  it('explains an empty workspace instead of failing silently', async () => {
    await startService(controlOf({ list: vi.fn(async () => []) }))
    const listed = jsonOf(
      await client!.callTool({ name: 'open_documents', arguments: { action: 'list' } }),
    )
    expect(listed.documents).toEqual([])

    const closed = await client!.callTool({
      name: 'open_documents',
      arguments: { action: 'close', target: 'x.md' },
    })
    expect(closed.isError).toBe(true)
    expect(textOf(closed.content)).toContain('no document is open')
  })

  it('reports a clear error when the app is not running', async () => {
    await startService(undefined)
    const result = await client!.callTool({ name: 'open_documents', arguments: { action: 'list' } })
    expect(result.isError).toBe(true)
    expect(textOf(result.content)).toContain('IeumOffice is not running')
  })
})

/**
 * C02 (G-A) — connection-identified document target bindings, policy-neutral
 * structure: a write bound to one open document carries the identity it was
 * bound under, and a released / expired / other-document / stale binding is
 * refused. The display title is never authority. (Whether every connection
 * must hold a binding at all is the separate trust-policy gate, not this.)
 */
describe('document target bindings', () => {
  function registryAt(now = 1_000, ttlMs = 60_000): TargetBindingRegistry {
    return createTargetBindingRegistry({ now: () => now, ttlMs })
  }

  it('bind records the connection identity, the pinned tab and the revision it saw', () => {
    const registry = registryAt()
    const binding = registry.bind({
      connectionId: 'conn-A',
      tabId: 't1',
      format: 'docx',
      revision: 4,
    })
    expect(binding.connectionId).toBe('conn-A')
    expect(binding.tabId).toBe('t1')
    expect(binding.revision).toBe(4)
    expect(binding.expiresAt).toBe(61_000)
    expect(registry.check(binding.id)).toEqual(
      expect.objectContaining({ tabId: 't1', revision: 4 }),
    )
  })

  it('refuses a write through a released binding (해제)', () => {
    const registry = registryAt()
    const binding = registry.bind({
      connectionId: 'conn-A',
      tabId: 't1',
      format: 'docx',
      revision: 4,
    })
    expect(registry.release(binding.id)).toBe(true)
    expect(() => registry.check(binding.id)).toThrow(/released/)
  })

  it('refuses a write through an expired binding (만료)', () => {
    const registry = registryAt()
    const binding = registry.bind({
      connectionId: 'conn-A',
      tabId: 't1',
      format: 'docx',
      revision: 4,
    })
    expect(() => registry.check(binding.id, { now: 61_001 })).toThrow(/expired/)
  })

  it('refuses a binding used against another document (다른 문서)', () => {
    const registry = registryAt()
    const binding = registry.bind({
      connectionId: 'conn-A',
      tabId: 't1',
      format: 'docx',
      revision: 4,
    })
    expect(() => registry.check(binding.id, { tabId: 't2' })).toThrow(/another document/)
  })

  it('refuses a stale binding whose document moved on (오래된 대상)', () => {
    const registry = registryAt()
    const binding = registry.bind({
      connectionId: 'conn-A',
      tabId: 't1',
      format: 'docx',
      revision: 4,
    })
    expect(() => registry.check(binding.id, { currentRevision: 5 })).toThrow(/stale/)
    expect(() => registry.check(binding.id, { currentRevision: 4 })).not.toThrow()
  })

  it('refuses a binding of another connection where the caller identity is known', () => {
    const registry = registryAt()
    const binding = registry.bind({
      connectionId: 'conn-A',
      tabId: 't1',
      format: 'docx',
      revision: 4,
    })
    expect(() => registry.check(binding.id, { connectionId: 'conn-B' })).toThrow(
      /another connection/,
    )
    expect(() => registry.check(binding.id, { connectionId: 'conn-A' })).not.toThrow()
  })

  it('closing or replacing a document releases every binding pinned to it', () => {
    const registry = registryAt()
    const binding = registry.bind({
      connectionId: 'conn-A',
      tabId: 't1',
      format: 'docx',
      revision: 4,
    })
    expect(registry.releaseTab('t1')).toBe(1)
    expect(() => registry.check(binding.id)).toThrow(/released/)
  })

  it('observe advances the binding to the revision its holder has seen', () => {
    const registry = registryAt()
    const binding = registry.bind({
      connectionId: 'conn-A',
      tabId: 't1',
      format: 'docx',
      revision: 4,
    })
    expect(registry.observe(binding.id, 7)).toBe(true)
    expect(() => registry.check(binding.id, { currentRevision: 7 })).not.toThrow()
    expect(() => registry.check(binding.id, { currentRevision: 4 })).toThrow(/stale/)
  })

  it('a binding handle resolves to its pinned tab — the tab identity, not the file path', () => {
    const registry = registryAt()
    const binding = registry.bind({
      connectionId: 'conn-A',
      tabId: 't3',
      format: 'pptx',
      revision: 1,
    })
    expect(isBindingHandle(binding.id)).toBe(true)
    expect(isBindingHandle('t3')).toBe(false)
    expect(resolveOpenDocument(DOCUMENTS, binding.id, { bindings: registry })?.id).toBe('t3')
  })

  it('an unknown or released handle is refused with guidance instead of resolving', () => {
    const registry = registryAt()
    expect(() => resolveOpenDocument(DOCUMENTS, 'bnd:made-up', { bindings: registry })).toThrow(
      /bind the document/i,
    )
    const binding = registry.bind({
      connectionId: 'conn-A',
      tabId: 't3',
      format: 'pptx',
      revision: 1,
    })
    registry.release(binding.id)
    expect(() => resolveOpenDocument(DOCUMENTS, binding.id, { bindings: registry })).toThrow(
      /released/,
    )
  })

  it('a display title is not authority: it never resolves as a document target', () => {
    // t1 is titled "one.docx" — a caller knowing only the title gets no document
    expect(resolveOpenDocument(DOCUMENTS, 'one.docx')).toBeUndefined()
    expect(resolveOpenDocument(DOCUMENTS, 'Untitled')).toBeUndefined()
  })
})

describe('open_documents bind/unbind (target binding lifecycle)', () => {
  function bindingControl(overrides: Partial<OpenDocumentsControl> = {}): OpenDocumentsControl {
    return controlOf({
      readState: vi.fn(async (tab: OpenDocumentTab) => ({
        text: `live text of ${tab.id}`,
        revision: 5,
        selection: { from: 1, to: 4, empty: false, text: 'abc' },
      })),
      ...overrides,
    })
  }

  it('bind pins the target and reports the pre-save content, selection and revision', async () => {
    const registry = createTargetBindingRegistry()
    await startService(bindingControl(), { connectionId: 'conn-A', bindings: registry })
    const result = jsonOf(
      await client!.callTool({
        name: 'open_documents',
        arguments: { action: 'bind', target: 't1' },
      }),
    )
    expect(result.bound).toBe(true)
    expect(isBindingHandle(String(result.id))).toBe(true)
    expect(result.tabId).toBe('t1')
    expect(result.revision).toBe(5)
    expect(result.content).toBe('live text of t1')
    expect(result.selection).toEqual({ from: 1, to: 4, empty: false, text: 'abc' })
  })

  it('bind refuses a document that reports no revision (only Word documents bind here)', async () => {
    const registry = createTargetBindingRegistry()
    await startService(bindingControl(), { connectionId: 'conn-A', bindings: registry })
    const sheets = await client!.callTool({
      name: 'open_documents',
      arguments: { action: 'bind', target: 't2' },
    })
    expect(sheets.isError).toBe(true)
    expect(textOf(sheets.content)).toMatch(/Word document/)
  })

  it('bind refuses a display title — the title is not authority', async () => {
    const registry = createTargetBindingRegistry()
    await startService(bindingControl(), { connectionId: 'conn-A', bindings: registry })
    const result = await client!.callTool({
      name: 'open_documents',
      arguments: { action: 'bind', target: 'Untitled' },
    })
    expect(result.isError).toBe(true)
    expect(textOf(result.content)).toContain('no open document matches')
  })

  it('unbind releases the binding and later use of the handle is refused', async () => {
    const registry = createTargetBindingRegistry()
    await startService(bindingControl(), { connectionId: 'conn-A', bindings: registry })
    const bound = jsonOf(
      await client!.callTool({
        name: 'open_documents',
        arguments: { action: 'bind', target: 't1' },
      }),
    )
    const handle = String(bound.id)
    const unbound = jsonOf(
      await client!.callTool({
        name: 'open_documents',
        arguments: { action: 'unbind', target: handle },
      }),
    )
    expect(unbound.unbound).toBe(true)
    const refused = await client!.callTool({
      name: 'open_documents',
      arguments: { action: 'read', target: handle },
    })
    expect(refused.isError).toBe(true)
    expect(textOf(refused.content)).toMatch(/released/)
  })

  it('closing the document releases its bindings (문서 닫기·교체 시 오래된 대상 거절)', async () => {
    const registry = createTargetBindingRegistry()
    await startService(bindingControl(), { connectionId: 'conn-A', bindings: registry })
    const bound = jsonOf(
      await client!.callTool({
        name: 'open_documents',
        arguments: { action: 'bind', target: 't1' },
      }),
    )
    const handle = String(bound.id)
    const closed = await client!.callTool({
      name: 'open_documents',
      arguments: { action: 'close', target: 't1' },
    })
    expect(closed.isError).toBeFalsy()
    const refused = await client!.callTool({
      name: 'open_documents',
      arguments: { action: 'read', target: handle },
    })
    expect(refused.isError).toBe(true)
    expect(textOf(refused.content)).toMatch(/released/)
  })

  it('a binding of another connection is refused where the caller identity is known', async () => {
    const registry = createTargetBindingRegistry()
    await startService(bindingControl(), { connectionId: 'conn-A', bindings: registry })
    const bound = jsonOf(
      await client!.callTool({
        name: 'open_documents',
        arguments: { action: 'bind', target: 't1' },
      }),
    )
    const handle = String(bound.id)
    // a second, valid connection that knows the handle but holds no binding on it
    await client?.close()
    client = undefined
    await service?.stop()
    service = undefined
    await startService(bindingControl(), { connectionId: 'conn-B', bindings: registry })
    const refused = await client!.callTool({
      name: 'open_documents',
      arguments: { action: 'unbind', target: handle },
    })
    expect(refused.isError).toBe(true)
    expect(textOf(refused.content)).toMatch(/another connection/)
  })

  it('bind and unbind are unavailable where the control does not support binding', async () => {
    // the agent-session surface withholds readState, so binding stays out of it
    await startService(controlOf())
    for (const action of ['bind', 'unbind'] as const) {
      const result = await client!.callTool({
        name: 'open_documents',
        arguments: { action, target: 't1' },
      })
      expect(result.isError).toBe(true)
      expect(textOf(result.content)).toMatch(/not available/)
    }
  })
})

/**
 * U02 read-success wiring: the actual successful read of an open document is
 * relayed to the family bridge WITH the calling session's authoritative
 * connection identity — the exact identity the renderer's dock fact seam
 * attributes the read to. Attribution rides the call context only: it is never
 * client input, and it never changes what the tool authorizes.
 */
describe('open_documents read attribution (U02 read-success wiring)', () => {
  it('a read through a real session hands the authoritative connection id to the control', async () => {
    const control = controlOf()
    await startService(control)
    await client!.callTool({ name: 'open_documents', arguments: { action: 'read', target: 't1' } })
    expect(control.read).toHaveBeenCalledTimes(1)
    const [tab, attribution] = vi.mocked(control.read).mock.calls[0]!
    expect(tab.id).toBe('t1')
    // authoritative = the server-issued per-session identity, never the
    // `anonymous` fallback attribution
    expect(typeof attribution?.connectionId).toBe('string')
    expect(attribution?.connectionId).toMatch(/^conn-/)
    expect(attribution?.connectionId).not.toBe('anonymous')
  })

  it('bind relays the same identity on the read its binding state records', async () => {
    const control = controlOf({
      readState: vi.fn(async () => ({
        text: 'body',
        revision: 3,
        selection: { from: 1, to: 1, empty: true, text: '' },
      })),
    })
    await startService(control)
    await client!.callTool({ name: 'open_documents', arguments: { action: 'bind', target: 't1' } })
    expect(control.readState).toHaveBeenCalledTimes(1)
    const [, attribution] = vi.mocked(control.readState).mock.calls[0]!
    expect(attribution?.connectionId).toMatch(/^conn-/)
  })

  it('without a call context there is NO attribution — identity is never invented', async () => {
    const control = controlOf()
    const tools = createOpenDocumentTools({ defaultSaveDir: () => dir, control })
    await tools[0]!.handler({ action: 'read', target: 't1' })
    const [, attribution] = vi.mocked(control.read).mock.calls[0]!
    expect(attribution).toBeUndefined()
  })
})
