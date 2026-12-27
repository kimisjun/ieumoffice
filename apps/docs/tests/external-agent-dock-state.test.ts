/**
 * PROVENANCE (U02 lane 2026-11-23): transferred unchanged from the reviewed U01
 * candidate `production-u01/packages/ui/tests/external-agent-dock-state.test.ts` (Lane A). Only the import
 * paths and this header differ from the U01 original. These pin the frozen
 * reducer/feed contracts; app-level wiring has its own tests.
 */
/**
 * Document-scoped external agent dock state (U01) as plain rules: when the
 * rocket entry appears, which agent tabs the collapsed dock shows in which
 * order, how many distinct agents are on the document right now, and what
 * stays after a connection ends. Facts are trusted, normalized input from the
 * runtime binding layer (UI_IMPLEMENTATION_SPEC_U01U02.md §1, §2, §6).
 */
import { describe, expect, it } from 'vitest'
import {
  emptyExternalAgentDockState,
  externalAgentIdentityKey,
  projectExternalAgentDock,
  reduceExternalAgentDock,
  type ExternalAgentDockFact,
  type ExternalAgentDockState,
} from '../src/renderer/agent-dock/external-agent-dock-state'

const read = (
  documentKey: string,
  connectionId: string,
  agentId: string | null,
  extra: Partial<Extract<ExternalAgentDockFact, { kind: 'access' }>> = {},
): ExternalAgentDockFact => ({
  kind: 'access',
  documentKey,
  connectionId,
  agentId,
  access: 'read',
  ok: true,
  ...extra,
})

const work = (
  documentKey: string,
  connectionId: string,
  agentId: string | null,
  extra: Partial<Extract<ExternalAgentDockFact, { kind: 'access' }>> = {},
): ExternalAgentDockFact => ({
  kind: 'access',
  documentKey,
  connectionId,
  agentId,
  access: 'work',
  ok: true,
  ...extra,
})

const end = (
  documentKey: string,
  connectionId: string,
  reason: 'disconnect' | 'expiry' = 'disconnect',
): ExternalAgentDockFact => ({ kind: 'connection-end', documentKey, connectionId, reason })

function fold(...facts: ExternalAgentDockFact[]): ExternalAgentDockState {
  return facts.reduce(reduceExternalAgentDock, emptyExternalAgentDockState())
}

describe('before the first access', () => {
  it('shows no rocket, no tabs, and no badge on a document nobody touched', () => {
    const view = projectExternalAgentDock(emptyExternalAgentDockState(), 'doc-1')
    expect(view).toEqual({
      documentKey: 'doc-1',
      showRocket: false,
      activeAgentCount: 0,
      showBadge: false,
      flying: false,
      tabs: [],
    })
  })
})

describe('the first successful access counts (reads included)', () => {
  it('a successful read opens the dock: rocket, one tab, live presence', () => {
    const view = projectExternalAgentDock(fold(read('doc-1', 'conn-a', 'agent-a')), 'doc-1')
    expect(view.showRocket).toBe(true)
    expect(view.tabs).toEqual([
      { agentKey: 'agent-a', agentId: 'agent-a', name: null, active: true },
    ])
    expect(view.activeAgentCount).toBe(1)
    expect(view.showBadge).toBe(true)
    expect(view.flying).toBe(true)
  })

  it('a failed read alone opens nothing', () => {
    const view = projectExternalAgentDock(fold(read('doc-1', 'conn-a', 'agent-a', { ok: false })), 'doc-1')
    expect(view.showRocket).toBe(false)
    expect(view.tabs).toEqual([])
    expect(view.activeAgentCount).toBe(0)
    expect(view.flying).toBe(false)
  })

  it('a successful work access opens the dock without a read before it', () => {
    const view = projectExternalAgentDock(fold(work('doc-1', 'conn-a', 'agent-a')), 'doc-1')
    expect(view.showRocket).toBe(true)
    expect(view.tabs.map((tab) => tab.agentKey)).toEqual(['agent-a'])
    expect(view.flying).toBe(true)
  })

  it('a failed access after a successful one changes nothing', () => {
    const view = projectExternalAgentDock(
      fold(read('doc-1', 'conn-a', 'agent-a'), read('doc-1', 'conn-a', 'agent-a', { ok: false })),
      'doc-1',
    )
    expect(view.tabs).toEqual([
      { agentKey: 'agent-a', agentId: 'agent-a', name: null, active: true },
    ])
    expect(view.activeAgentCount).toBe(1)
  })
})

describe('current access count by stable agent id', () => {
  it('counts one agent once across its two live connections', () => {
    const view = projectExternalAgentDock(
      fold(read('doc-1', 'conn-1', 'agent-a'), work('doc-1', 'conn-2', 'agent-a')),
      'doc-1',
    )
    expect(view.activeAgentCount).toBe(1)
    expect(view.tabs).toEqual([
      { agentKey: 'agent-a', agentId: 'agent-a', name: null, active: true },
    ])
  })

  it('falls back to the connection identity when no stable id is trustworthy', () => {
    const view = projectExternalAgentDock(
      fold(read('doc-1', 'conn-1', null), read('doc-1', 'conn-2', null)),
      'doc-1',
    )
    expect(view.activeAgentCount).toBe(2)
    expect(view.tabs.map((tab) => tab.agentKey)).toEqual(['conn-1', 'conn-2'])
  })

  it('counts a trustworthy id and an untrustworthy connection separately', () => {
    const view = projectExternalAgentDock(
      fold(read('doc-1', 'conn-1', 'agent-a'), read('doc-1', 'conn-2', null)),
      'doc-1',
    )
    expect(view.activeAgentCount).toBe(2)
    expect(view.tabs.map((tab) => tab.agentKey)).toEqual(['agent-a', 'conn-2'])
  })
})

describe('stable first-access order', () => {
  it('keeps tabs in first-access order no matter the later activity', () => {
    const view = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-b', 'agent-b'),
        read('doc-1', 'conn-a', 'agent-a'),
        work('doc-1', 'conn-b2', 'agent-b'),
        read('doc-1', 'conn-c', 'agent-c'),
      ),
      'doc-1',
    )
    expect(view.tabs.map((tab) => tab.agentKey)).toEqual(['agent-b', 'agent-a', 'agent-c'])
  })

  it('keeps the original slot when the agent returns on a new connection', () => {
    const view = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-b', 'agent-b'),
        read('doc-1', 'conn-a', 'agent-a'),
        end('doc-1', 'conn-b'),
        read('doc-1', 'conn-b2', 'agent-b'),
      ),
      'doc-1',
    )
    expect(view.tabs.map((tab) => tab.agentKey)).toEqual(['agent-b', 'agent-a'])
    expect(view.activeAgentCount).toBe(2)
  })

  it('names the tab from the first successful access and keeps that name', () => {
    const view = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-1', 'agent-a', { agentName: 'Hermes' }),
        read('doc-1', 'conn-2', 'agent-a', { agentName: 'renamed' }),
      ),
      'doc-1',
    )
    expect(view.tabs).toEqual([
      { agentKey: 'agent-a', agentId: 'agent-a', name: 'Hermes', active: true },
    ])
  })
})

describe('disconnect and expiry end live presence only', () => {
  it('drops the live connection but keeps the history and the tab', () => {
    const view = projectExternalAgentDock(
      fold(read('doc-1', 'conn-1', 'agent-a'), end('doc-1', 'conn-1')),
      'doc-1',
    )
    expect(view.showRocket).toBe(true)
    expect(view.tabs).toEqual([
      { agentKey: 'agent-a', agentId: 'agent-a', name: null, active: false },
    ])
    expect(view.activeAgentCount).toBe(0)
    expect(view.showBadge).toBe(false)
    expect(view.flying).toBe(false)
  })

  it('an expiry ends live presence exactly like a disconnect', () => {
    const view = projectExternalAgentDock(
      fold(read('doc-1', 'conn-1', 'agent-a'), end('doc-1', 'conn-1', 'expiry')),
      'doc-1',
    )
    expect(view.showRocket).toBe(true)
    expect(view.tabs.map((tab) => tab.active)).toEqual([false])
    expect(view.activeAgentCount).toBe(0)
  })

  it('keeps the agent active while one of its connections is still live', () => {
    const view = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-1', 'agent-a'),
        read('doc-1', 'conn-2', 'agent-a'),
        end('doc-1', 'conn-1'),
      ),
      'doc-1',
    )
    expect(view.activeAgentCount).toBe(1)
    expect(view.flying).toBe(true)
  })
})

describe('document scoping', () => {
  it('keeps two documents independent — nothing carries over', () => {
    const state = fold(
      read('doc-1', 'conn-1', 'agent-a'),
      read('doc-2', 'conn-2', 'agent-a'),
      read('doc-2', 'conn-3', 'agent-b'),
      end('doc-1', 'conn-1'),
    )
    const doc1 = projectExternalAgentDock(state, 'doc-1')
    const doc2 = projectExternalAgentDock(state, 'doc-2')
    expect(doc1.tabs.map((tab) => tab.agentKey)).toEqual(['agent-a'])
    expect(doc1.activeAgentCount).toBe(0)
    expect(doc2.tabs.map((tab) => tab.agentKey)).toEqual(['agent-a', 'agent-b'])
    expect(doc2.activeAgentCount).toBe(2)
  })
})

describe('deterministic folding', () => {
  it('a repeated connection end and an unknown connection end change nothing', () => {
    const state = fold(read('doc-1', 'conn-1', 'agent-a'), end('doc-1', 'conn-1'))
    expect(reduceExternalAgentDock(state, end('doc-1', 'conn-1'))).toBe(state)
    expect(reduceExternalAgentDock(state, end('doc-1', 'conn-never'))).toBe(state)
    expect(reduceExternalAgentDock(emptyExternalAgentDockState(), end('doc-1', 'conn-1'))).toEqual(
      emptyExternalAgentDockState(),
    )
  })

  it('never mutates the state it was given', () => {
    const before = fold(read('doc-1', 'conn-1', 'agent-a'))
    const snapshot = JSON.stringify(before)
    reduceExternalAgentDock(before, work('doc-1', 'conn-2', 'agent-a'))
    reduceExternalAgentDock(before, end('doc-1', 'conn-1'))
    reduceExternalAgentDock(before, read('doc-1', 'conn-x', 'agent-x'))
    expect(JSON.stringify(before)).toBe(snapshot)
  })

  it('walks the acceptance flow: hidden → flying with badge → history only', () => {
    const opened = fold(read('doc-1', 'conn-1', 'agent-a'))
    expect(projectExternalAgentDock(opened, 'doc-1').showRocket).toBe(true)
    expect(projectExternalAgentDock(opened, 'doc-1').flying).toBe(true)

    const twoAgents = fold(
      read('doc-1', 'conn-1', 'agent-a'),
      read('doc-1', 'conn-2', 'agent-b'),
    )
    expect(projectExternalAgentDock(twoAgents, 'doc-1').activeAgentCount).toBe(2)

    const left = fold(
      read('doc-1', 'conn-1', 'agent-a'),
      read('doc-1', 'conn-2', 'agent-b'),
      end('doc-1', 'conn-1'),
      end('doc-1', 'conn-2'),
    )
    const view = projectExternalAgentDock(left, 'doc-1')
    expect(view).toEqual({
      documentKey: 'doc-1',
      showRocket: true,
      activeAgentCount: 0,
      showBadge: false,
      flying: false,
      tabs: [
        { agentKey: 'agent-a', agentId: 'agent-a', name: null, active: false },
        { agentKey: 'agent-b', agentId: 'agent-b', name: null, active: false },
      ],
    })
  })
})

describe('trustworthy identity promotion', () => {
  it('a connection that starts untrusted and is later identified never duplicates its tab', () => {
    const view = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-1', null),
        read('doc-1', 'conn-1', 'agent-a'),
        work('doc-1', 'conn-2', 'agent-a'),
      ),
      'doc-1',
    )
    expect(view.tabs).toEqual([{ agentKey: 'agent-a', agentId: 'agent-a', name: null, active: true }])
    expect(view.activeAgentCount).toBe(1)
    expect(view.showBadge).toBe(true)
    expect(view.flying).toBe(true)
  })

  it('the promoted tab keeps its first access slot and absorbs the later stable-id tab', () => {
    const view = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-1', null),
        read('doc-1', 'conn-9', 'agent-z'),
        read('doc-1', 'conn-2', 'agent-a'),
        read('doc-1', 'conn-1', 'agent-a'),
      ),
      'doc-1',
    )
    expect(view.tabs.map((tab) => tab.agentKey)).toEqual(['agent-a', 'agent-z'])
    expect(view.activeAgentCount).toBe(2)
  })

  it('the merge keeps live links, history and the first trustworthy non-empty name', () => {
    const state = fold(
      read('doc-1', 'conn-1', null, { agentName: 'Hermes' }),
      read('doc-1', 'conn-2', 'agent-a', { agentName: 'renamed' }),
      end('doc-1', 'conn-2'),
      read('doc-1', 'conn-1', 'agent-a'),
    )
    const view = projectExternalAgentDock(state, 'doc-1')
    expect(view.showRocket).toBe(true)
    expect(view.tabs).toEqual([
      { agentKey: 'agent-a', agentId: 'agent-a', name: 'Hermes', active: true },
    ])
    expect(view.activeAgentCount).toBe(1)
    // conn-1 is now the merged tab's live link: its end parks that tab only
    const parked = projectExternalAgentDock(
      reduceExternalAgentDock(state, end('doc-1', 'conn-1')),
      'doc-1',
    )
    expect(parked.tabs).toEqual([
      { agentKey: 'agent-a', agentId: 'agent-a', name: 'Hermes', active: false },
    ])
    expect(parked.activeAgentCount).toBe(0)
    expect(parked.showRocket).toBe(true)
  })

  it('two untrusted connections that later share one stable id merge into one tab', () => {
    const view = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-1', null),
        read('doc-1', 'conn-2', null),
        read('doc-1', 'conn-1', 'agent-a'),
        read('doc-1', 'conn-2', 'agent-a'),
      ),
      'doc-1',
    )
    expect(view.tabs).toEqual([{ agentKey: 'agent-a', agentId: 'agent-a', name: null, active: true }])
    expect(view.activeAgentCount).toBe(1)
  })

  it('a promotion fact may be the one that names the tab', () => {
    const view = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-1', null),
        read('doc-1', 'conn-1', 'agent-a', { agentName: 'Hermes' }),
      ),
      'doc-1',
    )
    expect(view.tabs).toEqual([{ agentKey: 'agent-a', agentId: 'agent-a', name: 'Hermes', active: true }])
  })

  it('the merged tab survives as history after every connection ends', () => {
    const view = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-1', null),
        read('doc-1', 'conn-2', 'agent-a'),
        read('doc-1', 'conn-1', 'agent-a'),
        end('doc-1', 'conn-1'),
        end('doc-1', 'conn-2'),
      ),
      'doc-1',
    )
    expect(view.showRocket).toBe(true)
    expect(view.tabs).toEqual([
      { agentKey: 'agent-a', agentId: 'agent-a', name: null, active: false },
    ])
    expect(view.activeAgentCount).toBe(0)
    expect(view.showBadge).toBe(false)
  })
})

describe('raw strings never merge across identity kinds', () => {
  it('a fallback connection named like a stable agent stays its own tab', () => {
    const view = projectExternalAgentDock(
      fold(read('doc-1', 'conn-1', 'agent-a'), read('doc-1', 'agent-a', null)),
      'doc-1',
    )
    expect(view.activeAgentCount).toBe(2)
    expect(view.tabs).toEqual([
      { agentKey: 'agent-a', agentId: 'agent-a', name: null, active: true },
      { agentKey: 'agent-a', agentId: null, name: null, active: true },
    ])
  })

  it('the same overlap in the other order is just as separate', () => {
    const view = projectExternalAgentDock(
      fold(read('doc-1', 'agent-a', null), read('doc-1', 'conn-1', 'agent-a')),
      'doc-1',
    )
    expect(view.activeAgentCount).toBe(2)
    expect(view.tabs.map((tab) => tab.agentId)).toEqual([null, 'agent-a'])
  })

  it('internally the two identities are namespaced and never collide', () => {
    const state = fold(read('doc-1', 'conn-1', 'agent-a'), read('doc-1', 'agent-a', null))
    expect(
      state.documents['doc-1'].agents.map((agent) => externalAgentIdentityKey(agent.identity)),
    ).toEqual(['agent:agent-a', 'conn:agent-a'])
  })

  it('a promoted fallback merges only when the typed identity truly matches', () => {
    // connection 'conn-1' is its own fallback tab; a stable agent whose id is
    // the raw string 'conn-1' is a different identity and stays separate ...
    const separate = projectExternalAgentDock(
      fold(read('doc-1', 'conn-1', null), read('doc-1', 'conn-2', 'conn-1')),
      'doc-1',
    )
    expect(separate.activeAgentCount).toBe(2)
    expect(separate.tabs.map((tab) => tab.agentId)).toEqual([null, 'conn-1'])
    // ... but when conn-1 itself is later identified as that agent, they merge
    const merged = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-1', null),
        read('doc-1', 'conn-2', 'conn-1'),
        read('doc-1', 'conn-1', 'conn-1'),
      ),
      'doc-1',
    )
    expect(merged.tabs).toEqual([{ agentKey: 'conn-1', agentId: 'conn-1', name: null, active: true }])
    expect(merged.activeAgentCount).toBe(1)
  })
})

describe('the first trustworthy non-empty name names the tab', () => {
  it('an unknown name that later becomes known fills in', () => {
    const view = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-1', 'agent-a'),
        read('doc-1', 'conn-2', 'agent-a', { agentName: 'Hermes' }),
      ),
      'doc-1',
    )
    expect(view.tabs).toEqual([
      { agentKey: 'agent-a', agentId: 'agent-a', name: 'Hermes', active: true },
    ])
  })

  it('empty and whitespace-only names count as unknown, names arrive trimmed', () => {
    const view = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-1', 'agent-a', { agentName: '   ' }),
        read('doc-1', 'conn-1', 'agent-a', { agentName: '' }),
        read('doc-1', 'conn-2', 'agent-a', { agentName: ' Hermes ' }),
      ),
      'doc-1',
    )
    expect(view.tabs).toEqual([
      { agentKey: 'agent-a', agentId: 'agent-a', name: 'Hermes', active: true },
    ])
  })

  it('a merge keeps the name captured first, not the earliest slot or the latest word', () => {
    const view = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-1', null),
        read('doc-1', 'conn-2', 'agent-a', { agentName: 'Bob' }),
        read('doc-1', 'conn-1', null, { agentName: 'Alice' }),
        read('doc-1', 'conn-1', 'agent-a', { agentName: 'renamed' }),
      ),
      'doc-1',
    )
    expect(view.tabs).toEqual([
      { agentKey: 'agent-a', agentId: 'agent-a', name: 'Bob', active: true },
    ])
  })

  it('a blank stable id is untrusted — the connection identity is the fallback', () => {
    const view = projectExternalAgentDock(fold(read('doc-1', 'conn-1', '   ')), 'doc-1')
    expect(view.tabs).toEqual([{ agentKey: 'conn-1', agentId: null, name: null, active: true }])
  })
})

describe('contradictory stable evidence never guesses', () => {
  it('a connection keeps its first trustworthy identity when it later claims another', () => {
    const state = fold(
      read('doc-1', 'conn-1', 'agent-a'),
      read('doc-1', 'conn-2', 'agent-b'),
      read('doc-1', 'conn-1', 'agent-b', { agentName: 'Impostor' }),
    )
    const view = projectExternalAgentDock(state, 'doc-1')
    expect(view.tabs).toEqual([
      { agentKey: 'agent-a', agentId: 'agent-a', name: null, active: true },
      { agentKey: 'agent-b', agentId: 'agent-b', name: null, active: true },
    ])
    expect(view.activeAgentCount).toBe(2)
    // conn-1 is still agent-a's live link: ending conn-2 parks only agent-b
    const later = projectExternalAgentDock(
      reduceExternalAgentDock(state, end('doc-1', 'conn-2')),
      'doc-1',
    )
    expect(later.tabs.map((tab) => tab.active)).toEqual([true, false])
    expect(later.activeAgentCount).toBe(1)
  })

  it('a promoted connection that later claims another stable id does not move', () => {
    const view = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-1', null),
        read('doc-1', 'conn-1', 'agent-a'),
        read('doc-1', 'conn-1', 'agent-b'),
      ),
      'doc-1',
    )
    expect(view.tabs).toEqual([{ agentKey: 'agent-a', agentId: 'agent-a', name: null, active: true }])
    expect(view.activeAgentCount).toBe(1)
  })

  it('an untrusted claim after a trusted id is no contradiction — identity and name stick', () => {
    const view = projectExternalAgentDock(
      fold(
        read('doc-1', 'conn-1', 'agent-a'),
        read('doc-1', 'conn-1', null, { agentName: 'Hermes' }),
      ),
      'doc-1',
    )
    expect(view.tabs).toEqual([
      { agentKey: 'agent-a', agentId: 'agent-a', name: 'Hermes', active: true },
    ])
    expect(view.activeAgentCount).toBe(1)
  })
})

describe('truly unchanged input leaves the state identical', () => {
  it('an identical repeated access returns the very same state object', () => {
    const fact = read('doc-1', 'conn-1', 'agent-a', { agentName: 'Hermes' })
    const state = fold(fact)
    expect(reduceExternalAgentDock(state, fact)).toBe(state)
    expect(
      reduceExternalAgentDock(state, read('doc-1', 'conn-1', 'agent-a', { agentName: 'renamed' })),
    ).toBe(state)
    expect(reduceExternalAgentDock(state, read('doc-1', 'conn-1', 'agent-a'))).toBe(state)
    expect(
      reduceExternalAgentDock(state, read('doc-1', 'conn-1', 'agent-a', { ok: false })),
    ).toBe(state)
  })

  it('an identical repeated fallback access returns the very same state object', () => {
    const fact = read('doc-1', 'conn-1', null)
    const state = fold(fact)
    expect(reduceExternalAgentDock(state, fact)).toBe(state)
    expect(
      reduceExternalAgentDock(state, read('doc-1', 'conn-1', null, { agentName: '' })),
    ).toBe(state)
  })

  it('but a promotion, a new name and a new link each change the state', () => {
    const unnamed = fold(read('doc-1', 'conn-1', null))
    expect(reduceExternalAgentDock(unnamed, read('doc-1', 'conn-1', 'agent-a'))).not.toBe(unnamed)
    const unnamedStable = fold(read('doc-1', 'conn-1', 'agent-a'))
    expect(
      reduceExternalAgentDock(
        unnamedStable,
        read('doc-1', 'conn-1', 'agent-a', { agentName: 'Hermes' }),
      ),
    ).not.toBe(unnamedStable)
    const oneLink = fold(read('doc-1', 'conn-1', 'agent-a'))
    expect(reduceExternalAgentDock(oneLink, work('doc-1', 'conn-2', 'agent-a'))).not.toBe(oneLink)
  })
})
