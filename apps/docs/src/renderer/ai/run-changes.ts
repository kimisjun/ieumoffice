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

/** A copied slice without the AI marks: the clipboard carries the text, not the screen. */
export function sliceWithoutAiMarks(slice: Slice): Slice {
  const content = unmarkedFragment(slice.content)
  return content === slice.content ? slice : new Slice(content, slice.openStart, slice.openEnd)
}

/** What one run's card says: the run's changes and where they stand. */
export interface DocsRunChanges {
  state: 'applied' | 'reverted'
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
  | 'started'
  | 'changed'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'partially-applied'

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
  changes?: DocsRunChanges
  /** the restore reference: the document from before the work's first change */
  snapshot?: unknown
  restore: DocRunRestore
}

/** the external receipt fields the log records (structural — the C03 `onRun` seam) */
export interface DocRunReceiptLike {
  runId: string
  connectionId: string
  documentId: string
  changes: number
  state: DocRunWorkState
  snapshot: unknown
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
  /** records coming back from a stored transcript: visible history, no restore reference */
  loadStored(records: readonly StoredDocRunRecord[]): void
  subscribe(listener: () => void): () => void
}

export function createDocRunLog(): DocRunLog {
  let entries: DocRunRecord[] = []
  const listeners = new Set<() => void>()
  let seq = 0
  let keyOf: () => string = () => ''
  /** which document INSTANCE each work was born on (first receipt = work start) */
  const workBorn = new Map<string, string>()
  /** works that ever held a record: once retired, the record is never rebuilt */
  const workRecorded = new Set<string>()
  const notify = (): void => {
    for (const listener of listeners) listener()
  }
  /** every change publishes a new array: subscribers (React state) see it */
  const publish = (next: DocRunRecord[]): void => {
    entries = next
    retain()
    notify()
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
        entries[i] = { ...entry, snapshot: undefined, restore: 'released' }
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
      const record: DocRunRecord = {
        key: `builtin:${++seq}`,
        documentKey: keyOf(),
        origin: 'builtin',
        // pending until the first change lands: no card claims a change yet
        ...(snapshot !== undefined ? { changes: { state: 'applied' }, snapshot } : {}),
        restore: 'live',
      }
      publish([...entries, record])
      return record
    },
    reposition(key) {
      const index = entries.findIndex((entry) => entry.key === key)
      if (index < 0 || index === entries.length - 1) return
      const entry = entries[index]!
      publish([...entries.filter((_, i) => i !== index), entry])
    },
    discard(key) {
      const index = entries.findIndex((entry) => entry.key === key)
      if (index < 0) return
      publish(entries.filter((_, i) => i !== index))
    },
    updateBuiltin(key, changes, snapshot) {
      publish(
        entries.map((entry) =>
          entry.key === key
            ? {
                ...entry,
                changes,
                ...(snapshot !== undefined ? { snapshot, restore: 'live' as const } : {}),
              }
            : entry,
        ),
      )
    },
    restoreRef(key) {
      return entries.find((entry) => entry.key === key && entry.documentKey === keyOf())?.snapshot
    },
    loadBuiltin(changes, snapshot) {
      const record: DocRunRecord = {
        key: `builtin:${++seq}`,
        documentKey: keyOf(),
        origin: 'builtin',
        changes,
        snapshot,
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
        publish([
          ...entries,
          {
            key,
            documentKey: keyOf(),
            origin: 'external',
            runId: receipt.runId,
            connectionId: receipt.connectionId,
            documentId: receipt.documentId,
            workState: receipt.state,
            landed: receipt.changes,
            changes: { state: 'applied' },
            snapshot: receipt.snapshot ?? undefined,
            restore: 'live',
          },
        ])
        return
      }
      const existing = entries[index]!
      // the work lifetime moves; the restore point never does (it is the work's
      // single pre-change point) and a released/reverted one is never resurrected
      const lateSnapshot =
        existing.snapshot === undefined &&
        existing.restore === 'live' &&
        existing.changes?.state === 'applied' &&
        receipt.snapshot != null
          ? receipt.snapshot
          : undefined
      const updated: DocRunRecord = {
        ...existing,
        workState: receipt.state,
        landed: receipt.changes,
        ...(lateSnapshot !== undefined ? { snapshot: lateSnapshot } : {}),
      }
      publish(entries.map((entry, i) => (i === index ? updated : entry)))
    },
    revert(key) {
      const index = entries.findIndex(
        (entry) => entry.key === key && entry.documentKey === keyOf(),
      )
      if (index < 0) return
      publish(afterRollback(entries, index))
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
    loadStored(records) {
      const next = [...entries]
      for (const record of records) {
        workRecorded.add(record.key)
        const stored: DocRunRecord = {
          ...record,
          documentKey: keyOf(),
          snapshot: undefined,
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
