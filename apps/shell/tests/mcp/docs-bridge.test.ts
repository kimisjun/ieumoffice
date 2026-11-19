import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createTargetBindingRegistry } from '../../src/main/mcp/tools/open-documents-tools'

/**
 * Shell-main half of the MCP → docs-editor bridge, focused on C02 target
 * binding: a write dispatched through a binding handle carries the revision it
 * was bound to (`expectedRevision`), and a successful write advances the
 * binding to the revision the renderer reports — so the next write through the
 * same handle verifies against the state its holder has actually seen, while
 * any change from the user or another connection makes it stale.
 */

const mocks = vi.hoisted(() => {
  const ipcHandlers = new Map<string, (event: unknown, payload?: unknown) => void>()
  const sends: Array<{ channel: string; message: Record<string, unknown> }> = []
  const contents = {
    id: 7,
    isDestroyed: () => false,
    send: (channel: string, message: Record<string, unknown>) => {
      sends.push({ channel, message })
    },
    once: () => {},
  }
  return { ipcHandlers, sends, contents }
})

vi.mock('electron', () => ({
  ipcMain: {
    on: (channel: string, handler: (event: unknown, payload?: unknown) => void) => {
      mocks.ipcHandlers.set(channel, handler)
    },
  },
  webContents: { fromId: () => mocks.contents },
}))

// imported after the electron mock is in place
const { createDocsControl, installDocsBridge } = await import('../../src/main/mcp/docs-bridge')

function reply(payload: Record<string, unknown>): void {
  mocks.ipcHandlers.get('docs:mcp-result')?.({ sender: { id: 7 } }, payload)
}

function ready(): void {
  mocks.ipcHandlers.get('docs:mcp-ready')?.({ sender: { id: 7 } })
}

/** dispatch one command; answers whatever the bridge sent with a write result */
function dispatch(
  control: ReturnType<typeof createDocsControl>,
  command: string,
  payload: unknown,
  result: Record<string, unknown> = { summary: 'ok', mutated: true, revision: 4, revisionAfter: 9 },
): Promise<unknown> {
  const promise = control.runCommand(7, command as never, payload)
  // the bridge waits for readiness and then sends; answer whatever it sent
  queueMicrotask(() => {
    const sent = mocks.sends.at(-1)
    if (sent?.channel === 'docs:mcp-command') {
      reply({ requestId: sent.message.requestId, ok: true, result })
    }
  })
  return promise
}

beforeAll(() => {
  installDocsBridge()
  ready()
})

describe('docs bridge target binding (C02 G-A/G-B)', () => {
  it('a write through a binding handle is dispatched with the revision it was bound to', async () => {
    const bindings = createTargetBindingRegistry()
    const binding = bindings.bind({
      connectionId: 'conn-A',
      tabId: 't1',
      format: 'docx',
      revision: 4,
    })
    const control = createDocsControl({
      openBlankTab: () => 7,
      authorizeSave: () => {},
      bindings,
    })
    mocks.sends.length = 0
    await dispatch(control, 'insert_content', {
      html: '<p>x</p>',
      document: binding.id,
    })
    const sent = mocks.sends.at(-1)!
    expect(sent.channel).toBe('docs:mcp-command')
    expect(sent.message.expectedRevision).toBe(4)
  })

  it('the binding advances to the revision the write result reports', async () => {
    const bindings = createTargetBindingRegistry()
    const binding = bindings.bind({
      connectionId: 'conn-A',
      tabId: 't1',
      format: 'docx',
      revision: 4,
    })
    const control = createDocsControl({
      openBlankTab: () => 7,
      authorizeSave: () => {},
      bindings,
    })
    await dispatch(control, 'insert_content', { html: '<p>x</p>', document: binding.id })
    expect(bindings.get(binding.id)?.revision).toBe(9)
    // the holder has seen revision 9 now: the next write binds to it
    mocks.sends.length = 0
    await dispatch(control, 'insert_content', { html: '<p>y</p>', document: binding.id })
    expect(mocks.sends.at(-1)!.message.expectedRevision).toBe(9)
  })

  it('a write through a released binding is refused before anything is sent', async () => {
    const bindings = createTargetBindingRegistry()
    const binding = bindings.bind({
      connectionId: 'conn-A',
      tabId: 't1',
      format: 'docx',
      revision: 4,
    })
    bindings.release(binding.id)
    const control = createDocsControl({
      openBlankTab: () => 7,
      authorizeSave: () => {},
      bindings,
    })
    mocks.sends.length = 0
    await expect(
      dispatch(control, 'insert_content', { html: '<p>x</p>', document: binding.id }),
    ).rejects.toThrow(/released/)
    expect(mocks.sends).toHaveLength(0)
  })

  it('a write through an expired binding is refused before anything is sent', async () => {
    let clock = 1_000
    const bindings = createTargetBindingRegistry({ now: () => clock, ttlMs: 10 })
    const binding = bindings.bind({
      connectionId: 'conn-A',
      tabId: 't1',
      format: 'docx',
      revision: 4,
    })
    clock = 2_000
    const control = createDocsControl({
      openBlankTab: () => 7,
      authorizeSave: () => {},
      bindings,
    })
    mocks.sends.length = 0
    await expect(
      dispatch(control, 'insert_content', { html: '<p>x</p>', document: binding.id }),
    ).rejects.toThrow(/expired/)
    expect(mocks.sends).toHaveLength(0)
  })

  it('a plain target writes without a revision binding (unchanged legacy path)', async () => {
    const bindings = createTargetBindingRegistry()
    const control = createDocsControl({
      openBlankTab: () => 7,
      authorizeSave: () => {},
      bindings,
    })
    mocks.sends.length = 0
    await dispatch(control, 'insert_content', { html: '<p>x</p>', document: 't1' })
    expect(mocks.sends.at(-1)!.message.expectedRevision).toBeUndefined()
  })
})
