/**
 * C04 round-4 regression tests — the counterexample the independent SPEC
 * review (r3, REQUEST_CHANGES) raised:
 *
 * P0 (C04-R3-01) — a record the retention cap pushed out is DEAD for good: a
 *       late receipt of that work (e.g. the teardown cancel of a partially-
 *       applied work) must neither recreate the record nor re-attach the C03
 *       original snapshot riding along the receipt. A work's record is created
 *       at most once; whatever retires it (retention eviction, a replaced
 *       document) retires its restore point with it. An expired restore point
 *       never revives — and can never take later edits back with it.
 * pins (already-safe siblings of the same counterexample, kept from
 * regressing while the eviction path is fixed):
 *   - a released restore point (snapshot cap) stays released when a late
 *     receipt carries the snapshot again (released ≠ restored, R3-03).
 *   - a reloaded record keeps its `restored` state on a late receipt.
 */
import { describe, expect, it } from 'vitest'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import {
  createDocRunLog,
  runChangesState,
  type DocRunReceiptLike,
} from '../src/renderer/ai/run-changes'
import { MAX_CHAT_ENTRIES } from '../src/renderer/ai/chat-retention'

const receipt = (over: Partial<DocRunReceiptLike> = {}): DocRunReceiptLike => ({
  runId: 'w1',
  connectionId: 'conn-A',
  documentId: 'test.docx',
  changes: 1,
  state: 'completed',
  snapshot: {},
  ...over,
})

const key = 'external:conn-A\u0000w1'
const snap = (): ProseMirrorNode => ({}) as ProseMirrorNode

/** push the transcript past MAX_CHAT_ENTRIES so retention evicts the oldest record */
function fillLog(log: ReturnType<typeof createDocRunLog>): void {
  for (let i = 0; i < MAX_CHAT_ENTRIES; i++) {
    log.loadBuiltin({ state: 'applied', count: 1 }, snap())
  }
}

describe('P0: a retired record never comes back', () => {
  it('the late cancel receipt of an evicted work recreates neither the card nor the restore reference', () => {
    const log = createDocRunLog()
    log.setDocumentKey('doc-A')
    // the open work lands changes and pins its pre-change restore point
    log.observe(receipt({ state: 'changed', changes: 1, snapshot: snap() }))
    expect(log.canRevert(key)).toBe(true)

    // the retention cap pushes the record out of the transcript entirely
    fillLog(log)
    expect(log.records().some((r) => r.key === key)).toBe(false)

    // the late receipt (the teardown cancel of the partially-applied work)
    // carries the C03 original snapshot — it must revive nothing
    log.observe(receipt({ state: 'cancelled', changes: 1, snapshot: snap() }))
    expect(log.records().some((r) => r.key === key)).toBe(false)
    expect(log.canRevert(key)).toBe(false)
    expect(log.restoreRef(key)).toBeUndefined()
  })

  it('a late receipt chain cannot rebuild the evicted record piece by piece', () => {
    const log = createDocRunLog()
    log.setDocumentKey('doc-A')
    log.observe(receipt({ state: 'changed', changes: 1, snapshot: snap() }))
    fillLog(log)
    expect(log.records().some((r) => r.key === key)).toBe(false)

    // a snapshot-less late receipt first, the snapshot-carrying one later
    log.observe(receipt({ state: 'cancelled', changes: 1, snapshot: undefined }))
    log.observe(receipt({ state: 'cancelled', changes: 1, snapshot: snap() }))
    expect(log.records().some((r) => r.key === key)).toBe(false)
    expect(log.canRevert(key)).toBe(false)
    expect(log.restoreRef(key)).toBeUndefined()
  })

  it('a reloaded record that retention then evicts is not rebuilt by a late receipt', () => {
    const log = createDocRunLog()
    log.setDocumentKey('doc-A')
    // the transcript persist/reload path brings the work's record back
    log.loadStored([
      {
        key,
        origin: 'external',
        runId: 'w1',
        connectionId: 'conn-A',
        documentId: 'test.docx',
        changes: { state: 'applied' },
      },
    ])
    fillLog(log)
    expect(log.records().some((r) => r.key === key)).toBe(false)

    log.observe(receipt({ state: 'cancelled', changes: 1, snapshot: snap() }))
    expect(log.records().some((r) => r.key === key)).toBe(false)
    expect(log.canRevert(key)).toBe(false)
    expect(log.restoreRef(key)).toBeUndefined()
  })
})

describe('pins: an expired restore point stays expired', () => {
  it('a released restore point is not re-attached when a late receipt carries the snapshot again', () => {
    const log = createDocRunLog()
    log.setDocumentKey('doc-A')
    // six snapshot-holding records: the snapshot cap releases the oldest one
    log.observe(receipt({ runId: 'w0', changes: 1, snapshot: snap() }))
    for (let i = 0; i < 5; i++) {
      log.loadBuiltin({ state: 'applied', count: 1 }, snap())
    }
    const before = log.records().find((r) => r.runId === 'w0')!
    expect(before.snapshot).toBeUndefined()
    expect(before.restore).toBe('released')

    // the late receipt carries the C03 original snapshot again
    log.observe(
      receipt({ runId: 'w0', state: 'cancelled', changes: 1, snapshot: snap() }),
    )
    const after = log.records().find((r) => r.runId === 'w0')!
    expect(after.snapshot).toBeUndefined()
    expect(after.restore).toBe('released')
    expect(log.canRevert('external:conn-A\u0000w0')).toBe(false)
    // the card it draws is the expired one, never a live restore offer
    expect(runChangesState(after.changes!, after.snapshot)).toBe('expired')
  })

  it('a reloaded record keeps its restored state when a late receipt arrives', () => {
    const log = createDocRunLog()
    log.setDocumentKey('doc-A')
    log.loadStored([
      {
        key,
        origin: 'external',
        runId: 'w1',
        connectionId: 'conn-A',
        documentId: 'test.docx',
        changes: { state: 'applied' },
      },
    ])
    log.observe(receipt({ state: 'completed', changes: 1, snapshot: snap() }))
    const record = log.records().find((r) => r.key === key)!
    expect(record.snapshot).toBeUndefined()
    expect(record.restore).toBe('restored')
    expect(log.canRevert(key)).toBe(false)
    expect(runChangesState(record.changes!, record.snapshot)).toBe('expired')
  })
})
