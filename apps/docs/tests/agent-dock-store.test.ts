/**
 * The DOCX agent dock fact seam (U02 read-only candidate): every key rule of
 * the wiring is pinned here at the seam the trusted producer calls —
 *  - nothing opens before the first SUCCESSFUL access,
 *  - a denied/failed access, a guessed (blank/`anonymous`) identity, an
 *    unbound access, a stale-epoch fact and an other-document fact can never
 *    trigger the rocket,
 *  - the badge counts only CURRENT connections; a connection end leaves the
 *    history (rocket + tabs) in place and never revives presence on replay,
 *  - reads carry no change card and no input — the projection is state only.
 */
import { describe, expect, it } from 'vitest'
import {
  createAgentDockStore,
  isAuthoritativeConnectionId,
  type ExternalDocumentAccessReport,
} from '../src/renderer/agent-dock/agent-dock-store'

const read = (
  connectionId: string,
  overrides: Partial<ExternalDocumentAccessReport> = {},
): ExternalDocumentAccessReport => ({
  connectionId,
  documentKey: 'gen-1',
  documentEpoch: 'gen-1',
  ok: true,
  access: 'read',
  ...overrides,
})

function storeAt(key = 'gen-1') {
  const store = createAgentDockStore()
  store.setDocumentKey(key)
  return store
}

describe('agent dock fact seam — what opens the dock and what never can', () => {
  it('shows nothing before the first successful access', () => {
    const store = storeAt()
    const p = store.projection()
    expect(p.showRocket).toBe(false)
    expect(p.tabs).toEqual([])
    expect(p.activeAgentCount).toBe(0)
    expect(p.showBadge).toBe(false)
    expect(p.flying).toBe(false)
  })

  it('a successful current-document read opens the rocket with the live count', () => {
    const store = storeAt()
    store.noteAccess(read('conn-A'))
    const p = store.projection()
    expect(p.showRocket).toBe(true)
    expect(p.activeAgentCount).toBe(1)
    expect(p.showBadge).toBe(true)
    expect(p.flying).toBe(true)
    expect(p.tabs).toHaveLength(1)
    expect(p.tabs[0]!.agentId).toBeNull()
    expect(p.tabs[0]!.active).toBe(true)
  })

  it('a denied (failed) access never triggers', () => {
    const store = storeAt()
    store.noteAccess(read('conn-A', { ok: false }))
    expect(store.projection().showRocket).toBe(false)
  })

  it('a guessed identity never triggers: blank or anonymous connection ids are refused', () => {
    const store = storeAt()
    store.noteAccess(read(''))
    store.noteAccess(read('   '))
    store.noteAccess(read('anonymous'))
    expect(store.projection().showRocket).toBe(false)
    expect(isAuthoritativeConnectionId('conn-1')).toBe(true)
    expect(isAuthoritativeConnectionId('anonymous')).toBe(false)
    expect(isAuthoritativeConnectionId(undefined)).toBe(false)
  })

  it('an unbound access never triggers: no instance key or epoch is refused', () => {
    const store = storeAt()
    store.noteAccess(read('conn-A', { documentKey: '', documentEpoch: '' }))
    store.noteAccess(read('conn-A', { documentKey: 'gen-1', documentEpoch: '' }))
    store.noteAccess(read('conn-A', { documentKey: '', documentEpoch: 'gen-1' }))
    expect(store.projection().showRocket).toBe(false)
  })

  it('a stale-epoch fact (a previous instance’s delayed access) never triggers the new one', () => {
    const store = storeAt('gen-1')
    // the document is replaced before the old instance's read reports back
    store.setDocumentKey('gen-2')
    store.noteAccess(read('conn-A', { documentKey: 'gen-1', documentEpoch: 'gen-1' }))
    const p = store.projection()
    expect(p.showRocket).toBe(false)
    expect(p.tabs).toEqual([])
  })

  it('an other-document fact never triggers this document', () => {
    const store = storeAt()
    store.noteAccess(read('conn-A', { documentKey: 'other-doc', documentEpoch: 'gen-1' }))
    expect(store.projection().showRocket).toBe(false)
  })

  it('keeps first-access order and counts only CURRENT connections — history remains', () => {
    const store = storeAt()
    store.noteAccess(read('conn-A'))
    store.noteAccess(read('conn-B'))
    expect(store.projection().activeAgentCount).toBe(2)

    store.noteConnectionEnd({
      connectionId: 'conn-A',
      reason: 'disconnect',
      documentKey: 'gen-1',
      documentEpoch: 'gen-1',
    })
    const p = store.projection()
    // the badge counts who is accessing RIGHT NOW
    expect(p.activeAgentCount).toBe(1)
    expect(p.showBadge).toBe(true)
    expect(p.flying).toBe(true)
    // history remains: the rocket stays, the ended agent keeps its tab (order kept)
    expect(p.showRocket).toBe(true)
    expect(p.tabs.map((t) => t.agentKey)).toEqual(['conn-A', 'conn-B'])
    expect(p.tabs[0]!.active).toBe(false)
    expect(p.tabs[1]!.active).toBe(true)

    store.noteConnectionEnd({
      connectionId: 'conn-B',
      reason: 'disconnect',
      documentKey: 'gen-1',
      documentEpoch: 'gen-1',
    })
    const after = store.projection()
    expect(after.activeAgentCount).toBe(0)
    expect(after.showBadge).toBe(false)
    expect(after.flying).toBe(false)
    // "접근 0명, 기록 있음": the rocket and the history tabs stay
    expect(after.showRocket).toBe(true)
    expect(after.tabs).toHaveLength(2)
  })

  it('a delayed access replay after a connection end never revives presence', () => {
    const store = storeAt()
    store.noteAccess(read('conn-A'))
    store.noteConnectionEnd({
      connectionId: 'conn-A',
      reason: 'disconnect',
      documentKey: 'gen-1',
      documentEpoch: 'gen-1',
    })
    // the same connection's delayed replay arrives after its end
    store.noteAccess(read('conn-A', { sourceSeq: 99 }))
    const p = store.projection()
    expect(p.activeAgentCount).toBe(0)
    expect(p.tabs[0]!.active).toBe(false)
    expect(p.showRocket).toBe(true)
  })

  it('the same access re-delivered is idempotent (no double counting)', () => {
    const store = storeAt()
    const report = read('conn-A', { sourceSeq: 1 })
    store.noteAccess(report)
    store.noteAccess(report)
    const p = store.projection()
    expect(p.tabs).toHaveLength(1)
    expect(p.activeAgentCount).toBe(1)
  })

  it('one agent on two connections is two connections until identity vouching exists', () => {
    // agentId vouching is an unresolved contract (U01 note §4-1): facts fall
    // back to connection identity, so the count is per connection — pinned so
    // the day a vouching contract lands, this changes on purpose
    const store = storeAt()
    store.noteAccess(read('conn-A'))
    store.noteAccess(read('conn-B'))
    expect(store.projection().activeAgentCount).toBe(2)
    expect(store.projection().tabs).toHaveLength(2)
  })

  it('notifies subscribers on state change and keeps the projection instance-stable otherwise', () => {
    const store = storeAt()
    let notified = 0
    const unsubscribe = store.subscribe(() => (notified += 1))
    store.noteAccess(read('conn-A'))
    expect(notified).toBe(1)
    // an unchanged fact (same connection, still live) folds to the same state
    store.noteAccess(read('conn-A'))
    expect(notified).toBe(1)
    unsubscribe()
    store.noteConnectionEnd({
      connectionId: 'conn-A',
      reason: 'disconnect',
      documentKey: 'gen-1',
      documentEpoch: 'gen-1',
    })
    expect(notified).toBe(1)
  })
})

/**
 * U02R — sequence and terminal discipline at the fact seam: ONE consistent
 * monotonic sequence per scope (the store's own numbering continues ABOVE any
 * conveyed sourceSeq, so a mixed producer can never make an end look like a
 * replay), and terminal semantics that hold at the seam — a late access after
 * a connection's terminal never revives its presence.
 */
describe('one monotonic per scope + terminal semantics (U02R)', () => {
  it('the store-assigned numbering continues ABOVE a conveyed sourceSeq — an end is never dropped as repeated', () => {
    const store = storeAt()
    // the producer conveys its own per-connection monotonic for the access…
    store.noteAccess(read('conn-A', { sourceSeq: 10 }))
    // …then stops conveying for the terminal. With a fresh counter the end
    // would carry seq 1, be dropped as a repeated-fact by the feed gate, and
    // the badge would stay lit forever after the connection died.
    store.noteConnectionEnd({
      connectionId: 'conn-A',
      reason: 'disconnect',
      documentKey: 'gen-1',
      documentEpoch: 'gen-1',
    })
    const p = store.projection()
    expect(p.activeAgentCount).toBe(0)
    expect(p.showBadge).toBe(false)
  })

  it('a late access after the connection terminal never revives presence (fail closed)', () => {
    const store = storeAt()
    store.noteAccess(read('conn-A'))
    store.noteConnectionEnd({
      connectionId: 'conn-A',
      reason: 'disconnect',
      documentKey: 'gen-1',
      documentEpoch: 'gen-1',
    })
    // a completion landing after the terminal: dropped as after-terminal —
    // presence stays closed and no new tab appears
    store.noteAccess(read('conn-A'))
    const p = store.projection()
    expect(p.activeAgentCount).toBe(0)
    expect(p.showBadge).toBe(false)
    // the history tab survives (DESIGN §2.1: records remain)
    expect(p.tabs).toHaveLength(1)
    expect(p.tabs[0]!.active).toBe(false)
  })
})
