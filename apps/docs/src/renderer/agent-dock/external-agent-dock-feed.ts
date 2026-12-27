/**
 * PROVENANCE (U02 lane 2026-11-23): transferred unchanged from the reviewed U01
 * candidate `production-u01/packages/ui/src/external-agent-dock-feed.ts` (Lane A candidate/
 * u01-agent-dock-state @5daeac0a base, quality-judged with its tests 74/74).
 * Frozen reviewed logic — DO NOT MODIFY here: every guard lives in the binding
 * layer (external-agent-dock-feed.ts) or in the app's fact seam. Only the file
 * location, import paths and this header differ from the U01 original.
 */
/**
 * U01 external agent dock event feed gate: a bounded, pure admission filter in
 * front of the reviewed reducer (`external-agent-dock-state.ts`, unchanged).
 *
 * The reducer takes trusted, normalized facts and does no epoch, ordering or
 * repetition checking itself, so late replay, replay after disconnect, and
 * duplicated delivery are this layer's contract. One gate is bound to exactly
 * one document instance — the (documentKey, documentEpoch) pair its envelopes
 * must match — and it decides admission only; it never builds facts, never
 * rewrites them, and never reorders them. Arrival order is pass-through order.
 *
 * Rules (all fail-closed):
 * - (E1, corrected) an envelope whose `documentEpoch` differs from the gate's
 *   epoch is dropped as `stale-epoch` (a previous instance's delayed fact),
 *   and an envelope whose fact targets another `documentKey` is dropped as
 *   `foreign-document`. The gate claims NO ordering between epoch strings —
 *   it only checks equality. What epoch a document instance has, and when it
 *   advances, is the trusted emitter's seam (design note §2.2/§4-3): epoch
 *   strings are never compared, guessed, or parsed here.
 * - (D1/O1, corrected scoping) the design note's `(epoch, sourceSeq)` dedup is
 *   ambiguous because `sourceSeq` (e.g. `McpToolCallContext.callId`) is only
 *   monotonic inside one source-and-connection scope: two connections' counters
 *   collide on the same numbers. The admitted scope is therefore
 *   (document instance, source, connectionId), and within one scope `sourceSeq`
 *   must be strictly greater than the highest already admitted. A repeat or a
 *   stale replay is dropped as `repeated-fact` (also the "no arbitrary
 *   reordering" rule: a lower seq is never forwarded after a higher one). The
 *   same number from another source or another connection is admitted — no
 *   ordering or identity is claimed ACROSS sources or connections.
 * - (S0) `sourceSeq` must be a non-negative integer — anything else (NaN,
 *   fractions, negatives, non-numbers at runtime) is dropped as
 *   `invalid-sequence` before any comparison, so a malformed envelope never
 *   touches state. Drop precedence when several rules would fire:
 *   `stale-epoch` → `foreign-document` → `invalid-sequence` →
 *   `repeated-fact` → `after-terminal`.
 * - (E2) once a `connection-end` is admitted for a connection id, every later
 *   fact for that same connection id is dropped as `after-terminal` — a
 *   connection id is terminal for this instance and is never revived (a
 *   reconnect gets a fresh id). Other connection ids are unaffected.
 * - (O2, corrected) every admitted fact gets a distinct, strictly increasing
 *   admission ordinal for the document instance (first admission: 1) — a
 *   feed-issued number that is NOT the reducer's change `seq` (that one counts
 *   only state-changing facts, so it can skip). Ordinals are scoped to exactly
 *   one gate instance: replacing the instance
 *   (`replaceExternalAgentDockFeedState`) starts a fresh ordinal space and
 *   inherits no ordinals, terminal flags, or high-water marks.
 *
 * Purity and bounds:
 * - A rejection returns the very same state object; an admission returns a new
 *   state and never mutates its input. The admitted fact is the identical
 *   object from the envelope (no name, identity, or field normalization here —
 *   that is the reducer's or the trusted emitter's business).
 * - State is bounded: one `{ ended, highWater }` gate per connection id, where
 *   `highWater` holds at most one number per source, plus one admission
 *   counter. No history, no timers, no event buffers. Both key spaces are Maps:
 *   an arbitrary connection id or source string is opaque data — `__proto__`,
 *   `constructor`, or any other `Object.prototype` name is an ordinary key,
 *   never a prototype probe.
 *
 * Known non-claims (trusted-emitter gaps, deliberately out of scope here):
 * - The gate rejects malformed `sourceSeq` values and enforces strictly
 *   increasing numbers within one (source, connectionId) scope, but it cannot
 *   verify that the emitter's numbering matches reality — a buggy emitter that
 *   skips numbers or numbers out of causal order still passes, and a genuine
 *   late fact below the high-water mark is indistinguishable from a replay (both
 *   are dropped).
 * - The mapping between `documentKey` and `documentEpoch` across renderer and
 *   shell surfaces is an unresolved contract (design note §4-3); the gate only
 *   checks both against the instance it was created for.
 * - Facts must be emitted by trusted layers only (design note §3 T1); nothing
 *   here can tell a trusted emitter from a forged one.
 * - The draft envelope's `emittedAt` is intentionally excluded: this gate makes
 *   no wall-clock claims, and a timestamp must never influence admission.
 */

import type { ExternalAgentDockFact } from './external-agent-dock-state'

/**
 * The trusted emission channel a fact arrived on. Sequence numbers are scoped
 * per (source, connectionId) — two sources never share a counter.
 */
export type ExternalAgentDockFeedSource = 'mcp-session' | 'doc-bridge' | 'bindings'

/** The fact plus the routing facts the gate validates; nothing else. */
export interface ExternalAgentDockFeedEnvelope {
  readonly fact: ExternalAgentDockFact
  /** the document instance epoch captured when the fact's request started */
  readonly documentEpoch: string
  readonly source: ExternalAgentDockFeedSource
  /** non-negative integer, strictly monotonic within one (source, connectionId) scope */
  readonly sourceSeq: number
}

export type ExternalAgentDockFeedDropReason =
  /** not this instance's epoch — a previous instance's (or any other's) fact */
  | 'stale-epoch'
  /** the fact targets a different document than the instance this gate is bound to */
  | 'foreign-document'
  /** `sourceSeq` is not a non-negative integer (NaN, fraction, negative, non-number at runtime) */
  | 'invalid-sequence'
  /** a repeat or a stale replay inside one (source, connectionId) sequence scope */
  | 'repeated-fact'
  /** any fact for a connection id whose end was already admitted */
  | 'after-terminal'

/** Per-connection gate: terminal flag plus the per-source sequence high-water. */
export interface ExternalAgentDockFeedConnectionGate {
  readonly ended: boolean
  /**
   * Highest admitted `sourceSeq` per source. A Map so an arbitrary source
   * string is always an opaque key — never a probe of `Object.prototype`.
   */
  readonly highWater: ReadonlyMap<ExternalAgentDockFeedSource, number>
}

/** Feed gate state for one document instance — pure data, bounded per above. */
export interface ExternalAgentDockFeedState {
  readonly documentKey: string
  readonly documentEpoch: string
  /** A Map so an arbitrary connection id is always an opaque key. */
  readonly connections: ReadonlyMap<string, ExternalAgentDockFeedConnectionGate>
  /**
   * Facts admitted so far in THIS gate instance. The next admission ordinal is
   * this + 1; it never depends on the reducer's change `seq`.
   */
  readonly admittedCount: number
}

export interface ExternalAgentDockFeedAdmission {
  /** the state after the decision — the identical object on rejection */
  readonly state: ExternalAgentDockFeedState
  /** the identical envelope fact on admission, null on rejection */
  readonly fact: ExternalAgentDockFact | null
  /** the rejection reason, null on admission */
  readonly drop: ExternalAgentDockFeedDropReason | null
  /**
   * The document-instance admission ordinal: a distinct, strictly increasing
   * number issued to every admitted fact (first admission: 1), null on
   * rejection. Scoped to exactly one gate instance — it is NOT the reducer's
   * change `seq`, and ordinals of a replaced gate are never carried over.
   */
  readonly admissionOrdinal: number | null
}

/**
 * Bind a fresh gate to one document instance.
 *
 * Lifecycle contract: one gate lives exactly as long as one document instance.
 * When the instance is replaced, the gate must be replaced with
 * `replaceExternalAgentDockFeedState` (this function is the same construction
 * step for a first instance). A fresh gate starts its admission ordinals at 1;
 * the replaced gate's ordinals, terminal flags, and high-water marks all die
 * with it and are never compared with, or carried into, the new gate.
 */
export function createExternalAgentDockFeedState(
  documentKey: string,
  documentEpoch: string,
): ExternalAgentDockFeedState {
  return { documentKey, documentEpoch, connections: new Map(), admittedCount: 0 }
}

/**
 * Replace the gate when the document instance is replaced (§2.2 instance
 * swap). Pure: `previous` is untouched and may keep folding on its own — but
 * its ordinals stay meaningful only inside `previous`. The returned gate binds
 * to the new instance and inherits nothing: no terminal flags, no high-water
 * marks, no admission ordinals (fresh space starting at 1). Cross-instance
 * replay defense is the epoch equality check (E1), not carry-over state.
 */
export function replaceExternalAgentDockFeedState(
  previous: ExternalAgentDockFeedState,
  documentKey: string,
  documentEpoch: string,
): ExternalAgentDockFeedState {
  return createExternalAgentDockFeedState(documentKey, documentEpoch)
}

const EMPTY_GATE: ExternalAgentDockFeedConnectionGate = { ended: false, highWater: new Map() }

/**
 * A sequence is valid iff it is a non-negative integer (`Number.isInteger`).
 * NaN, ±Infinity, fractions, and non-numbers arriving through runtime type
 * holes are all invalid — they can neither be compared nor trusted.
 */
function isValidSourceSeq(value: number): boolean {
  return Number.isInteger(value) && value >= 0
}

function reject(
  state: ExternalAgentDockFeedState,
  drop: ExternalAgentDockFeedDropReason,
): ExternalAgentDockFeedAdmission {
  return { state, fact: null, drop, admissionOrdinal: null }
}

/**
 * Fold one envelope into the gate. Pure and deterministic: the given state is
 * never mutated, a rejection returns the state it was given, and an admission
 * returns a new state carrying the envelope's fact unchanged.
 */
export function admitExternalAgentDockEnvelope(
  state: ExternalAgentDockFeedState,
  envelope: ExternalAgentDockFeedEnvelope,
): ExternalAgentDockFeedAdmission {
  if (envelope.documentEpoch !== state.documentEpoch) return reject(state, 'stale-epoch')
  if (envelope.fact.documentKey !== state.documentKey) return reject(state, 'foreign-document')
  // A malformed sequence can never be compared or admitted; validity precedes
  // the scope rules below (drop precedence: routing → validity → scope).
  if (!isValidSourceSeq(envelope.sourceSeq)) return reject(state, 'invalid-sequence')

  const connectionId = envelope.fact.connectionId
  const gate = state.connections.get(connectionId) ?? EMPTY_GATE
  const high = gate.highWater.get(envelope.source)
  if (high !== undefined && envelope.sourceSeq <= high) return reject(state, 'repeated-fact')
  if (gate.ended) return reject(state, 'after-terminal')

  const highWater = new Map(gate.highWater)
  highWater.set(envelope.source, envelope.sourceSeq)
  const nextGate: ExternalAgentDockFeedConnectionGate = {
    ended: gate.ended || envelope.fact.kind === 'connection-end',
    highWater,
  }
  const connections = new Map(state.connections)
  connections.set(connectionId, nextGate)
  const admissionOrdinal = state.admittedCount + 1
  return {
    state: {
      ...state,
      connections,
      admittedCount: admissionOrdinal,
    },
    fact: envelope.fact,
    drop: null,
    admissionOrdinal,
  }
}
