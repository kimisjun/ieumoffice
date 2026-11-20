import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import { editorExtensions } from '../src/renderer/editor/extensions'
import {
  captureRollbackSnapshot,
  restoreRollbackSnapshot,
} from '../src/renderer/ai/rollback-snapshot'
import {
  attachDocTransactionFeed,
  clearAiMarksTransaction,
  createDocRunLog,
  documentChangedSince,
  runAsOwnDispatch,
  runChangesState,
} from '../src/renderer/ai/run-changes'

/**
 * The roll-back point of an AI run is the document node itself. It must bring
 * the document back exactly, share the untouched blocks with later documents
 * instead of copying them, and still restore after the editor was rebuilt.
 */

function para(index: number, text: string) {
  return {
    type: 'docParagraph',
    attrs: { docxIndex: index },
    content: [{ type: 'text', text }],
  }
}

function createEditor(): Editor {
  return new Editor({
    element: document.createElement('div'),
    extensions: editorExtensions,
    content: {
      type: 'doc',
      content: [para(0, 'First block'), para(1, 'Second block'), para(2, 'Third block')],
    },
  })
}

describe('AI roll-back snapshot', () => {
  it('restores the document as it was before the run', () => {
    const editor = createEditor()
    const before = editor.getJSON()
    const snapshot = captureRollbackSnapshot(editor)
    editor.commands.insertContentAt(editor.state.doc.content.size, para(3, 'Added by the AI'))
    editor.commands.insertContentAt(1, 'Edited ')
    expect(editor.getJSON()).not.toEqual(before)
    restoreRollbackSnapshot(editor, snapshot)
    expect(editor.getJSON()).toEqual(before)
    expect(editor.state.doc.eq(snapshot)).toBe(true)
    editor.destroy()
  })

  it('shares the blocks the run left alone instead of copying them', () => {
    const editor = createEditor()
    const snapshot = captureRollbackSnapshot(editor)
    editor.commands.insertContentAt(1, 'Edited ')
    const live = editor.state.doc
    expect(live.child(0)).not.toBe(snapshot.child(0))
    expect(live.child(1)).toBe(snapshot.child(1))
    expect(live.child(2)).toBe(snapshot.child(2))
    editor.destroy()
  })

  it('restores a snapshot taken in an editor that has since been replaced', () => {
    const first = createEditor()
    const snapshot = captureRollbackSnapshot(first)
    const before = first.getJSON()
    first.destroy()
    const second = createEditor()
    second.commands.insertContentAt(1, 'Changed ')
    expect(second.schema).not.toBe(snapshot.type.schema)
    restoreRollbackSnapshot(second, snapshot)
    expect(second.getJSON()).toEqual(before)
    second.destroy()
  })
})

/**
 * C04U — POLICY-UNDO ("후속 편집이 있으면 해당 AI 작업의 전체 되돌리기 차단", the
 * user decision in runs/POLICY-UNDO/DECISION.json): when a human or another task
 * edited the document after the work's own changes, the work card's automatic
 * full rollback is refused and the reason is shown; with no later edits the
 * existing snapshot restore runs unchanged. The work's own mutations and the
 * screen-only AI marks are not later edits. There is no new undo engine here.
 */
describe('the POLICY-UNDO full-rollback gate', () => {
  it("does not count the work's own changes as later edits", () => {
    const editor = createEditor()
    captureRollbackSnapshot(editor) // the restore point: before the first change
    editor.commands.insertContentAt(editor.state.doc.content.size, para(3, 'Added by the AI'))
    const ownState = captureRollbackSnapshot(editor) // the document as the work left it
    expect(documentChangedSince(editor.state.doc, ownState)).toBe(false)
    editor.commands.insertContentAt(1, 'A person typed ')
    expect(documentChangedSince(editor.state.doc, ownState)).toBe(true)
    editor.destroy()
  })

  it('does not count taking the AI marks off as a later edit', () => {
    const editor = createEditor()
    const block = editor.state.doc.child(0)
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(0, undefined, { ...block.attrs, aiChanged: true }),
    )
    const ownState = captureRollbackSnapshot(editor) // the work left its mark on the block
    const cleared = clearAiMarksTransaction(editor.view.state)
    expect(cleared).not.toBeNull()
    editor.view.dispatch(cleared!)
    expect(documentChangedSince(editor.state.doc, ownState)).toBe(false)
    editor.destroy()
  })

  it('refuses the restore when nothing proves the document state (fail-closed)', () => {
    const editor = createEditor()
    expect(documentChangedSince(editor.state.doc, undefined)).toBe(true)
    expect(documentChangedSince(editor.state.doc, null)).toBe(true)
    editor.destroy()
  })

  it('refuses the automatic full rollback after a later edit and keeps the document', () => {
    const editor = createEditor()
    const log = createDocRunLog()
    attachDocTransactionFeed(editor, log)
    const snapshot = captureRollbackSnapshot(editor)
    // the work's own change and its mark land in one transaction, like every
    // AI tool sets them — dispatched inside the call's own dispatch run (C04U
    // r9: the restore point follows the dispatch proof, never the registration)
    const call = {}
    {
      const tr = editor.state.tr.insertText('Edited by the work ', 1, 1)
      const editedBlock = tr.doc.child(0)
      tr.setNodeMarkup(0, undefined, { ...editedBlock.attrs, aiChanged: true })
      runAsOwnDispatch({ surface: 'builtin', call }, () => editor.view.dispatch(tr))
    }
    const key = log.loadBuiltin({ state: 'applied', count: 1 }, snapshot).key
    log.noteOwnChange(key, snapshot, call)
    editor.commands.insertContentAt(1, 'Then a person typed ')

    // the card's handler asks once — refused means the existing restore does not run
    expect(log.refuseRevert(key, editor.state.doc)).toBe(true)
    const record = log.records().find((entry) => entry.key === key)!
    expect(record.changes!.state).toBe('refused')
    expect(runChangesState(record.changes!, record.snapshot)).toBe('refused')
    // the person's later edit is still in the document
    expect(editor.state.doc.textContent).toContain('Then a person typed')
    editor.destroy()
  })

  it('reuses the existing snapshot restore unchanged when there are no later edits', () => {
    const editor = createEditor()
    const before = editor.getJSON()
    const log = createDocRunLog()
    attachDocTransactionFeed(editor, log)
    const snapshot = captureRollbackSnapshot(editor)
    // the work's own change and its mark land in one transaction, like every
    // AI tool sets them — dispatched inside the call's own dispatch run (C04U
    // r9: the restore point follows the dispatch proof, never the registration)
    const call = {}
    {
      const tr = editor.state.tr.insertText('Edited by the work ', 1, 1)
      const editedBlock = tr.doc.child(0)
      tr.setNodeMarkup(0, undefined, { ...editedBlock.attrs, aiChanged: true })
      runAsOwnDispatch({ surface: 'builtin', call }, () => editor.view.dispatch(tr))
    }
    const key = log.loadBuiltin({ state: 'applied', count: 1 }, snapshot).key
    log.noteOwnChange(key, snapshot, call)

    expect(log.refuseRevert(key, editor.state.doc)).toBe(false)
    restoreRollbackSnapshot(editor, snapshot) // the existing restore, unchanged
    log.revert(key)
    expect(editor.getJSON()).toEqual(before)
    expect(log.records().find((entry) => entry.key === key)!.changes!.state).toBe('reverted')
    editor.destroy()
  })
})
