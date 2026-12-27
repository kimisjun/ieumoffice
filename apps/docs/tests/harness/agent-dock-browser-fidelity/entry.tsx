/**
 * Browser-fidelity harness (U02R): the promises jsdom cannot prove, measured
 * in a REAL browser (headless Chrome) against the REAL components and the REAL
 * product stylesheets — no installed app is ever launched.
 *
 *  - REAL RIBBON: the armed Home ribbon renders the canonical right slot
 *    (`AI 도우미 | 로켓 | AI 도구 목록 ▾`) with real gaps and real labels.
 *  - DRAFT/SCROLL SURVIVAL: the assistant body is NEVER remounted when the
 *    dock switches subjects (AgentDockArea hides it by `visibility` only) —
 *    so in a real browser the user's half-typed draft and the transcript's
 *    scroll offset MUST survive switching to an agent tab and back. A
 *    `display: none` anywhere in that path resets scroll in real Chrome; this
 *    harness is what catches that.
 *
 * Results land in <pre id="fidelity-results"> for
 * tests/agent-dock-browser-fidelity.test.ts.
 */
import { createElement, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { Editor } from '@tiptap/core'
import type { ComponentProps } from 'react'
import { editorExtensions } from '../../../src/renderer/editor/extensions'
import { Ribbon } from '../../../src/renderer/components/Ribbon'
import { EMPTY_FORMAT_STATE } from '../../../src/renderer/components/ribbon-format-state'
import { AgentDockArea, ASSISTANT_SUBJECT } from '../../../src/renderer/agent-dock/AgentDockArea'
import { createAgentDockStore, agentTabId } from '../../../src/renderer/agent-dock/agent-dock-store'
import { agentDockStrings } from '../../../src/renderer/agent-dock/strings'
import { LocaleProvider, setModuleLang } from '../../../src/renderer/i18n/locale'

const noop = (): void => {}
const KO = agentDockStrings('ko')

function createEditor(): Editor {
  return new Editor({
    element: document.createElement('div'),
    extensions: editorExtensions,
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          attrs: { docxIndex: 0 },
          content: [{ type: 'text', text: 'fidelity fixture' }],
        },
      ],
    },
  })
}

function ribbonFixture(): ComponentProps<typeof Ribbon> {
  return {
    editor: createEditor(),
    formatState: EMPTY_FORMAT_STATE,
    hasDoc: true,
    blocks: [],
    showAi: true,
    onToggleAi: noop,
    section: null,
    onSection: noop,
    activeSection: null,
    onInsertSectionBreak: noop,
    onPaperSizeAll: noop,
    mirrorMargins: false,
    onMirrorMargins: noop,
    pageColor: null,
    onPageColor: noop,
    watermark: null,
    onWatermark: noop,
    themeFonts: null,
    onThemeFonts: noop,
    themeColors: null,
    onThemeColors: noop,
    inkTool: 'pen',
    onInkTool: noop,
    inkPen: { color: '#000000', size: 2 },
    onInkPen: noop,
    inkHighlighter: { color: '#ffff00', size: 4 },
    onInkHighlighter: noop,
    inkCount: 0,
    onInkClearAll: noop,
    onInsertNote: noop,
    sources: [],
    onAddSource: noop,
    zoom: 1,
    onZoom: noop,
    onZoomFit: noop,
    onZoomDialog: noop,
    darkPage: false,
    onDarkPage: noop,
    onAiPreset: noop,
    header: null,
    onHeader: noop,
    onPageNumFormat: noop,
    onInsertField: noop,
    footer: null,
    onFooter: noop,
    hfEditing: null,
    onHfAction: noop,
    onHfEdit: noop,
    showMarks: false,
    onShowMarks: noop,
    showRuler: true,
    onShowRuler: noop,
    showNav: false,
    onShowNav: noop,
    commentCount: 0,
    openCommentCount: 0,
    resolvedCommentCount: 0,
    onShowComments: noop,
    canComment: true,
    onNewComment: noop,
    commentAtCaret: false,
    onDeleteComment: noop,
    onDeleteAllComments: noop,
    onGotoComment: noop,
    trackChanges: false,
    onTrackChanges: noop,
    spellcheck: false,
    onSpellcheck: noop,
    revisionDisplay: 'simple',
    onRevisionDisplay: noop,
    revisionCount: 0,
    onAcceptRevision: noop,
    onRejectRevision: noop,
    onGotoRevision: noop,
    isProtected: false,
    commentsAllowed: true,
    trackChangesForced: false,
    protectActive: false,
    onProtectDoc: noop,
    onCompare: noop,
    mergeSource: null,
    onPickMergeDataSource: noop,
    onMergeMailings: async () => ({}) as never,
    filePath: null,
    viewMode: 'print',
    onViewMode: noop,
    readMode: false,
    onReadMode: noop,
    showGrid: false,
    onShowGrid: noop,
    splitView: false,
    onSplitView: noop,
    onPagePreview: noop,
    agentDock: {
      hasAgentAccess: true,
      activeAgentCount: 1,
      onOpenAgentDock: noop,
    },
  } as unknown as ComponentProps<typeof Ribbon>
}

interface Rect {
  left: number
  right: number
  top: number
  bottom: number
}

function rectOf(el: Element): Rect {
  const r = el.getBoundingClientRect()
  return {
    left: Math.round(r.left * 100) / 100,
    right: Math.round(r.right * 100) / 100,
    top: Math.round(r.top * 100) / 100,
    bottom: Math.round(r.bottom * 100) / 100,
  }
}

function emit(results: unknown): void {
  const pre = document.createElement('pre')
  pre.id = 'fidelity-results'
  pre.textContent = JSON.stringify(results)
  document.body.appendChild(pre)
}

/** the stand-in for the app's existing AiPanel: a live draft + a scroll box */
function assistantNode(): ReactNode {
  return createElement(
    'div',
    { 'data-fake-assistant': '' },
    createElement('input', { 'data-draft': '', defaultValue: '' }),
    createElement(
      'div',
      {
        'data-scrollbox': '',
        style: { overflow: 'auto', height: '60px' },
      },
      createElement('div', { style: { height: '400px' } }, 'chat transcript'),
    ),
  )
}

function areaProps(
  projection: ReturnType<ReturnType<typeof createAgentDockStore>['projection']>,
  subject: string,
): ComponentProps<typeof AgentDockArea> {
  return {
    projection,
    subject,
    onSubjectChange: noop,
    strings: KO,
    children: assistantNode(),
  } as unknown as ComponentProps<typeof AgentDockArea>
}

function ribbonMeasurement(): Record<string, unknown> {
  const host = document.getElementById('fidelity-ribbon')
  if (!host) return { error: 'ribbon host missing' }
  const assistant = host.querySelector<HTMLElement>('.ribbon-body .ai-entry')
  const rocket = host.querySelector<HTMLElement>('.ribbon-body [data-agent-dock-entry]')
  const toolList = host.querySelector<HTMLElement>('.ribbon-group-items [aria-haspopup="menu"]')
  if (!assistant || !rocket || !toolList) {
    return {
      error: 'right slot missing',
      assistant: !!assistant,
      rocket: !!rocket,
      toolList: !!toolList,
    }
  }
  const groupItems = assistant.parentElement
  const children = groupItems ? Array.from(groupItems.children) : []
  const toolListHost = toolList.closest<HTMLElement>('.rb-split-wrap') ?? toolList
  const assistantIdx = children.indexOf(assistant)
  const rocketIdx = children.indexOf(rocket)
  const toolListIdx = children.indexOf(toolListHost)
  return {
    orderCanonical: rocketIdx === assistantIdx + 1 && toolListIdx === rocketIdx + 1,
    assistantIdx,
    rocketIdx,
    toolListIdx,
    gapAssistantToRocket: Math.round((rectOf(rocket).left - rectOf(assistant).right) * 100) / 100,
    gapRocketToToolList: Math.round((rectOf(toolList).left - rectOf(rocket).right) * 100) / 100,
    buttonName: rocket.getAttribute('aria-label'),
  }
}

interface DockResults {
  sameInputNode: boolean
  draftValue: string | null
  scrollTopBeforeSwitch: number
  scrollTopWhileAgent: number
  scrollTopAfterSwitch: number
  assistantVisibilityWhileAgent: string
  assistantDisplayWhileAgent: string
  singleVisibleBody: number
}

const steps: Array<() => void> = []
function step(fn: () => void): void {
  steps.push(fn)
}

function main(): void {
  setModuleLang('ko')

  // ---- real Ribbon: canonical right slot in a real browser ----------------
  const ribbonHost = document.createElement('div')
  ribbonHost.id = 'fidelity-ribbon'
  ribbonHost.style.width = '100%'
  document.body.appendChild(ribbonHost)
  createRoot(ribbonHost).render(
    createElement(LocaleProvider, {
      initial: 'ko',
      children: createElement(Ribbon, ribbonFixture()),
    }),
  )

  // ---- real AgentDockArea: draft/scroll survival across subject switches --
  const dockHost = document.createElement('div')
  dockHost.id = 'fidelity-dock'
  dockHost.style.width = '360px'
  dockHost.style.height = '320px'
  document.body.appendChild(dockHost)
  const store = createAgentDockStore()
  store.setDocumentKey('gen-1')
  store.noteAccess({
    connectionId: 'conn-alpha',
    documentKey: 'gen-1',
    documentEpoch: 'gen-1',
    ok: true,
    access: 'read',
  })
  const projection = store.projection()
  const agentSubject = agentTabId(projection.tabs[0]!)
  const root = createRoot(dockHost)

  let firstInput: HTMLInputElement | null = null
  let scrollTopBeforeSwitch = -1
  let dockWhileAgent: Partial<DockResults> = {}

  step(() => {
    root.render(createElement(AgentDockArea, areaProps(projection, ASSISTANT_SUBJECT)))
  })
  step(() => {
    // the user types a draft and scrolls the transcript — real DOM, real scroll
    firstInput = document.querySelector<HTMLInputElement>('#fidelity-dock [data-draft]')
    if (firstInput) firstInput.value = 'a half-typed draft the user must not lose'
    const box = document.querySelector<HTMLElement>('#fidelity-dock [data-scrollbox]')
    if (box) box.scrollTop = 120
  })
  step(() => {
    const box = document.querySelector<HTMLElement>('#fidelity-dock [data-scrollbox]')
    scrollTopBeforeSwitch = box ? box.scrollTop : -1
    // switch to the agent tab (a real rerender)
    root.render(createElement(AgentDockArea, areaProps(projection, agentSubject)))
  })
  step(() => {
    const host = document.querySelector<HTMLElement>('#fidelity-dock .ai-assistant-host')
    const style = host ? getComputedStyle(host) : null
    const box = document.querySelector<HTMLElement>('#fidelity-dock [data-scrollbox]')
    dockWhileAgent = {
      scrollTopWhileAgent: box ? box.scrollTop : -1,
      assistantVisibilityWhileAgent: style ? style.visibility : 'gone',
      assistantDisplayWhileAgent: style ? style.display : 'gone',
      singleVisibleBody: document.querySelectorAll('#fidelity-dock [data-agent-pane]').length,
    }
    // switch back to the assistant (a real rerender)
    root.render(createElement(AgentDockArea, areaProps(projection, ASSISTANT_SUBJECT)))
  })
  step(() => {
    const input = document.querySelector<HTMLInputElement>('#fidelity-dock [data-draft]')
    const box = document.querySelector<HTMLElement>('#fidelity-dock [data-scrollbox]')
    const results: DockResults = {
      sameInputNode: !!firstInput && input === firstInput,
      draftValue: input ? input.value : null,
      scrollTopBeforeSwitch,
      scrollTopWhileAgent: dockWhileAgent.scrollTopWhileAgent ?? -1,
      scrollTopAfterSwitch: box ? box.scrollTop : -1,
      assistantVisibilityWhileAgent: dockWhileAgent.assistantVisibilityWhileAgent ?? 'gone',
      assistantDisplayWhileAgent: dockWhileAgent.assistantDisplayWhileAgent ?? 'gone',
      singleVisibleBody: dockWhileAgent.singleVisibleBody ?? -1,
    }
    emit({ ribbon: ribbonMeasurement(), dock: results })
  })

  // timers, not rAF: rAF does not fire under headless virtual time
  let i = 0
  const runNext = (): void => {
    const fn = steps[i++]
    if (!fn) return
    fn()
    setTimeout(runNext, 32)
  }
  setTimeout(runNext, 32)
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', main)
} else {
  main()
}
