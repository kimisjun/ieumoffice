/**
 * The DOCX external-agent dock's fact seam (U02 read-only candidate,
 * 2026-11-23): the ONE place trusted runtime facts enter the reviewed U01
 * state rules (external-agent-dock-state.ts) through the reviewed admission
 * gate (external-agent-dock-feed.ts). The UI (Ribbon rocket + dock tabs) is a
 * pure consumer of `projection()`; nothing here invents events, timers or
 * success — the store only ever folds what a trusted producer reports.
 *
 * Fail-closed admission (the binding layer's duties, U01 event design note §3):
 *  - a report whose `ok` is not true never opens anything (a denied, stale,
 *    unbound or other-document access is a failed access);
 *  - a report without an AUTHORITATIVE connection identity (blank or the
 *    bridge's `anonymous` fallback attribution) is dropped before it becomes a
 *    fact — a guessed identity is never a client identity;
 *  - a report with no document instance binding (`documentKey` or
 *    `documentEpoch` blank) is dropped — an unbound access belongs to no
 *    document;
 *  - instance identity is the document GENERATION (`String(gen)`), the same
 *    instance key the document-owned run log uses (`DocRunRecord.documentKey`).
 *    The path-based `McpRunSummary.documentId` is deliberately NOT the key (an
 *    instance key never collides across re-opened files or untitled tabs).
 *  - late/duplicate/after-terminal facts are the feed gate's job (stale-epoch,
 *    foreign-document, repeated-fact, after-terminal) — checked there, never
 *    re-implemented in the reducer.
 *
 * The live producer wiring (mcp-bridge `onDocumentRead`) reports only a
 * SUCCESSFUL external read of the current document and only under a real
 * shell-issued connection id; see mcp-bridge.ts. Session-level connection-end
 * facts arrive through the shell's per-session terminal relay
 * (`docs:mcp-connection-end` → mcp-bridge → `noteConnectionEnd`); bridge
 * teardown of the document itself is the other end producer.
 */
import {
  emptyExternalAgentDockState,
  projectExternalAgentDock,
  reduceExternalAgentDock,
  type ExternalAgentDockFact,
  type ExternalAgentDockProjection,
  type ExternalAgentDockState,
} from './external-agent-dock-state'
import {
  admitExternalAgentDockEnvelope,
  createExternalAgentDockFeedState,
  replaceExternalAgentDockFeedState,
  type ExternalAgentDockFeedState,
} from './external-agent-dock-feed'

/**
 * What a trusted producer reports after one external document access. This is
 * the wire shape of the (deferred) shell→renderer identity forwarding and of
 * the mcp-bridge read seam — nothing else may call `noteAccess`.
 */
export interface ExternalDocumentAccessReport {
  /**
   * The calling party — the shell-issued connection id (one MCP session is one
   * connection). Fail-closed: blank or `anonymous` is no identity at all.
   */
  connectionId: string
  /**
   * The document INSTANCE the access belongs to (the instance epoch captured
   * when the request started). Fail-closed: blank is unbound.
   */
  documentKey: string
  /** The instance epoch captured when the request started (replay/stale guard). */
  documentEpoch: string
  /** Only a successful access opens the dock; false reports open nothing. */
  ok: boolean
  /** Provenance only — reads and work count as access alike (U01 rules). */
  access?: 'read' | 'work'
  /**
   * The producer's own per-connection monotonic (e.g. the MCP call id). When a
   * producer conveys one, the feed gate's replay/repeat guard keys on it; when
   * it does not, the store assigns its own and makes no cross-delivery replay
   * claim (the reducer's idempotence still holds — documented non-claim).
   * Either way ONE consistent monotonic sequence per scope reaches the gate:
   * the store's own numbering always continues strictly above anything a
   * producer conveyed.
   */
  sourceSeq?: number
}

/** A live connection to this document ended (disconnect or expiry). */
export interface ExternalConnectionEndReport {
  connectionId: string
  reason: 'disconnect' | 'expiry'
  /** the document instance the connection was live on */
  documentKey: string
  /** the instance epoch the end belongs to (same staleness guard as access) */
  documentEpoch: string
  /** the producer's own per-connection monotonic (see ExternalDocumentAccessReport) */
  sourceSeq?: number
}

export interface AgentDockStore {
  /** the live document instance key (the document generation as a string) */
  documentKey(): string
  /** bind the store to the live instance (or a live provider of it) */
  setDocumentKey(key: string | (() => string)): void
  /** the exact access seam — see ExternalDocumentAccessReport */
  noteAccess(report: ExternalDocumentAccessReport): void
  /** the exact connection-end seam — see ExternalConnectionEndReport */
  noteConnectionEnd(report: ExternalConnectionEndReport): void
  /** the dock's view of the CURRENT document instance */
  projection(): ExternalAgentDockProjection
  subscribe(listener: () => void): () => void
}

/**
 * The bridge's fallback attribution for a request with no conveyed connection
 * id. It is NOT identity: facts carrying it are refused (fail-closed).
 */
export const ANONYMOUS_CONNECTION = 'anonymous'

/** whether a reported connection id is an authoritative identity */
export function isAuthoritativeConnectionId(connectionId: unknown): connectionId is string {
  return (
    typeof connectionId === 'string' &&
    connectionId.trim() !== '' &&
    connectionId !== ANONYMOUS_CONNECTION
  )
}

export function createAgentDockStore(): AgentDockStore {
  let keyOf: () => string = () => ''
  let state: ExternalAgentDockState = emptyExternalAgentDockState()
  let feed: ExternalAgentDockFeedState = createExternalAgentDockFeedState('', '')
  /** strictly increasing per connection (the feed's (source, connection) scope) */
  const seqByConnection = new Map<string, number>()
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of listeners) listener()
  }
  const currentKey = (): string => keyOf()
  /**
   * The store is one document instance's binding layer: rebinding to another
   * instance replaces the gate (fresh ordinal space, no terminal flags carried
   * over — the reviewed `replaceExternalAgentDockFeedState` contract).
   */
  const syncInstance = (): void => {
    const key = currentKey()
    if (feed.documentKey === key) return
    feed =
      key === ''
        ? createExternalAgentDockFeedState('', '')
        : replaceExternalAgentDockFeedState(feed, key, key)
    seqByConnection.clear()
  }
  /**
   * ONE consistent monotonic sequence per scope (the feed gate's (source,
   * connectionId) keyspace): a producer that conveys its own per-connection
   * monotonic passes it through unchanged — the replay/repeat guard keys on
   * the producer's exact number — and the store's own numbering continues
   * strictly ABOVE anything conveyed, so mixed producers can never make a
   * later fact look like a replay (an end could otherwise be dropped as
   * repeated and presence would never close). A malformed conveyed value is
   * passed through as-is: the feed gate rejects it as `invalid-sequence`
   * (fail-closed) instead of having it laundered into an admitted fact.
   */
  const nextSeq = (connectionId: string, conveyed?: number): number => {
    const high = seqByConnection.get(connectionId) ?? 0
    const next = conveyed ?? high + 1
    if (typeof next === 'number' && Number.isInteger(next) && next > high) {
      seqByConnection.set(connectionId, next)
    }
    return next
  }
  /** fold one admitted fact envelope: the feed admits, the reducer folds */
  const fold = (fact: ExternalAgentDockFact, documentEpoch: string, sourceSeq?: number): void => {
    syncInstance()
    const admitted = admitExternalAgentDockEnvelope(feed, {
      fact,
      documentEpoch,
      source: 'doc-bridge',
      sourceSeq: nextSeq(fact.connectionId, sourceSeq),
    })
    if (admitted.fact === null) return
    feed = admitted.state
    const next = reduceExternalAgentDock(state, admitted.fact)
    if (next !== state) {
      state = next
      notify()
    }
  }
  return {
    documentKey: currentKey,
    setDocumentKey(key) {
      keyOf = typeof key === 'string' ? () => key : key
      syncInstance()
    },
    noteAccess(report) {
      // a failed access never opens anything — and neither does one without an
      // authoritative identity or an instance binding (fail-closed)
      if (report.ok !== true) return
      if (!isAuthoritativeConnectionId(report.connectionId)) return
      if (report.documentKey === '' || report.documentEpoch === '') return
      fold(
        {
          kind: 'access',
          documentKey: report.documentKey,
          connectionId: report.connectionId,
          // no transport today vouches for a stable agent id (U01 note §4-1):
          // every fact falls back to the connection identity, no promotion
          agentId: null,
          agentName: null,
          access: report.access ?? 'read',
          ok: true,
        },
        report.documentEpoch,
        report.sourceSeq,
      )
    },
    noteConnectionEnd(report) {
      if (!isAuthoritativeConnectionId(report.connectionId)) return
      if (report.documentKey === '' || report.documentEpoch === '') return
      fold(
        {
          kind: 'connection-end',
          documentKey: report.documentKey,
          connectionId: report.connectionId,
          reason: report.reason,
        },
        report.documentEpoch,
        report.sourceSeq,
      )
    },
    projection() {
      syncInstance()
      return projectExternalAgentDock(state, currentKey())
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/** The one dock store of this renderer (= this document's tab), like the run log. */
let sharedAgentDockStore: AgentDockStore | null = null

export function agentDockStore(): AgentDockStore {
  sharedAgentDockStore ??= createAgentDockStore()
  return sharedAgentDockStore
}

/** tests: the next document starts with an empty store */
export function resetAgentDockStore(): void {
  sharedAgentDockStore = null
}

/**
 * The tab id the dock tabs render — the namespaced identity key (`agent:<id>` /
 * `conn:<id>`) reconstructed from the frozen projection (identify tabs by
 * identity, never by the raw display key).
 */
export function agentTabId(tab: { agentKey: string; agentId: string | null }): string {
  return tab.agentId !== null ? `agent:${tab.agentId}` : `conn:${tab.agentKey}`
}
