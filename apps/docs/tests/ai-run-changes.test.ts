/**
 * The marks of the last AI run (the `aiChanged` attr of its blocks) and the
 * changes card of the Word AI panel: the marks stay after the run, taking
 * them off is no edit and no undo step, and they never reach the saved file,
 * the HTML export or the clipboard. The card's state follows the run's
 * roll-back point.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Editor } from '@tiptap/core'
import { undoDepth } from '@tiptap/pm/history'
import type { Transaction } from '@tiptap/pm/state'
import { DOMSerializer, type Node as ProseMirrorNode, type Slice } from '@tiptap/pm/model'
import { parseDocx } from '@genoffice/docx-engine'
import { describe, expect, it, vi } from 'vitest'
import { buildDocx } from '../../../packages/docx-engine/tests/helpers/build-docx'
import { blocksToPmDoc, pmDocToSavePlan, type PmNode } from '../src/renderer/editor/convert'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { TRACK_IGNORE } from '../src/renderer/editor/revisions'
import { MAX_ROLLBACK_SNAPSHOTS } from '../src/renderer/ai/chat-retention'
import { restoreRollbackSnapshot } from '../src/renderer/ai/rollback-snapshot'
import { executeTool } from '../src/renderer/ai/tools'
import { buildStandaloneHtml } from '../src/renderer/html-export'
import {
  afterRollback,
  attachDocTransactionFeed,
  clearAiMarksTransaction,
  countAiMarkedBlocks,
  createDocRunLog,
  docWithoutAiMarks,
  hasLaterAppliedRun,
  isAiMarksClear,
  runAsOwnDispatch,
  runChangesState,
  sliceWithoutAiMarks,
} from '../src/renderer/ai/run-changes'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { AiChangesCard, aiChangesLabels } from '@genoffice/ui'

const para = (text: string, aiChanged = false) => ({
  type: 'docParagraph',
  attrs: { aiChanged },
  content: [{ type: 'text', text }],
})

function editorOf(content: unknown[], editorProps: Record<string, unknown> = {}): Editor {
  return new Editor({
    element: document.createElement('div'),
    extensions: editorExtensions,
    content: { type: 'doc', content } as never,
    editorProps,
  })
}

/** what an AI edit does to block `index`: new text, and the mark on it (one undo step) */
function aiEdit(editor: Editor, index: number, text: string): void {
  let pos = 0
  for (let i = 0; i < index; i++) pos += editor.state.doc.child(i).nodeSize
  const block = editor.state.doc.child(index)
  const tr = editor.state.tr.insertText(text, pos + 1, pos + 1 + block.content.size)
  tr.setNodeMarkup(pos, undefined, { ...block.attrs, aiChanged: true })
  editor.view.dispatch(tr)
}

/** one boundary event of a simulated work: an edit dispatched in its own task (its own transaction stretch) */
function workEdit(
  log: ReturnType<typeof createDocRunLog>,
  editor: Editor,
  edit: () => void,
  person = false,
): object | undefined {
  const before = editor.state.doc
  if (person) {
    // a person's edit stays untagged and carries no call
    edit()
    log.noteTransaction(before, editor.state.doc, true, true)
    return undefined
  }
  // the tool call's own dispatch segment: a fresh call object per tool call
  const call = {}
  runAsOwnDispatch({ surface: 'builtin', call }, () => {
    edit()
    log.noteTransaction(before, editor.state.doc, true, false)
  })
  return call
}

const texts = (editor: Editor) => editor.state.doc.content.content.map((n) => n.textContent)

describe('the marks of the last AI run', () => {
  it('counts the blocks a run marked', () => {
    const editor = editorOf([para('one', true), para('two'), para('three', true)])
    expect(countAiMarkedBlocks(editor.state.doc)).toBe(2)
    editor.destroy()
  })

  it('takes the marks off without an undo step, a tracked revision or an edit', () => {
    const editor = editorOf([para('one'), para('two')])
    aiEdit(editor, 1, 'changed')
    const depth = undoDepth(editor.state)
    expect(countAiMarkedBlocks(editor.state.doc)).toBe(1)
    const seen: Transaction[] = []
    editor.on('update', ({ transaction }) => seen.push(transaction))

    const tr = clearAiMarksTransaction(editor.view.state)!
    expect(tr.getMeta('addToHistory')).toBe(false)
    expect(tr.getMeta(TRACK_IGNORE)).toBe(true)
    editor.view.dispatch(tr)

    expect(countAiMarkedBlocks(editor.state.doc)).toBe(0)
    expect(undoDepth(editor.state)).toBe(depth)
    // the app's update handler sees it and does not count it as an edit
    expect(seen).toHaveLength(1)
    expect(isAiMarksClear(seen[0]!)).toBe(true)
    // undo still takes the AI's edit back, and leaves no mark behind
    editor.commands.undo()
    expect(texts(editor)).toEqual(['one', 'two'])
    expect(countAiMarkedBlocks(editor.state.doc)).toBe(0)
    editor.destroy()
  })

  it('has nothing to dispatch when no block carries a mark', () => {
    const editor = editorOf([para('one')])
    expect(clearAiMarksTransaction(editor.view.state)).toBeNull()
    editor.destroy()
  })

  it('keeps the marks off the saved file', async () => {
    const parsed = await parseDocx(
      await buildDocx({
        bodyXml:
          '<w:p><w:r><w:t>Alpha</w:t></w:r></w:p><w:p><w:r><w:t>Beta</w:t></w:r></w:p>' +
          '<w:p><w:r><w:t>Gamma</w:t></w:r></w:p>',
      }),
    )
    const marked = editorOf(blocksToPmDoc(parsed.blocks).content as unknown[])
    aiEdit(marked, 1, 'Beta, rewritten')
    // a block the run only marked, its text the same
    const first = marked.state.doc.child(0)
    marked.view.dispatch(
      marked.state.tr.setNodeMarkup(0, undefined, { ...first.attrs, aiChanged: true }),
    )
    expect(countAiMarkedBlocks(marked.state.doc)).toBe(2)
    const plain = editorOf(marked.getJSON().content as unknown[])
    plain.view.dispatch(clearAiMarksTransaction(plain.view.state)!)

    const markedPlan = pmDocToSavePlan(marked.getJSON() as PmNode, parsed.blocks)
    const plainPlan = pmDocToSavePlan(plain.getJSON() as PmNode, parsed.blocks)
    expect(JSON.stringify(markedPlan.saveBlocks)).toBe(JSON.stringify(plainPlan.saveBlocks))
    expect(JSON.stringify(markedPlan.saveBlocks)).not.toContain('aiChanged')
    // after the save the reloaded file equals the marked document: no rewrite, the undo
    // history and the marks stay
    const reloaded = marked.schema.nodeFromJSON(plain.getJSON())
    expect(marked.state.doc.eq(reloaded)).toBe(false)
    expect(docWithoutAiMarks(marked.state.doc).eq(reloaded)).toBe(true)
    expect(docWithoutAiMarks(plain.state.doc)).toBe(plain.state.doc)
    marked.destroy()
    plain.destroy()
  })

  it('copies the blocks without their marks', () => {
    const editor = editorOf([para('one', true), para('two', true)], {
      transformCopied: sliceWithoutAiMarks,
    })
    const slice = editor.state.doc.slice(0, editor.state.doc.content.size)
    expect(countAiMarkedBlocks(sliceWithoutAiMarks(slice).content as never)).toBe(0)
    // what the view's copy puts on the clipboard: the slice after transformCopied, as HTML
    const copied =
      editor.view.someProp('transformCopied', (f: (s: Slice, v: typeof editor.view) => Slice) =>
        f(slice, editor.view),
      ) ?? slice
    const dom = document.createElement('div')
    dom.appendChild(DOMSerializer.fromSchema(editor.schema).serializeFragment(copied.content))
    expect(dom.innerHTML).toContain('two')
    expect(dom.innerHTML).not.toContain('ai-changed')
    // the same slice without the prop would carry them
    const raw = document.createElement('div')
    raw.appendChild(DOMSerializer.fromSchema(editor.schema).serializeFragment(slice.content))
    expect(raw.innerHTML).toContain('ai-changed')
    editor.destroy()
  })

  it('lifts .ai-marks while the HTML export reads the computed styles', () => {
    const wrapper = document.createElement('div')
    wrapper.className = 'doc-zoom ai-marks'
    const root = document.createElement('div')
    root.className = 'doc-page ProseMirror'
    root.innerHTML = '<p class="doc-p ai-changed">Changed</p>'
    wrapper.appendChild(root)
    document.body.appendChild(wrapper)
    const real = window.getComputedStyle.bind(window)
    const markedWhileRead: boolean[] = []
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      markedWhileRead.push(wrapper.classList.contains('ai-marks'))
      return real(el, pseudo)
    })
    try {
      const out = buildStandaloneHtml(root, { title: 'T' })
      expect(out).toContain('Changed')
      expect(out).not.toContain('ai-changed')
    } finally {
      spy.mockRestore()
      wrapper.remove()
    }
    expect(markedWhileRead.length).toBeGreaterThan(0)
    expect(markedWhileRead.every((shown) => !shown)).toBe(true)
    expect(wrapper.classList.contains('ai-marks')).toBe(true)
  })
})

describe('the changes card of a run', () => {
  const snap = {}

  it('is expired once the roll-back point was released', () => {
    expect(runChangesState({ state: 'applied', count: 2 }, snap)).toBe('applied')
    expect(runChangesState({ state: 'applied' }, undefined)).toBe('expired')
    expect(runChangesState({ state: 'reverted' }, undefined)).toBe('reverted')
  })

  it('tells that rolling back an older run takes the later ones too, and marks them taken back', () => {
    const chat = [
      { role: 'user' },
      { role: 'assistant', changes: { state: 'applied' as const }, snapshot: snap },
      { role: 'user' },
      { role: 'assistant' },
      { role: 'user' },
      { role: 'assistant', changes: { state: 'applied' as const }, snapshot: snap },
    ]
    expect(hasLaterAppliedRun(chat, 1)).toBe(true)
    expect(hasLaterAppliedRun(chat, 5)).toBe(false)

    const after = afterRollback(chat, 1)
    expect(after.map((e) => e.changes?.state)).toEqual([
      undefined,
      'reverted',
      undefined,
      undefined,
      undefined,
      'reverted',
    ])
    expect(after.every((e) => e.snapshot === undefined)).toBe(true)
    // rolling back the newest leaves the older one as it was
    const newest = afterRollback(chat, 5)
    expect(newest[1]).toBe(chat[1])
    expect(newest[5]!.changes!.state).toBe('reverted')
  })
})

describe('the card in the Word AI panel', () => {
  const read = (rel: string) =>
    readFileSync(join(__dirname, '..', rel), 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/\s+/g, ' ')
  const panel = read('src/renderer/ai/AiPanel.tsx')

  it('keeps the marks after the run instead of taking them off in the same tick', () => {
    expect(panel).not.toContain('clearAiHighlights(true)')
    expect(panel).toContain('const runChanges = takeRunChanges()')
    // a new run and a new chat start without them
    expect(panel).toContain('runUsageRef.current = undefined dropRunMarks()')
    expect(panel).toContain('sentAttachmentsRef.current = [] dropRunMarks() }')
  })

  it('shows the shared card under the reply and no roll-back button in the toolbar', () => {
    expect(panel).toContain(
      '<AiChangesCard lang={lang} state={runChangesState(entry.changes, entry.snapshot)}',
    )
    expect(panel).toContain('onClearMarks={marksShown && i === lastChangesIdx ? clearMarks : null}')
    expect(panel).not.toContain('RollbackButton')
    expect(panel).not.toContain('ai-rollback')
  })

  it('does not count taking the marks off as an edit, and copies without them', () => {
    const app = read('src/renderer/App.tsx')
    expect(app).toContain('if (!isAiMarksClear(transaction)) dirtyRef.current = true')
    expect(app).toContain('transformCopied: sliceWithoutAiMarks,')
    expect(read('src/renderer/file-actions.ts')).toContain(
      'unchanged = docWithoutAiMarks(editor.state.doc).eq(editor.schema.nodeFromJSON(rebasedPm))',
    )
    expect(app).toContain(
      "'doc-zoom', // the AI's marks show here, and the HTML export lifts the class to leave them out 'ai-marks',",
    )
  })

  it('draws the marks on screen only, in the shared look, with no stripe at the side', () => {
    const css = read('src/renderer/styles.css')
    expect(css).toContain(
      '@media screen { .ai-marks .doc-page .ai-changed { border-radius: 2px; background: var(--color-ai-changed-bg); box-shadow: inset 0 -2px 0 var(--color-ai-changed-line); } }',
    )
    expect(css).not.toContain('--ai-highlight')
  })
})

/**
 * C04U — the undo-history editors' revert policy ("후속 편집이 있으면 해당 AI
 * 작업의 전체 되돌리기 차단", POLICY-UNDO DECISION.json): the document-owned
 * record refuses the card's automatic full rollback when a human or another
 * task edited the document after the work's own changes, and the refusal reason
 * is the shared card's `refused` note. The work's own mutations are not later
 * edits. No selective undo engine, no new editor-undo rules.
 *
 * 정책 재정렬(2026-11-20, USER_DECISION_POLICY_ALIGNMENT.json): this refusal is
 * the policy of the undo-history editors (HWP/sheets/PDF/EPUB, "기존 구현
 * 유지") and the log's default. The snapshot-kind editors (word/DOCX among
 * them) declare `setRevertPolicy('snapshot')` and never refuse — see "the
 * snapshot-editor revert policy" below. The gate is wired in the panel for
 * both; the policy decides.
 */
describe('the POLICY-UNDO card gate (undo-history policy)', () => {
  it("refuses the card's full rollback after a later human edit and keeps the refusal on the card", () => {
    const editor = editorOf([para('one'), para('two')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.loadBuiltin({ state: 'applied', count: 1 }, snapshot).key
    log.noteOwnChange(key, snapshot, call)

    // a person edits the document after the work's changes
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)

    expect(log.revertBlocked(key, editor.state.doc)).toBe(true)
    // the handler asks once; refused means the existing restore never runs
    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)
    const record = log.records().find((entry) => entry.key === key)!
    expect(record.changes!.state).toBe('refused')
    expect(runChangesState(record.changes!, record.snapshot)).toBe('refused')
    expect(log.canRevert(key)).toBe(false)
    editor.destroy()
  })

  it("refuses after a person's edit that lands before the run's closing update", () => {
    const editor = editorOf([para('one'), para('two')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    // the run's first real change places the record with its own-change reference
    const key = log.beginBuiltin(snapshot).key
    log.noteOwnChange(key, snapshot, call)

    // a person edits AFTER the work's last real change ...
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)
    // ... and only then the run ends with its metadata update
    log.updateBuiltin(key, { state: 'applied', count: 1 })

    // the closing update must not swallow the person's edit into the work
    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)
    expect(editor.state.doc.textContent).toContain('A person typed')
    editor.destroy()
  })

  it("does not count the work's own changes as later edits", () => {
    const editor = editorOf([para('one'), para('two')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.loadBuiltin({ state: 'applied', count: 1 }, snapshot).key
    log.noteOwnChange(key, snapshot, call)

    expect(log.revertBlocked(key, editor.state.doc)).toBe(false)
    expect(log.refuseRevert(key, editor.state.doc)).toBe(false)
    expect(log.canRevert(key)).toBe(true)
    editor.destroy()
  })

  it("does not count the work's own later tool changes as later edits", () => {
    const editor = editorOf([para('one'), para('two')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    const firstCall = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.beginBuiltin(snapshot).key
    log.noteOwnChange(key, snapshot, firstCall)
    // a second tool of the same run changes the document again: its proven
    // boundary (the before-state it bound to plus the tool's own mutation
    // report) advances the reference
    const before = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 1, ' more by the work'))
    log.noteOwnChange(key, before, call)
    // the closing update carries no change and must not move the reference
    log.updateBuiltin(key, { state: 'applied', count: 2 })

    expect(log.refuseRevert(key, editor.state.doc)).toBe(false)
    expect(log.canRevert(key)).toBe(true)
    editor.destroy()
  })

  it('a reported own change that leaves the body identical never advances the reference', () => {
    const editor = editorOf([para('one'), para('two')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.loadBuiltin({ state: 'applied', count: 1 }, snapshot).key
    log.noteOwnChange(key, snapshot, call)

    // a person types after the work's change ...
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)
    // ... and a later tool reports its own change although the body is
    // identical before and after (the same-string replacement case)
    const before = editor.state.doc
    const noChangeCall = {}
    log.noteOwnChange(key, before, noChangeCall)

    // the counted no-op must not absorb the person's edit into the work
    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)
    expect(editor.state.doc.textContent).toContain('A person typed ')
    editor.destroy()
  })

  it('a foreign edit before the next own change keeps the block — a later success never clears it', () => {
    const editor = editorOf([para('one'), para('two')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.loadBuiltin({ state: 'applied', count: 1 }, snapshot).key
    log.noteOwnChange(key, snapshot, call)

    // a person types after the work's last real change ...
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)
    // ... and only then a later tool of the same work really changes the body
    const before = editor.state.doc
    const laterCall = workEdit(log, editor, () => aiEdit(editor, 1, ' more by the work'))
    log.noteOwnChange(key, before, laterCall)

    // the later real change proves nothing about the edit in between
    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)
    expect(editor.state.doc.textContent).toContain('A person typed ')
    editor.destroy()
  })

  it('a refused record keeps its original restore point (a late placement never swaps it)', () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.loadBuiltin({ state: 'applied', count: 1 }, snapshot).key
    log.noteOwnChange(key, snapshot, call)
    const original = log.records()[0]!.snapshot
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)
    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)

    // a late placement carries another node: the original restore point stays
    log.updateBuiltin(key, { state: 'applied', count: 2 }, editor.state.doc)
    const record = log.records().find((entry) => entry.key === key)!
    expect(record.snapshot).toBe(original) // the same node, never swapped
    expect(record.ownState).toBeUndefined()
    expect(record.changes!.state).toBe('refused')
    editor.destroy()
  })

  it('late placements on reverted, released and restored records re-attach nothing and keep their state', () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    // reverted: a run that was rolled back
    const revertedBefore = editor.state.doc
    const revertedCall = workEdit(log, editor, () => editor.commands.insertContentAt(1, 'run 0 '))
    const reverted = log.loadBuiltin({ state: 'applied', count: 1 }, revertedBefore).key
    log.noteOwnChange(reverted, revertedBefore, revertedCall)
    log.revert(reverted)
    // released: the retention cap pushed the restore point out
    for (let i = 0; i <= MAX_ROLLBACK_SNAPSHOTS; i++) {
      const before = editor.state.doc
      const call = workEdit(log, editor, () => editor.commands.insertContentAt(1, `run ${i + 1} `))
      const record = log.loadBuiltin({ state: 'applied', count: 1 }, before)
      log.noteOwnChange(record.key, before, call)
    }
    const releasedKey = log.records().find((entry) => entry.restore === 'released')!.key
    // restored: a record reloaded from a stored transcript
    log.loadStored([
      { key: 'stored:1', origin: 'builtin', changes: { state: 'applied', count: 1 } },
    ])

    for (const key of [reverted, releasedKey, 'stored:1']) {
      log.updateBuiltin(key, { state: 'applied', count: 9 }, editor.state.doc)
      const record = log.records().find((entry) => entry.key === key)!
      expect(record.snapshot).toBeUndefined()
      expect(record.ownState).toBeUndefined()
    }
    expect(log.records().find((entry) => entry.key === reverted)!.changes!.state).toBe('reverted')
    expect(log.records().find((entry) => entry.key === releasedKey)!.restore).toBe('released')
    expect(log.records().find((entry) => entry.key === 'stored:1')!.restore).toBe('restored')
    expect(log.records().find((entry) => entry.key === 'stored:1')!.changes!.count).toBe(1)
    editor.destroy()
  })

  it('drops the document reference when the refusal is final, and no later call revives it', () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.loadBuiltin({ state: 'applied', count: 1 }, snapshot).key
    log.noteOwnChange(key, snapshot, call)
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)

    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)
    const record = log.records().find((entry) => entry.key === key)!
    expect(record.changes!.state).toBe('refused') // the refusal reason stays
    expect(record.ownState).toBeUndefined() // nothing left to read
    // a later boundary call must not revive the released reference
    log.noteOwnChange(key, editor.state.doc, {})
    expect(log.records().find((entry) => entry.key === key)!.ownState).toBeUndefined()
    editor.destroy()
  })

  it('a late closing update never un-refuses the card', () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.loadBuiltin({ state: 'applied', count: 1 }, snapshot).key
    log.noteOwnChange(key, snapshot, call)
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)
    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)

    // a late metadata update must not reopen the final refusal
    log.updateBuiltin(key, { state: 'applied', count: 1 })
    expect(log.records().find((entry) => entry.key === key)!.changes!.state).toBe('refused')
    editor.destroy()
  })

  it('a late first-change placement never revives a settled record', () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.loadBuiltin({ state: 'applied', count: 1 }, snapshot).key
    log.noteOwnChange(key, snapshot, call)
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)
    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)

    // a late placement call must not re-attach a reference or a restore point
    log.updateBuiltin(key, { state: 'applied', count: 2 }, editor.state.doc)
    const record = log.records().find((entry) => entry.key === key)!
    expect(record.changes!.state).toBe('refused')
    expect(record.ownState).toBeUndefined()
    editor.destroy()
  })

  it("refuses the first work's rollback after another task changed the document", () => {
    const editor = editorOf([para('one'), para('two')])
    const log = createDocRunLog()
    const firstSnapshot = editor.state.doc
    const firstCall = workEdit(log, editor, () => aiEdit(editor, 0, ' by the first work'))
    const first = log.loadBuiltin({ state: 'applied', count: 1 }, firstSnapshot).key
    log.noteOwnChange(first, firstSnapshot, firstCall)

    // a second work (another task) changes the document afterwards
    const secondSnapshot = editor.state.doc
    const secondCall = workEdit(log, editor, () => aiEdit(editor, 1, ' by the second work'))
    const second = log.loadBuiltin({ state: 'applied', count: 1 }, secondSnapshot).key
    log.noteOwnChange(second, secondSnapshot, secondCall)

    expect(log.refuseRevert(first, editor.state.doc)).toBe(true)
    // the second work's own changes are not later edits for its own card
    expect(log.refuseRevert(second, editor.state.doc)).toBe(false)
    editor.destroy()
  })

  it('refuses without a record or an own state (fail-closed)', () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    // no transaction feed: the record cannot prove what the work left behind
    const snapshot = editor.state.doc
    aiEdit(editor, 0, ' by the work')
    const key = log.loadBuiltin({ state: 'applied', count: 1 }, snapshot).key

    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)
    expect(log.refuseRevert(undefined, editor.state.doc)).toBe(true)
    expect(log.refuseRevert('missing', editor.state.doc)).toBe(true)
    editor.destroy()
  })

  it('answers the warning without latching the refusal', () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.loadBuiltin({ state: 'applied', count: 1 }, snapshot).key
    log.noteOwnChange(key, snapshot, call)
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)

    expect(log.revertBlocked(key, editor.state.doc)).toBe(true)
    expect(log.records()[0]!.changes!.state).toBe('applied') // the query alone latches nothing
    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)
    expect(log.records()[0]!.changes!.state).toBe('refused')
    editor.destroy()
  })

  it('shows the refusal reason on the shared card and keeps the button out of reach', async () => {
    const labels = aiChangesLabels('en', false)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onRevert = vi.fn()
    const card = (revertBlocked?: boolean) =>
      createElement(AiChangesCard, {
        lang: 'en' as const,
        state: 'applied' as const,
        count: 2,
        canRevert: true,
        ...(revertBlocked === undefined ? {} : { revertBlocked }),
        onRevert,
      })
    await act(async () => root.render(card(true)))
    expect(container.querySelector('.ai-run-changes-note')?.textContent).toBe(labels.refused)
    const blocked = container.querySelector('.ai-run-changes-revert') as HTMLButtonElement
    expect(blocked.disabled).toBe(true)
    expect(blocked.title).toBe(labels.refused)
    // R5-05: the card callback is observed — a refused card invokes no restore
    blocked.click()
    expect(onRevert).not.toHaveBeenCalled()
    // without later edits the card is unchanged: the same button works
    await act(async () => root.render(card(undefined)))
    expect(container.querySelector('.ai-run-changes-note')).toBeNull()
    const open = container.querySelector('.ai-run-changes-revert') as HTMLButtonElement
    expect(open.disabled).toBe(false)
    open.click()
    expect(onRevert).toHaveBeenCalledTimes(1)
    await act(async () => root.unmount())
    container.remove()
  })

  it("wires the gate into the panel handlers and the cards' warning", () => {
    const panel = readFileSync(join(__dirname, '..', 'src/renderer/ai/AiPanel.tsx'), 'utf8')
    // formatting-tolerant source matching: Prettier may wrap call signatures
    // across lines, so the token sequence is matched with whitespace stripped
    const flat = panel.replace(/\s+/g, '')
    expect(flat).toContain('attachDocTransactionFeed(')
    expect(flat).toContain('documentRunLog().refuseRevert(')
    expect(flat).toContain('documentRunLog().revertBlocked(')
    // the work's own proven tool changes advance the reference (never the closing paths)
    expect(flat).toContain('documentRunLog().noteOwnChange(')
    expect(panel).toContain('execution.mutated')
    // the boundary call must sit INSIDE the tool-mutation condition and never
    // in the completion paths (takeRunChanges / loadBuiltinRun)
    expect(panel).toMatch(/execution\.mutated\)\s*\{\s*documentRunLog\(\)\.noteOwnChange\(/)
    // the advance carries its before/after proof: the pre-tool state captured
    // at EVERY tool start (agent-core's snapshotBefore is first-tool-only)
    expect(flat).toContain('noteOwnChange(runLogKeyRef.current,toolBeforeRef.current')
    const toolStart = panel.slice(panel.indexOf('onToolStart'), panel.indexOf('onToolExecuted'))
    expect(toolStart).toContain('toolBeforeRef.current')
    // C04U-R4-04: the strong-reference map never outlives its run — cleared at
    // run end AND on the conversation reset that skips in-flight callbacks
    expect(flat).toContain('toolBeforeRef.current.clear()')
    const reset = panel.slice(panel.indexOf('resetConversation'), panel.indexOf('sendGate.reset()'))
    expect(reset).toContain('toolBeforeRef.current.clear()')
    const take = panel.slice(
      panel.indexOf('const takeRunChanges'),
      panel.indexOf('const loadBuiltinRun'),
    )
    expect(take).not.toContain('noteOwnChange')
    const completion = panel.slice(
      panel.indexOf('const loadBuiltinRun'),
      panel.indexOf('const dropRunMarks'),
    )
    expect(completion).not.toContain('noteOwnChange')
  })
})

/**
 * C04U r5 (C04U-R4-02) — the tool window never absorbs a person's edit. The
 * reference follows only the work-attributed transaction stretch (its before
 * and after), and only when that stretch begins exactly where the tool bound:
 * a person typing while a tool waits is a separate stretch and never enters
 * the work's own state.
 */
describe('the tool window never absorbs a person\u2019s edit (C04U-R4-02)', () => {
  it('a person typing during a later tool\u2019s window is never absorbed into the work\u2019s reference', () => {
    const editor = editorOf([para('one'), para('two')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    // the work's first tool changes the document
    const firstCall = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.beginBuiltin(snapshot).key
    log.noteOwnChange(key, snapshot, firstCall)
    // the next tool binds to the document here ...
    const toolStart = editor.state.doc
    // ... a person types while it waits on a download ...
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)
    // ... and the tool's own insertion lands in its own transaction stretch
    const call = workEdit(log, editor, () => aiEdit(editor, 1, ' (picture)'))
    log.noteOwnChange(key, toolStart, call)

    // the person's edit is a later edit: the full rollback is refused and kept
    expect(log.revertBlocked(key, editor.state.doc)).toBe(true)
    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)
    expect(log.records().find((entry) => entry.key === key)!.changes!.state).toBe('refused')
    expect(editor.state.doc.textContent).toContain('A person typed')
    editor.destroy()
  })

  it('the first-change placement keeps a person\u2019s pre-change edit in the restore point', () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    // the person types while the run's first mutating tool (a download) waits ...
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)
    // ... and only then the tool's own change lands and the record is placed
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.beginBuiltin(snapshot).key
    log.noteOwnChange(key, snapshot, call)

    // the input landed before the work's first change: the existing restore
    // runs and keeps it (only the work's own change is taken back)
    expect(log.refuseRevert(key, editor.state.doc)).toBe(false)
    restoreRollbackSnapshot(editor, log.restoreRef(key) as ProseMirrorNode)
    expect(editor.state.doc.textContent).toContain('A person typed')
    expect(editor.state.doc.textContent).not.toContain('by the work')
    editor.destroy()
  })

  it('without a person in the window the reference follows the tool and the restore runs', () => {
    const editor = editorOf([para('one'), para('two')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    const firstCall = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.beginBuiltin(snapshot).key
    log.noteOwnChange(key, snapshot, firstCall)
    const toolStart = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 1, ' more by the work'))
    log.noteOwnChange(key, toolStart, call)
    expect(log.refuseRevert(key, editor.state.doc)).toBe(false)
    expect(log.canRevert(key)).toBe(true)
    editor.destroy()
  })
})

/**
 * C04U r6 (C04U-R5-01/R5-02) — attribution survives hostile orderings. A
 * stretch is the work's own change only when every content change inside it
 * carries the work's mark: a person's edit can never masquerade as the tool's
 * transaction, whether the two were recorded as one stretch (a task that
 * outran the split marker) or the tool reported a mutation while sending no
 * body transaction at all (`edit_note`).
 */
describe('attribution survives hostile orderings (C04U-R5-01/R5-02)', () => {
  it('a merged stretch (a person\u2019s edit inside the tool window) is never adopted', () => {
    const editor = editorOf([para('one'), para('two')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    const firstCall = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.beginBuiltin(snapshot).key
    log.noteOwnChange(key, snapshot, firstCall)
    const toolStart = editor.state.doc
    // a hostile ordering: the person's edit and the tool's insertion end up
    // recorded as ONE stretch (the load callback outran the split marker) —
    // and the person's input event taints that merged stretch (`person`), the
    // feed's accumulated mark the real input events leave on it
    const call = {}
    const before = editor.state.doc
    runAsOwnDispatch({ surface: 'builtin', call }, () => {
      editor.commands.insertContentAt(1, 'A person typed ')
      aiEdit(editor, 1, ' (picture)')
      log.noteTransaction(before, editor.state.doc, true, true)
    })
    log.noteOwnChange(key, toolStart, call)

    // the merged stretch is not the tool's own change: the rollback is refused
    // and the person's input stays
    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)
    expect(editor.state.doc.textContent).toContain('A person typed')
    editor.destroy()
  })

  it('a first-change placement never adopts a person\u2019s edit when the tool sends no body transaction', () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const snapshot = editor.state.doc
    // the person types ...
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)
    // ... and the new work's first "change" is an edit_note-style call: it
    // reports a mutation while sending no body transaction at all
    const key = log.beginBuiltin(snapshot).key

    // the placement must not adopt the person's edit as the work's own state
    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)
    expect(editor.state.doc.textContent).toContain('A person typed')
    editor.destroy()
  })
})

/**
 * The editor transaction feed (C04U): one synchronous run of dispatches is one
 * transaction stretch — the tool's own mutation — and task boundaries split it.
 */
describe('the editor transaction feed groups one synchronous run as one stretch', () => {
  it('merges same-run dispatches and splits at task boundaries', async () => {
    const editor = editorOf([para('one'), para('two'), para('three')])
    const log = createDocRunLog()
    const detach = attachDocTransactionFeed(editor, log)
    const snapshot = editor.state.doc
    // two dispatches in one synchronous run belong to one stretch: both are
    // the work's own change and the reference follows them together
    const call = {}
    runAsOwnDispatch({ surface: 'builtin', call }, () => {
      aiEdit(editor, 0, ' first')
      aiEdit(editor, 1, ' second')
    })
    const key = log.loadBuiltin({ state: 'applied', count: 2 }, snapshot).key
    log.noteOwnChange(key, snapshot, call)
    expect(log.refuseRevert(key, editor.state.doc)).toBe(false)

    // a person's edit in its own task is a different stretch: a later edit
    await new Promise((resolve) => setTimeout(resolve, 0))
    editor.commands.insertContentAt(1, 'A person typed ')
    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)
    expect(editor.state.doc.textContent).toContain('A person typed')
    detach()
    editor.destroy()
  })

  it('detaching the feed after the editor was destroyed never throws', () => {
    // the panel's unmount can destroy the editor before the effect cleanup
    // detaches the feed (ai-context-gate's tools-off notice did exactly this):
    // teardown must never read the destroyed editor's view again
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const detach = attachDocTransactionFeed(editor, log)
    editor.destroy()
    expect(() => detach()).not.toThrow()
  })
})

/**
 * C04U r7 (C04U-R7-02) — the work's own change is proven, never assumed. A
 * person's UI action (a ribbon button, a menu, a dialog — a document-level
 * input event), a UI-sourced ops transaction or a history undo/redo inside the
 * tool window is never adopted as the work's own first change: that input sits
 * before the work's change and survives the rollback.
 */
describe('the tool window never adopts a UI action (C04U-R7-02)', () => {
  it('a ribbon command during the tool window survives the rollback as pre-change input', async () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const detach = attachDocTransactionFeed(editor, log)
    const snapshot = editor.state.doc
    const key = log.beginBuiltin(snapshot).key
    // the tool is busy (its picture decodes): the person clicks a ribbon
    // button and its command edits the document — the click marks the task
    document.dispatchEvent(new Event('click', { bubbles: true }))
    editor.commands.insertContentAt(1, ' by a ribbon command')
    // the tool's own change lands after its await — its own task, never the
    // person's (a person's input cannot join the tool's synchronous run)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    log.noteOwnChange(key, snapshot, call)
    log.updateBuiltin(key, { state: 'applied', count: 1 }, snapshot)
    const record = log.records().find((entry) => entry.key === key)!
    // the restore point is the state just before the work's own change: the
    // ribbon line (pre-change input) survives, only the work goes back
    restoreRollbackSnapshot(editor, record.snapshot as ProseMirrorNode)
    expect(editor.state.doc.textContent).toContain('by a ribbon command')
    expect(editor.state.doc.textContent).not.toContain('by the work')
    detach()
    editor.destroy()
  })

  it('a ui-sourced ops transaction is never the work own change', async () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const detach = attachDocTransactionFeed(editor, log)
    const snapshot = editor.state.doc
    const key = log.beginBuiltin(snapshot).key
    // the ribbon's ops path tags its transaction with its UI source
    const tr = editor.state.tr.insertText(' by a ribbon op', 1, 1)
    tr.setMeta('docsOps', { source: 'ui', ops: ['insert_blank_page'] })
    editor.view.dispatch(tr)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const toolBefore = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    log.noteOwnChange(key, toolBefore, call)
    log.updateBuiltin(key, { state: 'applied', count: 1 }, snapshot)
    const record = log.records().find((entry) => entry.key === key)!
    restoreRollbackSnapshot(editor, record.snapshot as ProseMirrorNode)
    expect(editor.state.doc.textContent).toContain('by a ribbon op')
    expect(editor.state.doc.textContent).not.toContain('by the work')
    detach()
    editor.destroy()
  })

  it('a history undo transaction is never the work own change', async () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const detach = attachDocTransactionFeed(editor, log)
    // the person typed before the tool window opened
    editor.commands.insertContentAt(1, 'typed before ')
    await new Promise((resolve) => setTimeout(resolve, 0))
    const snapshot = editor.state.doc
    const key = log.beginBuiltin(snapshot).key
    // the person undoes from a menu: the real undo carries the history
    // plugin's own meta and takes the body back to before their typing
    editor.commands.undo()
    await new Promise((resolve) => setTimeout(resolve, 0))
    // the tool's own change lands after its await
    const toolBefore = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    log.noteOwnChange(key, toolBefore, call)
    log.updateBuiltin(key, { state: 'applied', count: 1 }, snapshot)
    const record = log.records().find((entry) => entry.key === key)!
    // the restore point is the state right after the person's undo: the
    // undo's result survives the rollback, only the work goes back
    restoreRollbackSnapshot(editor, record.snapshot as ProseMirrorNode)
    expect(editor.state.doc.textContent).not.toContain('typed before')
    expect(editor.state.doc.textContent).not.toContain('by the work')
    detach()
    editor.destroy()
  })
})

/**
 * C04U r7 (C04U-R7-03) — restore evidence is claimed once. When a person's
 * undo puts the body back where an earlier run's change found it, a later
 * record never re-adopts that earlier stretch as its own restore point.
 */
describe('restore evidence is claimed once (C04U-R7-03)', () => {
  it('a later record never adopts the stretch another record already claimed', () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const first = editor.state.doc
    // run A lands one real change
    const aKey = log.beginBuiltin().key
    const aCall = workEdit(log, editor, () => aiEdit(editor, 0, ' by run A'))
    log.updateBuiltin(aKey, { state: 'applied', count: 1 }, first)
    log.noteOwnChange(aKey, first, aCall)
    expect(log.canRevert(aKey)).toBe(true)
    // the person undoes run A back to the old body (a history undo — some
    // paths carry no input event at all; provenance alone must not decide)
    restoreRollbackSnapshot(editor, first)
    // run B reports a mutation while sending no body transaction (edit_note)
    const bKey = log.beginBuiltin().key
    log.noteOwnChange(bKey, editor.state.doc, {})
    log.updateBuiltin(bKey, { state: 'applied', count: 1 }, editor.state.doc)
    // B never carries A's restore evidence: no restore point at all
    expect(log.records().find((entry) => entry.key === bKey)!.snapshot).toBeUndefined()
    expect(log.canRevert(bKey)).toBe(false)
    editor.destroy()
  })

  it('a stretch recorded before the call started is never its restore evidence', () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const s0 = editor.state.doc
    // run X's change lands but its receipt never arrives: its stretch is
    // nobody's evidence yet
    workEdit(log, editor, () => aiEdit(editor, 0, ' by run X'))
    // the person undoes it — the body is back where run X found it
    workEdit(log, editor, () => restoreRollbackSnapshot(editor, s0))
    // run B starts AFTER all of that and reports a mutation with no body
    // dispatch of its own (the edit_note shape)
    const key = log.beginBuiltin().key
    log.updateBuiltin(key, { state: 'applied', count: 1 }, editor.state.doc)
    // X's stretch predates B's call window: it is never B's restore evidence
    // (the alias of the old body must not hand B a restore point)
    const record = log.records().find((entry) => entry.key === key)!
    expect(record.snapshot).toBeUndefined()
    expect(log.canRevert(key)).toBe(false)
    editor.destroy()
  })
})

/**
 * The user's policy realignment (2026-11-20, USER_DECISION_POLICY_ALIGNMENT.json
 * over the maintainer's ADR 0151 — the "고민했었는데 뒤늦게 정책을 확인하고
 * 메인테이너 방향으로 재정렬" context): a snapshot-kind editor (word/DOCX among
 * them) takes an earlier turn back WITH every later turn — the button's balloon
 * help warns and the later cards show "되돌림" — and never uses the existence of
 * later edits as a refusal reason. The refusal is the policy of the undo-history
 * editors (HWP/sheets/PDF/EPUB, "기존 구현 유지") and stays the log's default.
 */
describe('the snapshot-editor revert policy (ADR 0151 정책 재정렬)', () => {
  it('a later human edit never refuses the snapshot rollback and never latches a refusal', () => {
    const editor = editorOf([para('one'), para('two')])
    const log = createDocRunLog()
    log.setRevertPolicy('snapshot')
    const snapshot = editor.state.doc
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.loadBuiltin({ state: 'applied', count: 1 }, snapshot).key
    log.noteOwnChange(key, snapshot, call)

    // a person edits the document after the work's changes
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)

    // snapshot editors never take later edits as a refusal reason (ADR 0151)
    expect(log.revertBlocked(key, editor.state.doc)).toBe(false)
    expect(log.refuseRevert(key, editor.state.doc)).toBe(false)
    const record = log.records().find((entry) => entry.key === key)!
    expect(record.changes!.state).toBe('applied') // no refusal ever latches
    expect(log.canRevert(key)).toBe(true)
    editor.destroy()
  })

  it('the snapshot rollback takes the later run back together and its card shows 되돌림', () => {
    const editor = editorOf([para('one'), para('two')])
    const log = createDocRunLog()
    log.setRevertPolicy('snapshot')
    const beforeA = editor.state.doc
    const callA = workEdit(log, editor, () => aiEdit(editor, 0, ' by run A'))
    const keyA = log.loadBuiltin({ state: 'applied', count: 1 }, beforeA).key
    log.noteOwnChange(keyA, beforeA, callA)
    const beforeB = editor.state.doc
    const callB = workEdit(log, editor, () => aiEdit(editor, 1, ' by run B'))
    const keyB = log.loadBuiltin({ state: 'applied', count: 1 }, beforeB).key
    log.noteOwnChange(keyB, beforeB, callB)
    // a person edits after both runs
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)

    // the earlier turn is not refused: the existing restore runs and takes the
    // later turn back with it (the cascade ADR 0151 spells out)
    expect(log.refuseRevert(keyA, editor.state.doc)).toBe(false)
    restoreRollbackSnapshot(editor, log.restoreRef(keyA) as ProseMirrorNode)
    log.revert(keyA)
    expect(texts(editor)).toEqual(['one', 'two'])
    expect(log.records().map((entry) => entry.changes!.state)).toEqual(['reverted', 'reverted'])
    expect(log.canRevert(keyB)).toBe(false) // the later card's restore point went with it
    editor.destroy()
  })

  it("the restore-point proof still holds in snapshot policy (a person's pre-change edit stays)", () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    log.setRevertPolicy('snapshot')
    // a tool start registers this snapshot ...
    const stale = editor.state.doc
    // ... a person types BEFORE the work's first change ...
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)
    // ... and only then the work's first change lands
    const call = workEdit(log, editor, () => aiEdit(editor, 0, ' by the work'))
    const key = log.beginBuiltin(stale).key
    log.noteOwnChange(key, stale, call)

    // the restore point is the state immediately before the change: the earlier
    // registered snapshot is never adopted, in either policy
    restoreRollbackSnapshot(editor, log.restoreRef(key) as ProseMirrorNode)
    log.revert(key)
    expect(editor.state.doc.textContent).toContain('A person typed')
    expect(editor.state.doc.textContent).not.toContain(' by the work')
    editor.destroy()
  })

  it('the docs panel declares the snapshot policy and keeps the gate handlers wired', () => {
    const panel = readFileSync(join(__dirname, '..', 'src/renderer/ai/AiPanel.tsx'), 'utf8')
    expect(panel).toContain("setRevertPolicy('snapshot')")
    // the policy — not the call site — decides; the handlers stay wired so the
    // undo-history behavior is one policy flip away (기존 구현 유지)
    expect(panel).toContain('documentRunLog().refuseRevert(')
  })
})

/**
 * C04U-R6 (r6 SPEC P0 반례) — the restore point is bound to the change's own
 * TRANSACTION, never to the screen marks and never to an older registration.
 * The screen marks cannot attribute a call (the image tool inserts its picture
 * without one) and a stale registration predates a person's input in the
 * window. A turn that sends no body transaction adopts nothing.
 */
describe('the restore point binds to the change transaction (C04U-R6)', () => {
  it("an unmarked body change keeps a person's pre-change input through the rollback", () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    // a tool start registers this snapshot ...
    const stale = editor.state.doc
    // ... a person types while the tool waits ...
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'A person typed '), true)
    // ... and the tool's own body change lands UNMARKED (the image tool
    // inserts its picture without aiChanged — marks are no attribution proof)
    const call = workEdit(log, editor, () => editor.commands.insertContentAt(1, ' (picture)'))
    const key = log.beginBuiltin(stale).key
    log.noteOwnChange(key, stale, call)

    // the restore point is the state immediately before the work's own change
    // — the person's input is inside it and survives the rollback
    expect(log.restoreRef(key)).not.toBe(stale)
    restoreRollbackSnapshot(editor, log.restoreRef(key) as ProseMirrorNode)
    log.revert(key)
    expect(editor.state.doc.textContent).toContain('A person typed')
    expect(editor.state.doc.textContent).not.toContain(' (picture)')
    editor.destroy()
  })

  it("a turn with no body transaction never adopts the earlier turn's evidence", () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const beforeA = editor.state.doc
    const callA = workEdit(log, editor, () => aiEdit(editor, 0, ' by run A'))
    const keyA = log.loadBuiltin({ state: 'applied', count: 1 }, beforeA).key
    log.noteOwnChange(keyA, beforeA, callA)
    // turn B binds here and reports a mutation without sending any body
    // transaction (the edit_note class) — it must adopt NOTHING, never A's
    // pre-change document (reverting B would silently erase A's changes)
    const beforeB = editor.state.doc
    const keyB = log.beginBuiltin(beforeB).key
    log.noteOwnChange(keyB, beforeB, {})
    expect(log.restoreRef(keyB)).toBeUndefined()
    expect(log.canRevert(keyB)).toBe(false)
    // A keeps its own restore point and its changes
    expect(log.canRevert(keyA)).toBe(true)
    expect(editor.state.doc.textContent).toContain(' by run A')
    editor.destroy()
  })

  it('a placed stretch is adopted only when it is the work\u2019s own (a tainted stretch is not)', () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const stale = editor.state.doc
    // one stretch carrying BOTH a person's input and the work's change — a
    // tainted stretch is never adopted as the work's own first change
    workEdit(
      log,
      editor,
      () => {
        editor.commands.insertContentAt(1, 'A person typed ')
        editor.commands.insertContentAt(1, ' (work)')
      },
      true,
    )
    const key = log.beginBuiltin(stale).key
    expect(log.canRevert(key)).toBe(false)
    expect(log.restoreRef(key)).toBeUndefined()
    editor.destroy()
  })
})

/**
 * C04U r9 (안2 dispatch tagging — USER DECISION PATTERN 2026-11-20, coordinator:
 * "approve dispatch tagging for complete restore-point attribution"). Restore
 * evidence binds to the INDIVIDUAL CALL's real dispatch: only the stretch the
 * call's own dispatch tagged is ever the call's change. An untagged program
 * edit (native menu), a person's input and ANOTHER WORK's tagged dispatch can
 * never be adopted as this call's change, whatever window they sit in. The
 * restore point sits right before the call's own first change and keeps
 * everything before it. A call whose dispatch changed nothing issues no
 * restore point — earlier evidence (an undo's alias body) is never reused.
 */
describe('restore evidence binds to the call\u2019s own dispatch (C04U \uc5482)', () => {
  const tag = (call: object): { surface: 'builtin'; call: object } => ({ surface: 'builtin', call })
  /** the call's own dispatch: one tagged tool mutation stretch */
  const toolEdit = (
    log: ReturnType<typeof createDocRunLog>,
    editor: Editor,
    call: object,
    edit: () => void,
  ): void => {
    const before = editor.state.doc
    edit()
    log.noteTransaction(before, editor.state.doc, true, false, tag(call))
  }

  it('a program edit inside the call window is never the call\u2019s change and survives the rollback', () => {
    const editor = editorOf([para('one'), para('two')])
    const log = createDocRunLog()
    const key = log.beginBuiltin().key
    const call = {}
    const toolStart = editor.state.doc
    // during the tool's wait a native-menu page break lands: a program edit
    // with NO person mark and NO dispatch tag
    workEdit(log, editor, () => editor.commands.insertContentAt(3, 'PAGE BREAK '), false)
    // the tool's own change lands, tagged with this call's dispatch
    toolEdit(log, editor, call, () => aiEdit(editor, 1, ' (picture)'))
    log.updateBuiltin(key, { state: 'applied', count: 1 }, toolStart)
    log.noteOwnChange(key, toolStart, call)

    // the restore point binds to the call's real dispatch — right before its
    // own change — so the program edit before it survives the rollback
    const record = log.records().find((entry) => entry.key === key)!
    expect(record.snapshot).toBeDefined()
    restoreRollbackSnapshot(editor, record.snapshot as ProseMirrorNode)
    log.revert(key)
    expect(editor.state.doc.textContent).toContain('PAGE BREAK')
    expect(editor.state.doc.textContent).not.toContain('(picture)')
    editor.destroy()
  })

  it("another work's tagged dispatch is never this call's restore evidence", () => {
    const editor = editorOf([para('one'), para('two')])
    const log = createDocRunLog()
    const key = log.beginBuiltin().key
    const call = {}
    const other = {}
    const toolStart = editor.state.doc
    // during this call's wait ANOTHER WORK's dispatch lands (its own tagged
    // call — a bridge that reports no receipt to this document's log)
    toolEdit(log, editor, other, () => editor.commands.insertContentAt(3, 'OTHER WORK '))
    // then this call's own change lands
    toolEdit(log, editor, call, () => aiEdit(editor, 1, ' (picture)'))
    log.updateBuiltin(key, { state: 'applied', count: 1 }, toolStart)
    log.noteOwnChange(key, toolStart, call)

    const record = log.records().find((entry) => entry.key === key)!
    expect(record.snapshot).toBeDefined()
    restoreRollbackSnapshot(editor, record.snapshot as ProseMirrorNode)
    log.revert(key)
    expect(editor.state.doc.textContent).toContain('OTHER WORK')
    expect(editor.state.doc.textContent).not.toContain('(picture)')
    editor.destroy()
  })

  it('a call whose dispatch changed nothing issues no restore point over earlier evidence', () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    const key = log.beginBuiltin().key
    const beforeB = editor.state.doc
    // an unattributed program edit ...
    workEdit(log, editor, () => editor.commands.insertContentAt(1, 'PAGE BREAK '), false)
    // ... and a person undo puts the body back where it started (an alias)
    workEdit(log, editor, () => editor.commands.undo(), true)
    // the next call reports a mutation but its dispatch changed no body
    // (the edit_note class)
    const callB = {}
    log.noteOwnChange(key, beforeB, callB)
    log.updateBuiltin(key, { state: 'applied', count: 1 }, beforeB)

    // no dispatch-bound change, no restore point: the earlier alias is never
    // reused and the completion paths issue nothing without evidence
    const record = log.records().find((entry) => entry.key === key)!
    expect(record.snapshot).toBeUndefined()
    expect(log.canRevert(key)).toBe(false)
    expect(log.restoreRef(key)).toBeUndefined()
    editor.destroy()
  })

  it('the journal cap never strands a tagged call restore point (C04U-R8-01)', () => {
    const editor = editorOf([para('one')])
    const log = createDocRunLog()
    // churn far past the stretch journal cap so its entries shift
    for (let i = 0; i < 200; i++) {
      workEdit(log, editor, () => editor.commands.insertContentAt(1, `noise ${i} `), true)
    }
    const key = log.beginBuiltin().key
    const call = {}
    const toolStart = editor.state.doc
    toolEdit(log, editor, call, () => aiEdit(editor, 0, ' by the work'))
    log.noteOwnChange(key, toolStart, call)
    log.updateBuiltin(key, { state: 'applied', count: 1 })

    expect(log.canRevert(key)).toBe(true)
    restoreRollbackSnapshot(editor, log.restoreRef(key) as ProseMirrorNode)
    expect(editor.state.doc.textContent).not.toContain('by the work')
    editor.destroy()
  })
})

/**
 * C04U r9 (C04U-R9-02) — a record whose own changes STRADDLE the restored
 * point keeps its earlier ones: it is partially taken back (`partial` — ADR
 * 0151 "일부만 되돌림"), its restore point survives, and the body keeps exactly
 * the part of the turn that came before the reverted turn.
 */
describe('a partially taken-back record keeps its earlier changes (C04U-R9-02)', () => {
  it('a record whose changes straddle the restored point is partially taken back', () => {
    const editor = editorOf([para('Origin')])
    const log = createDocRunLog()
    const append = (text: string) => () =>
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, text)
    // A's first change lands …
    const a = log.beginBuiltin().key
    let before = editor.state.doc
    const a1 = workEdit(log, editor, append('A1'))!
    log.noteOwnChange(a, before, a1)
    // … B's whole turn lands in between …
    const b = log.beginBuiltin().key
    before = editor.state.doc
    const b1 = workEdit(log, editor, append('B1'))!
    log.noteOwnChange(b, before, b1)
    log.updateBuiltin(b, { state: 'applied', count: 1 })
    // … a person takes B's text back out (an undo alias: the body returns to
    // exactly A's own last state) …
    workEdit(log, editor, () => aiEdit(editor, 0, 'OriginA1'), true)
    // … and A's second change lands after B's dispatch — A's own reference
    // follows it (the body continues from its own last change), so A's turn
    // now straddles B's restore point
    before = editor.state.doc
    const a2 = workEdit(log, editor, append('A2'))!
    log.noteOwnChange(a, before, a2)
    log.updateBuiltin(a, { state: 'applied', count: 2 })

    // reverting B restores just before 'B1': A's earlier change survives in
    // the body and A's later change is taken back with B
    restoreRollbackSnapshot(editor, log.restoreRef(b) as ProseMirrorNode)
    log.revert(b)
    expect(editor.state.doc.textContent).toBe('OriginA1')
    const aRecord = log.records().find((r) => r.key === a)!
    const bRecord = log.records().find((r) => r.key === b)!
    expect(bRecord.changes!.state).toBe('reverted')
    expect(aRecord.changes!.state).toBe('partial')
    // its restore point survives — but the partially-taken-back card never
    // offers a one-click full revert again
    expect(log.restoreRef(a)).toBeDefined()
    expect(log.canRevert(a)).toBe(false)
    editor.destroy()
  })
})

/**
 * C04U r10 (C04U-R10-01, builtin path) — attribution is not reference
 * advancement here either. A's second change lands after B's dispatch (no
 * body aliasing): the reference cannot follow the gap, but A2 is still A's own
 * exactly-tagged real change, so A's turn straddles B's restore point.
 */
describe('every tagged real change is recorded even when the reference cannot follow (C04U-R10-01, builtin)', () => {
  it('a builtin turn whose second change lands after another work is partial once that work reverts', () => {
    const editor = editorOf([para('Origin')])
    const log = createDocRunLog()
    const append = (text: string) => () =>
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, text)
    // A's first change lands …
    const a = log.beginBuiltin().key
    let before = editor.state.doc
    const a1 = workEdit(log, editor, append('A1'))!
    log.noteOwnChange(a, before, a1)
    log.updateBuiltin(a, { state: 'applied', count: 1 })
    // … B's whole turn lands in between …
    const b = log.beginBuiltin().key
    before = editor.state.doc
    const b1 = workEdit(log, editor, append('B1'))!
    log.noteOwnChange(b, before, b1)
    log.updateBuiltin(b, { state: 'applied', count: 1 })
    // … and A's second change lands after B's dispatch — no aliasing, so the
    // reference cannot follow the gap (the later-edit block stands), but the
    // change is still A's own recorded seq
    before = editor.state.doc
    const a2 = workEdit(log, editor, append('A2'))!
    log.noteOwnChange(a, before, a2)
    log.updateBuiltin(a, { state: 'applied', count: 2 })

    // reverting B restores just before 'B1': A's earlier change survives in
    // the body and A's later change is taken back with B
    restoreRollbackSnapshot(editor, log.restoreRef(b) as ProseMirrorNode)
    log.revert(b)
    expect(editor.state.doc.textContent).toBe('OriginA1')
    const aRecord = log.records().find((r) => r.key === a)!
    const bRecord = log.records().find((r) => r.key === b)!
    expect(bRecord.changes!.state).toBe('reverted')
    expect(aRecord.changes!.state).toBe('partial')
    expect(log.canRevert(a)).toBe(false)
    editor.destroy()
  })
})

/**
 * C04U r9 (C04U-R9-03) — input normalization never changes the call identity.
 * A doubled-escaped line break is undone by cloning the call's input; the
 * dispatch tag must still carry the ORIGINAL call the panel reports back at
 * the tool boundary, or the work's own change loses its restore point.
 */
describe('input normalization never changes the call identity (C04U-R9-03)', () => {
  it('a doubled-escaped text tool places its restore point under the original call', async () => {
    const editor = editorOf([para('Origin')])
    const log = createDocRunLog()
    const detach = attachDocTransactionFeed(editor, log)
    const key = log.beginBuiltin().key
    const before = editor.state.doc
    const call = {
      id: 'builtin-chat',
      name: 'insert_text_box',
      input: { text: 'line1\\nline2', width: '100pt', height: '50pt', x: '10pt', y: '10pt' },
    }
    const outcome = (await executeTool(editor, call, { bullet: null, ordered: null })) as {
      mutated?: boolean
    }
    expect(outcome.mutated).toBe(true)
    // the panel's tool-executed order: the outcome first, then the report of
    // the ORIGINAL call object at the tool boundary
    log.updateBuiltin(key, { state: 'applied', count: 1 })
    log.noteOwnChange(key, before, call)
    // the normalized input went in, the restore point came out
    expect(log.canRevert(key)).toBe(true)
    restoreRollbackSnapshot(editor, log.restoreRef(key) as ProseMirrorNode)
    log.revert(key)
    expect(editor.state.doc.textContent).toBe('Origin')
    detach()
    editor.destroy()
  })
})

/**
 * C04U r12 (C04U-R11-02) — the card state matches the actual body. When an
 * earlier record's restore takes back every change an earlier revert left on
 * a `partial` card, that card is wholly taken back: it becomes `reverted`
 * (never stays "일부만 되돌림"), its restore point is discarded and its
 * document reference goes with it.
 */
describe('a partial card wholly taken back by an earlier restore becomes reverted (C04U-R11-02)', () => {
  it('reverting the earlier work turns the partial card reverted and matches the body', () => {
    const editor = editorOf([para('Origin')])
    const log = createDocRunLog()
    const append = (text: string) => () =>
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, text)
    // C's whole turn first …
    const c = log.beginBuiltin().key
    let before = editor.state.doc
    const c1 = workEdit(log, editor, append('C1'))!
    log.noteOwnChange(c, before, c1)
    log.updateBuiltin(c, { state: 'applied', count: 1 })
    // … A's first change lands …
    const a = log.beginBuiltin().key
    before = editor.state.doc
    const a1 = workEdit(log, editor, append('A1'))!
    log.noteOwnChange(a, before, a1)
    log.updateBuiltin(a, { state: 'applied', count: 1 })
    // … B's whole turn lands in between …
    const b = log.beginBuiltin().key
    before = editor.state.doc
    const b1 = workEdit(log, editor, append('B1'))!
    log.noteOwnChange(b, before, b1)
    log.updateBuiltin(b, { state: 'applied', count: 1 })
    // … and A's second change lands after B's dispatch (its own recorded seq)
    before = editor.state.doc
    const a2 = workEdit(log, editor, append('A2'))!
    log.noteOwnChange(a, before, a2)
    log.updateBuiltin(a, { state: 'applied', count: 2 })

    const states = (): (string | undefined)[] => log.records().map((r) => r.changes?.state)

    // first restore: B's point — A straddles it and is partially taken back
    restoreRollbackSnapshot(editor, log.restoreRef(b) as ProseMirrorNode)
    log.revert(b)
    expect(editor.state.doc.textContent).toBe('OriginC1A1')
    expect(states()).toEqual(['applied', 'partial', 'reverted'])
    expect(log.restoreRef(a)).toBeDefined()
    expect(log.canRevert(a)).toBe(false)

    // second restore: C's point takes A's remaining change back too — the
    // card is wholly taken back (되돌림), not left as 일부만 되돌림
    restoreRollbackSnapshot(editor, log.restoreRef(c) as ProseMirrorNode)
    log.revert(c)
    expect(editor.state.doc.textContent).toBe('Origin')
    expect(states()).toEqual(['reverted', 'reverted', 'reverted'])
    // the wiped future keeps no document reference
    expect(log.restoreRef(a)).toBeUndefined()
    expect(log.canRevert(a)).toBe(false)
    editor.destroy()
  })
})
