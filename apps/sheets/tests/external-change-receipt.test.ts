/**
 * The sheets editor's local receipt of an external change (F01): work that
 * arrived through the MCP bridge's apply path and changed the open workbook
 * like any in-app edit. The editor records what the work changed (its work
 * record), shows it as the shared changes card, and takes it back through the
 * workbook's own undo — only the latest change, only while nothing was done
 * since (the existing ai-run-receipt.ts verdicts), and never touching the body
 * on a refusal.
 *
 * The scenario is the F01 normal application: an external work reads the open
 * workbook and writes B2 only. Everything else — the other cells, the second
 * sheet — must stand after both the apply and any later revert.
 *
 * The regressions pin the boundaries around that normal path: what counts as a
 * change is decided by typed cell content (the display text can hide a change
 * and must never drop one — `null` and `''` are distinct typed contents in both
 * directions, while identical nulls and identical empty strings change
 * nothing), a revert takes back only what its card lists (a
 * span covering unlisted effects is blocked before any undo, and a proven
 * no-op is truthfully distinct from a block), and a missing or null workbook
 * binding is rejected even when both sides are equally missing. A zero-step
 * guard is pinned too: it carries nothing the undo could take back.
 */
import { describe, expect, it, vi } from 'vitest'

import { InMemoryWorkbookAdapter } from '@genoffice/xlsx-gateway/domain/in-memory-workbook'
import type { CellChange } from '@genoffice/xlsx-gateway/domain/workbook.types'

import * as externalReceipt from '../src/renderer/external-change-receipt'
import {
  externalApplyGuard,
  externalChangeCard,
  externalChangesFromPlan,
  recordExternalChange,
  revertExternalChange,
  type ExternalChangeRecord,
  type ExternalUndoEnv,
} from '../src/renderer/external-change-receipt'

function workbook(): InMemoryWorkbookAdapter {
  return new InMemoryWorkbookAdapter({
    revision: 0,
    sheets: [
      {
        id: 'sheet-1',
        name: 'Sheet1',
        cells: { A1: { value: 'header' }, B2: { value: 100 }, C3: { value: 'keep' } },
      },
      { id: 'sheet-2', name: 'Sheet2', cells: { A1: { value: 'other sheet' } } },
    ],
  })
}

function applyOps(
  adapter: InMemoryWorkbookAdapter,
  operations: unknown[],
  transactionId: string,
): { plan: ReturnType<InMemoryWorkbookAdapter['plan']>; revision: number } {
  const plan = adapter.plan({
    dslVersion: 1,
    transactionId,
    baseRevision: adapter.getSnapshot().revision,
    summary: 'external',
    operations,
  })
  return { plan, revision: adapter.apply(plan).revision }
}

/** one external work's B2-only batch, planned and applied like any other apply */
function applyB2(
  adapter: InMemoryWorkbookAdapter,
  value: number,
  transactionId: string,
): { plan: { cellChanges: readonly CellChange[] }; revision: number } {
  return applyOps(
    adapter,
    [{ op: 'set_cell', sheetId: 'sheet-1', address: 'B2', value }],
    transactionId,
  )
}

function setCell(
  adapter: InMemoryWorkbookAdapter,
  address: string,
  value: string,
  transactionId: string,
): number {
  const plan = adapter.plan({
    dslVersion: 1,
    transactionId,
    baseRevision: adapter.getSnapshot().revision,
    summary: 'edit',
    operations: [{ op: 'set_cell', sheetId: 'sheet-1', address, value }],
  })
  return adapter.apply(plan).revision
}

function adapterEnv(
  adapter: InMemoryWorkbookAdapter,
  undo: (steps: number) => boolean,
): ExternalUndoEnv {
  return {
    kind: 'adapter',
    workbook: adapter,
    revision: () => adapter.getSnapshot().revision,
    gridUndoDepth: () => 0,
    undo,
  }
}

describe('external change receipt — B2-only normal application', () => {
  it('records exactly the cells the work changed and leaves every other cell and sheet alone', () => {
    const adapter = workbook()
    const { plan, revision } = applyB2(adapter, 200, 'ext-1')
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: externalChangesFromPlan(plan),
      unattributed: false,
      guard: { kind: 'adapter', revision, steps: 1 },
    })
    expect(record.changes).toEqual([
      { sheetId: 'sheet-1', address: 'B2', before: '100', after: '200' },
    ])
    expect(record.receipt.opCount).toBe(1)
    expect(record.receipt.undoSteps).toBe(1)
    const snapshot = adapter.getSnapshot()
    expect(snapshot.sheets[0]?.cells).toMatchObject({
      A1: { value: 'header' },
      B2: { value: 200 },
      C3: { value: 'keep' },
    })
    expect(snapshot.sheets[1]?.cells.A1?.value).toBe('other sheet')
    expect(snapshot.revision).toBe(revision)
  })

  it('shows the change card: one named line for B2 with its new value', () => {
    const adapter = workbook()
    const { plan, revision } = applyB2(adapter, 200, 'ext-1')
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: externalChangesFromPlan(plan),
      unattributed: false,
      guard: { kind: 'adapter', revision, steps: 1 },
    })
    const card = externalChangeCard(record)
    expect(card.state).toBe('applied')
    expect(card.count).toBe(1)
    expect(card.lines).toEqual([{ kind: 'named', from: 'B2', to: '200', showable: true }])
  })
})

describe('a write that changes nothing is not a change', () => {
  it('records zero cells for a same-value write — empty card, undo span untouched', () => {
    const adapter = workbook()
    // B2 already holds 100: the write changes nothing
    const plan = adapter.plan({
      dslVersion: 1,
      transactionId: 'ext-noop',
      baseRevision: adapter.getSnapshot().revision,
      summary: 'external',
      operations: [{ op: 'set_cell', sheetId: 'sheet-1', address: 'B2', value: 100 }],
    })
    expect(plan.cellChanges).toHaveLength(1) // the plan still spans the write
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: externalChangesFromPlan(plan),
      unattributed: false,
      guard: { kind: 'adapter', revision: adapter.apply(plan).revision, steps: 1 },
    })
    expect(record.changes).toEqual([])
    expect(record.receipt.opCount).toBe(0)
    expect(record.receipt.undoSteps).toBe(1) // the undo span is built from the history, not the card
    const card = externalChangeCard(record)
    expect(card.count).toBe(0)
    expect(card.lines).toEqual([])
  })

  it('keeps only the cells a mixed batch actually changed', () => {
    const adapter = workbook()
    const plan = adapter.plan({
      dslVersion: 1,
      transactionId: 'ext-mixed',
      baseRevision: adapter.getSnapshot().revision,
      summary: 'external',
      operations: [
        { op: 'set_cell', sheetId: 'sheet-1', address: 'B2', value: 100 }, // no-op
        { op: 'set_cell', sheetId: 'sheet-1', address: 'C3', value: 'changed' },
      ],
    })
    expect(externalChangesFromPlan(plan)).toEqual([
      { sheetId: 'sheet-1', address: 'C3', before: 'keep', after: 'changed' },
    ])
  })
})

describe('the record is bound to its workbook instance', () => {
  it('refuses a record of another workbook instance even at the same revision', async () => {
    const adapterA = workbook()
    const { plan, revision } = applyB2(adapterA, 200, 'ext-1')
    const record = recordExternalChange({
      workbook: adapterA,
      workId: 'call:1',
      changes: externalChangesFromPlan(plan),
      unattributed: false,
      guard: { kind: 'adapter', revision, steps: 1 },
    })
    // a separate workbook instance whose own edit sits at the SAME revision
    const adapterB = workbook()
    setCell(adapterB, 'A1', 'B edit', 'user-1')
    expect(adapterB.getSnapshot().revision).toBe(revision)
    const bodyB = adapterB.getSnapshot()
    const undo = vi.fn(() => true)
    const refused = await revertExternalChange(record, adapterEnv(adapterB, undo))
    expect(refused.receipt.state).toBe('expired')
    expect(undo).not.toHaveBeenCalled()
    // neither workbook instance was mutated
    expect(adapterB.getSnapshot()).toEqual(bodyB)
    expect(adapterA.getSnapshot().sheets[0]?.cells.B2?.value).toBe(200)
    // and the record itself was not mutated — the refusal settles a copy
    expect(record.receipt.state).toBeUndefined()
  })

  it('refuses a record that was never bound to a workbook instance', async () => {
    const adapter = workbook()
    const unbound = {
      workId: 'call:1',
      changes: [{ sheetId: 'sheet-1', address: 'B2', before: '100', after: '200' }],
      receipt: { opCount: 1, undoSteps: 1, guard: { kind: 'adapter', revision: 1, steps: 1 } },
    } as unknown as ExternalChangeRecord
    const undo = vi.fn(() => true)
    const refused = await revertExternalChange(unbound, adapterEnv(adapter, undo))
    expect(refused.receipt.state).toBe('expired')
    expect(undo).not.toHaveBeenCalled()
    expect(adapter.getSnapshot().sheets[0]?.cells.A1?.value).toBe('header')
  })
})

describe('a missing or null workbook identity is rejected even when both sides are equal', () => {
  it('rejects null bindings on both sides — null === null must never match', async () => {
    const adapter = workbook()
    const nullBound = {
      workId: 'call:1',
      workbook: null,
      changes: [{ sheetId: 'sheet-1', address: 'B2', before: '100', after: '200' }],
      unattributed: false,
      receipt: { opCount: 1, undoSteps: 1, guard: { kind: 'adapter', revision: 0, steps: 1 } },
    } as unknown as ExternalChangeRecord
    const bodyBefore = adapter.getSnapshot()
    const undo = vi.fn(() => true)
    const env: ExternalUndoEnv = {
      kind: 'adapter',
      workbook: null as unknown as object, // runtime null — the binding check must reject it
      revision: () => adapter.getSnapshot().revision,
      gridUndoDepth: () => 0,
      undo,
    }
    const refused = await revertExternalChange(nullBound, env)
    expect(refused.receipt.state).toBe('expired')
    expect(undo).not.toHaveBeenCalled()
    expect(adapter.getSnapshot()).toEqual(bodyBefore)
    // and the refusal settles a copy — the original record is untouched
    expect(nullBound.receipt.state).toBeUndefined()
  })

  it('rejects a null env binding against a properly bound record', async () => {
    const adapter = workbook()
    const { plan, revision } = applyB2(adapter, 200, 'ext-1')
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: externalChangesFromPlan(plan),
      unattributed: false,
      guard: { kind: 'adapter', revision, steps: 1 },
    })
    const bodyBefore = adapter.getSnapshot()
    const undo = vi.fn(() => true)
    const env: ExternalUndoEnv = {
      kind: 'adapter',
      workbook: null as unknown as object,
      revision: () => adapter.getSnapshot().revision,
      gridUndoDepth: () => 0,
      undo,
    }
    const refused = await revertExternalChange(record, env)
    expect(refused.receipt.state).toBe('expired')
    expect(undo).not.toHaveBeenCalled()
    expect(adapter.getSnapshot()).toEqual(bodyBefore)
  })
})

describe('semantic content decides what changed — display text never does', () => {
  it("keeps a type change the display hides: number 5 becomes text '5'", () => {
    const adapter = new InMemoryWorkbookAdapter({
      revision: 0,
      sheets: [{ id: 'sheet-1', name: 'Sheet1', cells: { B2: { value: 5 } } }],
    })
    const { plan } = applyOps(
      adapter,
      [{ op: 'set_cell', sheetId: 'sheet-1', address: 'B2', value: '5' }],
      'type-1',
    )
    // the display text is '5' on both sides — the typed content still moved
    expect(externalChangesFromPlan(plan)).toEqual([
      { sheetId: 'sheet-1', address: 'B2', before: '5', after: '5' },
    ])
  })

  it("keeps the reverse type change: text '5' becomes number 5", () => {
    const adapter = new InMemoryWorkbookAdapter({
      revision: 0,
      sheets: [{ id: 'sheet-1', name: 'Sheet1', cells: { B2: { value: '5' } } }],
    })
    const { plan } = applyOps(
      adapter,
      [{ op: 'set_cell', sheetId: 'sheet-1', address: 'B2', value: 5 }],
      'type-2',
    )
    expect(externalChangesFromPlan(plan)).toEqual([
      { sheetId: 'sheet-1', address: 'B2', before: '5', after: '5' },
    ])
  })

  it('keeps a text-to-formula transition whose display is identical', () => {
    const adapter = new InMemoryWorkbookAdapter({
      revision: 0,
      sheets: [{ id: 'sheet-1', name: 'Sheet1', cells: { A1: { value: '=B2*2' } } }],
    })
    const { plan } = applyOps(
      adapter,
      [{ op: 'set_formula', sheetId: 'sheet-1', address: 'A1', formula: '=B2*2' }],
      'type-3',
    )
    // text '=B2*2' and formula '=B2*2' read the same — one is content, one is not
    expect(externalChangesFromPlan(plan)).toEqual([
      { sheetId: 'sheet-1', address: 'A1', before: '=B2*2', after: '=B2*2' },
    ])
  })

  it('keeps a formula-to-text transition whose display is identical', () => {
    const adapter = new InMemoryWorkbookAdapter({
      revision: 0,
      sheets: [{ id: 'sheet-1', name: 'Sheet1', cells: { A1: { value: null, formula: '=B2*2' } } }],
    })
    const { plan } = applyOps(
      adapter,
      [{ op: 'set_cell', sheetId: 'sheet-1', address: 'A1', value: '=B2*2' }],
      'type-4',
    )
    expect(externalChangesFromPlan(plan)).toEqual([
      { sheetId: 'sheet-1', address: 'A1', before: '=B2*2', after: '=B2*2' },
    ])
  })

  it('compares the raw typed content when a rawValue is present, never the display', () => {
    // same raw content: the display moved alone — not a change
    expect(
      externalChangesFromPlan({
        cellChanges: [
          {
            sheetId: 'sheet-1',
            address: 'A1',
            before: { value: '5.00', rawValue: 5 },
            after: { value: '5', rawValue: 5 },
          },
        ],
      }),
    ).toEqual([])
    // the raw type moved under an unchanged display — a change
    expect(
      externalChangesFromPlan({
        cellChanges: [
          {
            sheetId: 'sheet-1',
            address: 'A1',
            before: { value: '5.00', rawValue: 5 },
            after: { value: '5.00', rawValue: '5' },
          },
        ],
      }),
    ).toEqual([{ sheetId: 'sheet-1', address: 'A1', before: '5.00', after: '5.00' }])
  })

  it('normalizes the formula prefix before comparing content', () => {
    // the DSL round-trips strip and add exactly one '=' — same formula, no change
    expect(
      externalChangesFromPlan({
        cellChanges: [
          {
            sheetId: 'sheet-1',
            address: 'A1',
            before: { value: null, formula: 'B2*2' },
            after: { value: null, formula: '=B2*2' },
          },
        ],
      }),
    ).toEqual([])
  })
})

describe('null and the empty string are distinct typed contents', () => {
  it("keeps the clear: empty string '' becomes null under an identical display", () => {
    expect(
      externalChangesFromPlan({
        cellChanges: [
          {
            sheetId: 'sheet-1',
            address: 'A1',
            before: { value: '' },
            after: { value: null },
          },
        ],
      }),
    ).toEqual([{ sheetId: 'sheet-1', address: 'A1', before: '', after: '' }])
  })

  it("keeps the reverse clear: null becomes empty string ''", () => {
    expect(
      externalChangesFromPlan({
        cellChanges: [
          {
            sheetId: 'sheet-1',
            address: 'A1',
            before: { value: null },
            after: { value: '' },
          },
        ],
      }),
    ).toEqual([{ sheetId: 'sheet-1', address: 'A1', before: '', after: '' }])
  })

  it('identical nulls and identical empty strings change nothing', () => {
    const changes = externalChangesFromPlan({
      cellChanges: [
        { sheetId: 'sheet-1', address: 'A1', before: { value: null }, after: { value: null } },
        { sheetId: 'sheet-1', address: 'B2', before: { value: '' }, after: { value: '' } },
      ],
    })
    expect(changes).toEqual([])
    // and the receipt counts it as zero work: empty card, nothing to take back
    const record = recordExternalChange({
      workbook: {},
      workId: 'call:1',
      changes,
      unattributed: false,
      guard: { kind: 'adapter', revision: 1, steps: 1 },
    })
    expect(record.receipt.opCount).toBe(0)
    const card = externalChangeCard(record)
    expect(card.count).toBe(0)
    expect(card.lines).toEqual([])
  })

  it("counts one change for a real ''→null write and takes it back to the empty string", async () => {
    const adapter = new InMemoryWorkbookAdapter({
      revision: 0,
      sheets: [{ id: 'sheet-1', name: 'Sheet1', cells: { B2: { value: '' } } }],
    })
    const { plan, revision } = applyOps(
      adapter,
      [{ op: 'set_cell', sheetId: 'sheet-1', address: 'B2', value: null }],
      'null-1',
    )
    // the display reads '' on both sides — the typed content still moved
    expect(externalChangesFromPlan(plan)).toEqual([
      { sheetId: 'sheet-1', address: 'B2', before: '', after: '' },
    ])
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: externalChangesFromPlan(plan),
      unattributed: false,
      guard: { kind: 'adapter', revision, steps: 1 },
    })
    expect(record.receipt.opCount).toBe(1)
    expect(record.receipt.undoSteps).toBe(1)
    const card = externalChangeCard(record)
    expect(card.count).toBe(1)
    expect(card.lines).toEqual([{ kind: 'named', from: 'B2', to: '', showable: true }])
    const undo = vi.fn((steps: number) => {
      for (let step = 0; step < steps; step += 1) adapter.undo()
      return true
    })
    const reverted = await revertExternalChange(record, adapterEnv(adapter, undo))
    expect(reverted.receipt.state).toBe('reverted')
    expect(undo).toHaveBeenCalledTimes(1)
    expect(undo).toHaveBeenCalledWith(1)
    // the typed content comes back as the empty string — not null
    expect(adapter.getSnapshot().sheets[0]?.cells.B2?.value).toBe('')
  })

  it("counts one change for a real null→'' write and takes it back to null", async () => {
    const adapter = new InMemoryWorkbookAdapter({
      revision: 0,
      sheets: [{ id: 'sheet-1', name: 'Sheet1', cells: { B2: { value: null } } }],
    })
    const { plan, revision } = applyOps(
      adapter,
      [{ op: 'set_cell', sheetId: 'sheet-1', address: 'B2', value: '' }],
      'null-2',
    )
    expect(externalChangesFromPlan(plan)).toEqual([
      { sheetId: 'sheet-1', address: 'B2', before: '', after: '' },
    ])
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: externalChangesFromPlan(plan),
      unattributed: false,
      guard: { kind: 'adapter', revision, steps: 1 },
    })
    expect(record.receipt.opCount).toBe(1)
    expect(externalChangeCard(record).count).toBe(1)
    const undo = vi.fn((steps: number) => {
      for (let step = 0; step < steps; step += 1) adapter.undo()
      return true
    })
    const reverted = await revertExternalChange(record, adapterEnv(adapter, undo))
    expect(reverted.receipt.state).toBe('reverted')
    expect(undo).toHaveBeenCalledTimes(1)
    // the typed content comes back as null — an empty cell, not ''
    expect(adapter.getSnapshot().sheets[0]?.cells.B2?.value).toBeNull()
  })
})

describe('a guard with no steps has nothing to take back', () => {
  it('a zero-step guard reads expired from the start and a revert never relabels it', async () => {
    const adapter = workbook()
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: [],
      unattributed: false,
      guard: { kind: 'adapter', revision: adapter.getSnapshot().revision, steps: 0 },
    })
    // the zero undo span settles the card before any revert is attempted
    expect(externalChangeCard(record).state).toBe('expired')
    const bodyBefore = adapter.getSnapshot()
    const undo = vi.fn(() => true)
    const result = await revertExternalChange(record, adapterEnv(adapter, undo))
    expect(result).toBe(record) // returned unchanged — never relabelled
    expect(result.receipt.state).toBeUndefined()
    expect(undo).not.toHaveBeenCalled()
    expect(adapter.getSnapshot()).toEqual(bodyBefore)
  })

  it('the steps<=0 gate repeats the rule fail-closed under an explicitly applied state', async () => {
    const adapter = workbook()
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: [{ sheetId: 'sheet-1', address: 'B2', before: '100', after: '200' }],
      unattributed: false,
      guard: { kind: 'adapter', revision: adapter.getSnapshot().revision, steps: 0 },
    })
    // a state explicitly marked 'applied' slips past the derived expiry — the
    // gate inside the revert settles 'expired' before any undo runs
    const forced: ExternalChangeRecord = { ...record, receipt: { ...record.receipt, state: 'applied' } }
    const bodyBefore = adapter.getSnapshot()
    const undo = vi.fn(() => true)
    const result = await revertExternalChange(forced, adapterEnv(adapter, undo))
    expect(result.receipt.state).toBe('expired')
    expect(undo).not.toHaveBeenCalled()
    expect(adapter.getSnapshot()).toEqual(bodyBefore)
    // and the input record was not mutated — the settle works on a copy
    expect(record.receipt.state).toBeUndefined()
  })
})

describe('the plan scope flags what the cell record cannot list', () => {
  it('a rename-only plan carries an unattributed effect', () => {
    const adapter = workbook()
    const { plan } = applyOps(
      adapter,
      [{ op: 'rename_sheet', sheetId: 'sheet-1', name: 'Renamed' }],
      'scope-1',
    )
    expect(externalReceipt.externalChangeScope(plan)).toEqual({ changes: [], unattributed: true })
  })

  it('a mixed batch keeps its cell change and flags the rename it cannot list', () => {
    const adapter = workbook()
    const { plan } = applyOps(
      adapter,
      [
        { op: 'set_cell', sheetId: 'sheet-1', address: 'B2', value: 200 },
        { op: 'rename_sheet', sheetId: 'sheet-1', name: 'Renamed' },
      ],
      'scope-2',
    )
    expect(externalReceipt.externalChangeScope(plan)).toEqual({
      changes: [{ sheetId: 'sheet-1', address: 'B2', before: '100', after: '200' }],
      unattributed: true,
    })
  })

  it('a cell-only plan and a proven no-op both vouch for their scope', () => {
    const adapter = workbook()
    const cellOnly = applyOps(
      adapter,
      [{ op: 'set_cell', sheetId: 'sheet-1', address: 'B2', value: 200 }],
      'scope-3',
    )
    expect(externalReceipt.externalChangeScope(cellOnly.plan)).toEqual({
      changes: [{ sheetId: 'sheet-1', address: 'B2', before: '100', after: '200' }],
      unattributed: false,
    })
    const noop = applyOps(
      adapter,
      [{ op: 'set_cell', sheetId: 'sheet-1', address: 'B2', value: 200 }],
      'scope-4',
    )
    expect(externalReceipt.externalChangeScope(noop.plan)).toEqual({
      changes: [],
      unattributed: false,
    })
  })

  it('a plan that does not describe its non-cell scope cannot vouch for it', () => {
    // fail closed: missing scope information counts as unattributed effects
    expect(
      externalReceipt.externalChangeScope({
        cellChanges: [
          {
            sheetId: 'sheet-1',
            address: 'B2',
            before: { value: 100 },
            after: { value: 200 },
          },
        ],
      }),
    ).toEqual({
      changes: [{ sheetId: 'sheet-1', address: 'B2', before: '100', after: '200' }],
      unattributed: true,
    })
  })
})

describe('the revert never takes back a change the card does not show', () => {
  it('a rename-only batch: the card flags the hidden change and the revert is blocked', async () => {
    const adapter = workbook()
    const { plan, revision } = applyOps(
      adapter,
      [{ op: 'rename_sheet', sheetId: 'sheet-1', name: 'Renamed' }],
      'rename-1',
    )
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: externalChangesFromPlan(plan),
      unattributed: true, // the batch carried the rename the cell record cannot list
      guard: { kind: 'adapter', revision, steps: 1 },
    })
    // the card shows zero cell lines but must not read as "nothing changed"
    const card = externalChangeCard(record)
    expect(card.count).toBe(0)
    expect(card.unattributed).toBe(true)
    const bodyBefore = adapter.getSnapshot()
    const undo = vi.fn(() => true)
    const blocked = await revertExternalChange(record, adapterEnv(adapter, undo))
    expect(blocked.receipt.state).toBe('refused')
    expect(undo).not.toHaveBeenCalled()
    // the hidden rename is not silently undone
    expect(adapter.getSnapshot()).toEqual(bodyBefore)
    expect(adapter.getSnapshot().sheets[0]?.name).toBe('Renamed')
  })

  it('a mixed batch refuses the whole revert — the hidden rename is never undone', async () => {
    const adapter = workbook()
    const { plan, revision } = applyOps(
      adapter,
      [
        { op: 'set_cell', sheetId: 'sheet-1', address: 'B2', value: 200 },
        { op: 'rename_sheet', sheetId: 'sheet-1', name: 'Renamed' },
      ],
      'mixed-1',
    )
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: externalChangesFromPlan(plan),
      unattributed: true, // incomplete scope: the rename is not in `changes`
      guard: { kind: 'adapter', revision, steps: 1 },
    })
    expect(record.receipt.opCount).toBe(1)
    const bodyBefore = adapter.getSnapshot()
    const undo = vi.fn(() => true)
    const blocked = await revertExternalChange(record, adapterEnv(adapter, undo))
    // fail closed before any undo: neither the listed cell write nor the
    // unlisted rename goes back behind the card's back
    expect(blocked.receipt.state).toBe('refused')
    expect(undo).not.toHaveBeenCalled()
    expect(adapter.getSnapshot()).toEqual(bodyBefore)
    expect(adapter.getSnapshot().sheets[0]?.cells.B2?.value).toBe(200)
    expect(adapter.getSnapshot().sheets[0]?.name).toBe('Renamed')
  })

  it('a proven semantic no-op is not a block: nothing to take back, body untouched', async () => {
    const adapter = workbook()
    const { plan, revision } = applyOps(
      adapter,
      [{ op: 'set_cell', sheetId: 'sheet-1', address: 'B2', value: 100 }], // same value
      'noop-1',
    )
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: externalChangesFromPlan(plan),
      unattributed: false, // the batch carried nothing outside the (empty) cell record
      guard: { kind: 'adapter', revision, steps: 1 },
    })
    expect(record.receipt.opCount).toBe(0)
    // the card truthfully says "nothing changed" — no hidden effects behind it
    expect(externalChangeCard(record).unattributed).toBe(false)
    const bodyBefore = adapter.getSnapshot()
    const undo = vi.fn(() => true)
    const result = await revertExternalChange(record, adapterEnv(adapter, undo))
    // a no-op outcome, truthfully distinct from a block ('refused')
    expect(result.receipt.state).toBe('reverted')
    expect(result.receipt.state).not.toBe('refused')
    expect(undo).not.toHaveBeenCalled() // nothing stands to be taken back
    expect(adapter.getSnapshot()).toEqual(bodyBefore) // body AND revision untouched
  })

  it("a type change hidden by the display reverts through the record, not behind a 0-count card", async () => {
    const adapter = new InMemoryWorkbookAdapter({
      revision: 0,
      sheets: [{ id: 'sheet-1', name: 'Sheet1', cells: { B2: { value: 5 } } }],
    })
    const { plan, revision } = applyOps(
      adapter,
      [{ op: 'set_cell', sheetId: 'sheet-1', address: 'B2', value: '5' }],
      'type-revert',
    )
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: externalChangesFromPlan(plan),
      unattributed: false,
      guard: { kind: 'adapter', revision, steps: 1 },
    })
    // the change the display hides is ON the card — count 1, not 0
    expect(externalChangeCard(record).count).toBe(1)
    const undo = vi.fn((steps: number) => {
      for (let step = 0; step < steps; step += 1) adapter.undo()
      return true
    })
    const reverted = await revertExternalChange(record, adapterEnv(adapter, undo))
    expect(reverted.receipt.state).toBe('reverted')
    expect(undo).toHaveBeenCalledTimes(1)
    // the typed content is restored: number 5, not text '5'
    expect(adapter.getSnapshot().sheets[0]?.cells.B2?.value).toBe(5)
  })
})

describe('formula cells show their = text exactly once', () => {
  it('shows a new formula as =B2*2, never ==B2*2', () => {
    const adapter = workbook()
    const plan = adapter.plan({
      dslVersion: 1,
      transactionId: 'ext-formula',
      baseRevision: adapter.getSnapshot().revision,
      summary: 'external',
      operations: [{ op: 'set_formula', sheetId: 'sheet-1', address: 'C3', formula: '=B2*2' }],
    })
    const changes = externalChangesFromPlan(plan)
    expect(changes).toEqual([{ sheetId: 'sheet-1', address: 'C3', before: 'keep', after: '=B2*2' }])
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes,
      unattributed: false,
      guard: { kind: 'adapter', revision: adapter.apply(plan).revision, steps: 1 },
    })
    expect(externalChangeCard(record).lines).toEqual([
      { kind: 'named', from: 'C3', to: '=B2*2', showable: true },
    ])
  })

  it('shows a formula change with one = on both sides; a rewrite to the same formula is not a change', () => {
    const adapter = workbook()
    const formulaOp = (formula: string, transactionId: string) => ({
      dslVersion: 1,
      transactionId,
      baseRevision: adapter.getSnapshot().revision,
      summary: 'external',
      operations: [{ op: 'set_formula', sheetId: 'sheet-1', address: 'C3', formula }],
    })
    adapter.apply(adapter.plan(formulaOp('=B2*2', 'ext-f1')))
    const changed = adapter.plan(formulaOp('=B3*3', 'ext-f2'))
    expect(externalChangesFromPlan(changed)).toEqual([
      { sheetId: 'sheet-1', address: 'C3', before: '=B2*2', after: '=B3*3' },
    ])
    adapter.apply(changed)
    // rewriting the formula the cell already carries changes nothing
    const noop = adapter.plan(formulaOp('=B3*3', 'ext-f3'))
    expect(externalChangesFromPlan(noop)).toEqual([])
  })
})

describe('external change undo integration', () => {
  it('takes the latest change back through the workbook undo and restores only what it changed', async () => {
    const adapter = workbook()
    const { plan, revision } = applyB2(adapter, 200, 'ext-1')
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: externalChangesFromPlan(plan),
      unattributed: false,
      guard: { kind: 'adapter', revision, steps: 1 },
    })
    const undo = vi.fn((steps: number) => {
      for (let step = 0; step < steps; step += 1) adapter.undo()
      return true
    })
    const reverted = await revertExternalChange(record, adapterEnv(adapter, undo))
    expect(reverted.receipt.state).toBe('reverted')
    expect(undo).toHaveBeenCalledTimes(1)
    expect(undo).toHaveBeenCalledWith(1)
    const snapshot = adapter.getSnapshot()
    expect(snapshot.sheets[0]?.cells).toMatchObject({
      A1: { value: 'header' },
      B2: { value: 100 },
      C3: { value: 'keep' },
    })
    expect(snapshot.sheets[1]?.cells.A1?.value).toBe('other sheet')
  })

  it('refuses after a later edit and leaves the body exactly as it stands', async () => {
    const adapter = workbook()
    const { plan, revision } = applyB2(adapter, 200, 'ext-1')
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: externalChangesFromPlan(plan),
      unattributed: false,
      guard: { kind: 'adapter', revision, steps: 1 },
    })
    setCell(adapter, 'A1', 'edited', 'user-1')
    const bodyBefore = adapter.getSnapshot()
    const undo = vi.fn(() => true)
    const refused = await revertExternalChange(record, adapterEnv(adapter, undo))
    expect(refused.receipt.state).toBe('refused')
    expect(undo).not.toHaveBeenCalled()
    expect(adapter.getSnapshot()).toEqual(bodyBefore)
  })

  it('takes back only the latest change — an earlier one is refused once a later landed', async () => {
    const adapter = workbook()
    const first = applyB2(adapter, 200, 'ext-1')
    const recordA = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: externalChangesFromPlan(first.plan),
      unattributed: false,
      guard: { kind: 'adapter', revision: first.revision, steps: 1 },
    })
    const second = applyB2(adapter, 900, 'ext-2')
    const recordB = recordExternalChange({
      workbook: adapter,
      workId: 'call:2',
      changes: externalChangesFromPlan(second.plan),
      unattributed: false,
      guard: { kind: 'adapter', revision: second.revision, steps: 1 },
    })
    const undo = vi.fn((steps: number) => {
      for (let step = 0; step < steps; step += 1) adapter.undo()
      return true
    })
    const env = adapterEnv(adapter, undo)
    const refusedA = await revertExternalChange(recordA, env)
    expect(refusedA.receipt.state).toBe('refused')
    expect(undo).not.toHaveBeenCalled()
    const revertedB = await revertExternalChange(recordB, env)
    expect(revertedB.receipt.state).toBe('reverted')
    const snapshot = adapter.getSnapshot()
    // B's change is gone again, A's refused change still stands
    expect(snapshot.sheets[0]?.cells.B2?.value).toBe(200)
  })

  it('never relabels a settled card — a second revert changes nothing', async () => {
    const adapter = workbook()
    const { plan, revision } = applyB2(adapter, 200, 'ext-1')
    const record = recordExternalChange({
      workbook: adapter,
      workId: 'call:1',
      changes: externalChangesFromPlan(plan),
      unattributed: false,
      guard: { kind: 'adapter', revision, steps: 1 },
    })
    const undo = vi.fn((steps: number) => {
      for (let step = 0; step < steps; step += 1) adapter.undo()
      return true
    })
    const env = adapterEnv(adapter, undo)
    const reverted = await revertExternalChange(record, env)
    expect(reverted.receipt.state).toBe('reverted')
    const again = await revertExternalChange(reverted, env)
    expect(again.receipt.state).toBe('reverted')
    expect(undo).toHaveBeenCalledTimes(1)
    expect(again).toBe(reverted)
  })
})

describe('the file workbook’s Univer undo stack', () => {
  const before = [{ tag: 'u0' }]
  const instance = {}

  function univerEnv(
    stack: unknown[],
    calls: { count: number },
    workbookInstance: object = instance,
  ): ExternalUndoEnv {
    return {
      kind: 'univer',
      workbook: workbookInstance,
      stack: () => stack,
      undoOne: () => {
        calls.count += 1
        stack.pop()
      },
    }
  }

  function recordOver(undoAfter: unknown[], undoDropped = false, workbookInstance: object = instance) {
    return recordExternalChange({
      workbook: workbookInstance,
      workId: 'call:1',
      changes: [{ sheetId: 'sheet-1', address: 'B2', before: '100', after: '200' }],
      unattributed: false,
      guard: externalApplyGuard(before, undoAfter, undoDropped),
    })
  }

  it('undoes exactly the entries the work pushed while they are still the newest', async () => {
    const e1 = { tag: 'ext1' }
    const e2 = { tag: 'ext2' }
    const record = recordOver([before[0], e1, e2])
    expect(record.receipt.undoSteps).toBe(2)
    const stack: unknown[] = [before[0], e1, e2]
    const calls = { count: 0 }
    const reverted = await revertExternalChange(record, univerEnv(stack, calls))
    expect(reverted.receipt.state).toBe('reverted')
    expect(calls.count).toBe(2)
    expect(stack).toEqual(before)
  })

  it('refuses while a later edit sits on top, and reports expired once the entries are gone', async () => {
    const entry = { tag: 'ext1' }
    const record = recordOver([before[0], entry])
    // a later edit landed on top of the work's entry
    const refusedCalls = { count: 0 }
    const refused = await revertExternalChange(
      record,
      univerEnv([before[0], entry, { tag: 'edit' }], refusedCalls),
    )
    expect(refused.receipt.state).toBe('refused')
    expect(refusedCalls.count).toBe(0)
    // the work's entry is gone (a save swapped the session)
    const goneCalls = { count: 0 }
    const gone = await revertExternalChange(record, univerEnv([...before], goneCalls))
    expect(gone.receipt.state).toBe('expired')
    expect(goneCalls.count).toBe(0)
  })

  it('a batch dropped over the undo budget is expired from the start', async () => {
    const record = recordOver([before[0], { tag: 'ext1' }], true)
    expect(externalChangeCard(record).state).toBe('expired')
    const calls = { count: 0 }
    const result = await revertExternalChange(record, univerEnv([...before], calls))
    expect(calls.count).toBe(0)
    expect(result).toBe(record)
  })

  it('refuses a record of another workbook instance before touching the stack', async () => {
    const entry = { tag: 'ext1' }
    const record = recordOver([before[0], entry])
    const stack: unknown[] = [before[0], entry]
    const calls = { count: 0 }
    const refused = await revertExternalChange(record, univerEnv(stack, calls, {}))
    expect(refused.receipt.state).toBe('expired')
    expect(calls.count).toBe(0)
    expect(stack).toEqual([before[0], entry])
    expect(record.receipt.state).toBeUndefined()
  })
})
