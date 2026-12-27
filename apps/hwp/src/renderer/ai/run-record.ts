import type { HwpChange } from './hwp-skill'
import { revertableIndex, undoOutcome, type HwpRunState } from './run-changes'

/**
 * The change record of one collaboration run over the HWP document (F04): what the run
 * changed, what the document's memos were as it began, and how the run ended. The record
 * settles over the undo the editor already has — one stack, only the newest run, never
 * through a later edit — and adds no undo, no operation and no permission of its own.
 *
 * The native own/foreign counting gap — why external writes stay unwired. The editor's
 * counter (studio-plugin/agent-plugin.mjs) counts a change as "own" whenever it is made
 * through the plugin's own write path, whoever the caller is, and keeps neither the caller
 * nor the run a step belongs to. A write made later on that path by an external writer
 * would therefore sit inside the run's undo window, and a built-in undo would take it back
 * as if it were the run's own — and a write of unknown origin cannot be told apart from a
 * counted one. The built-in undo must never treat an unknown or a subsequent external edit
 * as undoable, so no external write is wired into this record or into the built-in undo
 * until caller origin and undo scope are proven per step. What is proven here is only the
 * editor-local part, and only headlessly: a run whose start the editor could not count is
 * never offered for undo, a refusal settles the record closed and blocks what is under it,
 * and the memo follow-up never overwrites settled evidence or reads across a document the
 * counter has moved on. The live gate against real external writes has not run and is not
 * claimed anywhere.
 */

/** Where a memo's anchor sits, as the editor's memo list names it. */
export interface HwpMemoAnchor {
  sec: number
  para: number
  offset: number
  length: number
  path?: unknown
}

/** A memo as a record keeps it: its content and its anchor, the two it must preserve. */
export interface HwpMemoRef {
  id: number
  text: string
  /** null when the memo sits somewhere the list gives no anchor for */
  anchor: HwpMemoAnchor | null
}

/** The fields of an editor memo-list row the record reads. */
export interface HwpMemoRow {
  id: number
  text?: string
  anchor?: HwpMemoAnchor | null
}

/** What became of the recorded memos over the settlement. */
export interface HwpMemosAfter {
  /** still in the document, same content and anchor */
  kept: HwpMemoRef[]
  /** no longer in the document */
  gone: HwpMemoRef[]
  /** still there, but their content or anchor is no longer what the record kept */
  moved: { was: HwpMemoRef; now: HwpMemoRef }[]
}

/** The editor's answer to one undo call (`reason: 'changed'`: the document changed since). */
export interface HwpUndoAnswer {
  ok: boolean
  undone: number
  reason?: string
}

/** One collaboration run's change record, as its card and the preservation check read it. */
export interface HwpRunRecord {
  /** what the run changed: one undo step of the editor's history per item */
  items: readonly HwpChange[]
  /** the editor's count of changes made by anyone else, read when the run began: the undo's gate */
  foreign: number
  /** the document's memos when the run began — what the run and its undo must preserve */
  memos: readonly HwpMemoRef[] | null
  state: HwpRunState
  /**
   * Why a refused record was not taken back: the document changed since (`'changed'`, the
   * editor's undo policy allows no undo through a later edit) or anything else (`'failed'`).
   * The two are kept apart: only the first is a later edit refusing the undo.
   */
  refused?: 'changed' | 'failed'
  /** what became of the recorded memos over the settlement; null when it could not be read */
  memosAfter?: HwpMemosAfter | null
}

/** The editor's memo-list rows as the record keeps them. */
export function memoRefsOf(rows: readonly HwpMemoRow[]): HwpMemoRef[] {
  return rows.map((row) => ({
    id: row.id,
    text: typeof row.text === 'string' ? row.text : '',
    anchor: row.anchor ?? null,
  }))
}

/**
 * The editor's memo-list answer as the record may trust it. An editor without a memo API
 * answers `supported: false` with an empty-looking list, and a read that failed or carries
 * no list answers nothing at all: either is the open question — never a known-empty
 * document, which is its own answer (an empty list) and must not be confused with one. A
 * row the record cannot name (no numeric id) or place (a malformed anchor) makes the whole
 * read untrustworthy: it says nothing rather than a little that could be wrong.
 */
export function memoRefsFromRead(read: unknown): HwpMemoRef[] | null {
  if (typeof read !== 'object' || read === null) return null
  const { memos, supported } = read as { memos?: unknown; supported?: unknown }
  if (supported === false) return null
  if (!Array.isArray(memos)) return null
  const rows: HwpMemoRow[] = []
  for (const row of memos) {
    if (typeof row !== 'object' || row === null) return null
    const candidate = row as HwpMemoRow
    if (typeof candidate.id !== 'number' || !Number.isFinite(candidate.id)) return null
    const anchor = candidate.anchor
    if (anchor !== null && anchor !== undefined) {
      if (typeof anchor !== 'object') return null
      const { sec, para, offset, length } = anchor as HwpMemoAnchor
      if (![sec, para, offset, length].every((n) => typeof n === 'number' && Number.isFinite(n)))
        return null
    }
    rows.push(candidate)
  }
  return memoRefsOf(rows)
}

/** Whether two anchors are the same place, path included. */
function sameAnchor(a: HwpMemoAnchor | null, b: HwpMemoAnchor | null): boolean {
  if (a === null || b === null) return a === b
  return (
    a.sec === b.sec &&
    a.para === b.para &&
    a.offset === b.offset &&
    a.length === b.length &&
    JSON.stringify(a.path ?? null) === JSON.stringify(b.path ?? null)
  )
}

/**
 * What became of the recorded memos when the settlement was over. Memos added since the
 * run began are none of the record's business (the user's own edits are preserved by not
 * being undone) and are not named here. Null when either list could not be read: the
 * record then says nothing rather than claiming preservation it did not see.
 */
export function preservedMemos(
  recorded: readonly HwpMemoRef[] | null,
  now: readonly HwpMemoRef[] | null,
): HwpMemosAfter | null {
  if (recorded === null || now === null) return null
  const byId = new Map(now.map((memo) => [memo.id, memo]))
  const kept: HwpMemoRef[] = []
  const gone: HwpMemoRef[] = []
  const moved: { was: HwpMemoRef; now: HwpMemoRef }[] = []
  for (const was of recorded) {
    const current = byId.get(was.id)
    if (!current) {
      gone.push(was)
    } else if (current.text !== was.text || !sameAnchor(current.anchor, was.anchor)) {
      moved.push({ was, now: current })
    } else {
      kept.push(was)
    }
  }
  return { kept, gone, moved }
}

/**
 * The record as the run ends: its changes, the foreign count it is checked against, and
 * the memos it must leave alone. A run whose starting count the editor could not give is
 * marked refused and never offered for undo.
 */
export function beginRunRecord(
  items: readonly HwpChange[],
  foreign: number | null,
  memos: readonly HwpMemoRef[] | null,
): HwpRunRecord {
  return {
    items,
    foreign: foreign ?? -1,
    memos,
    state: foreign === null ? 'refused' : 'applied',
  }
}

/**
 * Settle the record over the editor's undo answer: where the run stands now, why a
 * refusal happened, and what became of the recorded memos. The states come from the
 * existing undo policy (`undoOutcome`); this only keeps the record's own evidence. The
 * settlement stands on the answer alone — the memo list is optional evidence, and a
 * settlement that has not seen one keeps the memo question open (null), to be answered
 * later, if at all, by `withMemoObservation`.
 */
export function settleRunRecord(
  record: HwpRunRecord,
  answer: HwpUndoAnswer | null,
  memosNow: readonly HwpMemoRef[] | null = null,
): HwpRunRecord {
  const state = undoOutcome(answer)
  return {
    ...record,
    state,
    ...(state === 'refused'
      ? { refused: answer?.reason === 'changed' ? ('changed' as const) : ('failed' as const) }
      : {}),
    memosAfter: preservedMemos(record.memos, memosNow),
  }
}

/**
 * The memo observation that may follow a settlement: what became of the recorded memos,
 * attached to a record the undo already settled. It answers only a question still open,
 * only from a read that saw memos at all, and only while the editor's counter still counts
 * the document as it did when the run began — a read that arrives after the counter moved
 * is stale, and a stale follow-up must never clobber the settlement's evidence. (The
 * counter has the own/foreign gap noted above: a write on the plugin's own path is
 * invisible to this check, which is one more reason external writes stay unwired.) A
 * record whose memo start is unknown gains no verdict either: nothing recorded, nothing
 * to answer.
 */
export function withMemoObservation(
  settled: HwpRunRecord,
  memosNow: readonly HwpMemoRef[] | null,
  foreignNow: number | null,
): HwpRunRecord {
  if (settled.memosAfter != null) return settled // an answered question is never rewritten
  if (memosNow === null || foreignNow === null || foreignNow !== settled.foreign) return settled
  const memosAfter = preservedMemos(settled.memos, memosNow)
  return memosAfter === null ? settled : { ...settled, memosAfter }
}

/**
 * The record the editor's undo may take back: the newest one still in the document. The
 * editor's history is one stack — only the latest run goes, and one that was not taken
 * back whole blocks the records under it (the existing policy, kept as it is).
 */
export function revertableRunIndex(records: readonly (HwpRunRecord | undefined | null)[]): number {
  return revertableIndex(records.map((record) => record?.state))
}
