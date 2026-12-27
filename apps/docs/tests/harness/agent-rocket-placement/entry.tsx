/**
 * Pixel-placement harness for the CANONICAL right rocket slot (U02R) —
 * replaces the obsolete left-slot proposal harness (the rocket-left-of-
 * assistant measurement is retired; DESIGN §3.1/§7 order is
 * `AI 도우미 | 로켓 | AI 도구 목록 ▾`).
 *
 * Mounts the REAL Ribbon (Home tab) TWICE in a real browser — the pre-access
 * baseline (no external access yet: the historical five AI buttons) and the
 * armed production ribbon (the wired rocket entry + AI tool list) — and
 * measures real layout coordinates into <pre id="placement-results"> for
 * tests/agent-rocket-placement.test.ts:
 *
 *  - PRODUCTION ONLY: the harness measures the slot Ribbon itself renders
 *    ([data-agent-dock-entry]). If no production rocket exists the harness
 *    reports `productionSlotWired: false` and the test fails — there is no
 *    test-only proposal any more, so nothing can silently pass as a candidate
 *    measurement.
 *  - ANCHOR: the rocket lives in the actual existing AI assistant's OWNING
 *    ribbon group (the assistant is identified semantically by the product's
 *    own i18n "open AI assistant" tooltip, never "the first .ribbon-group"),
 *    the assistant is that group's lead button, and it sits exactly where the
 *    baseline puts it.
 *  - ORDER: assistant, then the rocket IMMEDIATELY right of it, then the AI
 *    tool list (DESIGN §3.1).
 *  - SHIFT/OVERLAP: continuing controls of the assistant's row are compared
 *    against the baseline (the four AI features moving INTO the list is the
 *    approved §3.1 restructure, not a shift); the rocket footprint (incl.
 *    badge overhang) must cover no control.
 *  - HONEST WIDTHS: the gap between the assistant and the tool list is what
 *    must fit (footprint = button ∪ badge), with the deficit and any clipping
 *    past the ribbon band's right edge.
 */
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { Editor } from '@tiptap/core'
import type { ComponentProps } from 'react'
import { editorExtensions } from '../../../src/renderer/editor/extensions'
import { Ribbon } from '../../../src/renderer/components/Ribbon'
import { EMPTY_FORMAT_STATE } from '../../../src/renderer/components/ribbon-format-state'
import { strings } from '../../../src/renderer/i18n/strings'
import { LocaleProvider, setModuleLang } from '../../../src/renderer/i18n/locale'

const noop = (): void => {}

const ACTIVE_COUNT = 2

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
          content: [{ type: 'text', text: 'placement fixture' }],
        },
      ],
    },
  })
}

/** test-only inputs: named props, no live agent data */
function ribbonFixture(armed: boolean): ComponentProps<typeof Ribbon> {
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
    // the armed variant: the production U02 agent-dock entry
    ...(armed
      ? {
          agentDock: {
            hasAgentAccess: true,
            activeAgentCount: ACTIVE_COUNT,
            onOpenAgentDock: noop,
          },
        }
      : {}),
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

function isRocketControl(el: Element): boolean {
  return !!el.closest('[data-agent-dock-entry]')
}

function controlMap(root: HTMLElement): Record<string, Rect> {
  const map: Record<string, Rect> = {}
  root.querySelectorAll('.ribbon-body button').forEach((el) => {
    // the rocket entry is not an existing control
    if (isRocketControl(el)) return
    const label =
      el.getAttribute('data-testid') ??
      el.getAttribute('data-tip') ??
      el.textContent?.trim().slice(0, 24) ??
      '?'
    map[label] = rectOf(el)
  })
  return map
}

function intersects(a: Rect, b: Rect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
}

/**
 * Normalize a viewport rect to its own ribbon body's origin: the baseline and
 * the armed ribbon are stacked in one page, so only body-relative geometry is
 * comparable across the two mounts.
 */
function normOf(rect: Rect, body: Rect): Rect {
  return {
    left: Math.round((rect.left - body.left) * 100) / 100,
    right: Math.round((rect.right - body.left) * 100) / 100,
    top: Math.round((rect.top - body.top) * 100) / 100,
    bottom: Math.round((rect.bottom - body.top) * 100) / 100,
  }
}

/**
 * The existing AI assistant, found SEMANTICALLY: the `.ai-entry` whose
 * data-tip is the product's own i18n "open AI assistant" string in any
 * language (the Ribbon's other `.ai-entry` buttons are one-click AI actions
 * with their own tooltips). Falls back to the first entry with
 * semanticMatch=false so a product rename shows up as an anchor failure
 * instead of silently anchoring to the wrong button.
 */
function findAssistant(root: HTMLElement): {
  el: HTMLElement
  semanticMatch: boolean
  tip: string | null
} | null {
  const assistantTips = new Set(Object.values(strings).map((s) => s.aiOpenAssistant))
  const entries = Array.from(root.querySelectorAll<HTMLElement>('.ai-entry'))
  for (const el of entries) {
    const tip = el.getAttribute('data-tip')
    if (tip && assistantTips.has(tip)) return { el, semanticMatch: true, tip }
  }
  const first = entries[0]
  return first ? { el: first, semanticMatch: false, tip: first.getAttribute('data-tip') } : null
}

function mountRibbon(id: string, armed: boolean): HTMLElement {
  const host = document.createElement('div')
  host.id = id
  // follow the viewport: the gate samples bounded viewport widths
  host.style.width = '100%'
  document.body.appendChild(host)
  const root = createRoot(host)
  root.render(
    createElement(LocaleProvider, {
      initial: 'ko',
      children: createElement(Ribbon, ribbonFixture(armed)),
    }),
  )
  return host
}

/** the production rocket slot — the ONLY measurement target (canonical) */
function productionSlot(host: HTMLElement): { rocket: HTMLElement; slotHost: HTMLElement } | null {
  const rocket = host.querySelector<HTMLElement>('.ribbon-body [data-agent-dock-entry]')
  if (!rocket) return null
  const slotHost =
    rocket.closest<HTMLElement>('.agent-rocket-slot') ?? rocket.parentElement ?? rocket
  return { rocket, slotHost }
}

/** the AI tool list trigger (the consolidated list right of the rocket) */
function toolListTrigger(host: HTMLElement): HTMLElement | null {
  const assistant = findAssistant(host)
  const group = assistant?.el.closest<HTMLElement>('.ribbon-group')
  return group?.querySelector<HTMLElement>('.ribbon-group-items [aria-haspopup="menu"]') ?? null
}

function emit(results: unknown): void {
  const pre = document.createElement('pre')
  pre.id = 'placement-results'
  pre.textContent = JSON.stringify(results)
  document.body.appendChild(pre)
}

function measure(): void {
  const base = document.getElementById('baseline')
  const cand = document.getElementById('candidate')
  if (!base || !cand) return
  const bBody = cand.querySelector<HTMLElement>('.ribbon-body')
  const baseAssistant = findAssistant(base)
  const assistant = findAssistant(cand)
  const prod = productionSlot(cand)
  const toolList = toolListTrigger(cand)
  if (!bBody || !baseAssistant || !assistant || !prod || !toolList) {
    emit({
      error: 'harness elements missing (the production right slot must exist)',
      productionSlotWired: !!prod,
      bBody: !!bBody,
      assistant: !!assistant,
      toolList: !!toolList,
    })
    return
  }

  const rocketEl = prod.rocket
  const badgeEl = rocketEl.querySelector('.agent-rocket-badge')
  const bBodyBase = base.querySelector<HTMLElement>('.ribbon-body')
  const bodyRect = rectOf(bBody)
  const bodyRectBase = bBodyBase ? rectOf(bBodyBase) : bodyRect
  const bodyPad = parseFloat(getComputedStyle(bBody).paddingLeft)
  const assistantRect = rectOf(assistant.el)
  const baseAssistantRect = normOf(rectOf(baseAssistant.el), bodyRectBase)
  const assistantNorm = normOf(assistantRect, bodyRect)
  const rocketRect = rectOf(rocketEl)
  const toolListRect = rectOf(toolList)
  const badgeRect = badgeEl ? rectOf(badgeEl) : null
  const footprint: Rect = {
    left: Math.min(rocketRect.left, badgeRect?.left ?? rocketRect.left),
    right: Math.max(rocketRect.right, badgeRect?.right ?? rocketRect.right),
    top: Math.min(rocketRect.top, badgeRect?.top ?? rocketRect.top),
    bottom: Math.max(rocketRect.bottom, badgeRect?.bottom ?? rocketRect.bottom),
  }

  // ---- ORDER (DESIGN §3.1): assistant | rocket | tool list ----------------
  const groupItems = assistant.el.parentElement
  const children = groupItems ? Array.from(groupItems.children) : []
  const assistantIdx = children.indexOf(assistant.el)
  const rocketIdx = children.indexOf(rocketEl)
  const toolListIdx = toolList.closest<HTMLElement>('.rb-split-wrap')
    ? children.indexOf(toolList.closest<HTMLElement>('.rb-split-wrap')!)
    : children.indexOf(toolList)
  const orderCanonical =
    assistantIdx >= 0 && rocketIdx === assistantIdx + 1 && toolListIdx === rocketIdx + 1

  // ---- SHIFT: continuing controls of the assistant's row vs baseline ------
  // the four AI features moving INTO the list is the approved §3.1 restructure
  const baseControls = controlMap(base)
  const candControls = controlMap(cand)
  const owningGroup = assistant.el.closest<HTMLElement>('.ribbon-group')
  const rowLabels = new Set<string>()
  owningGroup?.querySelectorAll('.ribbon-body button, .ribbon-group-items button').forEach((el) => {
    if (isRocketControl(el)) return
    const label =
      el.getAttribute('data-testid') ??
      el.getAttribute('data-tip') ??
      el.textContent?.trim().slice(0, 24) ??
      '?'
    rowLabels.add(label)
  })
  const shifted: Array<{ control: string; baseline: Rect; candidate: Rect }> = []
  for (const label of rowLabels) {
    const before = baseControls[label]
    const after = candControls[label]
    // only controls that CONTINUE in the row can shift; the restructured
    // features are gone from the row by design. Body-normalized: the two
    // mounts sit at different page positions.
    if (!before || !after) continue
    const beforeNorm = normOf(before, bodyRectBase)
    const afterNorm = normOf(after, bodyRect)
    if (JSON.stringify(beforeNorm) !== JSON.stringify(afterNorm)) {
      shifted.push({ control: label, baseline: beforeNorm, candidate: afterNorm })
    }
  }

  // ---- OVERLAP: the footprint covers no control --------------------------
  const overlapTargets: string[] = []
  for (const label of Object.keys(candControls)) {
    if (intersects(footprint, candControls[label]!)) overlapTargets.push(label)
  }

  // ---- ANCHOR facts (asserted by the test) -------------------------------
  const owningGroups = Array.from(cand.querySelectorAll('.ribbon-group'))
  const owningGroupIndex = owningGroup ? owningGroups.indexOf(owningGroup) : -1
  const leadButton = owningGroup?.querySelector('.ribbon-group-items button') ?? null
  const anchor = {
    slotHostIsAssistantOwningGroup:
      !!owningGroup && rocketEl.closest('.ribbon-group') === owningGroup,
    assistantIsLeadButtonOfOwningGroup: leadButton === assistant.el,
    assistantSemanticMatch: assistant.semanticMatch,
    assistantTip: assistant.tip,
    owningGroupIndex,
  }

  // ---- HONEST WIDTHS (the gap the footprint must fit in) -----------------
  const laneWidth = Math.round((toolListRect.left - assistantRect.right) * 100) / 100
  const iconEl = rocketEl.querySelector('svg')
  const iconRect = iconEl ? rectOf(iconEl) : rocketRect
  const rocketButtonWidth = Math.round((rocketRect.right - rocketRect.left) * 100) / 100
  const badgeOverhang = {
    left: badgeRect ? Math.round((rocketRect.left - badgeRect.left) * 100) / 100 : 0,
    right: badgeRect ? Math.round((badgeRect.right - rocketRect.right) * 100) / 100 : 0,
    top: badgeRect ? Math.round((rocketRect.top - badgeRect.top) * 100) / 100 : 0,
  }
  const footprintWidth = Math.round((footprint.right - footprint.left) * 100) / 100
  const clearanceLeft = Math.round((footprint.left - assistantRect.right) * 100) / 100
  const clearanceRight = Math.round((toolListRect.left - footprint.right) * 100) / 100
  const widths = {
    lane: laneWidth,
    clearanceLeft,
    clearanceRight,
    rocketButton: rocketButtonWidth,
    icon: Math.round((iconRect.right - iconRect.left) * 100) / 100,
    badgeOverhang,
    footprint: footprintWidth,
    deficit: Math.round((footprintWidth - laneWidth) * 100) / 100,
    clipsRightOfBodyPx: Math.round(Math.max(0, footprint.right - bodyRect.right) * 100) / 100,
  }

  const gap = 2
  const fitsBetweenNeighbors =
    footprint.left >= assistantRect.right + gap &&
    footprint.right <= toolListRect.left - gap &&
    widths.clipsRightOfBodyPx === 0

  emit({
    viewport: { width: window.innerWidth, height: window.innerHeight },
    productionSlotWired: true,
    ribbonBody: { ...bodyRect, paddingLeft: bodyPad },
    anchor,
    order: { assistantIdx, rocketIdx, toolListIdx, orderCanonical },
    assistant: assistantRect,
    baselineAssistant: baseAssistantRect,
    assistantUnmoved: JSON.stringify(assistantNorm) === JSON.stringify(baseAssistantRect),
    toolList: toolListRect,
    rocket: rocketRect,
    badge: badgeRect,
    rocketFootprint: footprint,
    fitsBetweenNeighbors,
    widths,
    shiftedControls: shifted,
    overlapTargets,
    labels: {
      // the accessible name Chrome computes live on the BUTTON node (the count
      // is part of it while active); the visible badge is decorative and must
      // carry no label of its own
      buttonName: rocketEl.getAttribute('aria-label'),
      buttonTitle: rocketEl.getAttribute('title'),
      badgeDecorative: badgeEl ? badgeEl.getAttribute('aria-hidden') === 'true' : null,
      badgeText: badgeEl ? badgeEl.textContent : null,
    },
  })
}

function main(): void {
  setModuleLang('ko')
  // the pre-access baseline first, the armed production ribbon second
  mountRibbon('baseline', false)
  mountRibbon('candidate', true)
  // timers, not rAF: rAF does not fire under headless virtual time
  setTimeout(() => setTimeout(measure, 16), 16)
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', main)
} else {
  main()
}
