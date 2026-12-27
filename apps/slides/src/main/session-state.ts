/**
 * Shared main-process state for GenOffice Slides, extracted from slides-main.ts so
 * the IPC modules (slides-main, ai-ipc, presenter-show) can share it:
 * per-renderer sessions, snapshot undo/redo history, runtime paths, window
 * references, and RenderSlide rebuild helpers.
 */
import { BrowserWindow, webContents } from 'electron'
import type { WebContents } from 'electron'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { RecoveryIdentity, SaveDiskState } from '@genoffice/electron-utils'
import {
  materializeSlide,
  parseClrMap,
  parseTheme,
  resolveSchemeColor,
  type OpenedPptx,
  type Slide,
  type SlideElement,
  type TextElement,
} from '@genoffice/pptx-engine'
import {
  buildRenderSlide,
  type FontMetricsProvider,
  type RenderSlide,
} from '@genoffice/pptx-render'
import { createSystemFontMetrics, resetFontRegistry } from './fonts'
import { tiffToPng } from './tiff-decode'
import { neutralizeJpegOrientation } from './jpeg-orientation'
import { displayMime } from './media-mime'
import type { SlideUpdate } from '../shared/ipc'

export interface RuntimePaths {
  preloadPath: string
  rendererDevUrl?: string | undefined
  rendererFilePath?: string | undefined
  /** Shell router used to open exported PDFs in a new GenOffice tab. */
  openGeneratedPath?: (path: string) => boolean
  /**
   * Project folders (spec 6): the folder an untitled document's save dialog
   * opens in for this view, or null for the default save folder.
   */
  newDocumentDir?: (webContentsId: number) => Promise<string | null>
  /**
   * Project folders (spec 6): write a new deck the AI made for this view into
   * the project its panel chose (the shell picks the folder and a free name,
   * never over a file); resolves to the path written, or null without a project.
   */
  writeNewDocument?: (
    webContentsId: number,
    fileName: string,
    bytes: Uint8Array,
  ) => Promise<string | null>
}

export const runtime: RuntimePaths = {
  preloadPath: join(__dirname, '../preload/index.js'),
  rendererDevUrl: process.env.ELECTRON_RENDERER_URL,
  rendererFilePath: join(__dirname, '../renderer/index.html'),
}

export function configureSlidesRuntime(paths: RuntimePaths): void {
  runtime.preloadPath = paths.preloadPath
  runtime.rendererDevUrl = paths.rendererDevUrl
  runtime.rendererFilePath = paths.rendererFilePath
  runtime.openGeneratedPath = paths.openGeneratedPath
  runtime.newDocumentDir = paths.newDocumentDir
  runtime.writeNewDocument = paths.writeNewDocument
}

// One session per renderer process (standalone window or shell tab), keyed by webContents.id
export interface Session {
  path: string
  opened: OpenedPptx
  fitWidthPx: number
  undoStack: HistorySnapshot[]
  redoStack: HistorySnapshot[]
  /** Split-view save guard (@genoffice/electron-utils/save-conflict): the disk
   *  snapshot of `path` this deck last read or wrote. Recorded at open and
   *  after every successful save. */
  diskState?: SaveDiskState
  /** The deck was opened from a password-protected file: every write of it
   *  (save, Save As, recovery copy, AI draft) is re-encrypted with this
   *  password. Held in memory only. */
  password?: string
  /** Nested history transaction used to collapse an AI tool/run into one undo step. */
  historyBatch?: {
    depth: number
    undoStart: number
    before: HistorySnapshot
  }
  /** Rollback points for the AI panel's Snapshots list, keyed by id (one per AI run that edited the deck). */
  aiSnapshots?: Map<number, HistorySnapshot>
  /** Work-unit change receipts keyed by their native rollback point id (see registerChangeReceipt). */
  changeReceipts?: Map<number, ChangeReceipt>
  /** Edits that only touch archive entries (notes/comments; element-level dirty cannot detect them), reset after save */
  metaDirty?: boolean
  /** An untitled copy (a skill template's, spec 5.7): its first save asks where instead of using the drafts folder */
  askPathOnFirstSave?: boolean
  /** the file name that first save suggests */
  firstSaveName?: string | undefined
  /**
   * The crash-recovery copy of a deck without a path: an untitled deck's own
   * slot (made on its first copy), or the copy it was restored from (an
   * untitled copy, or a file copy whose original is missing). Dropped once the
   * deck is saved to a path.
   */
  recoveryId?: RecoveryIdentity
  /** Monotonic count of metaDirty transitions, so a save can tell a notes/comments
      edit committed while its write was streaming from one the write carried. */
  metaRev?: number
  /** Transform preview gesture in progress (the first preview already pushed an undo snapshot; later previews/final commit do not) */
  transformPreview?: boolean
  /** Redo stack as it was before the preview gesture's pushHistory cleared it; a cancel puts it back */
  previewRedo?: HistorySnapshot[]
  /** The part currently edited in master view (exception to the fidelity rule: only that part is written back) */
  masterEdit?: { partPath: string; slide: Slide } | null
  /** A history-state notification is already queued for this session (coalesces per task) */
  historyNotifyScheduled?: boolean
  /** A deck-changed broadcast is already queued for this session (coalesces per task) */
  deckBroadcastScheduled?: boolean
  /** One entry per queued edit; null requires a full resync, otherwise patches coalesce. */
  deckBroadcastUpdates?: Array<SlideUpdate | null>
  /** Monotonic sequence of the last journaled op entry (collab groundwork) */
  opSeq?: number
  /** Applied-op journal, capped ring — the attachment point for a future sync transport */
  opLog?: OpLogEntry[]
}
export const sessions = new Map<number, Session>()

/** Flag an archive-only edit (notes/comments) and advance the save-snapshot counter. */
export function markMetaDirty(session: Session): void {
  session.metaDirty = true
  session.metaRev = (session.metaRev ?? 0) + 1
}

// ── Op journal (collab groundwork) ──────────────────────────────────────
// Every applied transaction appends its records here in order. Snapshot restores
// (undo/redo/AI rollback) append a `reset` marker instead of inverse entries: a
// consumer that cannot invert must full-resync past one. Payloads (e.g. picture
// bytes) are kept verbatim; content-addressing them is the transport layer's job.
export interface OpLogEntry {
  seq: number
  source: 'edit' | 'batch' | 'script' | 'generate' | 'reset'
  ops: Array<{ op: { op: string; [k: string]: unknown }; slideId?: string; created?: string[] }>
}
const OP_LOG_MAX = 200

export function journalOps(
  session: Session,
  source: Exclude<OpLogEntry['source'], 'reset'>,
  records: Array<{
    op: { op: string; [k: string]: unknown }
    slideId?: string
    created?: string[]
  }>,
): void {
  if (records.length === 0) return
  const seq = (session.opSeq = (session.opSeq ?? 0) + 1)
  const log = (session.opLog ??= [])
  log.push({
    seq,
    source,
    ops: records.map((r) => ({
      op: r.op,
      ...(r.slideId ? { slideId: r.slideId } : {}),
      ...(r.created ? { created: r.created } : {}),
    })),
  })
  while (log.length > OP_LOG_MAX) log.shift()
}

// ── Undo/redo (snapshot-based) ─────────────────────────────────────────
// The document's source of truth lives in the main process (deck.slides mutated in place +
// archive.entries surgery), so history lives here too: snapshot both before every edit.
// slides needs a deep copy (elements are mutated in place); entries only needs a shallow Map
// copy (byte Buffers are never mutated in place, only replaced wholesale).
export interface HistorySnapshot {
  slides: Slide[]
  entries: Map<string, Uint8Array>
  size: { cx: number; cy: number }
  /** archive-only edits (notes, theme) flag the session, so undo must restore that too */
  metaDirty: boolean
}
const MAX_HISTORY = 50

function trimHistory(stack: HistorySnapshot[]): void {
  while (stack.length > MAX_HISTORY) stack.shift()
}

export function takeSnapshot(session: Session): HistorySnapshot {
  return {
    slides: structuredClone(session.opened.deck.slides),
    entries: new Map(session.opened.archive.entries),
    size: { ...session.opened.deck.size },
    metaDirty: !!session.metaDirty,
  }
}

// slides must be deep-copied: restoreSnapshot hands them to the live deck, which mutates in place
function cloneSnapshot(snap: HistorySnapshot): HistorySnapshot {
  return {
    slides: structuredClone(snap.slides),
    entries: new Map(snap.entries),
    size: { ...snap.size },
    metaDirty: snap.metaDirty,
  }
}

/**
 * Tell the renderer whether undo/redo have anything to apply (drives the QAT
 * button gray states). Deferred with setImmediate so no-op handlers that push
 * a snapshot and then pop it back in the same turn report the settled state,
 * and multiple stack changes per turn coalesce into one message.
 */
export function scheduleHistoryNotify(session: Session): void {
  if (session.historyNotifyScheduled) return
  session.historyNotifyScheduled = true
  setImmediate(() => {
    session.historyNotifyScheduled = false
    pruneMediaSources(session)
    // A shared session (second window on the same file, presenter audience) has
    // several attached webContents; the undo/redo button states change for all.
    for (const id of attachedIds(session)) {
      webContents.fromId(id)?.send('slides:history-changed', {
        canUndo: session.undoStack.length > 0,
        canRedo: session.redoStack.length > 0,
      })
    }
  })
}

/** webContents ids currently mapped to this session (aliased entries included). */
export function attachedIds(session: Session): number[] {
  const ids: number[] = []
  for (const [id, s] of sessions) if (s === session) ids.push(id)
  return ids
}

/**
 * View-only attachments (presenter audience windows). They receive broadcasts
 * but cannot save, so they must not count as "someone still holds this
 * document" in close guards.
 */
export const viewerWcIds = new Set<number>()

/** Attached windows that can actually edit/save the session. */
export function editorAttachedIds(session: Session): number[] {
  return attachedIds(session).filter((id) => !viewerWcIds.has(id))
}

/**
 * Push the session's current render state to every attached window (coalesced
 * per task, like scheduleHistoryNotify, so it fires after the handler's own
 * post-processing). No-op for the ordinary single-window session; with a second
 * window on the same file this is what makes one side's edit appear on the
 * other. The originating window applies its handler's return value and simply
 * receives the same state again.
 */
export function scheduleDeckBroadcast(session: Session): void {
  ;(session.deckBroadcastUpdates ??= []).push(null)
  if (session.deckBroadcastScheduled) return
  session.deckBroadcastScheduled = true
  setImmediate(() => {
    session.deckBroadcastScheduled = false
    const updates = session.deckBroadcastUpdates ?? []
    session.deckBroadcastUpdates = undefined
    const ids = attachedIds(session)
    if (ids.length < 2) return
    const last = updates.at(-1)
    const partial = last && updates.every((update) => update !== null)
    const changed = new Map<string | undefined, RenderSlide>()
    if (partial) {
      for (const update of updates) {
        for (const slide of update!.slides) changed.set(slide.partPath, slide)
      }
    }
    const payload = {
      ...(partial ? { order: last.order } : {}),
      slides: partial
        ? [...changed.values()].filter((s) => last.order.includes(s.partPath!))
        : buildAllRenderSlides(session.opened, session.fitWidthPx),
      size: { cx: session.opened.deck.size.cx, cy: session.opened.deck.size.cy },
    }
    for (const id of ids) webContents.fromId(id)?.send('slides:deck-changed', payload)
  })
}

/** Call before an edit operation: push onto the undo stack and clear the redo stack. */
export function pushHistory(session: Session): void {
  session.undoStack.push(takeSnapshot(session))
  trimHistory(session.undoStack)
  session.redoStack = []
  scheduleHistoryNotify(session)
}

/** Begin a nestable transaction. Individual edit handlers keep their normal rollback behavior. */
export function beginHistoryBatch(session: Session): void {
  if (session.historyBatch) {
    session.historyBatch.depth += 1
    return
  }
  session.historyBatch = {
    depth: 1,
    undoStart: session.undoStack.length,
    before: takeSnapshot(session),
  }
}

/**
 * End a transaction and collapse every successful edit since begin into the pre-transaction
 * snapshot. Failed/no-op handlers can continue popping their own snapshots safely.
 * Returns the pre-transaction snapshot when the outermost end collapsed real edits (null otherwise),
 * so the caller can register it as an AI-panel rollback point.
 */
export function endHistoryBatch(session: Session): HistorySnapshot | null {
  const batch = session.historyBatch
  if (!batch) return null
  batch.depth -= 1
  if (batch.depth > 0) return null
  session.historyBatch = undefined
  if (session.undoStack.length <= batch.undoStart) return null
  session.undoStack.splice(batch.undoStart)
  session.undoStack.push(batch.before)
  trimHistory(session.undoStack)
  scheduleHistoryNotify(session)
  return batch.before
}

/** Preserve the old deck and its history when AI replaces the entire presentation. */
export function carryHistoryForReplacement(
  previous: Session | undefined,
  replacement: Session,
): void {
  if (!previous) return
  pushHistory(previous)
  replacement.undoStack = previous.undoStack
  replacement.redoStack = previous.redoStack
  replacement.historyBatch = previous.historyBatch
  replacement.aiSnapshots = previous.aiSnapshots
  replacement.changeReceipts = previous.changeReceipts
  scheduleHistoryNotify(replacement)
}

const MAX_AI_SNAPSHOTS = 20
let nextAiSnapshotId = 1

/**
 * Register a rollback point (stored as its own copy; `snap` typically also sits on the undo stack).
 * The ring keeps the newest MAX_AI_SNAPSHOTS points: when one is crowded out its
 * full document copy is dropped (never retained) and its change card settles
 * 'expired' — the card itself is never deleted (F02).
 */
export function registerAiSnapshot(session: Session, snap: HistorySnapshot): number {
  const map = (session.aiSnapshots ??= new Map())
  const id = nextAiSnapshotId++
  map.set(id, cloneSnapshot(snap))
  while (map.size > MAX_AI_SNAPSHOTS) {
    const evicted = map.keys().next().value as number
    map.delete(evicted) // the evicted full document copy goes with the ring entry
    expireEvictedPoint(session, evicted)
  }
  return id
}

/**
 * A rollback point that leaves the ring takes its document copy with it but
 * never its change card: the card stays visible and settles 'expired' the moment
 * its point is evicted (whether crowded out by run-level snapshots or by later
 * receipt registrations), so the panel shows it as expired instead of losing it.
 * A card already settled 'reverted' keeps that state — taken back by a restore
 * and expired are different outcomes and never overwrite each other.
 *
 * Residual undo/redo alignment, documented only (user policy unchanged): expiry
 * touches neither history stack. The undo/redo stacks keep their own copies
 * under their own MAX_HISTORY policy, so an expired rollback point leaves the
 * user's undo steps intact, and a plain ⌘Z undo settles no card the way a
 * restore does. That misalignment is residual and deliberate here.
 */
function expireEvictedPoint(session: Session, id: number): void {
  const receipt = session.changeReceipts?.get(id)
  if (receipt?.state === 'applied') receipt.state = 'expired'
}

/** Roll the deck back to a registered AI snapshot; the pre-rollback state becomes one undo step. */
export function restoreAiSnapshot(session: Session, id: number): boolean {
  const snap = session.aiSnapshots?.get(id)
  if (!snap) return false
  // Strict ownership of settled points: a receipt that already settled ('reverted'
  // / 'expired') never replays — even a stale ring entry must not revive content
  // a restore already took back.
  const receipt = session.changeReceipts?.get(id)
  if (receipt && receipt.state !== 'applied') return false
  pushHistory(session)
  restoreSnapshot(session, snap)
  session.aiSnapshots?.delete(id)
  settleRestoredPoint(session, id)
  return true
}

/**
 * Unified restore bookkeeping at the trusted local snapshot seam: whichever
 * restore entry point (the native `slides:ai-snapshot-restore` handler or
 * `restoreChangeReceipt`) consumes a rollback point, the same bookkeeping runs —
 * the restored work unit and every work unit after it are wholly taken back, so
 * their receipts settle 'reverted' (card state follows the body), and every
 * later rollback point is superseded: removed from the ring so it can never
 * replay the taken-back content. Earlier points are untouched: their state is
 * inside the restored snapshot and stays restorable.
 */
function settleRestoredPoint(session: Session, id: number): void {
  for (const r of session.changeReceipts?.values() ?? []) {
    if (r.state === 'applied' && r.snapshotId >= id) r.state = 'reverted'
  }
  const ring = session.aiSnapshots
  if (ring) for (const snapId of [...ring.keys()]) if (snapId > id) ring.delete(snapId)
}

export function restoreSnapshot(session: Session, snap: HistorySnapshot): void {
  // Clone: the live deck mutates elements in place, so handing a snapshot's own
  // arrays over would let later edits rewrite history still referenced by the
  // other stack (undo → edit → redo would replay mutated state).
  const fresh = cloneSnapshot(snap)
  session.opened.deck.slides = fresh.slides
  session.opened.deck.size = fresh.size
  session.metaDirty = fresh.metaDirty
  const entries = session.opened.archive.entries
  entries.clear()
  for (const [k, v] of fresh.entries) entries.set(k, v)
  // The journal cannot express a snapshot jump as ops; mark the divergence so a
  // future consumer knows to full-resync rather than replay across it.
  if (session.opLog?.length) {
    const seq = (session.opSeq = (session.opSeq ?? 0) + 1)
    session.opLog.push({ seq, source: 'reset', ops: [] })
    while (session.opLog.length > OP_LOG_MAX) session.opLog.shift()
  }
}

// ── Work-unit change receipts (editor-local) ────────────────────────────
// One receipt per APPLIED work unit that stands alone (outside a history
// batch): the pre-work-unit snapshot rides the native AI-snapshot contract
// above, and the receipt attributes what actually changed. Attribution comes
// from the executor's applied records only — a skipped (per_op) or rejected op
// never appears here: it failed, so there is nothing to attribute. Work-unit
// classification itself comes from explicit trusted local input only (the
// caller names the source — see WorkUnitSource): an arbitrary non-batch
// transaction — the human redact dialog shares the batch surface — is NOT a
// work unit, and this slice keeps upstream (bridge) wiring absent, so no
// unproved seam may mint receipts.

/**
 * Explicit trusted local provenance of a work unit: the op journal's AI
 * surfaces minus human `edit` and `reset`. Never inferred from the
 * transaction's shape — a trusted caller must name it. There is deliberately no
 * `external` value: attributing work to an outside agent needs a proved
 * upstream seam, and this editor-local slice leaves that wiring absent — an
 * arbitrary non-batch transaction or a human redact is never classified as
 * external.
 */
export type WorkUnitSource = Exclude<OpLogEntry['source'], 'reset' | 'edit'>

export interface ChangeReceipt {
  /** Native rollback point this receipt rides on (registerAiSnapshot id space). */
  snapshotId: number
  /** Where the change came from — explicit trusted local input (WorkUnitSource), never inferred. */
  source: WorkUnitSource
  /** Only the ops that actually applied, compacted like the transaction result records. */
  applied: Array<{ op: string; target?: string; created?: string[] }>
  /** Durable ids of the slides the applied ops touched (stamped at apply time). */
  slides: string[]
  /** Journal seq after the work unit's own entries: anything journaled past it is a downstream change. */
  seq: number
  /**
   * 'reverted' once a restore took the work unit back; 'expired' once its
   * rollback point left the ring (recorded at eviction — the card remains,
   * visible as expired). Never overwritten across the two.
   */
  state: 'applied' | 'reverted' | 'expired'
}

/**
 * Pair a native rollback point with one work unit's change receipt. `before` is
 * the pre-work-unit state (typically the snapshot the transaction's pushHistory
 * just made); `records` are the executor's applied op records — the receipt
 * attributes those and nothing else. `source` is explicit trusted local input
 * (WorkUnitSource): the caller names the provenance, never the transaction's
 * shape — see the section comment on what may not be classified as a work unit.
 */
export function registerChangeReceipt(
  session: Session,
  before: HistorySnapshot,
  work: {
    source: ChangeReceipt['source']
    records: Array<{
      op: {
        op: string
        target?: { slide?: unknown; el?: string; part?: string }
        [k: string]: unknown
      }
      slideId?: string
      created?: string[]
    }>
  },
): ChangeReceipt {
  const snapshotId = registerAiSnapshot(session, before)
  const receipt: ChangeReceipt = {
    snapshotId,
    source: work.source,
    applied: work.records.map((rec) => {
      const t = rec.op.target
      const where = t ? (t.slide != null ? t.slide : t.part) : undefined
      return {
        op: rec.op.op,
        ...(where != null ? { target: `${where}${t!.el ? `/${t!.el}` : ''}` } : {}),
        ...(rec.created ? { created: rec.created } : {}),
      }
    }),
    slides: [...new Set(work.records.flatMap((rec) => (rec.slideId ? [rec.slideId] : [])))],
    seq: session.opSeq ?? 0,
    state: 'applied',
  }
  const map = (session.changeReceipts ??= new Map())
  map.set(snapshotId, receipt)
  // Unlike the ring, this map never trims: a card outlives its rollback point as
  // an 'expired' card (expireEvictedPoint), and deleting it would lose the card
  // outright (F02). A receipt holds no document copy — just op names and ids —
  // so keeping it costs nothing next to the snapshot the ring already dropped.
  return receipt
}

export interface RestoreWarning {
  /** Later applied work units the restore also takes back (snapshot ids only grow). */
  downstream: number[]
  /** The body moved after this work unit outside those receipts (user edits, undo steps). */
  changedSince: boolean
}

/** What happened (or would happen) to one work-unit restore. */
export type RestoreOutcome = 'restored' | 'already-restored' | 'expired' | 'blocked'

/** Read-only pre-restore view: computed before any mutation, so the caller can warn first. */
export interface RestorePreview {
  /** 'restored' = the restore would proceed; anything else is why it would be refused. */
  outcome: RestoreOutcome
  /** Present when the restore would proceed: what else it takes back (ADR 0151 cascade). */
  warning?: RestoreWarning
}

/**
 * The native refusal shared with the `slides:ai-snapshot-restore` handler: a
 * rollback point cannot be consumed while master view holds a part or a run's
 * history batch is open (the batch would collapse the restore into its own undo
 * step, and the master part model cannot roll back with snapshots).
 */
export function aiRestoreBlocked(session: Session): boolean {
  return !!session.masterEdit || !!session.historyBatch
}

/**
 * Preview one work unit's restore WITHOUT touching anything: whether it would
 * proceed (and why not), and the downstream effects it would take back. A
 * restore computes its warning from this before mutating — the warning exists
 * before the change, never after.
 */
export function previewRestoreChangeReceipt(
  session: Session,
  snapshotId: number,
): RestorePreview {
  if (aiRestoreBlocked(session)) return { outcome: 'blocked' }
  const receipt = session.changeReceipts?.get(snapshotId)
  if (receipt?.state === 'reverted') return { outcome: 'already-restored' }
  // Fail-closed expiry: an applied receipt whose rollback point left the ring
  // (or an id whose receipt left the ring with it) can never be taken back.
  if (!receipt || receipt.state === 'expired') return { outcome: 'expired' }
  if (session.aiSnapshots?.has(snapshotId) !== true) return { outcome: 'expired' }
  const downstream = [...(session.changeReceipts?.values() ?? [])]
    .filter((r) => r.state === 'applied' && r.snapshotId > snapshotId)
    .map((r) => r.snapshotId)
    .sort((x, y) => x - y)
  const changedSince = (session.opSeq ?? 0) > receipt.seq
  const warning = downstream.length > 0 || changedSince ? { downstream, changedSince } : undefined
  return { outcome: 'restored', ...(warning ? { warning } : {}) }
}

/**
 * Take one work unit back through the native snapshot contract (one-shot id,
 * the pre-restore state becomes one undo step, a `reset` marker in the journal).
 * ADR 0151 snapshot editors cascade and warn: a restore also takes back every
 * downstream change, every receipt it took back is marked 'reverted' (card
 * state follows the body), and the warning is computed read-only BEFORE the
 * mutation (`previewRestoreChangeReceipt`). A blocked restore (master view /
 * open history batch — the native refusal) changes no state and no document; a
 * receipt whose rollback point left the ring fails closed as 'expired' — never
 * the 'already-restored' of a consumed one. An already-reverted receipt refuses
 * a second restore. Settlement itself is unified at the seam
 * (`restoreAiSnapshot` → `settleRestoredPoint`): this path and the native
 * `slides:ai-snapshot-restore` handler settle identically — the restored and
 * downstream receipts go 'reverted' and their superseded rollback points leave
 * the ring, so neither entry point leaves a card unsettled or a snapshot able
 * to replay taken-back content.
 */
export function restoreChangeReceipt(
  session: Session,
  snapshotId: number,
): { restored: boolean; outcome: RestoreOutcome; warning?: RestoreWarning } {
  const preview = previewRestoreChangeReceipt(session, snapshotId)
  if (preview.outcome !== 'restored') {
    // Fail-closed expiry is recorded so the card state follows the body; every
    // other refusal (including 'blocked') leaves state and document untouched.
    const receipt = session.changeReceipts?.get(snapshotId)
    if (preview.outcome === 'expired' && receipt?.state === 'applied') receipt.state = 'expired'
    return { restored: false, outcome: preview.outcome }
  }
  const warning = preview.warning
  if (!restoreAiSnapshot(session, snapshotId)) {
    // Defensive: the preview saw the rollback point, so this cannot happen in
    // one turn — fail closed exactly like a vanished one.
    const receipt = session.changeReceipts?.get(snapshotId)
    if (receipt?.state === 'applied') receipt.state = 'expired'
    return { restored: false, outcome: 'expired' }
  }
  return { restored: true, outcome: 'restored', ...(warning ? { warning } : {}) }
}

/**
 * Close a history batch that outlived its run: an AI tool path that
 * throws between begin and end would otherwise leave historyBatch set forever,
 * and undo/redo — which refuse to run mid-batch — would silently do nothing for
 * the rest of the session. Collapsing here keeps the run's edits as one step.
 */
export function settleStaleHistoryBatch(session: Session): void {
  while (session.historyBatch) {
    const collapsed = endHistoryBatch(session)
    if (collapsed) registerAiSnapshot(session, collapsed)
  }
}

// ── Window references (shell tab mode + active renderer tracking) ──────
export const windowRefs = {
  /** Parent window for dialogs in tab mode (the shell's single BrowserWindow) */
  shellWindow: null as BrowserWindow | null,
  /** Currently active slides renderer (window or tab view) — target of menu commands; the shell updates it on tab switch */
  activeWebContents: null as WebContents | null,
}

export function setSlidesShellWindow(win: BrowserWindow | null): void {
  windowRefs.shellWindow = win
}

/** Shell-registered hook (aggregate/tab mode only): cover the tab strip with a tab's
 *  view during a slideshow without going through HTML fullscreen. Standalone slides
 *  windows have no tab strip and leave this null. */
export const showChrome = {
  setBleed: null as ((wc: WebContents, on: boolean) => void) | null,
  /** the window hosting a tab's WebContentsView when BrowserWindow.fromWebContents
   *  cannot tell (a detached "Open in New Window" / torn-off editor) */
  hostWindow: null as ((wc: WebContents) => BrowserWindow | undefined) | null,
}

export function setSlidesShowBleed(cb: (wc: WebContents, on: boolean) => void): void {
  showChrome.setBleed = cb
}

export function setSlidesHostWindowHook(
  fn: ((wc: WebContents) => BrowserWindow | undefined) | null,
): void {
  showChrome.hostWindow = fn
}

/** the window a tab view lives in: its own BrowserWindow, the shell-registered
 *  detached window, else the shell window */
export function hostWindowFor(wc: WebContents): BrowserWindow | undefined {
  const own = BrowserWindow.fromWebContents(wc) ?? showChrome.hostWindow?.(wc)
  if (own && !own.isDestroyed()) return own
  return windowRefs.shellWindow && !windowRefs.shellWindow.isDestroyed()
    ? windowRefs.shellWindow
    : undefined
}

export function setActiveSlidesWebContents(wc: WebContents | null): void {
  windowRefs.activeWebContents = wc
}

export function dialogParent(): BrowserWindow | undefined {
  // Focused window first: a detached editor window must parent its own dialogs
  // (the shell's tab views live inside the shell window, so tab mode is unchanged)
  return BrowserWindow.getFocusedWindow() ?? windowRefs.shellWindow ?? undefined
}

// ── RenderSlide rebuild helpers ─────────────────────────────────────────

/** Precise system-font metrics (lazily built, shared process-wide; unmatched fonts fall back to heuristics per run). */
let fontMetrics: FontMetricsProvider | null = null
export function getFontMetrics(): FontMetricsProvider {
  if (!fontMetrics) fontMetrics = createSystemFontMetrics()
  return fontMetrics
}

/** Drop the cached metrics (and its font registry) after the user font store changes. */
export function resetFontMetrics(): void {
  resetFontRegistry()
  fontMetrics = null
}

export function buildAllRenderSlides(opened: OpenedPptx, fitWidthPx: number): RenderSlide[] {
  return opened.deck.slides.map((s, i) =>
    buildRenderSlide(s, opened.deck.size, {
      fitWidthPx,
      media: makeMediaResolver(opened, s.path),
      metrics: getFontMetrics(),
      slideNo: i + 1,
    }),
  )
}

/** Insertions only change new pages and shifted slide-number fields. Order is cheap
 * metadata; unchanged render trees stay in the renderer, keyed by their part path. */
export function buildSlideUpdate(session: Session, before: string[], changed: number[] = []) {
  const previous = new Map(before.map((path, i) => [path, i]))
  const hasNumber = (el: SlideElement): boolean =>
    el.type === 'group'
      ? el.children.some(hasNumber)
      : !!(el as TextElement).text?.paragraphs.some((p) =>
          p.runs.some((r) => r.field === 'slidenum'),
        )
  const update: SlideUpdate = {
    order: session.opened.deck.slides.map((s) => s.path),
    slides: session.opened.deck.slides.flatMap((s, i) => {
      const oldIndex = previous.get(s.path)
      const renumber =
        oldIndex !== undefined &&
        oldIndex !== i &&
        [...s.elements, ...(s.decorations ?? [])].some(hasNumber)
      return oldIndex === undefined || changed.includes(i) || renumber
        ? [rebuildSlide(session, i)!]
        : []
    }),
  }
  // The transaction just queued this edit. Supply its partial state to other attached
  // windows too; any unrelated edit in the same task still forces a full resync.
  const pending = session.deckBroadcastUpdates
  if (pending?.length) pending[pending.length - 1] = update
  return update
}

/** Office theme-class slot (MsftOfcThm_<slot>_Fill/_Stroke) → schemeClr name. */
const SVG_THEME_SLOTS: Record<string, string> = {
  background1: 'bg1',
  text1: 'tx1',
  background2: 'bg2',
  text2: 'tx2',
  accent1: 'accent1',
  accent2: 'accent2',
  accent3: 'accent3',
  accent4: 'accent4',
  accent5: 'accent5',
  accent6: 'accent6',
  hyperlink: 'hlink',
  followedhyperlink: 'folHlink',
}

/**
 * Office-exported SVGs carry `.MsftOfcThm_<slot>_Fill/_Stroke` CSS classes whose baked
 * values PowerPoint rewrites to the CURRENT theme's colors at render time (the static
 * value is just the export-time snapshot — probe deck: a bg1-classed blob draws white
 * on a white theme, not its baked blue). Mirror that rewrite before serving the SVG.
 */
export function retintThemedSvg(svg: string, opened: OpenedPptx, slidePath?: string): string {
  const path = slidePath ?? opened.deck.slides[0]?.path
  if (!path) return svg
  let theme
  try {
    const chain = opened.archive.resolveSlideChain(path)
    const themeXml = chain.themePath ? opened.archive.readText(chain.themePath) : null
    if (!themeXml) return svg
    theme = parseTheme(themeXml)
    const masterXml = chain.masterPath ? opened.archive.readText(chain.masterPath) : undefined
    const layoutXml = chain.layoutPath ? opened.archive.readText(chain.layoutPath) : undefined
    theme.clrMap = parseClrMap(
      masterXml ?? undefined,
      layoutXml ?? undefined,
      opened.archive.readText(path) ?? undefined,
    )
  } catch {
    return svg
  }
  return svg.replace(
    /\.MsftOfcThm_(\w+?)_(Fill|Stroke)\w*\s*\{[^}]*\}/g,
    (rule, slot: string, kind: string) => {
      const scheme = SVG_THEME_SLOTS[slot.toLowerCase()]
      const color = scheme ? resolveSchemeColor(scheme, theme) : undefined
      if (!color) return rule
      const prop = kind === 'Stroke' ? 'stroke' : 'fill'
      return rule.replace(new RegExp(`${prop}\\s*:\\s*[^;}]+`, 'g'), `${prop}:${color}`)
    },
  )
}

type MediaSource = {
  opened: WeakRef<OpenedPptx>
  bytes: WeakRef<Uint8Array>
  mediaRef: string
  slidePath?: string
}
const mediaSources = new Map<string, MediaSource>()
const mediaUrls = new WeakMap<OpenedPptx, Map<string, string>>()
const mediaCleanup = new FinalizationRegistry<Map<string, string>>((urls) => {
  for (const url of urls.values()) mediaSources.delete(url)
})
const byteVersions = new WeakMap<Uint8Array, number>()
let nextByteVersion = 0
function byteVersion(bytes: Uint8Array | null): number {
  if (!bytes) return 0
  let version = byteVersions.get(bytes)
  if (version === undefined) byteVersions.set(bytes, (version = ++nextByteVersion))
  return version
}

/** Keep archive and rollback bytes, including media used by masters, layouts and notes. */
export function pruneMediaSources(session: Session): void {
  const urls = mediaUrls.get(session.opened)
  if (!urls) return
  const snapshots = [
    ...session.undoStack,
    ...session.redoStack,
    ...(session.previewRedo ?? []),
    ...(session.historyBatch ? [session.historyBatch.before] : []),
    ...(session.aiSnapshots?.values() ?? []),
  ]
  const retained = new Set(session.opened.archive.entries.values())
  for (const snapshot of snapshots)
    for (const bytes of snapshot.entries.values()) retained.add(bytes)
  for (const [key, url] of urls) {
    const bytes = mediaSources.get(url)?.bytes.deref()
    if (!bytes || !retained.has(bytes)) {
      urls.delete(key)
      mediaSources.delete(url)
    }
  }
}

/** Resolve opaque media URLs without cloning image bytes across the IPC boundary.
 * Weak references leave archive/history responsible for the lifetime of the bytes.
 * A replacement gets a new URL; undo reuses the original URL and decoded image. */
export function makeMediaResolver(opened: OpenedPptx, slidePath?: string) {
  return (mediaRef: string): string | undefined => {
    const bytes = opened.archive.readBytes(mediaRef)
    if (!bytes) return undefined
    const mime = displayMime(mediaRef, bytes)
    let context = ''
    // SVG theme classes depend on the live theme and clrMap, including per-slide overrides.
    if (mime === 'image/svg+xml') {
      const path = slidePath ?? opened.deck.slides[0]?.path
      if (path) {
        const chain = opened.archive.resolveSlideChain(path)
        context = [path, chain.layoutPath, chain.masterPath, chain.themePath]
          .map((p) => `${p}:${byteVersion(p ? opened.archive.readBytes(p) : null)}`)
          .join('|')
      }
    }
    let urls = mediaUrls.get(opened)
    if (!urls) {
      urls = new Map()
      mediaUrls.set(opened, urls)
      mediaCleanup.register(opened, urls)
    }
    const key = `${byteVersion(bytes)}:${mime}:${context}`
    let url = urls.get(key)
    if (!url) {
      url = `genoffice-slide-media://archive/${randomUUID()}?mime=${encodeURIComponent(mime)}`
      urls.set(key, url)
      mediaSources.set(url, {
        opened: new WeakRef(opened),
        bytes: new WeakRef(bytes),
        mediaRef,
        ...(slidePath ? { slidePath } : {}),
      })
    }
    return url
  }
}

/** Display-only conversion; the original archive bytes are untouched for PPTX save. */
export function readSlideMedia(url: string): { body: Uint8Array; mime: string } | null {
  const source = mediaSources.get(url)
  const opened = source?.opened.deref()
  const bytes = source?.bytes.deref()
  if (!source || !opened || !bytes) return null
  let mime = displayMime(source.mediaRef, bytes)
  let body = bytes
  if (mime === 'image/tiff') {
    const decoded = tiffToPng(bytes)
    if (!decoded) return null
    body = decoded.png
    mime = 'image/png'
  } else if (mime === 'image/svg+xml') {
    const text = Buffer.from(bytes).toString('utf8')
    body = Buffer.from(retintThemedSvg(text, opened, source.slidePath), 'utf8')
  } else if (mime === 'image/jpeg') {
    body = neutralizeJpegOrientation(bytes)
  }
  return { body, mime }
}

/** Rebuild a single page's RenderSlide (sent back to the renderer after an edit). */
export function rebuildSlide(session: Session, slideIndex: number): RenderSlide | null {
  const slide = session.opened.deck.slides[slideIndex]
  if (!slide) return null
  return buildRenderSlide(slide, session.opened.deck.size, {
    fitWidthPx: session.fitWidthPx,
    media: makeMediaResolver(session.opened, slide.path),
    metrics: getFontMetrics(),
    slideNo: slideIndex + 1,
  })
}

/**
 * Rebuild the RenderSlide after re-parsing the whole page (the model is stale after a chart
 * edit and needs a reparse). Equivalent to materializeSlide then rebuildSlide, but without the
 * structureDirty save logic.
 */
export function rebuildSlideWithReparse(session: Session, slideIndex: number): RenderSlide | null {
  const fresh = materializeSlide(session.opened, slideIndex)
  if (!fresh) return null
  return buildRenderSlide(fresh, session.opened.deck.size, {
    fitWidthPx: session.fitWidthPx,
    media: makeMediaResolver(session.opened, fresh.path),
    metrics: getFontMetrics(),
    slideNo: slideIndex + 1,
  })
}
