/**
 * C04 round-2 regression tests — the counterexamples the independent SPEC
 * review (r1, REQUEST_CHANGES) raised against the document-owned run log and
 * the panel wiring:
 *
 * P0  — records belong to the document INSTANCE: a replaced document's cards
 *       never show on the next one and its restore references are inert there.
 * P1-1 — record order follows the restore point (first change), so a restore
 *        takes back every later work, built-in or external.
 * P1-3 — every log change publishes a new snapshot array (React state sees it).
 * P1-4 — work metadata survives the transcript persist/reload path as
 *        `restored`, without a restore reference (never conflated with expiry).
 * P2  — the external work's accumulated landed changes stay on the record.
 */
import { describe, expect, it } from 'vitest'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import {
  createDocRunLog,
  runAsOwnDispatch,
  runChangesState,
  type DocRunReceiptLike,
} from '../src/renderer/ai/run-changes'

const receipt = (over: Partial<DocRunReceiptLike> = {}): DocRunReceiptLike => ({
  runId: 'w1',
  connectionId: 'conn-A',
  documentId: 'test.docx',
  changes: 1,
  state: 'completed',
  snapshot: {},
  // C04U (r9, 안2): `changeBinding` is retained for wire compatibility only —
  // the log NEVER reads it. Restore evidence is the request's own tagged
  // dispatch run; a change report alone never publishes a restore point
  // (R7-01 fail-closed)
  changeBinding: { before: { body: 'before' }, after: { body: 'after' } },
  ...over,
})

describe('P0: records belong to the document instance', () => {
  it('a replaced document leaves no cards behind and its references are inert', () => {
    const log = createDocRunLog()
    log.setDocumentKey('doc-A')
    // the run's own change lands as its tagged dispatch run; the restore point
    // follows the dispatch proof (C04U r9), never the registration
    const call = {}
    runAsOwnDispatch({ surface: 'builtin', call }, () =>
      log.noteTransaction({ body: 'before' }, { body: 'after' }, true),
    )
    const record = log.loadBuiltin({ state: 'applied', count: 1 }, {} as ProseMirrorNode)
    log.noteOwnChange(record.key, { body: 'before' }, call)
    expect(log.canRevert(record.key)).toBe(true)

    // the same editor opens another document (or a new one): the panel rebinds
    log.setDocumentKey('doc-B')
    // A's record does not appear on B…
    expect(log.records().filter((r) => r.documentKey === 'doc-A')).toHaveLength(0)
    // …and a stale reference held by a caller cannot touch B either
    expect(log.canRevert(record.key)).toBe(false)
    log.revert(record.key)
    expect(log.records().every((r) => r.changes?.state !== 'reverted')).toBe(true)
  })

  it('external receipts load under the bound instance only', () => {
    const log = createDocRunLog()
    log.setDocumentKey('doc-A')
    log.observe(receipt())
    expect(log.records()).toHaveLength(1)
    expect(log.records()[0]!.documentKey).toBe('doc-A')
    log.setDocumentKey('doc-B')
    log.observe(receipt({ runId: 'w2' }))
    const bRecords = log.records().filter((r) => r.documentKey === 'doc-B')
    expect(bRecords).toHaveLength(1)
    expect(bRecords[0]!.runId).toBe('w2')
  })
})

describe('P1-1: record order follows the restore point, not the report time', () => {
  it('a restore takes back an external work that landed inside a built-in run', () => {
    const log = createDocRunLog()
    // the built-in run's first change registers its record NOW (restore point)
    const builtin = log.beginBuiltin({} as ProseMirrorNode)
    // an external work lands between that first change and the run's end
    log.observe(receipt({ runId: 'x1', state: 'completed', snapshot: {} }))
    // …and only now does the built-in run report its outcome
    log.updateBuiltin(builtin.key, { state: 'applied', count: 2 })

    const keys = log.records().map((r) => r.key)
    expect(keys.indexOf(builtin.key)).toBeLessThan(keys.indexOf('external:conn-A\u0000x1'))
    // restoring the built-in run rewinds past the external work too
    log.revert(builtin.key)
    expect(log.records().map((r) => r.changes?.state)).toEqual(['reverted', 'reverted'])
    expect(log.records().every((r) => r.snapshot === undefined)).toBe(true)
    // no record pretends it is still applied
    expect(log.records().filter((r) => log.canRevert(r.key))).toHaveLength(0)
    // and the shared card state stays honest for both
    for (const r of log.records()) {
      expect(runChangesState(r.changes!, r.snapshot)).toBe('reverted')
    }
  })

  it('an earlier external work is NOT taken back by a later built-in run', () => {
    const log = createDocRunLog()
    // the external request dispatches its own tagged run first…
    const x1Call = {}
    runAsOwnDispatch({ surface: 'mcp', call: x1Call }, () =>
      log.noteTransaction({ body: 'x1-before' }, { body: 'x1-after' }, true),
    )
    // …and its receipt lands right after (the serialized bridge's order) —
    // the receipt carries its own request's call identity (R9-01)
    log.observe(receipt({ runId: 'x1', state: 'completed', snapshot: {}, dispatch: x1Call }))
    // the later built-in run lands its own tagged change (C04U r9)
    const builtinCall = {}
    runAsOwnDispatch({ surface: 'builtin', call: builtinCall }, () =>
      log.noteTransaction({ body: 'bi-before' }, { body: 'bi-after' }, true),
    )
    const builtin = log.beginBuiltin({} as ProseMirrorNode)
    log.noteOwnChange(builtin.key, { body: 'bi-before' }, builtinCall)
    log.updateBuiltin(builtin.key, { state: 'applied', count: 1 })
    log.revert(builtin.key)
    const external = log.records()[0]!
    const later = log.records()[1]!
    expect(external.changes?.state).toBe('applied')
    expect(log.canRevert(external.key)).toBe(true)
    expect(later.changes?.state).toBe('reverted')
  })
})

describe('P1-3: every change publishes a new snapshot array', () => {
  it('a first receipt after an empty log gives subscribers a new array', () => {
    const log = createDocRunLog()
    const seen: number[] = []
    log.subscribe(() => seen.push(log.records().length))
    const before = log.records()
    log.observe(receipt())
    const after = log.records()
    expect(after).not.toBe(before)
    expect(before).toHaveLength(0)
    expect(after).toHaveLength(1)
    expect(seen).toEqual([1])
    // and the next change is another new array, not a mutated one
    log.observe(receipt({ state: 'completed', changes: 2 }))
    expect(log.records()).not.toBe(after)
    expect(log.records()).toHaveLength(1)
    expect(seen).toEqual([1, 1])
  })
})

describe('P2: the work keeps its accumulated landed changes', () => {
  it("counts the real changes across the work's requests", () => {
    const log = createDocRunLog()
    log.observe(receipt({ changes: 1, state: 'changed' }))
    log.observe(receipt({ changes: 2, state: 'changed' }))
    log.observe(receipt({ changes: 3, state: 'completed' }))
    expect(log.records()).toHaveLength(1)
    expect(log.records()[0]!.landed).toBe(3)
    expect(log.records()[0]!.workState).toBe('completed')
    // distinct from the card's block count (built-in marks)
    expect(log.records()[0]!.changes?.count).toBeUndefined()
  })
})

describe('P1-4: transcript reload restores records without restore references', () => {
  it('persisted work metadata reloads as its own state, never as a live undo', () => {
    const log = createDocRunLog()
    // what the persist path stores: state + count, no snapshot
    const stored = [
      {
        key: 'builtin:1',
        origin: 'builtin' as const,
        changes: { state: 'applied' as const, count: 3 },
      },
    ]
    log.loadStored(stored)
    const record = log.records()[0]!
    expect(record.restore).toBe('restored')
    expect(record.snapshot).toBeUndefined()
    expect(log.canRevert(record.key)).toBe(false)
    // the card shows the run as expired — not actionable, not "reverted"
    expect(runChangesState(record.changes!, record.snapshot)).toBe('expired')
  })
})
