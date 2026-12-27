/**
 * PROVENANCE (U02 lane 2026-11-23): transferred unchanged from the reviewed U01
 * candidate `production-u01/packages/ui/tests/external-agent-dock-feed.test.ts` (Lane A). Only the import
 * paths and this header differ from the U01 original. These pin the frozen
 * reducer/feed contracts; app-level wiring has its own tests.
 */
/**
 * U01 event feed gate in front of the reviewed dock reducer: a bounded, pure
 * admission filter that rejects late replay and repetition before the reducer
 * ever sees a fact. Contract under test (design note §3, corrected):
 * - (E1) an envelope from a previous document epoch — or addressed to another
 *   document — is dropped; the feed claims no ordering between epoch strings,
 *   it only checks equality with the instance it is bound to.
 * - (D1/O1, corrected scoping) `sourceSeq` is only meaningful inside one
 *   (source, connectionId) scope, so admission requires it to be strictly
 *   greater than the highest already admitted in that scope. A repeat or a
 *   stale replay is dropped; two sources (or two connections) may freely
 *   reuse the same number — source-local counters never collide.
 * - (S0) `sourceSeq` must be a non-negative integer; NaN, fractions, negatives
 *   and runtime non-numbers are dropped as `invalid-sequence` before any
 *   comparison, with the state untouched. Drop precedence:
 *   stale-epoch → foreign-document → invalid-sequence → repeated-fact →
 *   after-terminal.
 * - (E2) after a connection end is admitted for a connection, every later fact
 *   for that same connection is dropped; other connection ids are unaffected.
 * - (O2) every admitted fact gets a distinct, strictly increasing
 *   `admissionOrdinal` for the document instance (first: 1) — not the
 *   reducer's change `seq`; rejections never consume one, and a replaced
 *   instance starts a fresh ordinal space with no carried-over state.
 * - Keys are opaque: connection ids, sources and document keys are Maps-based
 *   data — `__proto__` and other `Object.prototype` names behave like any
 *   other string.
 * - Purity: a rejection returns the very same state object; an admission
 *   returns a new state and never mutates its input. The admitted fact is the
 *   identical object from the envelope — the gate never rewrites identity,
 *   names, or ordering.
 */
import { describe, expect, it } from 'vitest'
import {
  admitExternalAgentDockEnvelope,
  createExternalAgentDockFeedState,
  replaceExternalAgentDockFeedState,
  type ExternalAgentDockFeedEnvelope,
  type ExternalAgentDockFeedState,
} from '../src/renderer/agent-dock/external-agent-dock-feed'
import {
  emptyExternalAgentDockState,
  projectExternalAgentDock,
  reduceExternalAgentDock,
  type ExternalAgentDockFact,
  type ExternalAgentDockState,
} from '../src/renderer/agent-dock/external-agent-dock-state'

const DOC = 'doc-1#gen-2'
const EPOCH = 'gen-2'

const readFact = (
  documentKey: string,
  connectionId: string,
  extra: Partial<Extract<ExternalAgentDockFact, { kind: 'access' }>> = {},
): ExternalAgentDockFact => ({
  kind: 'access',
  documentKey,
  connectionId,
  agentId: null,
  access: 'read',
  ok: true,
  ...extra,
})

const endFact = (
  documentKey: string,
  connectionId: string,
  reason: 'disconnect' | 'expiry' = 'disconnect',
): ExternalAgentDockFact => ({ kind: 'connection-end', documentKey, connectionId, reason })

const envelope = (
  fact: ExternalAgentDockFact,
  opts: { epoch?: string; source?: ExternalAgentDockFeedEnvelope['source']; seq?: number } = {},
): ExternalAgentDockFeedEnvelope => ({
  fact,
  documentEpoch: opts.epoch ?? EPOCH,
  source: opts.source ?? 'mcp-session',
  sourceSeq: opts.seq ?? 1,
})

function foldThrough(
  feed: ExternalAgentDockFeedState,
  envelopes: readonly ExternalAgentDockFeedEnvelope[],
): { feed: ExternalAgentDockFeedState; state: ExternalAgentDockState; drops: (string | null)[] } {
  let feedState = feed
  let state = emptyExternalAgentDockState()
  const drops: (string | null)[] = []
  for (const env of envelopes) {
    const admission = admitExternalAgentDockEnvelope(feedState, env)
    feedState = admission.state
    drops.push(admission.drop)
    if (admission.fact !== null) state = reduceExternalAgentDock(state, admission.fact)
  }
  return { feed: feedState, state, drops }
}

describe('document instance guard (E1)', () => {
  it('drops an envelope from the previous document epoch, untouched', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const admission = admitExternalAgentDockEnvelope(feed, envelope(readFact(DOC, 'conn-1'), { epoch: 'gen-1', seq: 4 }))
    expect(admission.drop).toBe('stale-epoch')
    expect(admission.fact).toBeNull()
    expect(admission.state).toBe(feed)
  })

  it('a delayed read from the old epoch never opens the new instance dock', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const { state, drops } = foldThrough(feed, [
      envelope(readFact(DOC, 'conn-1'), { epoch: 'gen-1', seq: 9 }),
    ])
    expect(drops).toEqual(['stale-epoch'])
    expect(projectExternalAgentDock(state, DOC).showRocket).toBe(false)
  })

  it('drops an envelope addressed to another document even on the current epoch', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const admission = admitExternalAgentDockEnvelope(feed, envelope(readFact('doc-2#gen-2', 'conn-1'), { seq: 1 }))
    expect(admission.drop).toBe('foreign-document')
    expect(admission.fact).toBeNull()
    expect(admission.state).toBe(feed)
  })
})

describe('repeated and stale facts per (source, connection) scope (D1/O1)', () => {
  it('drops an exact repeat of an already admitted fact', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const first = admitExternalAgentDockEnvelope(feed, envelope(readFact(DOC, 'conn-1'), { seq: 3 }))
    expect(first.drop).toBeNull()
    const repeat = admitExternalAgentDockEnvelope(first.state, envelope(readFact(DOC, 'conn-1'), { seq: 3 }))
    expect(repeat.drop).toBe('repeated-fact')
    expect(repeat.fact).toBeNull()
    expect(repeat.state).toBe(first.state)
  })

  it('drops a stale replay with a lower sourceSeq instead of reordering', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const head = admitExternalAgentDockEnvelope(feed, envelope(readFact(DOC, 'conn-1'), { seq: 5 }))
    const stale = admitExternalAgentDockEnvelope(head.state, envelope(readFact(DOC, 'conn-1'), { seq: 4 }))
    expect(stale.drop).toBe('repeated-fact')
    expect(stale.state).toBe(head.state)
  })

  it('admits the same sourceSeq from another source — source-local counters never collide', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const one = admitExternalAgentDockEnvelope(feed, envelope(readFact(DOC, 'conn-1'), { source: 'mcp-session', seq: 3 }))
    expect(one.drop).toBeNull()
    const other = admitExternalAgentDockEnvelope(one.state, envelope(readFact(DOC, 'conn-1'), { source: 'bindings', seq: 3 }))
    expect(other.drop).toBeNull()
    expect(other.fact).not.toBeNull()
    // ...while the first scope still rejects its own repeat
    const repeat = admitExternalAgentDockEnvelope(other.state, envelope(readFact(DOC, 'conn-1'), { source: 'mcp-session', seq: 3 }))
    expect(repeat.drop).toBe('repeated-fact')
  })

  it('admits the same sourceSeq on another connection id', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const one = admitExternalAgentDockEnvelope(feed, envelope(readFact(DOC, 'conn-a'), { seq: 2 }))
    const other = admitExternalAgentDockEnvelope(one.state, envelope(readFact(DOC, 'conn-b'), { seq: 2 }))
    expect(other.drop).toBeNull()
    expect(other.fact).not.toBeNull()
  })
})

describe('access after a terminal connection end (E2)', () => {
  it('drops a later access for the ended connection and keeps presence off', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const { feed: feedAfter, state, drops } = foldThrough(feed, [
      envelope(readFact(DOC, 'conn-1'), { seq: 1 }),
      envelope(endFact(DOC, 'conn-1'), { seq: 2 }),
      envelope(readFact(DOC, 'conn-1'), { seq: 3 }),
    ])
    expect(drops).toEqual([null, null, 'after-terminal'])
    expect(projectExternalAgentDock(state, DOC).tabs).toEqual([
      { agentKey: 'conn-1', agentId: null, name: null, active: false },
    ])
    // the blocked fact also left no trace in the feed state's terminal gate
    expect(admitExternalAgentDockEnvelope(feedAfter, envelope(readFact(DOC, 'conn-1'), { seq: 4 })).drop).toBe('after-terminal')
  })

  it('drops a repeated end as a repeat and a fresh end as after-terminal', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const ended = admitExternalAgentDockEnvelope(feed, envelope(endFact(DOC, 'conn-1'), { seq: 2 }))
    expect(ended.drop).toBeNull()
    const repeat = admitExternalAgentDockEnvelope(ended.state, envelope(endFact(DOC, 'conn-1'), { seq: 2 }))
    expect(repeat.drop).toBe('repeated-fact')
    const fresh = admitExternalAgentDockEnvelope(ended.state, envelope(endFact(DOC, 'conn-1'), { seq: 3 }))
    expect(fresh.drop).toBe('after-terminal')
    expect(fresh.state).toBe(ended.state)
  })

  it('an end for a never-seen connection is admitted and blocks its later access', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const ended = admitExternalAgentDockEnvelope(feed, envelope(endFact(DOC, 'conn-x'), { seq: 1 }))
    expect(ended.drop).toBeNull()
    const later = admitExternalAgentDockEnvelope(ended.state, envelope(readFact(DOC, 'conn-x'), { seq: 2 }))
    expect(later.drop).toBe('after-terminal')
  })

  it('the block spans sources: an end from the doc bridge stops mcp-session access', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const ended = admitExternalAgentDockEnvelope(feed, envelope(endFact(DOC, 'conn-1'), { source: 'doc-bridge', seq: 1 }))
    const later = admitExternalAgentDockEnvelope(ended.state, envelope(readFact(DOC, 'conn-1'), { source: 'mcp-session', seq: 7 }))
    expect(later.drop).toBe('after-terminal')
  })

  it('independent connection ids keep flowing after another connection ends', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const ended = admitExternalAgentDockEnvelope(feed, envelope(endFact(DOC, 'conn-a'), { seq: 1 }))
    const other = admitExternalAgentDockEnvelope(ended.state, envelope(readFact(DOC, 'conn-b'), { seq: 2 }))
    expect(other.drop).toBeNull()
    expect(other.fact).not.toBeNull()
  })
})

describe('purity and pass-through', () => {
  it('every rejection returns the identical state object', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const accepted = admitExternalAgentDockEnvelope(feed, envelope(readFact(DOC, 'conn-1'), { seq: 5 }))
    for (const env of [
      envelope(readFact(DOC, 'conn-1'), { epoch: 'gen-1', seq: 1 }),
      envelope(readFact('doc-2#gen-2', 'conn-1'), { seq: 1 }),
      envelope(readFact(DOC, 'conn-1'), { seq: 5 }),
      envelope(readFact(DOC, 'conn-1'), { seq: 4 }),
    ]) {
      const admission = admitExternalAgentDockEnvelope(accepted.state, env)
      expect(admission.fact).toBeNull()
      expect(admission.state).toBe(accepted.state)
    }
  })

  it('an admission returns a new state and leaves its input untouched', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const before = structuredClone(feed)
    const admission = admitExternalAgentDockEnvelope(feed, envelope(readFact(DOC, 'conn-1'), { seq: 1 }))
    expect(admission.drop).toBeNull()
    expect(admission.state).not.toBe(feed)
    expect(feed).toEqual(before)
  })

  it('the admitted fact is the identical envelope object — no rewriting at all', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const fact = readFact(DOC, 'conn-1', { agentId: 'agent-a', agentName: 'Hermes' })
    const env = envelope(fact, { seq: 1 })
    const admission = admitExternalAgentDockEnvelope(feed, env)
    expect(admission.fact).toBe(fact)
    expect(admission.fact).toBe(env.fact)
  })

  it('is deterministic: two fresh feeds fold the same envelopes to equal states', () => {
    const envelopes = [
      envelope(readFact(DOC, 'conn-1'), { seq: 1 }),
      envelope(readFact(DOC, 'conn-2'), { source: 'bindings', seq: 3 }),
      envelope(endFact(DOC, 'conn-1'), { seq: 2 }),
      envelope(readFact(DOC, 'conn-1'), { seq: 3 }),
      envelope(readFact(DOC, 'conn-2'), { source: 'bindings', seq: 3 }),
    ]
    const a = foldThrough(createExternalAgentDockFeedState(DOC, EPOCH), envelopes)
    const b = foldThrough(createExternalAgentDockFeedState(DOC, EPOCH), envelopes)
    expect(a.feed).toEqual(b.feed)
    expect(a.drops).toEqual(b.drops)
    expect(a.state).toEqual(b.state)
  })
})

describe('arbitrary string keys are opaque data (P1: prototype-safe keys)', () => {
  it('admits and sequences facts for a connection id that shadows an Object prototype name', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const first = admitExternalAgentDockEnvelope(feed, envelope(readFact(DOC, '__proto__'), { seq: 1 }))
    expect(first.drop).toBeNull()
    const second = admitExternalAgentDockEnvelope(first.state, envelope(readFact(DOC, '__proto__'), { seq: 2 }))
    expect(second.drop).toBeNull()
    const repeat = admitExternalAgentDockEnvelope(second.state, envelope(readFact(DOC, '__proto__'), { seq: 2 }))
    expect(repeat.drop).toBe('repeated-fact')
  })

  it('a terminal end under a prototype-named connection id blocks only that id', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const ended = admitExternalAgentDockEnvelope(feed, envelope(endFact(DOC, 'constructor'), { seq: 1 }))
    expect(ended.drop).toBeNull()
    const same = admitExternalAgentDockEnvelope(ended.state, envelope(readFact(DOC, 'constructor'), { seq: 2 }))
    expect(same.drop).toBe('after-terminal')
    const other = admitExternalAgentDockEnvelope(ended.state, envelope(readFact(DOC, 'conn-1'), { seq: 1 }))
    expect(other.drop).toBeNull()
  })

  it('a source string that shadows an Object prototype name is an opaque counter key', () => {
    const bogus = '__proto__' as ExternalAgentDockFeedEnvelope['source']
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const one = admitExternalAgentDockEnvelope(feed, envelope(readFact(DOC, 'conn-1'), { source: bogus, seq: 1 }))
    expect(one.drop).toBeNull()
    const two = admitExternalAgentDockEnvelope(one.state, envelope(readFact(DOC, 'conn-1'), { source: bogus, seq: 2 }))
    expect(two.drop).toBeNull()
    const repeat = admitExternalAgentDockEnvelope(two.state, envelope(readFact(DOC, 'conn-1'), { source: bogus, seq: 2 }))
    expect(repeat.drop).toBe('repeated-fact')
  })

  it('a document key that shadows an Object prototype name behaves like any other key', () => {
    const feed = createExternalAgentDockFeedState('__proto__', EPOCH)
    const foreign = admitExternalAgentDockEnvelope(feed, envelope(readFact('constructor', 'conn-1'), { seq: 1 }))
    expect(foreign.drop).toBe('foreign-document')
    const own = admitExternalAgentDockEnvelope(feed, envelope(readFact('__proto__', 'conn-1'), { seq: 1 }))
    expect(own.drop).toBeNull()
  })
})

describe('invalid sequence values are rejected untouched (P1: sequence validity)', () => {
  it.each<[string, number]>([
    ['NaN', Number.NaN],
    ['a fraction', 1.5],
    ['a negative number', -1],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['a runtime non-number', '3' as unknown as number],
    ['a runtime bigint', 3n as unknown as number],
  ])('rejects sourceSeq %s as invalid-sequence with the state untouched', (_label, seq) => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const admission = admitExternalAgentDockEnvelope(feed, envelope(readFact(DOC, 'conn-1'), { seq }))
    expect(admission.drop).toBe('invalid-sequence')
    expect(admission.fact).toBeNull()
    expect(admission.state).toBe(feed)
  })

  it('an invalid sequence neither advances the scope nor blocks the next valid one', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const bad = admitExternalAgentDockEnvelope(feed, envelope(readFact(DOC, 'conn-1'), { seq: Number.NaN }))
    expect(bad.drop).toBe('invalid-sequence')
    const good = admitExternalAgentDockEnvelope(bad.state, envelope(readFact(DOC, 'conn-1'), { seq: 1 }))
    expect(good.drop).toBeNull()
    const next = admitExternalAgentDockEnvelope(good.state, envelope(readFact(DOC, 'conn-1'), { seq: 2 }))
    expect(next.drop).toBeNull()
  })

  it('validity precedes scope rules: an invalid seq on an ended connection is invalid-sequence', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const ended = admitExternalAgentDockEnvelope(feed, envelope(endFact(DOC, 'conn-1'), { seq: 2 }))
    expect(ended.drop).toBeNull()
    const bad = admitExternalAgentDockEnvelope(ended.state, envelope(readFact(DOC, 'conn-1'), { seq: Number.NaN }))
    expect(bad.drop).toBe('invalid-sequence')
    expect(bad.state).toBe(ended.state)
  })

  it('routing drops take precedence: a stale epoch with an invalid seq is stale-epoch', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const admission = admitExternalAgentDockEnvelope(
      feed,
      envelope(readFact(DOC, 'conn-1'), { epoch: 'gen-1', seq: Number.NaN }),
    )
    expect(admission.drop).toBe('stale-epoch')
    expect(admission.state).toBe(feed)
  })

  it('zero is a valid sequence', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const admission = admitExternalAgentDockEnvelope(feed, envelope(readFact(DOC, 'conn-1'), { seq: 0 }))
    expect(admission.drop).toBeNull()
  })
})

describe('admission ordinals per document instance (P1: admission ordinal)', () => {
  it('every admitted fact gets a distinct, increasing admission ordinal', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const a = admitExternalAgentDockEnvelope(feed, envelope(readFact(DOC, 'conn-1'), { seq: 1 }))
    expect(a.admissionOrdinal).toBe(1)
    const b = admitExternalAgentDockEnvelope(
      a.state,
      envelope(readFact(DOC, 'conn-2'), { source: 'bindings', seq: 1 }),
    )
    expect(b.admissionOrdinal).toBe(2)
    const c = admitExternalAgentDockEnvelope(b.state, envelope(endFact(DOC, 'conn-1'), { seq: 2 }))
    expect(c.admissionOrdinal).toBe(3)
  })

  it('rejections never consume or return an ordinal', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    const first = admitExternalAgentDockEnvelope(feed, envelope(readFact(DOC, 'conn-1'), { seq: 1 }))
    expect(first.admissionOrdinal).toBe(1)
    for (const env of [
      envelope(readFact(DOC, 'conn-1'), { epoch: 'gen-1', seq: 2 }),
      envelope(readFact(DOC, 'conn-1'), { seq: Number.NaN }),
      envelope(readFact(DOC, 'conn-1'), { seq: 1 }),
    ]) {
      expect(admitExternalAgentDockEnvelope(first.state, env).admissionOrdinal).toBeNull()
    }
    const next = admitExternalAgentDockEnvelope(first.state, envelope(readFact(DOC, 'conn-1'), { seq: 2 }))
    expect(next.admissionOrdinal).toBe(2)
  })

  it('the ordinal counts admissions, not the reducer change seq', () => {
    const feed = createExternalAgentDockFeedState(DOC, EPOCH)
    let feedState = feed
    let dock = emptyExternalAgentDockState()
    const ordinals: number[] = []
    const reducerSeqs: number[] = []
    for (const env of [
      envelope(readFact(DOC, 'conn-1'), { seq: 1 }), // first access: changes reducer state
      envelope(readFact(DOC, 'conn-1'), { seq: 2 }), // same connection again: reducer no-op
      envelope(endFact(DOC, 'conn-1'), { seq: 3 }), // terminal: changes reducer state
    ]) {
      const admission = admitExternalAgentDockEnvelope(feedState, env)
      expect(admission.drop).toBeNull()
      feedState = admission.state
      ordinals.push(admission.admissionOrdinal as number)
      const before = dock
      dock = reduceExternalAgentDock(dock, admission.fact as ExternalAgentDockFact)
      reducerSeqs.push(dock.documents[DOC].seq)
      if (env.sourceSeq === 2) expect(dock).toBe(before) // reducer unchanged, ordinal still moved
    }
    expect(ordinals).toEqual([1, 2, 3])
    expect(reducerSeqs).toEqual([1, 1, 2])
  })

  it('replacing the document instance starts a fresh ordinal space', () => {
    const oldGate = createExternalAgentDockFeedState(DOC, EPOCH)
    const a = admitExternalAgentDockEnvelope(oldGate, envelope(readFact(DOC, 'conn-1'), { seq: 1 }))
    expect(a.admissionOrdinal).toBe(1)
    const fresh = replaceExternalAgentDockFeedState(a.state, 'doc-1#gen-3', 'gen-3')
    const b = admitExternalAgentDockEnvelope(
      fresh,
      envelope(readFact('doc-1#gen-3', 'conn-9'), { epoch: 'gen-3', seq: 1 }),
    )
    expect(b.admissionOrdinal).toBe(1)
    // the replaced gate is untouched and its own ordinal space continues
    const a2 = admitExternalAgentDockEnvelope(a.state, envelope(readFact(DOC, 'conn-1'), { seq: 2 }))
    expect(a2.admissionOrdinal).toBe(2)
  })

  it('a replacement gate inherits no terminal flag or high-water mark', () => {
    const oldGate = createExternalAgentDockFeedState(DOC, EPOCH)
    const ended = admitExternalAgentDockEnvelope(oldGate, envelope(endFact(DOC, 'conn-1'), { seq: 5 }))
    expect(ended.drop).toBeNull()
    const fresh = replaceExternalAgentDockFeedState(ended.state, 'doc-1#gen-3', 'gen-3')
    // same raw connection id in the new instance: fresh scope, so even a lower
    // sequence than the old instance's is admitted (the old high-water is dead)
    const reborn = admitExternalAgentDockEnvelope(
      fresh,
      envelope(readFact('doc-1#gen-3', 'conn-1'), { epoch: 'gen-3', seq: 1 }),
    )
    expect(reborn.drop).toBeNull()
  })
})
