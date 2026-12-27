/**
 * Editor-local work-unit change receipts on the native snapshot registry (F02
 * slice, SPEC P1 semantics): only a transaction explicitly marked as a work unit
 * by trusted local input registers a rollback point and a receipt — ordinary
 * human edits (including a human redact through the shared batch surface) stay
 * outside the AI receipt/ring entirely. The receipt attributes ONLY the changes
 * that actually applied — a skipped (per_op) or rejected op is never attributed,
 * and the second slide of the F02 baseline stays untouched. Restore rides the
 * native snapshot contract (one-shot id, one undo step, `reset` journal marker),
 * warns — with the run-changes cascade — through a READ-ONLY preview computed
 * before any mutation (ADR 0151 snapshot editors: cascade + warning), reuses the
 * native refusal in master view / an open history batch (a blocked restore
 * changes nothing), and fails closed as `expired` — distinct from
 * `already-restored` — once the rollback point left the ring.
 */
import { tmpdir } from 'node:os'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: () => tmpdir(),
    getName: () => 'slides-test',
    getVersion: () => '0',
    whenReady: () => Promise.resolve(),
  },
  dialog: {},
  clipboard: { writeBuffer: () => {} },
  ipcMain: {
    handle: () => {},
    on: () => {},
    removeHandler: () => {},
  },
  BrowserWindow: class {},
  webContents: { getAllWebContents: () => [], fromId: () => null },
  Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => {} },
  session: {
    defaultSession: { protocol: { handle: () => {} }, setDisplayMediaRequestHandler: () => {} },
  },
  nativeImage: {},
  shell: {},
  desktopCapturer: { getSources: async () => [] },
  WebContentsView: class {},
}))
// The shaping chain loads a harfbuzz wasm that cannot resolve in the unit-test env.
vi.mock('../src/main/shaped-metrics', () => ({
  shapedMetricsReady: async () => {},
  refineComplexWidths: async () => {},
  complexScriptOf: () => null,
  initShapedMetrics: () => {},
  gtMeasure: (t: string) => ({ width: t.length * 8 }),
  shapedFamily: () => null,
  shapedMeasure: () => ({ width: 0 }),
}))

import {
  addElement,
  addPicture,
  createBlankPptx,
  openPptx,
  type OpenedPptx,
  type Slide,
  type TextElement,
} from '@genoffice/pptx-engine'
import { runTxn, slideDurableId } from '@genoffice/pptx-ops'
import {
  beginHistoryBatch,
  endHistoryBatch,
  journalOps,
  pushHistory,
  previewRestoreChangeReceipt,
  registerAiSnapshot,
  restoreAiSnapshot,
  restoreChangeReceipt,
  restoreSnapshot,
  takeSnapshot,
  type Session,
} from '../src/main/session-state'
import { applySessionTxn } from '../src/main/slides-main'

/** The F02 baseline: a title on the first slide, a compare-against element on a second slide. */
async function makeDeck(): Promise<{ opened: OpenedPptx; titleId: string; cardId: string }> {
  const opened = await openPptx(await createBlankPptx())
  const titleId = addElement(opened.deck.slides[0]!, {
    kind: 'textbox',
    offset: { x: 0, y: 0, cx: 914400, cy: 457200 },
    paragraphs: [{ runs: [{ text: 'Old title' }] }],
  }).id
  runTxn(opened, { ops: [{ op: 'addBlankSlide', target: { slide: 0 } }] })
  const cardId = addElement(opened.deck.slides[1]!, {
    kind: 'roundRect',
    offset: { x: 457200, y: 457200, cx: 914400, cy: 457200 },
    fillColor: '#FFFFFF',
  }).id
  return { opened, titleId, cardId }
}

function sessionWith(opened: OpenedPptx): Session {
  return { path: '', fitWidthPx: 1280, undoStack: [], redoStack: [], opened }
}

function receipts(session: Session) {
  return [...(session.changeReceipts?.values() ?? [])]
}

/** All text on a slide, so a whole-page comparison is one call. */
function textOf(slide: Slide): string {
  return slide.elements
    .map(
      (el) =>
        (el as TextElement).text?.paragraphs
          .map((p) => p.runs.map((r) => (r as { text?: string }).text ?? '').join(''))
          .join('\n') ?? '',
    )
    .join('|')
}

function setText(titleId: string, text: string) {
  return {
    op: 'setText' as const,
    target: { slide: 0, el: titleId },
    paragraphs: [{ runs: [{ text }] }],
  }
}

/** An ordinary human edit as the editor's own shims record it: undo snapshot + `edit` journal. */
function humanEdit(titleId: string, text: string) {
  pushHistory(session)
  const title = opened.deck.slides[0]!.elements.find((e) => e.id === titleId) as TextElement
  title.text!.paragraphs = [{ runs: [{ text }] }]
  journalOps(session, 'edit', [{ op: { op: 'setText' } }])
}

const PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XwV2AAAAAElFTkSuQmCC',
    'base64',
  ),
)

let titleId: string
let opened: OpenedPptx
let session: Session

beforeEach(async () => {
  ;({ opened, titleId } = await makeDeck())
  session = sessionWith(opened)
})

describe('work-unit change receipts (editor-local, F02)', () => {
  it('attributes only the successful ops of a partially applied transaction', () => {
    const r = applySessionTxn(
      session,
      {
        ops: [
          setText(titleId, 'New title'),
          { op: 'deleteElement', target: { slide: 0, el: 'ghost' } },
        ],
        isolation: 'per_op',
      },
      { source: 'batch' },
    )!
    expect(r.applied).toBe(true)
    expect(r.failures).toHaveLength(1)

    const list = receipts(session)
    expect(list).toHaveLength(1)
    // only the op that actually applied is attributed
    expect(list[0]!.applied).toEqual([{ op: 'setText', target: `0/${titleId}` }])
    expect(list[0]!.applied.map((a) => a.op)).not.toContain('deleteElement')
    expect(list[0]!.slides).toEqual([slideDurableId(opened.deck.slides[0]!)])
    expect(list[0]!.state).toBe('applied')
  })

  it('registers nothing when the transaction fails whole or is a dry run', () => {
    const before = JSON.stringify(opened.deck.slides)
    const failed = applySessionTxn(
      session,
      {
        ops: [setText(titleId, 'New title'), { op: 'deleteElement', target: { slide: 0, el: 'ghost' } }],
      },
      { source: 'batch' },
    )!
    expect(failed.applied).toBe(false)
    expect(receipts(session)).toHaveLength(0)
    expect(session.aiSnapshots).toBeUndefined()
    expect(session.undoStack).toHaveLength(0) // the failed push was rolled back
    expect(JSON.stringify(opened.deck.slides)).toBe(before)

    const dry = applySessionTxn(
      session,
      { ops: [setText(titleId, 'New title')], dryRun: true },
      { source: 'batch' },
    )!
    expect(dry.applied).toBe(false)
    expect(receipts(session)).toHaveLength(0)
    expect(session.undoStack).toHaveLength(0)
  })

  it('keeps the second slide untouched and attributes the first slide alone', () => {
    const slide2Before = structuredClone(opened.deck.slides[1]!)
    applySessionTxn(session, { ops: [setText(titleId, 'First title only')] }, { source: 'batch' })!

    expect(opened.deck.slides[1]).toEqual(slide2Before) // elements and positions preserved
    const list = receipts(session)
    expect(list[0]!.slides).toEqual([slideDurableId(opened.deck.slides[0]!)])
    expect(list[0]!.slides).not.toContain(slideDurableId(opened.deck.slides[1]!))

    // and the restore leaves the second slide just as untouched
    expect(restoreChangeReceipt(session, list[0]!.snapshotId).restored).toBe(true)
    expect(opened.deck.slides[1]).toEqual(slide2Before)
  })

  it('restores through the native snapshot contract and consumes the rollback point', () => {
    applySessionTxn(session, { ops: [setText(titleId, 'New title')] }, { source: 'batch' })
    const receipt = receipts(session)[0]!
    // the receipt rides a real native rollback point
    expect(session.aiSnapshots?.has(receipt.snapshotId)).toBe(true)

    // a plain user edit on top of the work unit
    humanEdit(titleId, 'user edited on top')

    const out = restoreChangeReceipt(session, receipt.snapshotId)
    expect(out.restored).toBe(true)
    expect(out.outcome).toBe('restored')
    // no later work unit follows, but the user edit is a downstream change —
    // the warning must say it goes too ("사용자 편집도 사라짐")
    expect(out.warning?.downstream).toEqual([])
    expect(out.warning?.changedSince).toBe(true)
    expect(textOf(opened.deck.slides[0]!)).toBe('Old title')
    expect(receipt.state).toBe('reverted')

    // native one-shot semantics: the rollback point is consumed
    expect(restoreChangeReceipt(session, receipt.snapshotId).restored).toBe(false)

    // the pre-restore state is one native undo step
    restoreSnapshot(session, session.undoStack.pop()!)
    expect(textOf(opened.deck.slides[0]!)).toBe('user edited on top')
    // and the journal carries the native reset marker
    expect(session.opLog!.at(-1)!.source).toBe('reset')
  })

  it('restores without a warning when no changes follow the work unit', () => {
    applySessionTxn(session, { ops: [setText(titleId, 'New title')] }, { source: 'batch' })
    const receipt = receipts(session)[0]!
    const out = restoreChangeReceipt(session, receipt.snapshotId)
    expect(out.restored).toBe(true)
    expect(out.warning).toBeUndefined()
  })

  it('warns and cascades when the restore also takes back downstream work units', () => {
    applySessionTxn(session, { ops: [setText(titleId, 'First')] }, { source: 'batch' })
    applySessionTxn(session, { ops: [setText(titleId, 'Second')] }, { source: 'batch' })
    const [a, b] = receipts(session)
    expect(b!.snapshotId).toBeGreaterThan(a!.snapshotId) // snapshot ids only grow

    const out = restoreChangeReceipt(session, a!.snapshotId)
    expect(out.restored).toBe(true)
    expect(out.warning?.downstream).toEqual([b!.snapshotId])
    // card state follows the body: both work units are wholly taken back
    expect(a!.state).toBe('reverted')
    expect(b!.state).toBe('reverted')
    expect(textOf(opened.deck.slides[0]!)).toBe('Old title')

    // an already-taken-back work unit refuses a second restore
    expect(restoreChangeReceipt(session, b!.snapshotId).restored).toBe(false)
    expect(restoreChangeReceipt(session, b!.snapshotId).outcome).toBe('already-restored')
  })

  it('leaves run-level snapshot registration to the history batch', () => {
    beginHistoryBatch(session)
    applySessionTxn(session, { ops: [setText(titleId, 'In a run')] }, { source: 'batch' })
    expect(receipts(session)).toHaveLength(0) // the run registers its own snapshot at batch end
    expect(endHistoryBatch(session)).not.toBeNull()
    expect(receipts(session)).toHaveLength(0)
    expect(session.aiSnapshots).toBeUndefined()
  })
})

describe('F02 SPEC P1 semantics', () => {
  it('keeps ordinary human edits — a human redact included — outside the AI receipt/ring', async () => {
    // the human redact dialog rides the same batch surface as AI batches
    const pic = addPicture(opened, opened.deck.slides[0]!, {
      bytes: PNG,
      ext: 'png',
      offset: { x: 0, y: 0, cx: 914400, cy: 914400 },
    })!
    const redact = applySessionTxn(session, {
      ops: [{ op: 'setRedaction', target: { slide: 0, el: pic.id }, label: 'Photo' }],
    })!
    expect(redact.applied).toBe(true)

    // an ordinary human edit on top
    humanEdit(titleId, 'human typed')

    // neither is AI work: no receipt, nothing in the rollback ring
    expect(receipts(session)).toHaveLength(0)
    expect(session.aiSnapshots).toBeUndefined()
    // and the human undo path is untouched (one step per human edit)
    expect(session.undoStack).toHaveLength(2)
  })

  it('records the provenance the trusted local caller names — never inferred', () => {
    applySessionTxn(session, { ops: [setText(titleId, 'Generated title')] }, { source: 'generate' })
    const list = receipts(session)
    expect(list).toHaveLength(1)
    expect(list[0]!.source).toBe('generate')
  })

  it('previews the downstream effects read-only before the restore mutates anything', () => {
    applySessionTxn(session, { ops: [setText(titleId, 'First')] }, { source: 'batch' })
    humanEdit(titleId, 'keep me?') // a user edit the restore will also take back
    applySessionTxn(session, { ops: [setText(titleId, 'Second')] }, { source: 'batch' })
    const [a, b] = receipts(session)

    const deckBefore = JSON.stringify(opened.deck.slides)
    const undoLen = session.undoStack.length
    const logLen = session.opLog!.length
    const ringSize = session.aiSnapshots!.size

    // the warning is available BEFORE the restore — read-only
    const preview = previewRestoreChangeReceipt(session, a!.snapshotId)
    expect(preview.outcome).toBe('restored')
    expect(preview.warning?.downstream).toEqual([b!.snapshotId])
    expect(preview.warning?.changedSince).toBe(true) // the user edit moved the body
    // nothing moved
    expect(JSON.stringify(opened.deck.slides)).toBe(deckBefore)
    expect(session.undoStack).toHaveLength(undoLen)
    expect(session.opLog!.length).toBe(logLen)
    expect(session.aiSnapshots!.size).toBe(ringSize)
    expect(receipts(session).map((r) => r.state)).toEqual(['applied', 'applied'])

    // the restore warns with exactly what the preview promised
    const out = restoreChangeReceipt(session, a!.snapshotId)
    expect(out.restored).toBe(true)
    expect(out.warning).toEqual(preview.warning)
  })

  it('refuses a restore in master view or an open history batch without any state or document change', () => {
    applySessionTxn(session, { ops: [setText(titleId, 'New title')] }, { source: 'batch' })
    const receipt = receipts(session)[0]!
    const deckBefore = JSON.stringify(opened.deck.slides)
    const undoLen = session.undoStack.length

    // the native refusal: a run's open history batch
    beginHistoryBatch(session)
    expect(previewRestoreChangeReceipt(session, receipt.snapshotId).outcome).toBe('blocked')
    expect(restoreChangeReceipt(session, receipt.snapshotId)).toEqual({
      restored: false,
      outcome: 'blocked',
    })
    endHistoryBatch(session)

    // the native refusal: master view holds a part
    session.masterEdit = { partPath: 'ppt/slideMasters/slideMaster1.xml', slide: opened.deck.slides[0]! }
    expect(restoreChangeReceipt(session, receipt.snapshotId)).toEqual({
      restored: false,
      outcome: 'blocked',
    })
    session.masterEdit = null

    // a blocked restore changed nothing at all
    expect(JSON.stringify(opened.deck.slides)).toBe(deckBefore)
    expect(receipt.state).toBe('applied')
    expect(session.undoStack).toHaveLength(undoLen)
    expect(session.opLog!.at(-1)!.source).not.toBe('reset')
    expect(session.aiSnapshots!.has(receipt.snapshotId)).toBe(true)

    // with the blocks cleared the native one-shot restore still works
    const out = restoreChangeReceipt(session, receipt.snapshotId)
    expect(out).toEqual({ restored: true, outcome: 'restored' })
    expect(textOf(opened.deck.slides[0]!)).toBe('Old title')
  })

  it('fails closed as expired when the rollback point left the ring — distinct from already-restored', () => {
    applySessionTxn(session, { ops: [setText(titleId, 'New title')] }, { source: 'batch' })
    const receipt = receipts(session)[0]!
    // newer run-level rollback points (batch ends) crowd this one out of the ring
    for (let i = 0; i < 20; i++) registerAiSnapshot(session, takeSnapshot(session))
    expect(session.aiSnapshots!.has(receipt.snapshotId)).toBe(false) // left the ring
    expect(session.changeReceipts!.has(receipt.snapshotId)).toBe(true) // its receipt remains

    const deckBefore = JSON.stringify(opened.deck.slides)
    // 만료는 지점이 밀려난 순간 기록된다 (카드는 만료로 남는다) —
    // 읽기 전용 미리보기는 아무것도 바꾸지 않는다
    expect(receipt.state).toBe('expired')
    expect(previewRestoreChangeReceipt(session, receipt.snapshotId).outcome).toBe('expired')
    expect(receipt.state).toBe('expired')

    // fail-closed: no restore happens
    expect(restoreChangeReceipt(session, receipt.snapshotId)).toEqual({
      restored: false,
      outcome: 'expired',
    })
    expect(JSON.stringify(opened.deck.slides)).toBe(deckBefore) // document untouched
    expect(receipt.state).toBe('expired') // card state follows the body
    expect(restoreChangeReceipt(session, receipt.snapshotId)).toEqual({
      restored: false,
      outcome: 'expired',
    })

    // an already-restored work unit is a different outcome, never 'expired'
    applySessionTxn(session, { ops: [setText(titleId, 'Another')] }, { source: 'batch' })
    const second = receipts(session)[1]!
    expect(restoreChangeReceipt(session, second.snapshotId).outcome).toBe('restored')
    const again = restoreChangeReceipt(session, second.snapshotId)
    expect(again).toEqual({ restored: false, outcome: 'already-restored' })
    expect(again.outcome).not.toBe('expired')
  })
})

describe('F02 restore bookkeeping unified at the native snapshot seam', () => {
  /** 세 작업 단위를 쌓는다: 'First' → 'Second' → 'Third', 영수증 a < b < c (지점 id도 오름차순). */
  function threeWorkUnits() {
    applySessionTxn(session, { ops: [setText(titleId, 'First')] }, { source: 'batch' })
    applySessionTxn(session, { ops: [setText(titleId, 'Second')] }, { source: 'batch' })
    applySessionTxn(session, { ops: [setText(titleId, 'Third')] }, { source: 'batch' })
    return receipts(session)
  }

  it('direction A, first point: a native seam restore of a receipt point settles the card and every downstream card', () => {
    const [a, b, c] = threeWorkUnits()
    const undoLen = session.undoStack.length

    // 네이티브 복원(스냅샷 목록 진입점)이 영수증 지점을 소비한다
    expect(restoreAiSnapshot(session, a!.snapshotId)).toBe(true)

    // 카드 정산: 소비된 지점의 카드와 뒤 카드가 모두 되돌려진다 (카드 상태는 본문을 따른다)
    expect(a!.state).toBe('reverted')
    expect(b!.state).toBe('reverted')
    expect(c!.state).toBe('reverted')
    // 되돌려진 콘텐츠를 되살릴 수 있는 하위 지점은 고리에서 지워진다
    expect(session.aiSnapshots!.has(b!.snapshotId)).toBe(false)
    expect(session.aiSnapshots!.has(c!.snapshotId)).toBe(false)
    expect(textOf(opened.deck.slides[0]!)).toBe('Old title')

    // 네이티브 계약 유지: 되돌리기 전 상태는 실행 취소 한 단계, 한 번 쓰면 소진
    expect(session.undoStack).toHaveLength(undoLen + 1)
    expect(restoreAiSnapshot(session, a!.snapshotId)).toBe(false)

    // 영수증 경로는 같은 정산을 본다 — 만료가 아니라 이미 되돌림
    expect(restoreChangeReceipt(session, a!.snapshotId)).toEqual({
      restored: false,
      outcome: 'already-restored',
    })
    expect(restoreChangeReceipt(session, b!.snapshotId).outcome).toBe('already-restored')
    // 하위 지점 재생 금지: 되돌려진 내용이 되살아나지 않는다
    expect(restoreAiSnapshot(session, b!.snapshotId)).toBe(false)
    expect(restoreAiSnapshot(session, c!.snapshotId)).toBe(false)
    expect(textOf(opened.deck.slides[0]!)).toBe('Old title')
  })

  it('direction A, middle point: a native seam restore settles only the restored point and later ones', () => {
    const [a, b, c] = threeWorkUnits()
    expect(restoreAiSnapshot(session, b!.snapshotId)).toBe(true)

    // 되돌린 지점과 뒤 지점만 정산된다 — 앞 작업 단위는 본문에 남는다
    expect(a!.state).toBe('applied')
    expect(b!.state).toBe('reverted')
    expect(c!.state).toBe('reverted')
    expect(textOf(opened.deck.slides[0]!)).toBe('First')
    // 앞 지점은 하위가 아니므로 계속 쓸 수 있고, 뒤 지점만 재생 금지
    expect(session.aiSnapshots!.has(a!.snapshotId)).toBe(true)
    expect(session.aiSnapshots!.has(c!.snapshotId)).toBe(false)

    // 앞 지점은 영수증 경로로 그대로 되돌릴 수 있다
    expect(previewRestoreChangeReceipt(session, a!.snapshotId).outcome).toBe('restored')
    expect(restoreChangeReceipt(session, a!.snapshotId).restored).toBe(true)
    expect(a!.state).toBe('reverted')
    expect(textOf(opened.deck.slides[0]!)).toBe('Old title')
  })

  it('direction A, later point: a native seam restore of the last point leaves earlier work units applied and usable', () => {
    const [a, b, c] = threeWorkUnits()
    expect(restoreAiSnapshot(session, c!.snapshotId)).toBe(true)

    expect(c!.state).toBe('reverted')
    expect(a!.state).toBe('applied')
    expect(b!.state).toBe('applied')
    expect(textOf(opened.deck.slides[0]!)).toBe('Second')
    // 앞 지점들은 하위가 아니라 그대로 남는다
    expect(session.aiSnapshots!.has(a!.snapshotId)).toBe(true)
    expect(session.aiSnapshots!.has(b!.snapshotId)).toBe(true)
    expect(restoreChangeReceipt(session, b!.snapshotId).outcome).toBe('restored')
  })

  it('direction B, first point: a receipt restore leaves no downstream snapshot able to revive reverted content', () => {
    const [a, b, c] = threeWorkUnits()
    const out = restoreChangeReceipt(session, a!.snapshotId)
    expect(out.restored).toBe(true)
    expect(out.warning?.downstream).toEqual([b!.snapshotId, c!.snapshotId])

    // 하위 영수증은 정산되고 하위 지점은 재생 불가가 된다
    expect(b!.state).toBe('reverted')
    expect(c!.state).toBe('reverted')
    expect(session.aiSnapshots!.has(b!.snapshotId)).toBe(false)
    expect(session.aiSnapshots!.has(c!.snapshotId)).toBe(false)

    // 네이티브 진입점에서도 하위 지점이 되살아나지 않는다
    expect(restoreAiSnapshot(session, b!.snapshotId)).toBe(false)
    expect(restoreAiSnapshot(session, c!.snapshotId)).toBe(false)
    expect(textOf(opened.deck.slides[0]!)).toBe('Old title')
    // 하위 카드는 만료가 아니라 이미 되돌림으로 정산된다
    expect(restoreChangeReceipt(session, b!.snapshotId).outcome).toBe('already-restored')
  })

  it('direction B, middle point: only later snapshots die; the earlier point stays restorable', () => {
    const [a, b, c] = threeWorkUnits()
    const out = restoreChangeReceipt(session, b!.snapshotId)
    expect(out.restored).toBe(true)
    expect(out.warning?.downstream).toEqual([c!.snapshotId])

    expect(c!.state).toBe('reverted')
    expect(session.aiSnapshots!.has(c!.snapshotId)).toBe(false)
    expect(restoreAiSnapshot(session, c!.snapshotId)).toBe(false) // 되살릴 수 없다
    expect(textOf(opened.deck.slides[0]!)).toBe('First')

    // 앞 지점은 하위가 아니므로 그대로 쓸 수 있다
    expect(a!.state).toBe('applied')
    expect(session.aiSnapshots!.has(a!.snapshotId)).toBe(true)
    expect(restoreChangeReceipt(session, a!.snapshotId).restored).toBe(true)
    expect(a!.state).toBe('reverted')
    expect(textOf(opened.deck.slides[0]!)).toBe('Old title')
  })

  it('direction B, later point: restoring the last work unit touches no earlier point', () => {
    const [a, b, c] = threeWorkUnits()
    const out = restoreChangeReceipt(session, c!.snapshotId)
    expect(out.restored).toBe(true)
    expect(out.warning).toBeUndefined() // 뒤에 아무것도 없다

    expect(c!.state).toBe('reverted')
    expect(a!.state).toBe('applied')
    expect(b!.state).toBe('applied')
    expect(session.aiSnapshots!.has(a!.snapshotId)).toBe(true)
    expect(session.aiSnapshots!.has(b!.snapshotId)).toBe(true)
    expect(restoreChangeReceipt(session, b!.snapshotId).outcome).toBe('restored')
    expect(textOf(opened.deck.slides[0]!)).toBe('First')
  })

  it('a run-level rollback point settles the same bookkeeping at the seam (equivalent settlement)', () => {
    applySessionTxn(session, { ops: [setText(titleId, 'First')] }, { source: 'batch' })
    applySessionTxn(session, { ops: [setText(titleId, 'Second')] }, { source: 'batch' })
    const [a, b] = receipts(session)
    // 러(작업 묶음) 끝에 등록되는 러 수준 지점 — 영수증이 없는 지점도 같은 정산을 한다
    const runPoint = registerAiSnapshot(session, takeSnapshot(session))
    applySessionTxn(session, { ops: [setText(titleId, 'Third')] }, { source: 'batch' })
    const c = receipts(session)[2]!

    expect(restoreAiSnapshot(session, runPoint)).toBe(true)
    // 앞 작업 단위들은 이 지점 안에 들어 있어 남고, 뒤 작업 단위만 정산된다
    expect(a!.state).toBe('applied')
    expect(b!.state).toBe('applied')
    expect(c.state).toBe('reverted')
    expect(session.aiSnapshots!.has(c.snapshotId)).toBe(false)
    expect(restoreAiSnapshot(session, c.snapshotId)).toBe(false)
    expect(textOf(opened.deck.slides[0]!)).toBe('Second')
    expect(restoreChangeReceipt(session, b!.snapshotId).outcome).toBe('restored')
  })

  it('a settled receipt point never replays even through a stale ring entry', () => {
    applySessionTxn(session, { ops: [setText(titleId, 'First')] }, { source: 'batch' })
    const a = receipts(session)[0]!
    expect(restoreChangeReceipt(session, a.snapshotId).restored).toBe(true)
    expect(a.state).toBe('reverted')

    // 고리에 남은 낡은 항목이 생겨도 되돌려진 지점은 다시 쓸 수 없다 (재생 금지)
    session.aiSnapshots!.set(a.snapshotId, takeSnapshot(session))
    expect(restoreAiSnapshot(session, a.snapshotId)).toBe(false)
    expect(a.state).toBe('reverted')
    expect(textOf(opened.deck.slides[0]!)).toBe('Old title')
    expect(restoreChangeReceipt(session, a.snapshotId).outcome).toBe('already-restored')
  })
})

describe('F02 expired change cards survive rollback-point eviction', () => {
  /** n개 작업 단위를 연속으로 쌓는다 — 각각 영수증 1장 + 롤백 지점 1개. */
  function floodWorkUnits(n: number) {
    for (let i = 0; i < n; i++)
      applySessionTxn(session, { ops: [setText(titleId, `T${i}`)] }, { source: 'batch' })
    return receipts(session)
  }

  it('receipt registrations past the ring keep every card; the evicted ones stay visible as expired', () => {
    const list = floodWorkUnits(25) // 고리(20)를 넘겨 앞 5개 지점을 밀어낸다
    // 회귀: 20개를 넘는 영수증 등록에서 오래된 카드가 통째로 사라지지 않는다
    expect(list).toHaveLength(25)

    const evicted = list.slice(0, 5)
    for (const r of evicted) {
      // 밀려난 카드는 만료로 남고 되돌릴 수 없다
      expect(r.state).toBe('expired')
      expect(session.changeReceipts!.has(r.snapshotId)).toBe(true)
      expect(previewRestoreChangeReceipt(session, r.snapshotId).outcome).toBe('expired')
    }
    // 밀려난 지점의 전체 문서 사본은 보관하지 않는다 (메모리 정책)
    expect(session.aiSnapshots!.size).toBeLessThanOrEqual(20)
    for (const r of evicted) expect(session.aiSnapshots!.has(r.snapshotId)).toBe(false)

    const deckBefore = JSON.stringify(opened.deck.slides)
    for (const r of evicted) {
      expect(restoreChangeReceipt(session, r.snapshotId)).toEqual({
        restored: false,
        outcome: 'expired',
      })
    }
    expect(JSON.stringify(opened.deck.slides)).toBe(deckBefore) // 만료 지점 복원은 본문을 건드리지 않는다

    // 살아있는 최근 카드는 그대로 쓸 수 있다
    const live = list.at(-1)!
    expect(live.state).toBe('applied')
    expect(restoreChangeReceipt(session, live.snapshotId).outcome).toBe('restored')
  })

  it('ordinary snapshot registrations expire their receipts the same way receipt registrations do', () => {
    const [a, b, c] = floodWorkUnits(3)
    const undoLen = session.undoStack.length
    // 러 끝의 일반 지점 등록 20개가 영수증 지점들을 고리에서 밀어낸다
    for (let i = 0; i < 20; i++) registerAiSnapshot(session, takeSnapshot(session))
    for (const r of [a, b, c]!) {
      expect(r!.state).toBe('expired') // 밀려난 순간 만료로 남는다
      expect(session.aiSnapshots!.has(r!.snapshotId)).toBe(false) // 사본은 남기지 않는다
      expect(restoreChangeReceipt(session, r!.snapshotId).outcome).toBe('expired')
    }
    expect(receipts(session)).toHaveLength(3) // 카드는 하나도 잃지 않는다
    // 잔여 정렬 문서화: 만료는 사용자의 실행 취소 기록을 건드리지 않는다 (정책 불변)
    expect(session.undoStack).toHaveLength(undoLen)
  })

  it('a previously reverted card is never overwritten as expired', () => {
    applySessionTxn(session, { ops: [setText(titleId, 'First')] }, { source: 'batch' })
    const a = receipts(session)[0]!
    expect(restoreChangeReceipt(session, a.snapshotId).restored).toBe(true)
    expect(a.state).toBe('reverted')

    // 되돌려진 지점의 낡은 고리 항목이 밀려나도 카드는 'reverted'에 머문다
    session.aiSnapshots!.set(a.snapshotId, takeSnapshot(session))
    for (let i = 0; i < 20; i++) registerAiSnapshot(session, takeSnapshot(session))
    expect(a.state).toBe('reverted')
    // 만료와 이미 되돌림은 서로 다른 결과다
    expect(restoreChangeReceipt(session, a.snapshotId).outcome).toBe('already-restored')
    expect(restoreAiSnapshot(session, a.snapshotId)).toBe(false) // 되돌려진 내용은 되살아나지 않는다
  })

  it('expiry preserves the one-shot restore, the cascade bookkeeping and the master guards', () => {
    floodWorkUnits(21) // 첫 카드만 밀려난다
    const [wasEvicted, ...rest] = receipts(session)
    expect(wasEvicted!.state).toBe('expired')
    const live = rest[rest.length - 2]! // 뒤 카드가 하나 남아 캐스케이드를 본다

    // 마스터 가드는 만료와 무관하게 그대로다 — 막힌 동안 상태와 본문이 전혀 바뀌지 않는다
    session.masterEdit = {
      partPath: 'ppt/slideMasters/slideMaster1.xml',
      slide: opened.deck.slides[0]!,
    }
    expect(previewRestoreChangeReceipt(session, live.snapshotId).outcome).toBe('blocked')
    expect(restoreChangeReceipt(session, live.snapshotId)).toEqual({
      restored: false,
      outcome: 'blocked',
    })
    expect(live.state).toBe('applied')
    session.masterEdit = null

    // 1회성 복원 + 하위 정산은 그대로다
    const out = restoreChangeReceipt(session, live.snapshotId)
    expect(out.restored).toBe(true)
    for (const r of receipts(session).filter((r) => r.snapshotId > live.snapshotId)) {
      expect(r.state).toBe('reverted')
    }
    expect(restoreChangeReceipt(session, live.snapshotId).outcome).toBe('already-restored')
    // 밀려난 카드는 하위 정산으로 덮이지 않는다 — 만료는 만료로 남는다
    expect(wasEvicted!.state).toBe('expired')
  })
})
