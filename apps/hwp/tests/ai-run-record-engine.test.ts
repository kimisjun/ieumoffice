// @vitest-environment jsdom
/**
 * The change record over the editor's real history and memos — F04's card check, headless:
 * the synthetic memo the copy carries goes in through the memo panel's path, a paragraph is
 * added through the open editor's write path, and the record settles over the undo the
 * editor already has. One copy takes the latest run back whole with its memos preserved;
 * another refuses the undo after a later edit and leaves body and memos untouched; a third
 * settles the outcome before any memo read and takes a follow-up read only over a document
 * the counter has not moved on. This is headless evidence — the live app path is a separate
 * run and is not replaced by this, and the counter's own gap (a write through the plugin's
 * write path is counted as its own whoever made it, so an external write is invisible to
 * the undo gate) is not exercised here at all: external writes stay unwired, and no live
 * gate against them is claimed. See the counting-gap note in run-record.ts.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import init, { HwpDocument } from '@rhwp/core'
import { agentPlugin, type AgentPluginHost } from '../studio-plugin/agent-plugin.mjs'
import {
  beginRunRecord,
  memoRefsOf,
  settleRunRecord,
  withMemoObservation,
  type HwpRunRecord,
} from '../src/renderer/ai/run-record'
import type { HwpChange } from '../src/renderer/ai/hwp-skill'

const require = createRequire(import.meta.url)

beforeAll(async () => {
  const wasm = join(dirname(require.resolve('@rhwp/core')), 'rhwp_bg.wasm')
  await init({ module_or_path: readFileSync(wasm) })
})

const PAGE_GAP = 2000
const PAGE_LEFT = 10
let zoom = 2

interface Position {
  sectionIndex: number
  paragraphIndex: number
  charOffset: number
  parentParaIndex?: number
  controlIndex?: number
  cellIndex?: number
  cellParaIndex?: number
  isTextBox?: boolean
}

/** The editor's caret, as the plugin's selection command reads it. */
function fakeCursor() {
  const cursor = {
    position: null as Position | null,
    selection: null as { start: Position; end: Position } | null,
    header: false,
    footnote: false,
    isInCellSelectionMode: () => false,
    isInHeaderFooter: () => cursor.header,
    isInFootnote: () => cursor.footnote,
    isInPictureObjectSelection: () => false,
    isInTableObjectSelection: () => false,
    hasSelection: () => cursor.selection !== null,
    getSelectionOrdered: () => cursor.selection,
    getPosition: () => cursor.position,
  }
  return cursor
}

function blank(lines: string[]): HwpDocument {
  const doc = HwpDocument.createEmpty()
  doc.createBlankDocument()
  lines.forEach((line, k) => {
    if (k > 0) doc.splitParagraph(0, k - 1, doc.getParagraphLength(0, k - 1))
    if (line) doc.insertText(0, k, 0, line)
  })
  return doc
}

/** The editor host over a document, with the history `edit:undo` walks. */
function openEditor(doc: HwpDocument) {
  document.body.innerHTML = '<div id="scroll-container"><div id="scroll-content"></div></div>'
  zoom = 2
  let current = doc
  const history: Uint8Array[] = []
  const listeners: (() => void)[] = []
  const commands = new Map<string, (services: unknown, params?: unknown) => unknown>()
  const cursor = fakeCursor()
  const services = {
    getInputHandler: () => ({
      cursor,
      virtualScroll: {
        getPageOffset: (page: number) => page * PAGE_GAP,
        getPageLeftResolved: () => PAGE_LEFT,
      },
    }),
    getViewportManager: () => ({ getZoom: () => zoom }),
  }
  const emit = () => listeners.forEach((listener) => listener())
  const host = {
    read: (fn: (d: never) => unknown) => fn(current as never),
    transaction: (label: string, fn: (tx: never) => unknown) => {
      const before = current.exportHwp()
      try {
        const result = fn({ doc: () => current, deferPagination: () => {} } as never)
        history.push(before)
        emit()
        return result
      } catch (thrown) {
        current = new HwpDocument(before)
        throw thrown
      }
    },
    events: { on: (_name: string, handler: () => void) => listeners.push(handler) },
    automation: {
      registerCommand: (def: { id: string; execute: (s: unknown, p?: unknown) => unknown }) =>
        commands.set(def.id, def.execute),
      execute: (command: string, params?: unknown) => {
        if (command === 'edit:undo') {
          const before = history.pop()
          if (!before) return { ok: false }
          current = new HwpDocument(before)
          emit()
          return { ok: true }
        }
        const run = commands.get(command)
        return run ? run(services, params) : null
      },
    },
  } as unknown as AgentPluginHost
  const plugin = agentPlugin.activate(host)
  /** a change the user makes in the editor: the editor says the document changed */
  const userEdit = (change: (doc: HwpDocument) => void) => {
    history.push(current.exportHwp())
    change(current)
    emit()
  }
  return { plugin, doc: () => current, cursor, userEdit }
}

const bodyPlace = (para: number, offset: number): Position => ({
  sectionIndex: 0,
  paragraphIndex: para,
  charOffset: offset,
})

afterEach(() => {
  agentPlugin.deactivate?.()
  document.body.innerHTML = ''
})

/** one paragraph the run added: one undo step, as the panel lists it */
const added: HwpChange = { kind: 'insert', from: '', to: '새 문단', count: 1 }

/** Put the carried memo on "3월 2일" through the memo panel's path. */
function carryMemo(editor: ReturnType<typeof openEditor>): number {
  editor.cursor.selection = { start: bodyPlace(0, 7), end: bodyPlace(0, 12) }
  const picked = editor.plugin.memoSelection()
  expect(picked.ok).toBe(true)
  if (!picked.ok) return -1
  const made = editor.plugin.insertMemo(picked.anchor, 'tester', '기한 확인')
  expect(made.ok).toBe(true)
  return made.ok ? made.id : -1
}

describe('a run record over the editor’s own history and memos', () => {
  it('takes the latest run back whole and finds the carried memo preserved', () => {
    const editor = openEditor(blank(['제출 기한은 3월 2일입니다']))
    const memoId = carryMemo(editor)

    // the run's write path: a paragraph added in the open editor
    const start = editor.plugin.foreignChanges()
    const record: HwpRunRecord = beginRunRecord(
      [added],
      start,
      memoRefsOf(editor.plugin.listMemos().memos),
    )
    expect(editor.plugin.insertParagraphs('3월 2일', null, 'after', ['새 문단'])).toMatchObject({
      ok: true,
    })

    const answer = editor.plugin.undo(record.items.length, record.foreign)
    const settled = settleRunRecord(record, answer, memoRefsOf(editor.plugin.listMemos().memos))

    expect(answer).toMatchObject({ ok: true, undone: 1 })
    expect(settled.state).toBe('reverted')
    expect(settled.refused).toBeUndefined()
    expect(settled.memosAfter).toEqual({ kept: record.memos, gone: [], moved: [] })
    // the body is back before the run's paragraph, and the memo sits where it did
    expect(editor.doc().getParagraphCount(0)).toBe(1)
    expect(editor.plugin.listMemos().memos[0]).toMatchObject({
      id: memoId,
      text: '기한 확인',
      anchor: { sec: 0, para: 0, offset: 7, length: 5 },
    })
  })

  it('refuses the undo after a later edit and leaves body and memos alone', () => {
    const editor = openEditor(blank(['제출 기한은 3월 2일입니다']))
    const memoId = carryMemo(editor)

    const start = editor.plugin.foreignChanges()
    const record: HwpRunRecord = beginRunRecord(
      [added],
      start,
      memoRefsOf(editor.plugin.listMemos().memos),
    )
    expect(editor.plugin.insertParagraphs('3월 2일', null, 'after', ['새 문단'])).toMatchObject({
      ok: true,
    })
    // a later edit of the user's own: the editor's history is one stack, no undo through it
    editor.userEdit((doc) => doc.insertText(0, 1, 0, '나중에 쓴 '))
    const before = editor.doc().exportHwp()

    const answer = editor.plugin.undo(record.items.length, record.foreign)
    const settled = settleRunRecord(record, answer, memoRefsOf(editor.plugin.listMemos().memos))

    expect(answer).toMatchObject({ ok: false, reason: 'changed', undone: 0 })
    expect(settled.state).toBe('refused')
    expect(settled.refused).toBe('changed')
    expect(settled.memosAfter).toEqual({ kept: record.memos, gone: [], moved: [] })
    // the refusal changed nothing: the user's later edit and the memo both stand
    expect(editor.doc().exportHwp()).toEqual(before)
    expect(editor.doc().getParagraphCount(0)).toBe(2)
    expect(editor.plugin.listMemos().memos[0]).toMatchObject({
      id: memoId,
      text: '기한 확인',
      anchor: { sec: 0, para: 0, offset: 7, length: 5 },
    })
  })

  it('settles on the undo answer alone and takes the memo read only over an unmoved document', () => {
    const editor = openEditor(blank(['제출 기한은 3월 2일입니다']))
    carryMemo(editor)

    const start = editor.plugin.foreignChanges()
    const record: HwpRunRecord = beginRunRecord(
      [added],
      start,
      memoRefsOf(editor.plugin.listMemos().memos),
    )
    expect(editor.plugin.insertParagraphs('3월 2일', null, 'after', ['새 문단'])).toMatchObject({
      ok: true,
    })
    const answer = editor.plugin.undo(record.items.length, record.foreign)

    // the settlement stands on the undo answer alone: no memo list is read for it
    const settled = settleRunRecord(record, answer)
    expect(answer).toMatchObject({ ok: true, undone: 1 })
    expect(settled.state).toBe('reverted')
    expect(settled.memosAfter).toBeNull()

    // the follow-up read, over a document the counter still counts as the run's start
    expect(editor.plugin.foreignChanges()).toBe(settled.foreign)
    const observed = withMemoObservation(
      settled,
      memoRefsOf(editor.plugin.listMemos().memos),
      editor.plugin.foreignChanges(),
    )
    expect(observed.memosAfter).toEqual({ kept: record.memos, gone: [], moved: [] })

    // the same read over a moved document is stale: the question stays open
    expect(withMemoObservation(settled, memoRefsOf([]), settled.foreign + 1)).toBe(settled)
  })
})
