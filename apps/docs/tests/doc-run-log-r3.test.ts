/**
 * C04 round-3 regression tests — the counterexamples the independent SPEC
 * review (r2, REQUEST_CHANGES) raised:
 *
 * P0 (C04-R2-01) — a late receipt of a work that belonged to a REPLACED
 *       document must never load on the next one: the work's generation is
 *       bound at its first receipt (work start), and later receipts of
 *       another generation are dropped.
 * P1 (C04-R2-02) — the record's place in the history follows its RESTORE
 *       POINT (the snapshot capture, which follows the tool start), not the
 *       completion callback's arrival: a work landing after the capture is
 *       taken back by the built-in restore, a work landing before the capture
 *       survives it.
 * P1 (C04-R2-03) — the restore reference is re-read from the log at use time
 *       (`restoreRef`), so a released or replaced record can never restore.
 * P2 (C04-R2-02 companion) — a read-only run's provisional record leaves no
 *       trace (no record, no card).
 */
import { describe, expect, it } from 'vitest'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import {
  createDocRunLog,
  runAsOwnDispatch,
  type DocRunReceiptLike,
} from '../src/renderer/ai/run-changes'

const receipt = (over: Partial<DocRunReceiptLike> = {}): DocRunReceiptLike => ({
  runId: 'w1',
  connectionId: 'conn-A',
  documentId: 'test.docx',
  changes: 1,
  state: 'completed',
  snapshot: {},
  ...over,
})

describe('P0: a work belongs to the document it was born on', () => {
  it('a late receipt of a replaced document never loads on the next one', () => {
    const log = createDocRunLog()
    log.setDocumentKey('doc-A')
    // the work was born on A and left changes there
    log.observe(receipt({ runId: 'w1', changes: 2, snapshot: {} as ProseMirrorNode }))
    expect(log.records()).toHaveLength(1)

    // the same editor opens B: A's record leaves with it
    log.setDocumentKey('doc-B')
    expect(log.records()).toHaveLength(0)

    // a late A receipt (e.g. the teardown cancel with a positive count) arrives
    // AFTER the swap — it must not create anything on B
    log.observe(receipt({ runId: 'w1', changes: 1, state: 'cancelled' }))
    expect(log.records()).toHaveLength(0)
    expect(log.canRevert(`external:conn-A\u0000w1`)).toBe(false)

    // a work actually born on B is fine
    log.observe(receipt({ runId: 'w2' }))
    expect(log.records()).toHaveLength(1)
    expect(log.records()[0]!.runId).toBe('w2')
    expect(log.records()[0]!.documentKey).toBe('doc-B')
  })
})

describe('P1: the record keeps the place of its restore point', () => {
  it('a work landing after the capture point is taken back by the built-in restore', () => {
    const log = createDocRunLog()
    log.setDocumentKey('doc-A')
    // the built-in tool starts: the record takes its place at the capture
    const key = log.beginBuiltin().key
    // an external work lands mid-tool — after the capture
    log.observe(receipt({ runId: 'w1', snapshot: {} as ProseMirrorNode }))
    // the tool completes: the record gets its outcome and restore point
    log.updateBuiltin(key, { state: 'applied', count: 1 }, {} as ProseMirrorNode)

    log.revert(key)
    expect(log.records().find((r) => r.key === key)!.changes?.state).toBe('reverted')
    // the external work landed after the capture: the restore takes it back too
    expect(log.records().find((r) => r.runId === 'w1')!.changes?.state).toBe('reverted')
  })

  it('a work landing before the capture point survives the built-in restore', () => {
    const log = createDocRunLog()
    log.setDocumentKey('doc-A')
    // a tool call starts but will not mutate; the record is placed provisionally
    const key = log.beginBuiltin().key
    // an external work lands during that call — before the capture
    log.observe(receipt({ runId: 'w1', snapshot: {} as ProseMirrorNode }))
    // the next tool call starts: the capture follows THIS point and includes
    // the external changes, so the record is re-placed after them
    log.reposition(key)
    log.updateBuiltin(key, { state: 'applied', count: 1 }, {} as ProseMirrorNode)

    log.revert(key)
    expect(log.records().find((r) => r.key === key)!.changes?.state).toBe('reverted')
    // the external changes are inside the restored snapshot: not taken back
    expect(log.records().find((r) => r.runId === 'w1')!.changes?.state).toBe('applied')
  })
})

describe('P1: the restore reference is re-read from the log at use time', () => {
  it('a released or replaced record offers no restore reference', () => {
    const log = createDocRunLog()
    log.setDocumentKey('doc-A')
    // the run's own change lands as its tagged dispatch run; the restore
    // reference follows the dispatch proof (C04U r9), never the registration
    const call = {}
    runAsOwnDispatch({ surface: 'builtin', call }, () =>
      log.noteTransaction({ body: 'before' }, { body: 'after' }, true),
    )
    const record = log.loadBuiltin({ state: 'applied', count: 1 }, {} as ProseMirrorNode)
    log.noteOwnChange(record.key, { body: 'before' }, call)
    expect(log.restoreRef(record.key)).toBeDefined()

    log.setDocumentKey('doc-B')
    // the record left with A: its reference must not resolve on B
    expect(log.restoreRef(record.key)).toBeUndefined()
  })
})

describe('a read-only run leaves no provisional record behind', () => {
  it('the pending record is discarded when the run changed nothing', () => {
    const log = createDocRunLog()
    log.setDocumentKey('doc-A')
    const key = log.beginBuiltin().key
    // the run answers with text only (or a dry-run): the record is discarded
    log.discard(key)
    expect(log.records()).toHaveLength(0)
  })
})
