/**
 * PROVENANCE (U02 lane 2026-11-23): transferred unchanged from the reviewed U01
 * candidate `production-u01/packages/ui/src/external-agent-dock-state.ts` (Lane A candidate/
 * u01-agent-dock-state @5daeac0a base, quality-judged with its tests 74/74).
 * Frozen reviewed logic — DO NOT MODIFY here: every guard lives in the binding
 * layer (external-agent-dock-feed.ts) or in the app's fact seam. Only the file
 * location, import paths and this header differ from the U01 original.
 */
/**
 * Document-scoped external agent dock state (U01) as plain deterministic rules.
 *
 * The reducer folds trusted, normalized facts from the runtime binding layer
 * into the small state the dock needs: which documents ever saw an agent (the
 * rocket entry), the per-agent dock tabs in first successful access order, and
 * how many distinct agents are on each document right now. It never sources
 * runtime state itself — binding to real app events is a later, separate step.
 *
 * Rules (UI_IMPLEMENTATION_SPEC_U01U02.md §1, §2, §6):
 * - The first successful access of a document (reads included) opens the dock:
 *   before it no rocket, no tabs, no dock. Failed accesses open nothing.
 * - Tabs keep their first successful access order forever; a returning agent
 *   keeps its old slot and its old name.
 * - Agent identity is typed and namespaced: a trustworthy stable agent id is
 *   `agent:<id>`, a fallback connection identity is `conn:<id>`. The same raw
 *   string in both kinds is two different agents — raw keys never match.
 * - The active count is per distinct agent, not per connection: one agent on
 *   two live connections counts once. Deduplication is by the stable agent id
 *   only while the binding layer vouches for it (`agentId` set and non-blank);
 *   an untrusted identity falls back to the connection identity.
 * - A connection that starts untrusted and is later vouched for is PROMOTED:
 *   its tab adopts the stable identity in place (or merges into the stable
 *   identity's existing tab). Promotion and merge preserve the first access
 *   slot of the merged entries, the document's history/tombstone (tabs never
 *   drop), every live link of both sides, and the first trustworthy non-empty
 *   name (the earliest fact that carried one wins).
 * - Contradictory stable evidence never guesses: a connection that once
 *   presented a stable id keeps that identity even if it later claims another.
 *   Normalization assumption: the binding layer delivers a consistent stable id
 *   per connection; this reducer keeps the first trustworthy assignment and
 *   ignores later contradictory claims (their names are not trusted either).
 * - A connection end (disconnect or expiry) removes that live connection and
 *   nothing else: the document keeps its history, the tab stays as the history
 *   entry, and the connection's resolved identity stays recorded (tombstone) so
 *   late or repeated facts route without re-guessing.
 * - Truly unchanged facts return the identical state object: the fold is pure
 *   and reference-stable when nothing observable changes.
 * - State is scoped by document instance (`documentKey`); nothing carries
 *   over between documents.
 * - The dock carries no per-agent status dot (removed from the latest spec);
 *   `access: 'read' | 'work'` is provenance only and has no behavioral
 *   difference here — a read counts as access exactly like work does.
 *
 * Projection note: `agentKey` is a display key (the raw stable id when
 * trustworthy, else the raw connection id) and may repeat across tabs whose
 * identities merely share a raw string. Identify tabs by `identity`, never by
 * the display key.
 */

/** One agent tab's identity: typed so raw strings can never cross-match. */
export type ExternalAgentIdentity =
  | { readonly kind: 'agent'; readonly id: string }
  | { readonly kind: 'connection'; readonly id: string }

/**
 * Canonical namespaced identity key: `agent:<id>` / `conn:<id>`. The namespace
 * is the identity — a stable agent id and a connection id with the same raw
 * string stay distinct.
 */
export function externalAgentIdentityKey(identity: ExternalAgentIdentity): string {
  return identity.kind === 'agent' ? `agent:${identity.id}` : `conn:${identity.id}`
}

/** One external agent's access to a document, as the trusted layer reports it. */
export interface ExternalAgentAccessFact {
  kind: 'access'
  /** the document instance the access belongs to — the scoping key of all state */
  documentKey: string
  /** the connection the access arrived on */
  connectionId: string
  /**
   * The stable agent id when the binding layer can vouch for it, null when it
   * cannot. Live presence is deduplicated by this id only while it is
   * trustworthy, and falls back to the connection identity otherwise.
   */
  agentId: string | null
  /** the tab's display name — the first trustworthy non-empty one is kept */
  agentName?: string | null
  /**
   * Provenance only: the spec dropped the legacy status dots, so a read counts
   * as access exactly like work does and this field never branches behavior.
   */
  access: 'read' | 'work'
  /** only a successful access counts — a failed read never opens the dock */
  ok: boolean
}

/** A live connection to a document ended (the client left, or the link expired). */
export interface ExternalAgentConnectionEndFact {
  kind: 'connection-end'
  documentKey: string
  connectionId: string
  /** how it ended — disconnect and expiry both only end live presence */
  reason: 'disconnect' | 'expiry'
}

export type ExternalAgentDockFact = ExternalAgentAccessFact | ExternalAgentConnectionEndFact

/** One agent's tab state inside one document. */
export interface ExternalAgentDockAgentState {
  /** the typed, namespaced identity — the real tab identity */
  readonly identity: ExternalAgentIdentity
  /**
   * The display key: the raw stable agent id when trustworthy, else the raw
   * connection id. Not an identity — two tabs may share this raw string.
   */
  readonly agentKey: string
  readonly agentId: string | null
  /** the first trustworthy non-empty name (null: show the key) */
  readonly name: string | null
  /** ordinal of the fact that captured `name` (null: unnamed so far) */
  readonly namedAt: number | null
  /** the agent's connections live on the document right now */
  readonly activeConnectionIds: readonly string[]
}

/** One document instance's dock state. */
export interface ExternalAgentDockDocumentState {
  /** true from the document's first successful access on — the rocket entry */
  readonly hasAgentHistory: boolean
  /** dock tabs in first successful access order; never re-sorted, never dropped */
  readonly agents: readonly ExternalAgentDockAgentState[]
  /**
   * Every connection that ever accessed the document, mapped to the identity
   * it resolved to. Entries survive connection ends (tombstones) so later
   * facts for the same connection route to the same agent without re-guessing.
   */
  readonly connectionIdentities: Readonly<Record<string, ExternalAgentIdentity>>
  /** monotonic ordinal of the last state-changing fact — orders name capture */
  readonly seq: number
}

export interface ExternalAgentDockState {
  /** keyed by documentKey — one document's state never touches another's */
  readonly documents: Readonly<Record<string, ExternalAgentDockDocumentState>>
}

/** What the dock renders for one agent tab. */
export interface ExternalAgentDockTab {
  /** display key — may repeat across identity kinds; not unique */
  agentKey: string
  agentId: string | null
  /** null: show the key */
  name: string | null
  /** live presence; false is the history-only tab left after a connection end */
  active: boolean
}

/** What U01 renders for one document instance. */
export interface ExternalAgentDockProjection {
  documentKey: string
  /** the rocket entry: false only before the document's first successful access */
  showRocket: boolean
  /** the badge number: distinct agents with a live connection right now (reads and work alike) */
  activeAgentCount: number
  showBadge: boolean
  /** the rocket flies while anyone is accessing; a history-only dock shows a parked rocket */
  flying: boolean
  /** agent tabs in stable first-access order */
  tabs: readonly ExternalAgentDockTab[]
}

const EMPTY_DOCUMENT: ExternalAgentDockDocumentState = {
  hasAgentHistory: false,
  agents: [],
  connectionIdentities: {},
  seq: 0,
}

export function emptyExternalAgentDockState(): ExternalAgentDockState {
  return { documents: {} }
}

function withDocument(
  state: ExternalAgentDockState,
  documentKey: string,
  next: ExternalAgentDockDocumentState,
): ExternalAgentDockState {
  return { documents: { ...state.documents, [documentKey]: next } }
}

/**
 * Normalization assumption: the binding layer delivers display names as text,
 * and this reducer trims them; a blank name counts as unknown and never takes
 * the name slot.
 */
function normalizeName(raw: string | null | undefined): string | null {
  if (raw == null) return null
  const trimmed = raw.trim()
  return trimmed === '' ? null : trimmed
}

/**
 * Normalization assumption: stable ids are compared verbatim (no trimming, no
 * case-folding) and only a blank id counts as unvouched-for, falling back to
 * the connection identity.
 */
function trustworthyAgentId(raw: string | null | undefined): string | null {
  return raw != null && raw.trim() !== '' ? raw : null
}

function identityOf(fact: Extract<ExternalAgentDockFact, { kind: 'access' }>): ExternalAgentIdentity {
  const claimed = trustworthyAgentId(fact.agentId)
  return claimed === null ? { kind: 'connection', id: fact.connectionId } : { kind: 'agent', id: claimed }
}

function findAgentIndexBy(
  agents: readonly ExternalAgentDockAgentState[],
  key: string,
): number {
  return agents.findIndex((agent) => externalAgentIdentityKey(agent.identity) === key)
}

/** First trustworthy non-empty name: the earliest captured one wins. */
function pickName(
  entries: readonly (ExternalAgentDockAgentState | null)[],
  candidate: string | null,
  candidateAt: number,
): { name: string | null; namedAt: number | null } {
  let name: string | null = null
  let namedAt: number | null = null
  for (const entry of entries) {
    if (entry !== null && entry.name !== null && (namedAt === null || (entry.namedAt ?? 0) < namedAt)) {
      name = entry.name
      namedAt = entry.namedAt ?? 0
    }
  }
  if (candidate !== null && (namedAt === null || candidateAt < namedAt)) {
    return { name: candidate, namedAt: candidateAt }
  }
  return { name, namedAt }
}

function adoptIdentity(
  entry: ExternalAgentDockAgentState,
  identity: ExternalAgentIdentity,
  candidate: string | null,
  candidateAt: number,
): ExternalAgentDockAgentState {
  const { name, namedAt } = pickName([entry], candidate, candidateAt)
  return {
    ...entry,
    identity,
    agentKey: identity.id,
    agentId: identity.kind === 'agent' ? identity.id : null,
    name,
    namedAt,
  }
}

function mergeAgents(
  first: ExternalAgentDockAgentState,
  second: ExternalAgentDockAgentState,
  identity: ExternalAgentIdentity,
  candidate: string | null,
  candidateAt: number,
): ExternalAgentDockAgentState {
  const { name, namedAt } = pickName([first, second], candidate, candidateAt)
  const activeConnectionIds = [...first.activeConnectionIds]
  for (const id of second.activeConnectionIds) {
    if (!activeConnectionIds.includes(id)) activeConnectionIds.push(id)
  }
  return {
    identity,
    agentKey: identity.id,
    agentId: identity.kind === 'agent' ? identity.id : null,
    name,
    namedAt,
    activeConnectionIds,
  }
}

function linkConnection(
  entry: ExternalAgentDockAgentState,
  connectionId: string,
  candidate: string | null,
  candidateAt: number,
): ExternalAgentDockAgentState {
  const { name, namedAt } = pickName([entry], candidate, candidateAt)
  const activeConnectionIds = entry.activeConnectionIds.includes(connectionId)
    ? entry.activeConnectionIds
    : [...entry.activeConnectionIds, connectionId]
  if (name === entry.name && namedAt === entry.namedAt && activeConnectionIds === entry.activeConnectionIds) {
    return entry
  }
  return { ...entry, name, namedAt, activeConnectionIds }
}

/**
 * Fold one trusted fact. Pure and deterministic: the given state is never
 * mutated, and a fact that changes nothing returns the state it was given.
 */
export function reduceExternalAgentDock(
  state: ExternalAgentDockState,
  fact: ExternalAgentDockFact,
): ExternalAgentDockState {
  if (fact.kind === 'access') return reduceAccess(state, fact)
  return reduceConnectionEnd(state, fact)
}

function reduceAccess(
  state: ExternalAgentDockState,
  fact: Extract<ExternalAgentDockFact, { kind: 'access' }>,
): ExternalAgentDockState {
  if (!fact.ok) return state
  const doc = state.documents[fact.documentKey] ?? EMPTY_DOCUMENT
  const connectionId = fact.connectionId
  const claimed = trustworthyAgentId(fact.agentId)
  const stored = doc.connectionIdentities[connectionId] ?? null

  // Resolve the identity without ever guessing on contradictory evidence.
  let target: ExternalAgentIdentity
  let promotion = false
  let contradiction = false
  if (stored === null) {
    target = identityOf(fact)
  } else if (stored.kind === 'connection' && claimed !== null) {
    // a trustworthy id on a so-far untrusted connection: promote
    target = { kind: 'agent', id: claimed }
    promotion = true
  } else {
    // consistent claim, an untrusted claim, or a contradictory stable claim
    target = stored
    contradiction =
      claimed !== null && externalAgentIdentityKey(stored) !== externalAgentIdentityKey({ kind: 'agent', id: claimed })
  }
  // a contradictory claim is not trustworthy evidence for a name either
  const candidate = contradiction ? null : normalizeName(fact.agentName)
  const factSeq = doc.seq + 1

  let agents = doc.agents
  let changed = false

  if (promotion) {
    changed = true
    const fromKey = externalAgentIdentityKey(stored)
    const movingIndex = findAgentIndexBy(doc.agents, fromKey)
    const targetIndex = findAgentIndexBy(doc.agents, externalAgentIdentityKey(target))
    const moving = doc.agents[movingIndex]
    if (targetIndex >= 0 && targetIndex !== movingIndex && moving !== undefined) {
      // merge into the stable identity's tab; the earlier first-access slot survives
      const other = doc.agents[targetIndex]
      const [first, second] = movingIndex < targetIndex ? [moving, other] : [other, moving]
      const merged = mergeAgents(first, second, target, candidate, factSeq)
      const rest = doc.agents.filter((_, index) => index !== movingIndex && index !== targetIndex)
      const at = Math.min(movingIndex, targetIndex)
      agents = [...rest.slice(0, at), merged, ...rest.slice(at)]
    } else if (moving !== undefined) {
      // re-key the fallback tab in place: same slot, same links, same name
      agents = doc.agents.map((agent, index) =>
        index === movingIndex ? adoptIdentity(agent, target, candidate, factSeq) : agent,
      )
    }
  } else {
    const targetIndex = findAgentIndexBy(doc.agents, externalAgentIdentityKey(target))
    if (targetIndex < 0) {
      changed = true
      const { name, namedAt } = pickName([], candidate, factSeq)
      agents = [
        ...doc.agents,
        {
          identity: target,
          agentKey: target.id,
          agentId: target.kind === 'agent' ? target.id : null,
          name,
          namedAt,
          activeConnectionIds: [connectionId],
        },
      ]
    } else {
      const entry = doc.agents[targetIndex]
      const next = linkConnection(entry, connectionId, candidate, factSeq)
      if (next !== entry) {
        changed = true
        agents = doc.agents.map((agent, index) => (index === targetIndex ? next : agent))
      }
    }
  }

  // the connection keeps its resolved identity from here on (tombstoned on end)
  const storedNow = doc.connectionIdentities[connectionId]
  const identitiesChanged = storedNow === undefined || externalAgentIdentityKey(storedNow) !== externalAgentIdentityKey(target)
  if (!changed && !identitiesChanged) return state
  return withDocument(state, fact.documentKey, {
    hasAgentHistory: true,
    agents,
    connectionIdentities: identitiesChanged
      ? { ...doc.connectionIdentities, [connectionId]: target }
      : doc.connectionIdentities,
    seq: factSeq,
  })
}

function reduceConnectionEnd(
  state: ExternalAgentDockState,
  fact: Extract<ExternalAgentDockFact, { kind: 'connection-end' }>,
): ExternalAgentDockState {
  const doc = state.documents[fact.documentKey]
  if (!doc || !doc.agents.some((agent) => agent.activeConnectionIds.includes(fact.connectionId))) {
    // an unknown connection end (or a repeated one) changes nothing
    return state
  }
  const agents = doc.agents.map((agent) =>
    agent.activeConnectionIds.includes(fact.connectionId)
      ? {
          ...agent,
          activeConnectionIds: agent.activeConnectionIds.filter((id) => id !== fact.connectionId),
        }
      : agent,
  )
  // history, tabs and the identity tombstone survive: an end only ends live presence
  return withDocument(state, fact.documentKey, { ...doc, agents, seq: doc.seq + 1 })
}

/** The dock's view of one document instance. */
export function projectExternalAgentDock(
  state: ExternalAgentDockState,
  documentKey: string,
): ExternalAgentDockProjection {
  const doc = state.documents[documentKey] ?? EMPTY_DOCUMENT
  const tabs = doc.agents.map((agent) => ({
    agentKey: agent.agentKey,
    agentId: agent.agentId,
    name: agent.name,
    active: agent.activeConnectionIds.length > 0,
  }))
  const activeAgentCount = tabs.filter((tab) => tab.active).length
  return {
    documentKey,
    showRocket: doc.hasAgentHistory,
    activeAgentCount,
    showBadge: activeAgentCount > 0,
    flying: activeAgentCount > 0,
    tabs,
  }
}
