import type { Editor } from '@tiptap/core'
import { Fragment, Slice, type Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { EditorState, Transaction } from '@tiptap/pm/state'
import type { AiChangesState } from '@genoffice/ui'
import { TRACK_IGNORE } from '../editor/revisions'
import { MAX_CHAT_ENTRIES, MAX_ROLLBACK_SNAPSHOTS } from './chat-retention'

/**
 * The yellow marks over what the last AI run changed are the `aiChanged` attr
 * of its blocks: screen only. They are never written (the save plan does not
 * read the attr), never printed (the rule is screen media) and never exported
 * (the HTML export lifts `.ai-marks`), and copying takes them off the slice.
 */

/** Meta of the transaction that takes the marks off: not an edit, so not dirty. */
export const AI_MARKS_CLEAR = 'aiMarksClear'

/** Whether a transaction only took the AI marks off (the app does not count it as an edit). */
export function isAiMarksClear(tr: Transaction): boolean {
  return tr.getMeta(AI_MARKS_CLEAR) === true
}

/** How many top-level blocks carry a mark of the run, in themselves or inside them. */
export function countAiMarkedBlocks(doc: ProseMirrorNode): number {
  let count = 0
  doc.forEach((block) => {
    let marked = block.attrs.aiChanged === true
    if (!marked) {
      block.descendants((node) => {
        if (marked) return false
        if (node.attrs.aiChanged === true) marked = true
        return !marked
      })
    }
    if (marked) count++
  })
  return count
}

/**
 * The transaction that takes every AI mark off the document, or null when there
 * is none. It is no step of the undo history, no tracked revision and no edit.
 */
export function clearAiMarksTransaction(state: EditorState): Transaction | null {
  let tr = state.tr
  let touched = false
  state.doc.descendants((node, pos) => {
    if (node.attrs.aiChanged === true) {
      tr = tr.setNodeMarkup(pos, undefined, { ...node.attrs, aiChanged: false })
      touched = true
    }
  })
  if (!touched) return null
  return tr.setMeta('addToHistory', false).setMeta(TRACK_IGNORE, true).setMeta(AI_MARKS_CLEAR, true)
}

function unmarkedFragment(fragment: Fragment): Fragment {
  let changed = false
  const nodes: ProseMirrorNode[] = []
  fragment.forEach((node) => {
    const content = unmarkedFragment(node.content)
    const marked = node.attrs.aiChanged === true
    if (!marked && content === node.content) {
      nodes.push(node)
      return
    }
    changed = true
    nodes.push(
      node.type.create(
        marked ? { ...node.attrs, aiChanged: false } : node.attrs,
        content,
        node.marks,
      ),
    )
  })
  return changed ? Fragment.fromArray(nodes) : fragment
}

/** The document without the AI marks: what a save compares with the file it wrote. */
export function docWithoutAiMarks(doc: ProseMirrorNode): ProseMirrorNode {
  const content = unmarkedFragment(doc.content)
  return content === doc.content ? doc : doc.type.create(doc.attrs, content, doc.marks)
}

/**
 * C04U (POLICY-UNDO): whether the document changed since a reference state —
 * the later-edit test of the card's full-rollback gate. The screen-only AI
 * marks are not changes, and a missing reference counts as changed: the whole
 * snapshot restore only runs when the reference proves no human or other task
 * edited the document after it. This compares document content; it is not an
 * undo engine.
 */
export function documentChangedSince(current: unknown, reference: unknown): boolean {
  if (reference === undefined || reference === null) return true
  return !sameDocState(current, reference)
}

/**
 * C04U (r6): one document transaction stretch with its origin. The stretch —
 * the actual before/after of the call's own dispatch run — is the attribution
 * proof; the screen marks (`aiChanged`) are not: the image tool inserts its
 * picture without one, and a mark says nothing about WHO typed into a block.
 * C04U (r7): a stretch touched by the PERSON side is tainted and never
 * adopted — the person acts through the whole app UI, not only the editor DOM.
 */
export interface DocStretch {
  before: unknown
  after: unknown
  /**
   * true when a person-side action produced any dispatch in this stretch: an
   * input event anywhere in the app UI (editor DOM, ribbon, menus, dialogs —
   * document-level capture), a `docsOps` transaction with source `ui`, or a
   * history undo/redo. A tool's own mutation produces none of them.
   */
  person: boolean
  /**
   * C04U (r9, 안2): the dispatch binding — present ONLY when every dispatch in
   * the stretch ran inside one tool call's own synchronous mutation segment
   * (`runAsOwnDispatch`). A mixed stretch (tagged and untagged dispatches)
   * keeps nothing: an unproven stretch is never evidence.
   */
  tag?: OwnDispatchTag
  /** document-instance-monotonic order number — journal eviction never renumbers (C04U-R8-01) */
  seq: number
}

/**
 * C04U (r9, 안2 — USER DECISION PATTERN 2026-11-20, coordinator: "approve
 * dispatch tagging for complete restore-point attribution"): the positive
 * dispatch binding a tool's own mutation carries. `surface` is the calling
 * side (`mcp` = the external bridge's request, `builtin` = the in-app agent's
 * call) and `call` is the individual call object — the identity every
 * adoption matches on. Only the stretches one call's own dispatch run tagged
 * are ever that call's change; untagged program edits (native menus), person
 * input and other works' dispatches are never adopted, whatever window they
 * sit in (the reviewer's "미확인·타 작업 dispatch를 복원 증거로 채택하지 않는다").
 */
export interface OwnDispatchTag {
  surface: 'builtin' | 'mcp'
  call: unknown
}

/** the dispatch tag being recorded now — set only inside a synchronous mutation segment */
let activeDispatchTag: OwnDispatchTag | undefined

/**
 * Run `fn` as one tool call's own dispatch segment: every transaction it
 * dispatches is tagged with the call and can only then be adopted as that
 * call's own change. Nested segments keep the outer call's tag. Synchronous on
 * purpose: nothing else can interleave a synchronous run, so the tag is
 * positive evidence — not a time window. An async tool wraps each of its
 * synchronous write segments (there is no async span the tag lives across).
 */
export function runAsOwnDispatch<T>(tag: OwnDispatchTag, fn: () => T): T {
  if (activeDispatchTag !== undefined) return fn()
  activeDispatchTag = tag
  try {
    return fn()
  } finally {
    activeDispatchTag = undefined
  }
}

/**
 * C04U (r9, 안2): the stretches one call's own dispatch produced — the only
 * restore evidence there is. Tagged with exactly this call, not person-touched,
 * not already claimed by another record, and a real body change (screen-only
 * marks and same-string replacements change nothing).
 */
function ownDispatchStretches(
  journal: readonly DocStretch[],
  call: unknown,
  claimable: (stretch: DocStretch) => boolean,
): DocStretch[] {
  if (call === undefined || call === null) return []
  const mine: DocStretch[] = []
  for (const stretch of journal) {
    if (stretch.tag === undefined || stretch.tag.call !== call) continue
    if (stretch.person) continue
    if (!claimable(stretch)) continue
    if (sameDocState(stretch.after, stretch.before)) continue
    mine.push(stretch)
  }
  return mine
}

/**
 * C04U (r9): the contiguous own-change run from the first stretch — the
 * reference may only follow changes that left no other dispatch in between.
 * A gap (a person's or another task's dispatch inside the call's waits) ends
 * the run: what follows it is never folded into this work's own state.
 */
function contiguousOwnRun(first: DocStretch, rest: readonly DocStretch[]): DocStretch[] {
  const run = [first]
  for (const stretch of rest) {
    const previous = run[run.length - 1]!
    // adjacency in the journal = no other dispatch in between
    if (stretch.seq !== previous.seq + 1) break
    if (!sameDocState(stretch.before, previous.after)) break
    run.push(stretch)
  }
  return run
}

/**
 * C04U (R9-01): the last contiguous run one request's OWN call dispatched
 * inside a request span — matched on the call identity the receipt carries,
 * never on "the last unclaimed MCP stretch" (a same-body report or a failed
 * request would steal another work's unclaimed evidence that way). A receipt
 * without a call identity adopts nothing; a run of any other call, an untagged
 * dispatch or a same-body write is never evidence.
 */
function ownRunOfCallInSpan(
  journal: readonly DocStretch[],
  spanFrom: number,
  call: unknown,
  claimable: (stretch: DocStretch) => boolean,
): DocStretch[] | undefined {
  // no identity, no evidence — fail-closed
  if (call === undefined || call === null) return undefined
  let last = -1
  for (let index = journal.length - 1; index >= 0; index--) {
    const stretch = journal[index]!
    if (stretch.seq <= spanFrom) break
    if (stretch.tag === undefined || stretch.tag.call !== call) continue
    if (stretch.person || !claimable(stretch)) continue
    if (sameDocState(stretch.after, stretch.before)) continue
    last = index
    break
  }
  if (last < 0) return undefined
  const run = [journal[last]!]
  for (let index = last - 1; index >= 0; index--) {
    const stretch = journal[index]!
    if (stretch.seq <= spanFrom) break
    if (stretch.tag === undefined || stretch.tag.call !== call) break
    if (stretch.person || !claimable(stretch)) break
    if (sameDocState(stretch.after, stretch.before)) break
    if (run[0]!.seq !== stretch.seq + 1) break
    if (!sameDocState(run[0]!.before, stretch.after)) break
    run.unshift(stretch)
  }
  return run
}

/**
 * C04U (r4): whether a work-attributed transaction proves a real body change
 * the reference may follow. Its before-state must equal the reference — a
 * person or other task editing in between keeps the block even when the
 * transaction itself really changed the body (a later success never clears
 * it) — and the body must differ before vs after the transaction: screen-only
 * marks and same-string replacements change nothing.
 */
function provenOwnChange(reference: unknown, before: unknown, after: unknown): boolean {
  return sameDocState(before, reference) && !sameDocState(after, before)
}

function isDocNode(value: unknown): value is ProseMirrorNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ProseMirrorNode).eq === 'function' &&
    (value as ProseMirrorNode).type !== undefined
  )
}

function jsonOf(value: unknown): unknown {
  const holder = value as { toJSON?: () => unknown }
  return typeof holder?.toJSON === 'function' ? holder.toJSON() : value
}

function sameDocState(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (isDocNode(a) && isDocNode(b)) return docWithoutAiMarks(a).eq(docWithoutAiMarks(b))
  return JSON.stringify(jsonOf(a)) === JSON.stringify(jsonOf(b))
}

/** A copied slice without the AI marks: the clipboard carries the text, not the screen. */
export function sliceWithoutAiMarks(slice: Slice): Slice {
  const content = unmarkedFragment(slice.content)
  return content === slice.content ? slice : new Slice(content, slice.openStart, slice.openEnd)
}

/**
 * Which revert policy this document's editor kind follows — the user's policy
 * realignment (2026-11-20, USER_DECISION_POLICY_ALIGNMENT.json) over the
 * maintainer's ADR 0151. A `snapshot` editor (word/DOCX, markdown, HTML,
 * slides, mind map, diagram) takes an earlier turn back WITH every later turn —
 * the button's balloon help warns, the later cards show `reverted` — and never
 * uses the existence of later edits as a refusal reason. An `undo-history`
 * editor (HWP, sheets, PDF, EPUB) only takes the topmost turn back when nothing
 * was edited after it and refuses otherwise (the existing behavior, kept).
 */
export type DocRunRevertPolicy = 'snapshot' | 'undo-history'

/** What one run's card says: the run's changes and where they stand. */
export interface DocsRunChanges {
  /** `partial` = only part of the turn is still in the document (ADR 0151 "일부만 되돌림") */
  state: 'applied' | 'reverted' | 'refused' | 'partial'
  /** blocks the run marked; absent where the marks do not count them (tracked changes) */
  count?: number
}

/** The card's state: an applied run whose roll-back point was released can no longer be taken back. */
export function runChangesState(changes: DocsRunChanges, snapshot: unknown): AiChangesState {
  return changes.state === 'applied' && snapshot === undefined ? 'expired' : changes.state
}

interface RunEntry {
  changes?: DocsRunChanges
  snapshot?: unknown
}

/** Whether a run after this entry is still in the document: rolling this one back takes it too. */
export function hasLaterAppliedRun(entries: readonly RunEntry[], index: number): boolean {
  for (let i = index + 1; i < entries.length; i++) {
    const entry = entries[i]!
    if (entry.changes?.state === 'applied' && entry.snapshot !== undefined) return true
  }
  return false
}

/**
 * The transcript after the document went back to before the run at `index`:
 * that run and every later one are taken back, and their roll-back points now
 * describe discarded futures.
 */
export function afterRollback<T extends RunEntry>(entries: readonly T[], index: number): T[] {
  return entries.map((entry, i) => {
    if (i < index || (!entry.snapshot && entry.changes?.state !== 'applied')) return entry
    return {
      ...entry,
      snapshot: undefined,
      ...(entry.changes?.state === 'applied'
        ? { changes: { ...entry.changes, state: 'reverted' as const } }
        : {}),
    }
  })
}

// ── C04: the document-owned run log ─────────────────────────────────────────
// The built-in panel's log/changes/restore references and the external bridge's
// work receipts load the SAME per-document record. What counts as a change and
// how a restore takes later runs back is the existing policy above — this is
// the store both paths write and the card reads, not a new undo rule (C04U).

/** C03's external work lifetime (six states), kept as the record's work state. */
export type DocRunWorkState =
  'started' | 'changed' | 'completed' | 'failed' | 'cancelled' | 'partially-applied'

/**
 * How the record's restore reference ended. Record expiry (the retention cap
 * released the point) and an app restart (a reloaded record never had one) are
 * separate states — never one "gone" bucket.
 */
export type DocRunRestore = 'live' | 'released' | 'restored'

/** One document-owned record of a work that changed the document. */
export interface DocRunRecord {
  key: string
  /** the document INSTANCE this record belongs to — records never cross documents */
  documentKey: string
  origin: 'builtin' | 'external'
  /** external identity — absent for built-in chat runs */
  runId?: string
  connectionId?: string
  documentId?: string
  /** the external work's lifetime (C03 six states) */
  workState?: DocRunWorkState
  /** real changes that landed across the work's requests (external works) */
  landed?: number
  /** failed requests seen across the work's requests (external works) */
  failed?: number
  changes?: DocsRunChanges
  /** the restore reference: the document from before the work's first change */
  snapshot?: unknown
  /**
   * C04U (R9-02): the journal seq of the work's FIRST proven change — what
   * this record's place in the history AND its restore point both bind to.
   * Never the tool start or the report time: a work whose change lands after
   * another work's is the later record.
   */
  orderSeq?: number
  /** C04U (R9-02): the journal seqs of the changes this record adopted */
  changeSeqs?: number[]
  /**
   * C04U (POLICY-UNDO): the document as this work's own last observed change
   * left it. The later-edit gate compares the live document against this — the
   * work's own mutations never count as later edits.
   */
  ownState?: unknown
  restore: DocRunRestore
}

/** the external receipt fields the log records (structural — the C03 `onRun` seam) */
export interface DocRunReceiptLike {
  runId: string
  connectionId: string
  documentId: string
  changes: number
  state: DocRunWorkState
  /** the C03 registration: recorded for the work's trail — never restore evidence */
  snapshot: unknown
  /**
   * C04U (R9-01): the individual request's call object — the immutable
   * identity the external executor passes from the request to the receipt.
   * Only a real body dispatch tagged with EXACTLY this call is ever this
   * request's change; a receipt without it adopts NOTHING (fail-closed), so
   * no failed/unchanged/completed/cancelled receipt can ever reach another
   * work's unclaimed evidence. The production bridge wiring must carry it —
   * this contract is what forces it.
   */
  dispatch?: unknown
  /**
   * C04U: failed requests of the work (C03's counter), shown on the record.
   * Attribution is never count-based: only the request's own tagged dispatch
   * is its change.
   */
  failures?: number
  /**
   * C04U (r9, 안2): retained for wire compatibility with receipts that carry
   * the bridge's pre-change capture — the log NEVER reads it. A window-spanning
   * binding is not the request's execution span (the reviewer's R7-01) and is
   * never restore evidence.
   */
  changeBinding?: { before: unknown; after: unknown }
}

/** a record reloaded from a stored transcript: the text kept, the restore reference gone */
export interface StoredDocRunRecord {
  key: string
  origin: 'builtin' | 'external'
  runId?: string
  connectionId?: string
  documentId?: string
  changes?: DocsRunChanges
}

export interface DocRunLog {
  records(): readonly DocRunRecord[]
  /**
   * Bind the log to the live document instance (a fixed key, or a live
   * provider like the renderer's document generation). Records of any other
   * document leave with it: a replaced document never shows its cards on the
   * next one, and its restore references are inert there.
   */
  setDocumentKey(key: string | (() => string)): void
  documentKey(): string
  /**
   * The built-in run's tool start places its pending record (or a first change
   * places it with its restore point): its place in the document's history
   * follows its restore point, not its report time.
   */
  beginBuiltin(snapshot?: unknown): DocRunRecord
  /**
   * Re-place the pending record at the latest capture point — called at each
   * tool start until the first change lands (the snapshot is captured right
   * after the start), so a work landing before the capture stays earlier.
   */
  reposition(key: string): void
  /** a run that changed nothing drops its pending record without a trace */
  discard(key: string): void
  /** the built-in run's outcome at run end — and its restore point at first change */
  updateBuiltin(key: string, changes: DocsRunChanges, snapshot?: unknown): void
  /** the CURRENT restore reference, re-read at use time — never a stale copy */
  restoreRef(key: string): unknown
  /** the built-in panel's finished run loads the same record the external path uses */
  loadBuiltin(changes: DocsRunChanges, snapshot: unknown): DocRunRecord
  /** the external bridge's `onRun` seam: every receipt emission of a work */
  observe(receipt: DocRunReceiptLike): void
  /** the existing rollback rule over the log: this record and every later one taken back */
  revert(key: string): void
  /** the card offers the existing restore only while the reference is there */
  canRevert(key: string): boolean
  /**
   * C04U (r5/r6): one document transaction boundary. The editor feed (or a test)
   * reports every doc-changing dispatch with its before/after and whether it
   * opens a new stretch — one synchronous run of dispatches is one stretch,
   * the transaction boundary of one tool's own mutation. `person` marks a
   * stretch a person's input event produced (or tainted). `tag` is the
   * dispatch binding (C04U-r9): the call whose own synchronous mutation
   * segment produced the dispatch, defaulting to the one `runAsOwnDispatch`
   * has active — a stretch mixing tagged and untagged dispatches keeps none.
   */
  noteTransaction(
    before: unknown,
    after: unknown,
    opensStretch: boolean,
    person?: boolean,
    tag?: OwnDispatchTag,
  ): void
  /**
   * C04U (r9, 안2): a tool call reported its change at the tool boundary.
   * `dispatch` is the individual call — the ONLY identity whose tagged
   * stretches are ever this work's own change. The first proven change places
   * the restore point (the state immediately before the work's own change —
   * every earlier edit is inside it and survives the rollback) and the
   * contiguous own run sets the later-edit reference. A call whose dispatch
   * changed nothing (or was never tagged) issues nothing: completion paths
   * and earlier evidence (an undo's alias body) never hand out a restore
   * point.
   */
  noteOwnChange(key: string, before: unknown, dispatch?: unknown): void
  /**
   * C04U: whether the card's automatic full rollback would be refused right
   * now — a human or another task edited the document after the work's own
   * changes, or the record cannot prove the state. Reads only; nothing latches.
   * A `snapshot` editor never refuses (the policy realignment): always false.
   */
  revertBlocked(key: string | undefined, currentDoc: unknown): boolean
  /**
   * C04U: the restore handler's one check-and-refuse, so nothing slips in
   * between. True = the full rollback is refused: the card is latched to the
   * shared `refused` state (its note is the reason) and the caller must not
   * restore. False = no later edits: the existing snapshot restore runs
   * unchanged. A record that cannot prove the state is refused too. A
   * `snapshot` editor never refuses (the policy realignment): always false.
   */
  refuseRevert(key: string | undefined, currentDoc: unknown): boolean
  /**
   * This editor kind's revert policy (ADR 0151 / USER_DECISION_POLICY_ALIGNMENT).
   * The refusal gate is the undo-history policy — the default, fail-closed.
   */
  setRevertPolicy(policy: DocRunRevertPolicy): void
  revertPolicy(): DocRunRevertPolicy
  /** records coming back from a stored transcript: visible history, no restore reference */
  loadStored(records: readonly StoredDocRunRecord[]): void
  subscribe(listener: () => void): () => void
}

export function createDocRunLog(): DocRunLog {
  let entries: DocRunRecord[] = []
  const listeners = new Set<() => void>()
  let seq = 0
  let keyOf: () => string = () => ''
  /**
   * The editor kind's revert policy. Default `undo-history` (fail-closed): the
   * refusal gate below IS that policy, kept as it is; a snapshot-kind editor
   * (the word/DOCX panel) declares `snapshot` and the gate never fires.
   */
  let policy: DocRunRevertPolicy = 'undo-history'
  /**
   * C04U (r5/r6): the transaction stretch journal — the only proof any
   * own-state or restore-point adoption reads: an unproven state is never
   * adopted and a person-tainted stretch is never the work's own change.
   */
  const journal: DocStretch[] = []
  let witness: DocStretch | undefined
  /** C04U (R8-01): monotonic stretch numbering — journal eviction never renumbers */
  let stretchSeq = 0
  /**
   * C04U (r7): one stretch is the restore-point evidence of at most one
   * record. A claimed stretch is never re-adopted — a person's undo can put a
   * body back where an earlier change found it, and the later record must not
   * inherit the earlier run's restore point through the alias.
   */
  const stretchOwner = new WeakMap<DocStretch, string>()
  const claimableBy =
    (key: string) =>
    (stretch: DocStretch): boolean =>
      stretchOwner.get(stretch) === undefined || stretchOwner.get(stretch) === key
  /**
   * C04U (r8): where each work's CALL WINDOW began in the journal — set at
   * `beginBuiltin` (the tool call start) and at every external emission (the
   * next request can only dispatch after the previous one reported). Stretches
   * before it are past evidence and never this call's restore point.
   */
  const workMark = new Map<string, number>()
  /** which document INSTANCE each work was born on (first receipt = work start) */
  const workBorn = new Map<string, string>()
  /** works that ever held a record: once retired, the record is never rebuilt */
  const workRecorded = new Set<string>()
  /**
   * C04U (r9): the stretch sequence at the last receipt emission of ANY work —
   * a new work's first request span starts there (the bridge serializes
   * requests, so the request that emits ran after the previous emission)
   */
  let emissionWatermark = 0
  const notify = (): void => {
    for (const listener of listeners) listener()
  }
  /** every change publishes a new array: subscribers (React state) see it */
  const publish = (next: DocRunRecord[]): void => {
    entries = next
    retain()
    notify()
  }
  /** the record a full rollback would act on — never one of another document */
  const gateEntry = (key: string | undefined): DocRunRecord | undefined =>
    key === undefined
      ? undefined
      : entries.find((entry) => entry.key === key && entry.documentKey === keyOf())
  /**
   * C04U (R9-02): the entries with `entry` at its ORDER place — just before
   * the first record whose first change landed later (or at the end). The
   * record's place in the history follows its restore point, so a revert at
   * any index takes back exactly the records whose changes came after it.
   */
  const placedAtOrder = (entry: DocRunRecord): DocRunRecord[] => {
    const rest = entries.filter((other) => other.key !== entry.key)
    let at = rest.length
    if (entry.orderSeq !== undefined) {
      const later = rest.findIndex(
        (other) => other.orderSeq !== undefined && other.orderSeq > entry.orderSeq!,
      )
      if (later >= 0) at = later
    }
    return [...rest.slice(0, at), entry, ...rest.slice(at)]
  }
  /**
   * C04U (R9-02): what the record's own surviving changes (seq < limit) left
   * behind — the reference a partially-taken-back record keeps. The journal is
   * the only store of the stretch states; a missing stretch fails closed.
   */
  const survivingAfter = (record: DocRunRecord, limit: number): unknown => {
    const kept = (record.changeSeqs ?? []).filter((seq) => seq < limit)
    if (kept.length === 0) return undefined
    return journal.find((stretch) => stretch.seq === Math.max(...kept))?.after
  }
  /** the chat-retention policy over the log: the newest points survive, the text stays */
  const retain = (): void => {
    let kept = 0
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!
      if (entry.snapshot === undefined) continue
      kept++
      if (kept > MAX_ROLLBACK_SNAPSHOTS) {
        // released, not deleted: the card shows the run as expired from here
        entries[i] = { ...entry, snapshot: undefined, ownState: undefined, restore: 'released' }
      }
    }
    if (entries.length > MAX_CHAT_ENTRIES) {
      entries = entries.slice(entries.length - MAX_CHAT_ENTRIES)
    }
  }
  return {
    records: () => entries,
    setDocumentKey(key) {
      keyOf = typeof key === 'string' ? () => key : key
      const current = keyOf()
      publish(entries.filter((entry) => entry.documentKey === current))
    },
    documentKey: () => keyOf(),
    beginBuiltin(snapshot) {
      // C04U (r9, 안2): the tool call start only places the pending record.
      // Restore evidence is issued EXCLUSIVELY at the dispatch-boundary proof
      // (`noteOwnChange`) — completion paths and registered snapshots never
      // publish one: without the proof it may predate edits a rollback would
      // wipe (the reviewer's "완료 쪽의 무경계 대체 분기에서도 증거 없이 복원점을
      // 발행하지 않는다")
      void snapshot
      const key = `builtin:${++seq}`
      // the call window for this key's later spans starts HERE
      workMark.set(key, stretchSeq)
      const record: DocRunRecord = {
        key,
        documentKey: keyOf(),
        origin: 'builtin',
        // pending until the first change lands: no card claims a change yet
        ...(snapshot !== undefined ? { changes: { state: 'applied' } } : {}),
        restore: 'live',
      }
      publish([...entries, record])
      return record
    },
    reposition(key) {
      const index = entries.findIndex((entry) => entry.key === key)
      // C04U (r9): each tool call opens a NEW span — every call start moves the
      // boundary, not only a new record's first one (the reviewer's "개별 도구
      // 호출마다 시작 경계를 갱신")
      workMark.set(key, stretchSeq)
      if (index < 0 || index === entries.length - 1) return
      const entry = entries[index]!
      // C04U (R9-02): a record whose first change already placed it keeps its
      // ORDER place — only a pending record moves to the capture tail
      if (entry.orderSeq !== undefined) return
      // C04U: a tool start is not a proven own change — the reference stays put
      publish([...entries.filter((_, i) => i !== index), entry])
    },
    discard(key) {
      const index = entries.findIndex((entry) => entry.key === key)
      if (index < 0) return
      publish(entries.filter((_, i) => i !== index))
    },
    updateBuiltin(key, changes, snapshot) {
      // C04U (r9, 안2): the closing update never issues restore evidence — the
      // dispatch-boundary proof (`noteOwnChange`) is the only builtin source.
      // The snapshot parameter is the caller's receipt, not evidence
      void snapshot
      publish(
        entries.map((entry) => {
          if (entry.key !== key) return entry
          // C04U: a settled card is final — a late closing update never
          // un-refuses or un-reverts it, and a late placement call never
          // revives a settled record's restore point or reference. A released
          // or restored record is settled too: its card shows its final state
          const settled =
            entry.changes?.state === 'refused' ||
            entry.changes?.state === 'reverted' ||
            entry.restore !== 'live'
          return {
            ...entry,
            ...(settled ? {} : { changes }),
          }
        }),
      )
    },
    restoreRef(key) {
      return entries.find((entry) => entry.key === key && entry.documentKey === keyOf())?.snapshot
    },
    loadBuiltin(changes, snapshot) {
      // C04U (r9, 안2): the completion-side load issues NO restore evidence —
      // the dispatch-bound proof (`noteOwnChange`) is the only builtin source.
      // The snapshot parameter is the caller's receipt (the registered node),
      // never evidence: fail-closed, a record without a proof has no reference
      // (the reviewer's "완료 쪽의 무경계 대체 분기에서도 증거 없이 복원점을
      // 발행하지 않는다")
      void snapshot
      const key = `builtin:${++seq}`
      const record: DocRunRecord = {
        key,
        documentKey: keyOf(),
        origin: 'builtin',
        changes,
        restore: 'live',
      }
      publish([...entries, record])
      return record
    },
    observe(receipt) {
      const key = `external:${receipt.connectionId}\u0000${receipt.runId}`
      // P0: the work's document INSTANCE is bound at its first receipt (work
      // start). A late receipt of a replaced document — a teardown cancel with
      // a positive count, say — never loads on the next one.
      const born = workBorn.get(key)
      if (born !== undefined && born !== keyOf()) return
      workBorn.set(key, born ?? keyOf())
      // C04U (r9, 안2): this emission closes the previous request's span — the
      // request that just reported ran between the previous boundary and here
      // (the span since the previous receipt is NOT the request's execution
      // span for adoption purposes: only the request's own tagged dispatch is)
      const spanFrom = workMark.get(key) ?? emissionWatermark
      workMark.set(key, stretchSeq)
      emissionWatermark = stretchSeq
      // the request's own dispatch run — the contiguous run of stretches THIS
      // request's call tagged inside the span (the call identity the receipt
      // carries, R9-01). Untagged dispatches (native menus, person input),
      // other works' runs and a receipt without its own call identity are
      // never evidence, whatever window they sit in
      const run = ownRunOfCallInSpan(journal, spanFrom, receipt.dispatch, claimableBy(key))
      const claimRun = (): void => {
        for (const stretch of run ?? []) stretchOwner.set(stretch, key)
      }
      const index = entries.findIndex((entry) => entry.key === key)
      if (index < 0) {
        // only a confirmed work appears: reads, dry-runs and works that never
        // changed the document leave no record and no card
        if (receipt.changes <= 0) return
        // a work that once held a record never gets a second one: whatever
        // retired the record (the retention cap pushing it out, a replaced
        // document) retired its restore point with it, and a late receipt —
        // carrying the C03 snapshot along — must not revive an expired point
        if (workRecorded.has(key)) return
        workRecorded.add(key)
        // C04U (r9, 안2): the restore point binds to the request's REAL BODY
        // DISPATCH — the state immediately before its own first change (every
        // earlier edit is inside it and survives the rollback). A same-string
        // replace (reported change, unchanged body), a failed request's
        // registration or a span full of foreign edits issues NO restore
        // point: the rollback can never delete those edits (the reviewer's
        // "해당 요청의 실제 본문 dispatch에 복원점을 결속한다")
        const placed =
          run !== undefined
            ? {
                snapshot: run[0]!.before,
                ownState: run[run.length - 1]!.after,
                // R9-02: the record's place binds to the first proven change
                orderSeq: run[0]!.seq,
                changeSeqs: run.map((stretch) => stretch.seq),
              }
            : {}
        claimRun()
        publish(
          placedAtOrder({
            key,
            documentKey: keyOf(),
            origin: 'external',
            runId: receipt.runId,
            connectionId: receipt.connectionId,
            documentId: receipt.documentId,
            workState: receipt.state,
            landed: receipt.changes,
            failed: receipt.failures ?? 0,
            changes: { state: 'applied' },
            ...placed,
            restore: 'live',
          }),
        )
        return
      }
      const existing = entries[index]!
      // the work lifetime moves; the restore point never does (it is the work's
      // single pre-change point) and a released/reverted one is never resurrected
      // C04U (r9, 안2): the reference advances only along the request's own
      // contiguous dispatch run continuing exactly from it — a gap (a person's
      // or another task's dispatch in between) keeps the block exactly as it
      // is (fail-closed), and count growth or success reports alone never do
      const updated: DocRunRecord = {
        ...existing,
        workState: receipt.state,
        landed: receipt.changes,
        failed: receipt.failures ?? 0,
      }
      if (
        run !== undefined &&
        updated.ownState !== undefined &&
        updated.snapshot !== undefined &&
        updated.changes?.state === 'applied' &&
        updated.restore === 'live'
      ) {
        let current: unknown = updated.ownState
        const consumed: DocStretch[] = []
        for (const stretch of run) {
          if (!provenOwnChange(current, stretch.before, stretch.after)) break
          current = stretch.after
          consumed.push(stretch)
        }
        // C04U (R10-01): attribution is not advancement — every exactly-tagged
        // real change this call made is the work's own recorded seq whether or
        // not the reference could follow it; the gap block above stays
        const attributed = run.filter((s) => !(updated.changeSeqs ?? []).includes(s.seq))
        if (attributed.length > 0) {
          for (const stretch of attributed) stretchOwner.set(stretch, key)
          updated.changeSeqs = [...(updated.changeSeqs ?? []), ...attributed.map((s) => s.seq)]
        }
        if (consumed.length > 0) updated.ownState = current
      }
      publish(entries.map((entry, i) => (i === index ? updated : entry)))
    },
    revert(key) {
      const index = entries.findIndex((entry) => entry.key === key && entry.documentKey === keyOf())
      if (index < 0) return
      // C04U (R9-02): the restored point is the state just before the target's
      // FIRST change — everything at or after that seq is taken back. A record
      // whose adopted changes STRADDLE the point keeps its earlier ones and is
      // partially taken back (`partial` — ADR 0151 "일부만 되돌림"). C04U-R11-02:
      // the card state follows the BODY, decided by the record's own adopted
      // seqs against the point — never by its place in the list: a record whose
      // adopted changes are ALL at or after the point is wholly taken back
      // (`reverted`), including a card an EARLIER revert already left `partial`
      // whose remaining changes this restore wipes. A settled card (reverted /
      // refused) never changes again (종결 기록 비부활). Records ordered after
      // the target are wholly taken back with their restore points discarded
      // (afterRollback). Body and card states move together
      const limit = entries[index]!.orderSeq
      publish(
        afterRollback(entries, index).map((entry) => {
          const seqs = entry.changeSeqs ?? []
          const state = entry.changes?.state
          if (
            limit !== undefined &&
            entry.changes !== undefined &&
            seqs.length > 0 &&
            (state === 'applied' || state === 'partial')
          ) {
            const kept = seqs.filter((seq) => seq < limit)
            if (kept.length === 0) {
              // every change this record made is inside the restore scope:
              // wholly taken back — the wiped future keeps no reference
              return {
                ...entry,
                snapshot: undefined,
                changes: { ...entry.changes, state: 'reverted' as const },
                ownState: undefined,
              }
            }
            if (kept.length < seqs.length) {
              return {
                ...entry,
                changes: { ...entry.changes, state: 'partial' as const },
                // what its own surviving changes left behind — fail-closed
                // (no reference) when the journal no longer holds it
                ownState: survivingAfter(entry, limit),
              }
            }
          }
          // C04U: a taken-back or discarded future needs no document reference
          return entry.snapshot === undefined && entry.ownState !== undefined
            ? { ...entry, ownState: undefined }
            : entry
        }),
      )
    },
    canRevert(key) {
      const entry = entries.find((record) => record.key === key)
      return (
        entry !== undefined &&
        entry.documentKey === keyOf() &&
        entry.changes?.state === 'applied' &&
        entry.snapshot !== undefined
      )
    },
    setRevertPolicy(next) {
      policy = next
    },
    revertPolicy: () => policy,
    noteTransaction(before, after, opensStretch, person = false, tag = activeDispatchTag) {
      if (!opensStretch && witness !== undefined) {
        witness.after = after
        witness.person = witness.person || person
        // C04U (r9): a stretch mixing tagged and untagged dispatches (or two
        // different calls) keeps no binding — an unproven stretch is never
        // evidence
        if (witness.tag !== tag) witness.tag = undefined
        return
      }
      const stretch: DocStretch = {
        before,
        after,
        person,
        ...(tag !== undefined ? { tag } : {}),
        seq: ++stretchSeq,
      }
      journal.push(stretch)
      if (journal.length > MAX_STRETCH_JOURNAL) {
        journal.shift()
        // C04U (R8-01): window marks are monotonic sequence numbers, so
        // eviction never renumbers them (index marks went stale here and
        // stopped normal calls from issuing restore points)
      }
      witness = stretch
    },
    noteOwnChange(key, before, dispatch) {
      const entry = gateEntry(key)
      // only a record that can still be restored keeps a reference: a refusal
      // or a released restore point is final and never read again
      if (entry === undefined) return
      if (entry.restore !== 'live') return
      if (entry.changes?.state === 'refused' || entry.changes?.state === 'reverted') return
      // C04U (r9, 안2): no dispatch binding, no evidence — fail-closed
      if (before === undefined || before === null || dispatch === undefined) return
      // this call's own proven changes — the ONLY restore evidence there is
      const mine = ownDispatchStretches(journal, dispatch, claimableBy(key))
      if (mine.length === 0) return
      const run = contiguousOwnRun(mine[0]!, mine.slice(1))
      if (entry.snapshot === undefined) {
        // the first proven change PLACES the restore point — the state
        // immediately before the work's own change. Every earlier edit
        // (person input, ribbon, native menus, other works) is inside it and
        // survives the rollback
        for (const stretch of run) stretchOwner.set(stretch, key)
        publish(
          placedAtOrder({
            ...entry,
            snapshot: run[0]!.before,
            ownState: run[run.length - 1]!.after,
            // R9-02: the record's place binds to the first proven change
            orderSeq: run[0]!.seq,
            // R10-01: attribution covers the whole call's real changes
            changeSeqs: mine.map((stretch) => stretch.seq),
          }),
        )
        return
      }
      // C04U (r9): the reference advances only along changes that continue
      // exactly from it — a body left identical, a missing binding or a gap
      // (a person's or another task's dispatch in between) keeps the block
      // exactly as it is
      const reference = entry.ownState
      if (reference === undefined) return
      let current: unknown = reference
      const consumed: DocStretch[] = []
      for (const stretch of run) {
        if (!provenOwnChange(current, stretch.before, stretch.after)) break
        current = stretch.after
        consumed.push(stretch)
      }
      // C04U (R10-01): attribution is not advancement — the work's own
      // exactly-tagged real changes are recorded as its seqs whether or not
      // the reference could follow the gap; the gap block above stays
      const attributed = mine.filter((s) => !(entry.changeSeqs ?? []).includes(s.seq))
      if (consumed.length === 0 && attributed.length === 0) return
      for (const stretch of attributed) stretchOwner.set(stretch, key)
      publish(
        entries.map((record) =>
          record.key === entry.key
            ? {
                ...record,
                ...(consumed.length > 0 ? { ownState: current } : {}),
                changeSeqs: [...(record.changeSeqs ?? []), ...attributed.map((s) => s.seq)],
              }
            : record,
        ),
      )
    },
    revertBlocked(key, currentDoc) {
      // the policy realignment: a snapshot-kind editor cascades with a warning
      // and never refuses — the later-edit gate is the undo-history policy
      if (policy === 'snapshot') return false
      const entry = gateEntry(key)
      if (entry === undefined) return true
      if (entry.changes?.state === 'refused') return true
      if (entry.changes?.state !== 'applied' || entry.snapshot === undefined) return false
      return documentChangedSince(currentDoc, entry.ownState)
    },
    refuseRevert(key, currentDoc) {
      // the policy realignment: a snapshot-kind editor never refuses on later
      // edits — its rollback cascades (the tooltip warns; the later cards show
      // `reverted`) and the existing restore runs unchanged
      if (policy === 'snapshot') return false
      const entry = gateEntry(key)
      // fail-closed, like the HWP sibling that offers no revert when it cannot
      // read the change count: a record that cannot prove the state never restores
      if (entry === undefined) return true
      if (entry.changes?.state === 'refused') return true
      if (entry.changes?.state !== 'applied' || entry.snapshot === undefined) return true
      if (!documentChangedSince(currentDoc, entry.ownState)) return false
      // latch the refusal in one go: from here the card shows the shared
      // `refused` note — the reason — and offers no restore
      publish(
        entries.map((record) =>
          record.key === entry.key
            ? {
                ...record,
                changes: { ...record.changes, state: 'refused' as const },
                // the refusal is final: the document reference is no longer read
                ownState: undefined,
              }
            : record,
        ),
      )
      return true
    },
    loadStored(records) {
      const next = [...entries]
      for (const record of records) {
        workRecorded.add(record.key)
        const stored: DocRunRecord = {
          ...record,
          documentKey: keyOf(),
          snapshot: undefined,
          // C04U: a restored record can never be reverted again — the document
          // reference is released with its restore point
          ownState: undefined,
          restore: 'restored',
        }
        const index = next.findIndex((entry) => entry.key === stored.key)
        if (index >= 0) next[index] = stored
        else next.push(stored)
      }
      publish(next)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/** The one document-owned log of this renderer (= this document's tab). */
let sharedDocRunLog: DocRunLog | null = null

export function documentRunLog(): DocRunLog {
  sharedDocRunLog ??= createDocRunLog()
  return sharedDocRunLog
}

/** tests: the next document starts with an empty log */
export function resetDocumentRunLog(): void {
  sharedDocRunLog = null
}

/** the ready-made `onRun` seam: the external bridge's receipts load the shared log */
export function observeDocumentRun(receipt: DocRunReceiptLike): void {
  documentRunLog().observe(receipt)
}

/**
 * C04U (r5): the editor's transactions become the log's stretch feed. One
 * synchronous run of dispatches is one stretch (a tool's own mutation lands in
 * one run — JavaScript cannot interleave a person's input into it); the next
 * task starts a new stretch. This is the proof source of every own-state
 * adoption, so the panel wires it before any work can run.
 */
export function attachDocTransactionFeed(editor: Editor, log: DocRunLog): () => void {
  let lastDoc: unknown = editor.state.doc
  let open = true
  // C04U (r6): person provenance — the transaction's origin attributes the
  // change, never the screen marks. A person's edit dispatches during its
  // input event's own task (keydown/beforeinput/composition/paste/drop/cut on
  // the editor DOM); a tool's mutation dispatches in none of them.
  let personTask = false
  const personEvent = (): void => {
    personTask = true
    queueMicrotask(() => {
      personTask = false
    })
  }
  const personEvents = [
    'beforeinput',
    'input',
    'compositionupdate',
    'compositionend',
    'paste',
    'drop',
    'cut',
    'keydown',
    // C04U (r7): the person acts through the whole app UI — ribbon buttons,
    // menus and dialogs dispatch outside the editor DOM; a document-level
    // capture listener marks their task as the person's exactly like the
    // editor's own input events
    'click',
    'pointerdown',
    'dblclick',
  ]
  // the listeners live on the document (capture), so teardown never reads a
  // destroyed editor's `view` (ai-context-gate's notice unmounted that way)
  for (const type of personEvents) document.addEventListener(type, personEvent, true)
  const onTransaction = ({ transaction }: { transaction: Transaction }): void => {
    const before = lastDoc
    // the real state after the dispatch — appended transactions included
    // (C04U-R5-03: the root transaction's doc alone misses them)
    const after = editor.state.doc
    lastDoc = after
    if (after === before) return
    // marks-only applications are transparent: the tool's own mark clearing is
    // part of its stretch, and no content change ever hides inside one
    if (sameDocState(before, after)) return
    const opensStretch = open
    open = false
    // one synchronous run of dispatches is one stretch (C04U-R5-01): a
    // microtask boundary ends the run exactly, and a person's input is its own
    // task — it can never join the tool's run whatever the task ordering
    queueMicrotask(() => {
      open = true
    })
    // C04U (r7): the person's non-DOM actions carry their own provenance —
    // the ribbon's ops transactions say `source: 'ui'` and history undo/redo
    // carries the history plugin's meta. None of them is ever the tool's own.
    const opsMeta = transaction.getMeta('docsOps') as { source?: string } | undefined
    const person =
      personTask ||
      transaction.getMeta('uiEvent') !== undefined ||
      opsMeta?.source === 'ui' ||
      transaction.getMeta('history$') !== undefined
    log.noteTransaction(before, after, opensStretch, person)
  }
  editor.on('transaction', onTransaction)
  return () => {
    editor.off('transaction', onTransaction)
    for (const type of personEvents) document.removeEventListener(type, personEvent, true)
  }
}

/** how many transaction stretches the journal keeps (an older chain falls off — fail-closed) */
const MAX_STRETCH_JOURNAL = 128
