/**
 * The change record of one collaboration run (F04): what it remembers of the document's
 * memos when the run began, how the editor's own undo settles it (latest run only, never
 * through a later edit), and how a refusal for a later edit is kept apart from a failed
 * call. The record settles over the undo the editor already has — it adds no undo of its
 * own — and its memo verdict is what the preservation check reads.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  beginRunRecord,
  memoRefsFromRead,
  memoRefsOf,
  preservedMemos,
  revertableRunIndex,
  settleRunRecord,
  withMemoObservation,
} from '../src/renderer/ai/run-record'
import type { HwpChange } from '../src/renderer/ai/hwp-skill'

/** one paragraph the run added: one undo step of the editor's history */
const added: HwpChange = { kind: 'insert', from: '', to: '새 문단', count: 1 }

/** one memo as the editor's memo list answers it: content and the anchor it sits on */
const memoRow = (
  id: number,
  text: string,
  sec: number,
  para: number,
  offset: number,
  length: number,
) => ({ id, text, anchor: { sec, para, offset, length } })

/** the synthetic memo the copy carries: on "제출 기한은 3월 2일입니다", over "3월 2일입니다" */
const carried = memoRow(1, '기한 확인', 0, 0, 7, 5)

describe('the change record of one collaboration run', () => {
  it('remembers the memos of the document — content and anchor — as the run began', () => {
    const record = beginRunRecord([added], 2, memoRefsOf([carried]))
    expect(record.state).toBe('applied')
    expect(record.foreign).toBe(2)
    expect(record.memos).toEqual([
      { id: 1, text: '기한 확인', anchor: { sec: 0, para: 0, offset: 7, length: 5 } },
    ])
    // a run whose start the editor could not give is never offered for undo
    expect(beginRunRecord([added], null, null)).toMatchObject({ foreign: -1, state: 'refused' })
  })

  it('settles a wholly taken-back run as reverted, with its memos preserved', () => {
    const record = beginRunRecord([added], 2, memoRefsOf([carried]))
    const settled = settleRunRecord(record, { ok: true, undone: 1 }, memoRefsOf([carried]))
    expect(settled.state).toBe('reverted')
    expect(settled.refused).toBeUndefined()
    expect(settled.memosAfter).toEqual({ kept: record.memos, gone: [], moved: [] })
  })

  it('keeps a refusal for a later edit apart from a refused call', () => {
    const record = beginRunRecord([added], 2, memoRefsOf([carried]))
    const laterEdit = settleRunRecord(
      record,
      { ok: false, undone: 0, reason: 'changed' },
      memoRefsOf([carried]),
    )
    expect(laterEdit.state).toBe('refused')
    expect(laterEdit.refused).toBe('changed')
    const failedCall = settleRunRecord(record, null, null)
    expect(failedCall.state).toBe('refused')
    expect(failedCall.refused).toBe('failed')
    // a run taken back only part way is its own outcome, never a refusal
    const partWay = settleRunRecord(record, { ok: false, undone: 1 }, memoRefsOf([carried]))
    expect(partWay.state).toBe('partial')
    expect(partWay.refused).toBeUndefined()
  })

  it('a refused undo takes nothing back: the recorded memos stand', () => {
    const record = beginRunRecord([added], 2, memoRefsOf([carried]))
    // the user put another memo on since: the refusal leaves both alone
    const now = memoRefsOf([carried, memoRow(2, '나중 메모', 0, 1, 0, 3)])
    const settled = settleRunRecord(record, { ok: false, undone: 0, reason: 'changed' }, now)
    expect(settled.memosAfter).toEqual({ kept: record.memos, gone: [], moved: [] })
  })

  it('names each recorded memo kept, gone, or moved when the settlement is over', () => {
    const recorded = memoRefsOf([carried, memoRow(2, '표 메모', 0, 1, 0, 3)])
    const now = memoRefsOf([
      // its anchor moved under it
      memoRow(1, '기한 확인', 0, 0, 8, 5),
      // added since the run began: not one of the recorded memos
      memoRow(3, '새 메모', 0, 2, 0, 2),
    ])
    expect(preservedMemos(recorded, now)).toEqual({
      kept: [],
      gone: [recorded[1]],
      moved: [
        {
          was: recorded[0],
          now: { id: 1, text: '기한 확인', anchor: { sec: 0, para: 0, offset: 8, length: 5 } },
        },
      ],
    })
  })

  it('a memo list it could not read leaves the question open', () => {
    const record = beginRunRecord([added], 2, memoRefsOf([carried]))
    expect(preservedMemos(record.memos, null)).toBeNull()
    expect(settleRunRecord(record, { ok: true, undone: 1 }, null).memosAfter).toBeNull()
  })

  it('offers only the newest run still in the document: the editor undo is latest-only', () => {
    const open = beginRunRecord([added], 0, null)
    const taken = settleRunRecord(beginRunRecord([added], 0, null), { ok: true, undone: 1 }, null)
    const refused = settleRunRecord(
      beginRunRecord([added], 0, null),
      { ok: false, undone: 0, reason: 'changed' },
      null,
    )
    expect(revertableRunIndex([beginRunRecord([added], 0, null), undefined, open])).toBe(2)
    expect(revertableRunIndex([open, taken])).toBe(0)
    // a run that was not taken back whole blocks the ones under it
    expect(revertableRunIndex([open, refused])).toBe(-1)
  })
})

describe('the memo evidence of a run record', () => {
  it('an unsupported memo read is not a document without memos', () => {
    // an editor without a memo API answers supported:false with an empty-looking list:
    // that is the open question, not "no memos" — a known-empty document is its own
    // answer, an empty list, and the two must never be confused
    expect(memoRefsFromRead({ count: 0, memos: [], supported: false })).toBeNull()
    expect(memoRefsFromRead({ count: 0, memos: [], supported: true })).toEqual([])
    // a read that failed outright, or carries no list to read
    expect(memoRefsFromRead(null)).toBeNull()
    expect(memoRefsFromRead({ count: 0 })).toBeNull()
    expect(memoRefsFromRead({ count: 0, memos: {}, supported: true })).toBeNull()
    // rows the record cannot name or place make the whole read untrustworthy
    expect(memoRefsFromRead({ count: 1, memos: [{ text: '기한 확인' }], supported: true })).toBeNull()
    expect(
      memoRefsFromRead({
        count: 1,
        memos: [{ id: 1, text: '기한 확인', anchor: { sec: 0, para: 0 } }],
        supported: true,
      }),
    ).toBeNull()
  })

  it('an unsupported read never accuses the settlement of taking memos away', () => {
    const record = beginRunRecord([added], 2, memoRefsOf([carried]))
    const read = memoRefsFromRead({ count: 0, memos: [], supported: false })
    // read as known-empty this would say the one recorded memo is gone — unknown says nothing
    expect(preservedMemos(record.memos, read)).toBeNull()
    const settled = settleRunRecord(record, { ok: true, undone: 1 }, read)
    expect(settled.state).toBe('reverted')
    expect(settled.memosAfter).toBeNull()
  })

  it('settles the undo outcome on its own: the memo question is optional', () => {
    const record = beginRunRecord([added], 2, memoRefsOf([carried]))
    const reverted = settleRunRecord(record, { ok: true, undone: 1 })
    expect(reverted.state).toBe('reverted')
    expect(reverted.refused).toBeUndefined()
    expect(reverted.memosAfter).toBeNull()
    const refused = settleRunRecord(record, { ok: false, undone: 0, reason: 'changed' })
    expect(refused.state).toBe('refused')
    expect(refused.refused).toBe('changed')
    expect(refused.memosAfter).toBeNull()
  })

  it('the memo follow-up answers only an open question, over a document that has not moved', () => {
    const record = beginRunRecord([added], 2, memoRefsOf([carried]))
    const settled = settleRunRecord(record, { ok: true, undone: 1 })
    const answered = withMemoObservation(settled, memoRefsOf([carried]), settled.foreign)
    expect(answered.memosAfter).toEqual({ kept: record.memos, gone: [], moved: [] })
    // an unknown read answers nothing
    expect(withMemoObservation(settled, null, settled.foreign)).toBe(settled)
    // a read that arrives over a document the counter has moved on is stale, not evidence
    expect(withMemoObservation(settled, memoRefsOf([]), settled.foreign + 1)).toBe(settled)
    expect(withMemoObservation(settled, memoRefsOf([carried]), null)).toBe(settled)
    // an answered question stands: a later follow-up never rewrites it
    expect(withMemoObservation(answered, memoRefsOf([]), settled.foreign)).toBe(answered)
    // and a run whose memo start is unknown gains no verdict either
    const blind = settleRunRecord(beginRunRecord([added], 2, null), { ok: true, undone: 1 })
    expect(withMemoObservation(blind, memoRefsOf([carried]), blind.foreign)).toBe(blind)
  })
})

describe('the counting gap the built-in undo cannot close', () => {
  it('offers undo only for a run whose start the editor counted', () => {
    // an unknown start is never undoable: the built-in undo is never called for it
    const blind = beginRunRecord([added], null, null)
    expect(blind.state).toBe('refused')
    expect(revertableRunIndex([blind])).toBe(-1)
    // a refusal settles closed and blocks every record under it
    const settled = settleRunRecord(beginRunRecord([added], 0, null), null)
    expect(settled.state).toBe('refused')
    expect(revertableRunIndex([beginRunRecord([added], 0, null), settled])).toBe(-1)
  })

  // What cannot be tested here, and is not claimed anywhere: a write made later through
  // the plugin's own write path — an external write — is counted as "own" by the editor's
  // counter (studio-plugin/agent-plugin.mjs counts a change as foreign only when the
  // plugin did not make it), so the built-in undo would treat it as part of the run's
  // window and take it back. The counter records neither the caller nor the run a step
  // belongs to; until caller origin and undo scope are proven per step, external writes
  // stay unwired from this record and from the built-in undo. The invariants above are
  // the editor-local part only; the live gate against real external writes has not run.
})

describe('the Hangul panel over the change records', () => {
  const panel = readFileSync(join(__dirname, '..', 'src/renderer/ai/AiPanel.tsx'), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')

  it('reads the document memos with the foreign count when a run begins', () => {
    expect(panel).toContain('runMemosRef.current =')
    expect(panel).toContain('bridgeRef.current.listMemos().catch(() => null)')
  })

  it('keeps one record per run and settles it through the undo the editor already has', () => {
    expect(panel).toContain('beginRunRecord(')
    expect(panel).toContain('settleRunRecord(')
    expect(panel).toContain('bridgeRef.current.undo(changes.items.length, changes.foreign)')
    expect(panel).toContain('revertableRunIndex(')
    // the record settles the outcome; the panel no longer maps it by hand
    expect(panel).not.toContain('undoOutcome(')
  })

  it('settles the undo over its answer alone and never lets a stale follow-up clobber', () => {
    // the settlement does not wait for any memo read
    expect(panel).toContain('const settled = settleRunRecord(changes, answer)')
    // the memo question is answered after, if at all, over a read counted against the run
    expect(panel).toContain('withMemoObservation(settled, memoRefsFromRead(listed), foreignNow)')
    expect(panel).toContain('bridgeRef.current.foreignChanges().catch(() => null)')
    // a follow-up writes only while the entry still holds the record it belongs to
    expect(panel).toContain('entry.changes === expected')
    expect(panel).toContain('put(observed, settled)')
  })

  it('tells an unsupported memo read from a document without memos at the run’s start', () => {
    expect(panel).toContain('runMemosRef.current = memoRefsFromRead(memos)')
    expect(panel).toContain('memoRefsFromRead(listed)')
  })
})
