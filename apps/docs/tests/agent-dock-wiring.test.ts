/**
 * U02 read-only candidate — the app-integration wiring of the external-agent
 * dock in the REAL DOCX surfaces: the Home ribbon (rocket entry + DESIGN §3.1
 * AI tool list) and the left dock composition (AgentDockArea over the existing
 * AI assistant panel), fed by the reviewed store through the real fact seam.
 *
 * Acceptance pinned here (the candidate's key tests):
 *  1. NO UI change before the first successful access: no rocket, no dock
 *     chrome, and the composition adds no layout box at all.
 *  2. a successful current-document read arms the ribbon: the rocket renders
 *     on the RIGHT side of the existing AI assistant button (immediately after
 *     it, DESIGN §3.1 `AI 도우미 | 로켓 | AI 도구 목록 ▾`), and the four
 *     existing AI features move INTO the list (kept, never deleted).
 *  3. denied/stale/unbound/other-document facts never arm anything (the store
 *     seam tests own those; this file proves the UI never moves without them).
 *  4. the agent pane for reads carries NO change card and NO input.
 *  5. only the CURRENT connection count shows; a connection end leaves the
 *     rocket and the history tabs in place.
 *  6. the original assistant's draft and scroll survive — the assistant body
 *     never remounts and is hidden by visibility only (styles pinned below:
 *     display:none would reset scroll in real browsers).
 *  7. single panel at a time, canonical tab geometry data, keyboard/a11y
 *     relationships intact (the tab↔panel ids, roving tab stop, labels).
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Editor } from '@tiptap/core'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { computeFormatState } from '../src/renderer/components/ribbon-format-state'
import { Ribbon } from '../src/renderer/components/Ribbon'
import { AgentDockArea, ASSISTANT_BODY_ID, ASSISTANT_SUBJECT } from '../src/renderer/agent-dock/AgentDockArea'
import {
  createAgentDockStore,
  type ExternalDocumentAccessReport,
} from '../src/renderer/agent-dock/agent-dock-store'
import { agentDockStrings } from '../src/renderer/agent-dock/strings'
import { LocaleProvider, setModuleLang } from '../src/renderer/i18n/locale'
import { ribbonProps } from './helpers/ribbon-props'

const here = dirname(fileURLToPath(import.meta.url))
const stylesCss = readFileSync(join(here, '..', 'src', 'renderer', 'styles.css'), 'utf8')
const KO = agentDockStrings('ko')

const text = (value: string) => ({ type: 'text', text: value })
const para = (value: string) => ({
  type: 'docParagraph',
  attrs: { docxIndex: 0 },
  content: [text(value)],
})

const liveEditors: Editor[] = []
const roots: Root[] = []

function makeEditor(): Editor {
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: editorExtensions,
    content: { type: 'doc', content: [para('Body')] },
  })
  liveEditors.push(editor)
  return editor
}

afterEach(() => {
  for (const root of roots.splice(0)) root.unmount()
  for (const editor of liveEditors.splice(0)) editor.destroy()
  document.body.innerHTML = ''
})

function mount(element: ReactNode): { container: HTMLElement } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => root.render(element))
  return { container }
}

const access = (
  connectionId: string,
  overrides: Partial<ExternalDocumentAccessReport> = {},
): ExternalDocumentAccessReport => ({
  connectionId,
  documentKey: 'gen-1',
  documentEpoch: 'gen-1',
  ok: true,
  access: 'read',
  ...overrides,
})

describe('DOCX ribbon — the rocket entry (DESIGN §3.1 order, real Ribbon)', () => {
  function mountRibbon(extra: Record<string, unknown> = {}) {
    setModuleLang('ko')
    ;(window as unknown as { desktop: unknown }).desktop = { onLanguageChanged: () => () => {} }
    const editor = makeEditor()
    const preset: string[] = []
    const props = {
      ...ribbonProps(editor, computeFormatState(editor)),
      onAiPreset: (instruction: string) => preset.push(instruction),
      ...extra,
    }
    const { container } = mount(
      createElement(LocaleProvider, { initial: 'ko', children: createElement(Ribbon, props) }),
    )
    return { container, preset }
  }

  it('1. no UI change before the first successful access: no rocket, the five AI buttons as they were', () => {
    const { container } = mountRibbon()
    expect(container.querySelector('[data-agent-dock-entry]')).toBeNull()
    // the pre-access group is exactly the historical five buttons
    for (const label of ['AI 도우미', 'AI 요약', 'AI 다듬기', 'AI 서식 정리', 'AI 마인드맵']) {
      expect(container.textContent).toContain(label)
    }
  })

  it('2. after the first access the rocket sits immediately RIGHT of the AI assistant button, before the AI tool list', () => {
    const { container } = mountRibbon({
      agentDock: { hasAgentAccess: true, activeAgentCount: 2, onOpenAgentDock: () => {} },
    })
    const group = container.querySelector('.ribbon-group')!
    const items = [...group.querySelectorAll('.ribbon-group-items > *')]
    const assistant = items.findIndex((el) => el.classList.contains('ai-entry'))
    const rocket = items.findIndex((el) => el.hasAttribute('data-agent-dock-entry'))
    const toolList = items.findIndex((el) => el.textContent?.includes(KO.toolList))
    expect(rocket).toBeGreaterThan(assistant)
    expect(toolList).toBeGreaterThan(rocket)
    // the rocket's accessible name is the localized labels + the LIVE count
    const button = container.querySelector<HTMLButtonElement>('[data-agent-dock-entry]')!
    expect(button.getAttribute('aria-label')).toBe(
      `${KO.openDock}, ${KO.activeBadge(2)}`,
    )
  })

  it('2b. the four existing AI features move INTO the AI tool list — kept, never deleted', () => {
    const { container, preset } = mountRibbon({
      agentDock: { hasAgentAccess: true, activeAgentCount: 0, onOpenAgentDock: () => {} },
    })
    // not as big buttons any more…
    const bigLabels = [...container.querySelectorAll('.ribbon-group-items > button.ai-entry')].map(
      (el) => el.textContent?.trim(),
    )
    expect(bigLabels).not.toContain('AI 요약')
    // …but in the list, running the very same presets
    const trigger = [...container.querySelectorAll('button')].find((el) =>
      el.textContent?.includes(KO.toolList),
    )!
    act(() => trigger.click())
    const menu = container.querySelector('[role="menu"]')!
    for (const label of ['AI 요약', 'AI 다듬기', 'AI 서식 정리', 'AI 마인드맵']) {
      expect(menu.textContent).toContain(label)
    }
    const summarize = [...menu.querySelectorAll('[role="menuitem"]')].find((el) =>
      el.textContent?.includes('AI 요약'),
    )! as HTMLElement
    act(() => summarize.click())
    expect(preset).toHaveLength(1)
    expect(preset[0]).toBeTruthy()
  })

  it('3. the UI only moves on a successful fact — a denied/stale/unbound report never arms the ribbon', () => {
    const store = createAgentDockStore()
    store.setDocumentKey('gen-1')
    store.noteAccess(access('conn-A', { ok: false }))
    store.noteAccess(access('conn-A', { documentEpoch: '' }))
    store.noteAccess(access('conn-A', { documentKey: 'other', documentEpoch: 'gen-1' }))
    const { container } = mountRibbon({
      agentDock: {
        hasAgentAccess: store.projection().showRocket,
        activeAgentCount: store.projection().activeAgentCount,
        onOpenAgentDock: () => {},
      },
    })
    expect(container.querySelector('[data-agent-dock-entry]')).toBeNull()
  })
})

describe('DOCX left dock composition (AgentDockArea over the existing AI panel)', () => {
  /** the stand-in for the app's existing AiPanel: a live draft + a scroll box */
  function fakeAssistant(): { node: ReactNode; value: () => string; scrollTop: () => number } {
    const node = createElement(
      'div',
      { 'data-fake-assistant': '' },
      createElement('input', { 'data-draft': '', defaultValue: 'half-typed draft' }),
      createElement(
        'div',
        { 'data-scrollbox': '', style: { overflow: 'auto', height: '60px' } },
        createElement('div', { style: { height: '400px' } }, 'chat transcript'),
      ),
    )
    return {
      node,
      value: () =>
        document.querySelector<HTMLInputElement>('[data-draft]')?.value ?? '<gone>',
      scrollTop: () => document.querySelector<HTMLElement>('[data-scrollbox]')?.scrollTop ?? -1,
    }
  }

  function mountArea(
    projection: ReturnType<ReturnType<typeof createAgentDockStore>['projection']>,
    subject: string,
    onSubjectChange: (id: string) => void,
    assistant = fakeAssistant(),
  ) {
    const { container } = mount(
      createElement(AgentDockArea, {
        projection,
        subject,
        onSubjectChange,
        strings: KO,
        children: assistant.node,
      }),
    )
    return { container, assistant }
  }

  it('1. before the first access: zero dock chrome and layout-neutral wrappers', () => {
    const store = createAgentDockStore()
    store.setDocumentKey('gen-1')
    const { container } = mountArea(store.projection(), ASSISTANT_SUBJECT, () => {})
    // no toggle, no rail, no tabs, no pane — nothing of the agent dock
    expect(container.querySelector('[data-agent-dock-tabs]')).toBeNull()
    expect(container.querySelector('[data-agent-tab]')).toBeNull()
    // the composition marks itself layout-neutral (display: contents in CSS)
    expect(
      container.querySelector('[data-agent-dock-area]')!.getAttribute('data-agent-armed'),
    ).toBe('false')
    // the assistant body renders exactly as before
    expect(container.querySelector('[data-fake-assistant]')).toBeTruthy()
  })

  it('5/7. a successful read arms the dock: assistant tab first, agent tabs in first-access order, live counts', () => {
    const store = createAgentDockStore()
    store.setDocumentKey('gen-1')
    store.noteAccess(access('conn-A'))
    store.noteAccess(access('conn-B'))
    const subject: string[] = []
    const { container } = mountArea(store.projection(), ASSISTANT_SUBJECT, (id) => subject.push(id))
    const tabs = [...container.querySelectorAll('[data-agent-tab]')]
    expect(tabs.map((el) => el.getAttribute('data-agent-tab-kind'))).toEqual([
      'assistant',
      'agent',
      'agent',
    ])
    // the badge = CURRENT connections only (both live here)
    expect(container.querySelectorAll('.agent-dock-tab-badge')).toHaveLength(2)
    // …and after a connection end the history tabs remain but the badge is gone
    store.noteConnectionEnd({
      connectionId: 'conn-A',
      reason: 'disconnect',
      documentKey: 'gen-1',
      documentEpoch: 'gen-1',
    })
    const again = mountArea(store.projection(), ASSISTANT_SUBJECT, () => {})
    const badges = again.container.querySelectorAll('.agent-dock-tab-badge')
    expect(badges).toHaveLength(1)
    expect(again.container.querySelectorAll('[data-agent-tab]')).toHaveLength(3)
  })

  it('4/7. one panel at a time; the agent pane is read-only (no change card, no input)', () => {
    const store = createAgentDockStore()
    store.setDocumentKey('gen-1')
    store.noteAccess(access('conn-A'))
    const tabs = store.projection().tabs.map((t) => t.agentKey)
    const agentId = `conn:${tabs[0]!}`
    const { container } = mountArea(store.projection(), agentId, () => {})
    // the agent pane shows…
    const pane = container.querySelector('[data-agent-pane]')!
    expect(pane.getAttribute('data-readonly')).toBe('true')
    // …and it is the READ-ONLY panel of DESIGN §6: no input, no textarea, no
    // change card — conversation happens in the agent's own channel
    expect(pane.querySelector('input, textarea, [data-change-card]')).toBeNull()
    // exactly one visible body: the assistant host is hidden while it shows
    expect(
      container.querySelector('.ai-assistant-host')!.getAttribute('data-pane-visible'),
    ).toBe('false')
    expect(container.querySelectorAll('[data-agent-pane]')).toHaveLength(1)
  })

  it("6. the original assistant's draft and scroll survive — never remounted, hidden by visibility only", () => {
    const store = createAgentDockStore()
    store.setDocumentKey('gen-1')
    store.noteAccess(access('conn-A'))
    const agentId = `conn:${store.projection().tabs[0]!.agentKey}`
    const assistant = fakeAssistant()
    const { container } = mountArea(
      store.projection(),
      ASSISTANT_SUBJECT,
      () => {},
      assistant,
    )
    // the user types a draft and scrolls the transcript
    const input = document.querySelector<HTMLInputElement>('[data-draft]')!
    act(() => {
      input.value = 'a half-typed draft the user must not lose'
      const box = document.querySelector<HTMLElement>('[data-scrollbox]')!
      box.scrollTop = 120
    })
    // switch to the agent tab and back through REAL rerenders
    const area = (children: ReactNode, subject: string) =>
      createElement(AgentDockArea, {
        projection: store.projection(),
        subject,
        onSubjectChange: () => {},
        strings: KO,
        children,
      })
    const root = roots[roots.length - 1]!
    act(() => root.render(area(assistant.node, agentId)))
    // hidden while the agent pane shows — by visibility, never display:none
    expect(
      container.querySelector('.ai-assistant-host')!.getAttribute('data-pane-visible'),
    ).toBe('false')
    act(() => root.render(area(assistant.node, ASSISTANT_SUBJECT)))
    expect(
      container.querySelector('.ai-assistant-host')!.getAttribute('data-pane-visible'),
    ).toBe('true')
    // the draft and the scroll are exactly what they were (no remount)
    expect(assistant.value()).toBe('a half-typed draft the user must not lose')
    expect(assistant.scrollTop()).toBe(120)
  })

  it('7. keyboard/a11y: APG tablist, the assistant tab points at the persistent body, keys ask the caller', () => {
    const store = createAgentDockStore()
    store.setDocumentKey('gen-1')
    store.noteAccess(access('conn-A'))
    const asked: string[] = []
    const { container } = mountArea(store.projection(), ASSISTANT_SUBJECT, (id) => asked.push(id))
    const tablist = container.querySelector('[role="tablist"]')!
    expect(tablist.getAttribute('aria-orientation')).toBe('vertical')
    const assistantTab = container.querySelector<HTMLButtonElement>(
      '[data-agent-tab="assistant"]',
    )!
    expect(assistantTab.getAttribute('aria-selected')).toBe('true')
    // the complete tab↔panel relationship: the assistant tab names the
    // persistent external body (the app's existing AI panel), which is the
    // tabpanel for it
    expect(assistantTab.getAttribute('aria-controls')).toBe(ASSISTANT_BODY_ID)
    const host = container.querySelector(`#${ASSISTANT_BODY_ID}`)!
    expect(host.getAttribute('role')).toBe('tabpanel')
    // arrow keys move and ask the caller once — never self-select
    const agentTab = container.querySelector<HTMLButtonElement>('[data-agent-tab-kind="agent"]')!
    act(() => {
      agentTab.focus()
      agentTab.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      )
    })
    expect(asked.length).toBeGreaterThan(0)
  })

  it('the styles keep the promises: visibility-only hiding and layout-neutral arming', () => {
    // hiding the assistant body must never be display:none — that resets its
    // scroll in real browsers (the draft/scroll survival contract)
    expect(stylesCss).toMatch(
      /\.ai-assistant-host\[data-pane-visible='false'\]\s*\{[^}]*visibility: hidden/,
    )
    const rule = stylesCss.match(
      /\.ai-assistant-host\[data-pane-visible='false'\]\s*\{([^}]*)\}/,
    )![1]!
    expect(rule).not.toContain('display: none')
    // before the first access the composition contributes no box at all
    expect(stylesCss).toMatch(
      /\.agent-dock-area\[data-agent-armed='false'\][^{}]*\{[^}]*display: contents/,
    )
    // reduced motion zeroes the dock's motion knobs (DESIGN §5.1)
    expect(stylesCss).toContain('--agent-dock-motion-select: 0s')
  })
})
