/**
 * The sheets editor's local receipt of an EXTERNAL change — work that arrived
 * through the MCP bridge's apply path (`apply_ops` → runUiOps) and changed the
 * open workbook like any in-app edit. The built-in AI path already records its
 * receipts under the chat message (ai-run-receipt.ts); external work has no
 * chat message, so the editor keeps its record here: which cells the work
 * changed (its work record), what the shared changes card shows for it, and
 * how it is taken back through the workbook's own undo.
 *
 * What counts as a change: a cell whose typed content actually moved — its
 * formula (the `=` prefix normalized) and its model value (`rawValue ?? value`
 * compared with their types: `'5'` is not `5`). The rendered display text
 * never decides — it only feeds the card lines — so a change the display
 * hides (a type flip, a text `=B2*2` becoming a formula) is kept, while a
 * write that leaves the typed content as it was is a true no-op: kept out of
 * the work record and the card, while the undo span (guard.steps) is built
 * from the undo history and stays as it is.
 *
 * What a revert may take back: only what the record lists. A record may drive
 * an undo only when it vouches for its whole scope (its batch carried nothing
 * outside the listed cell changes) and lists at least one change. A span that
 * covers effects the record does not list — a sheet rename, a structural or
 * format change in the same plan — is blocked before any undo runs
 * ('refused'), so an unrepresented change is never silently taken back. A
 * record over a complete scope that lists zero changes is a proven semantic
 * no-op: there is nothing to take back, no undo runs, and the card settles
 * 'reverted' — a no-op outcome, truthfully distinct from a block.
 *
 * The record is bound to the exact workbook instance it changed. The binding
 * is plain object identity — no global registry, and neither the record nor
 * any workbook is mutated to hold it. A revert is attempted only through that
 * same instance: another workbook instance is refused (expired) before any
 * undo runs, even when its revision numbers line up with the guard — and a
 * missing or null binding is refused the same way, even when both sides are
 * equally missing.
 *
 * Undo reuses the format-specific checks of ai-run-receipt.ts unchanged — the
 * Univer stack span for a file workbook, the adapter revision for the in-memory
 * one — so the established rules hold: only the work's own entries are undone,
 * only while they are still the newest (a later edit refuses the revert, the
 * body is not touched), entries gone or the batch over the undo budget mean
 * expired, and a settled card is never relabelled.
 *
 * Known gaps, honest to state: this is still a cell-only record — sheet
 * renames, structural and format changes in the same plan are not listed on
 * the card; the `unattributed` flag marks a record carrying them and blocks
 * its revert (a caller must attribute them elsewhere before a revert can
 * run), but they are not named for the user. A 'partial' card is not
 * re-evaluated against the body later, so
 * it can stay 'partial' after the body is whole again (ADR 0151 "card state
 * follows the body"); and a record that expires by derivation (steps gone,
 * over budget) keeps `receipt.state` unset — only the card reads 'expired'
 * through receiptState, so a consumer persisting `receipt.state` must use
 * receiptState too.
 */
import type { AiChangeLine, AiChangesState } from '@genoffice/ui'
import type { CellChange, ChangePlan, CellState } from '@genoffice/xlsx-gateway/domain/workbook.types'

import {
  adapterRevertVerdict,
  receiptState,
  univerApplyGuard,
  univerRevertOutcome,
  univerRevertVerdict,
  type AiRunReceipt,
  type AiRunUndoGuard,
  type UniverUndoGuard,
} from './ai/ai-run-receipt'

/**
 * The exact workbook instance a record is bound to: the instance itself (or
 * any per-workbook object used as its token), compared by reference. Nothing
 * is looked up globally and neither side is ever stamped or mutated — the
 * identity simply IS the instance.
 */
export type WorkbookInstance = object

/** one cell an external work changed, as the card and the work record show it */
export interface ExternalCellChange {
  readonly sheetId: string
  readonly address: string
  /** the cell's display text before the change ('' for an empty cell) */
  readonly before: string
  /** the cell's display text after the change */
  readonly after: string
}

/** one external work's change as the editor recorded it */
export interface ExternalChangeRecord {
  /** the external work unit this is attributed to (client runId, or `call:<requestId>`) */
  readonly workId: string
  /** the exact workbook instance this record is bound to (refused on any other) */
  readonly workbook: WorkbookInstance
  readonly changes: readonly ExternalCellChange[]
  /**
   * whether the work's undo span covers effects this record does not list —
   * sheet renames, structural or format changes in the same plan — or rests on
   * a plan that never vouched for its non-cell scope. `false` only when the
   * caller vouches that `changes` lists every effect the span covers;
   * anything else (including a field missing over an untyped caller) is
   * unattributed scope and can never drive an undo.
   */
  readonly unattributed: boolean
  /** the work's undo span and where its card stands (the existing receipt shape) */
  readonly receipt: AiRunReceipt
}

/** what the shared changes card (AiChangesCard) shows for one record */
export interface ExternalChangeCard {
  readonly state: AiChangesState
  readonly count: number
  readonly lines: readonly AiChangeLine[]
  /**
   * the record carries effects the card cannot list (or does not vouch for its
   * scope): the card must not read as "nothing changed" and its revert is
   * blocked. `false` here with `count: 0` is a proven semantic no-op.
   */
  readonly unattributed: boolean
}

/**
 * The live undo of the workbook being edited, by kind: the Univer stack of a
 * file workbook (its entries are the undo), or the in-memory workbook's
 * adapter history (its revision is the undo). `undo` steps back once per
 * requested step and reports whether it took the whole span back. `workbook`
 * is the instance the env undoes through — a record bound to any other
 * instance is refused before `undo` is ever called.
 */
export type ExternalUndoEnv =
  | {
      readonly kind: 'univer'
      /** the exact workbook instance this env undoes through */
      readonly workbook: WorkbookInstance
      /** the active unit's undo entries, oldest first (undoStackItems) */
      readonly stack: () => readonly unknown[]
      /** undo one entry through Univer */
      readonly undoOne: () => void | Promise<void>
    }
  | {
      readonly kind: 'adapter'
      /** the exact workbook instance this env undoes through */
      readonly workbook: WorkbookInstance
      /** the in-memory workbook's revision right now */
      readonly revision: () => number
      /** user-grid undo entries under the applies (adapterRevertVerdict) */
      readonly gridUndoDepth: () => number
      /** undo `steps` adapter history steps; false = only part went back */
      readonly undo: (steps: number) => boolean | Promise<boolean>
    }

function cellText(cell: CellState): string {
  // a stored formula already carries its `=` (the DSL demands the prefix and
  // the save path strips exactly one); show it as it is stored, adding the
  // prefix only when a bare formula body arrives
  if (cell.formula !== undefined) {
    return cell.formula.startsWith('=') ? cell.formula : `=${cell.formula}`
  }
  return cell.value === null ? '' : String(cell.value)
}

/** the formula with exactly one `=`, for comparing content across the DSL round-trip */
function normalizedFormula(formula: string | undefined): string | undefined {
  if (formula === undefined) return undefined
  return formula.startsWith('=') ? formula : `=${formula}`
}

/**
 * Whether a write left the cell's typed content as it was. Content is the
 * formula (its `=` prefix normalized — the DSL strips and adds exactly one)
 * plus the typed model value (`rawValue ?? value` — the type is part of the
 * content, so `'5'` is not `5`, and `null` is not `''`). The rendered display
 * never takes part: a display that moves alone is not a change, and content
 * that moves under a matching display is one.
 */
function sameContent(before: CellState, after: CellState): boolean {
  return (
    normalizedFormula(before.formula) === normalizedFormula(after.formula) &&
    Object.is(before.rawValue ?? before.value, after.rawValue ?? after.value)
  )
}

/**
 * The plan's cell changes as the work record keeps them: one entry per cell
 * whose typed content the work actually changed. The judgment is content
 * (sameContent), never display text: a write that leaves the formula and the
 * typed value as they were is a true no-op and is left out (it stays covered
 * by the undo span all the same), while a change the display hides — `'5'`
 * replacing `5`, a text `=B2*2` becoming a formula — is kept. The entry's
 * `before`/`after` are display text for the card lines only; a formula shows
 * as its `=` text, exactly as stored.
 */
export function externalChangesFromPlan(
  plan: Pick<ChangePlan, 'cellChanges'>,
): ExternalCellChange[] {
  return plan.cellChanges
    .filter((change: CellChange) => !sameContent(change.before, change.after))
    .map((change: CellChange) => ({
      sheetId: change.sheetId,
      address: change.address,
      before: cellText(change.before),
      after: cellText(change.after),
    }))
}

/** one plan's scope, as the work record can and cannot attribute it */
export interface ExternalChangeScope {
  /** the cell writes whose typed content moved — the record's change list */
  readonly changes: readonly ExternalCellChange[]
  /**
   * the plan carries effects outside `changes` (any sheet rename, structural
   * or format change) or does not describe its non-cell scope at all — a
   * caller passing only `cellChanges` cannot vouch for the rest, so a record
   * made from this scope can never drive an undo.
   */
  readonly unattributed: boolean
}

/**
 * The plan's change scope: the cell changes the record lists, and whether the
 * plan carries anything it cannot list. Fail closed — a plan that omits its
 * non-cell arrays counts as carrying unattributed effects, so missing scope
 * information never reads as a complete one.
 */
export function externalChangeScope(
  plan: Pick<ChangePlan, 'cellChanges'> &
    Partial<Pick<ChangePlan, 'sheetRenames' | 'structuralChanges' | 'formatChanges'>>,
): ExternalChangeScope {
  const unattributed =
    (plan.sheetRenames?.length ?? 1) > 0 ||
    (plan.structuralChanges?.length ?? 1) > 0 ||
    (plan.formatChanges?.length ?? 1) > 0
  return { changes: externalChangesFromPlan(plan), unattributed }
}

/**
 * The undo span one external apply pushed, from the stack before and after it
 * (the same univerApplyGuard the built-in AI path uses). `undoDropped` is the
 * batch going over the AI undo budget and keeping no entry at all: the span
 * cannot be taken back whole.
 */
export function externalApplyGuard(
  before: readonly unknown[],
  after: readonly unknown[],
  undoDropped = false,
): UniverUndoGuard {
  const span = univerApplyGuard(before, after)
  return undoDropped ? { ...span, complete: false } : span
}

/** Record one external work's change: bound to its workbook instance. */
export function recordExternalChange(input: {
  /** the external work unit (client runId, or `call:<requestId>`) */
  readonly workId: string
  /** the exact workbook instance the work changed */
  readonly workbook: WorkbookInstance
  readonly changes: readonly ExternalCellChange[]
  /**
   * `false` only when the caller vouches that `changes` lists every effect the
   * undo span covers (externalChangeScope does this per plan); anything else —
   * `true`, or a field missing over an untyped caller — is unattributed scope
   * and blocks the revert before any undo
   */
  readonly unattributed: boolean
  readonly guard: AiRunUndoGuard
}): ExternalChangeRecord {
  return {
    workId: input.workId,
    workbook: input.workbook,
    changes: input.changes,
    unattributed: input.unattributed,
    receipt: {
      opCount: input.changes.length,
      undoSteps: input.guard.steps,
      guard: input.guard,
    },
  }
}

function cellChangeLine(change: ExternalCellChange): AiChangeLine {
  // named, not struck through: the cell stays, it is what the change was done to
  return { kind: 'named', from: change.address, to: change.after, showable: true }
}

/** The record as the shared changes card shows it. */
export function externalChangeCard(record: ExternalChangeRecord): ExternalChangeCard {
  return {
    state: receiptState(record.receipt),
    count: record.receipt.opCount,
    lines: record.changes.map(cellChangeLine),
    unattributed: record.unattributed,
  }
}

function settled(record: ExternalChangeRecord, state: AiChangesState): ExternalChangeRecord {
  return { ...record, receipt: { ...record.receipt, state } }
}

/**
 * The record and the env stand on the same workbook instance. Fail closed: a
 * missing or null binding on either side never counts as a match — even
 * `null === null` is rejected — so a record without its binding can never
 * drive an undo.
 */
function sameWorkbook(a: unknown, b: unknown): boolean {
  return a != null && b != null && a === b
}

/**
 * Take the record's change back through the workbook's own undo. Only the
 * work's own undo span is undone, and only while it is still the newest thing
 * on the history (a later edit refuses the revert and the body is not touched;
 * entries gone or an over-budget batch are already expired). A guard with no
 * steps (`steps <= 0`) — or no guard at all — carries nothing the undo could
 * take back: the card already reads 'expired' from the start (the zero undo
 * span settles it through receiptState), so the revert returns the record
 * unchanged and runs no undo. The `steps <= 0` gate inside the revert repeats
 * that rule fail-closed — it settles 'expired' before anything else even for
 * a record whose state was explicitly marked 'applied' over a zero-step
 * guard. The undo runs
 * only through the exact workbook instance the record is bound to — a missing
 * or null binding on either side is refused before its body is touched,
 * whatever its revision says, even when both sides are equally missing.
 *
 * The scope gate stands before any undo: only a record that lists every
 * effect its span covers may drive one. A record with unattributed effects —
 * or one that does not vouch for its scope — is blocked ('refused'), so an
 * unrepresented change (a rename, a structural or format edit) is never
 * silently taken back along with the listed ones. A record over a complete
 * scope that lists zero changes is a proven semantic no-op: there is nothing
 * to take back, no undo runs, and the card settles 'reverted' — a no-op
 * outcome, truthfully distinct from a block.
 *
 * A record whose card is settled (reverted / refused / expired) is returned
 * unchanged — the history under it is never relabelled.
 */
export async function revertExternalChange(
  record: ExternalChangeRecord,
  env: ExternalUndoEnv,
): Promise<ExternalChangeRecord> {
  // a settled card is never relabelled, and an expired one has nothing to undo
  if (receiptState(record.receipt) !== 'applied') return record
  // bind to the exact workbook instance first: a guard taken on another
  // workbook can never be undone here, not even at a matching revision
  if (!sameWorkbook(record.workbook, env.workbook)) return settled(record, 'expired')
  const guard = record.receipt.guard
  // zero steps (or no guard): nothing the undo could take back — the same
  // rule as the derived expiry above, fail-closed under an applied state
  if (!guard || guard.steps <= 0) return settled(record, 'expired')
  // the scope gate: the record must vouch for its whole scope before any undo
  // runs, so a change the card never showed is never silently taken back
  if (record.unattributed !== false) return settled(record, 'refused')
  // a proven semantic no-op over a complete scope: nothing stands to be taken
  // back, so no undo runs — a no-op outcome, not a block
  if (record.receipt.opCount === 0) return settled(record, 'reverted')
  if (guard.kind === 'univer' && env.kind === 'univer') {
    const verdict = univerRevertVerdict(guard, env.stack())
    if (verdict !== 'ok') return settled(record, verdict)
    for (let step = 0; step < guard.steps; step += 1) await env.undoOne()
    return settled(record, univerRevertOutcome(guard, env.stack()))
  }
  if (guard.kind === 'adapter' && env.kind === 'adapter') {
    const verdict = adapterRevertVerdict(guard, env.revision(), env.gridUndoDepth())
    if (verdict !== 'ok') return settled(record, verdict)
    return settled(record, (await env.undo(guard.steps)) ? 'reverted' : 'partial')
  }
  // the guard's kind does not match the workbook being edited
  return settled(record, 'expired')
}
