/**
 * Real-Chromium geometry harness for the U02 collapsed agent dock
 * (AgentDockTabs) — DESIGN §4–5 collapsed-dock behavior.
 *
 * Mounts the REAL production component with the REAL product stylesheets in a
 * fixed-height host (the host owns the height; the component divides it) and
 * measures real layout into <pre id="geometry-results"> for
 * tests/agent-dock-geometry.test.ts:
 *
 *  - GEOMETRY at totals 1/2/3/5/6/8 (assistant included) + the preserved
 *    agents-only contract: rail rect, every tab rect in DOM order, the agent
 *    scroll region. tests/harness/agent-dock-geometry/gate.ts judges.
 *  - SCROLL/PINNED: the agent region is scrolled one tab; the assistant's
 *    rect must not move, the first agent's must, and the tab order survives.
 *  - IN-PLACE SWITCHING (§5): the pane node identity across a selection
 *    change (never closed and reopened), with exactly one pane throughout.
 *  - KEYBOARD (§8): a real focus + ArrowDown across the assistant/agent tabs.
 *  - MOTION (§5.1): the normal visual transitions — computed styles AND the
 *    motions the browser really creates (element.getAnimations()) after a
 *    live selection switch: the tab selection highlight must transition and
 *    the pane content must fade in. The page reports the media context it
 *    runs in (matchMedia), so the same bundle is measured twice: once normal,
 *    once under --force-prefers-reduced-motion where NOTHING may move.
 *  - CROSSING (§4.2): a live 5 → 6 → 5 tab-count crossing — keyboard focus
 *    and DOM identity (tabs, the one pane, its body) must survive.
 *
 * All docks render in ONE page per Chrome run (bounded on purpose); the
 * motion evidence needs one run per media context (two runs total).
 */
import { createElement, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { AgentDockTabs, type AgentDockTabsProps } from '../../../src/renderer/components/AgentDockTabs'

const noop = (): void => {}

const HARNESS_LABELS: NonNullable<AgentDockTabsProps['labels']> = {
  tabList: '에이전트 도크 탭',
  tab: (agent) => `${agent.name} 탭`,
  activeCount: (count) => `현재 문서 접근 에이전트 ${count}명`,
  dockToggle: (open) => (open ? '에이전트 도크 닫기' : '에이전트 도크 열기'),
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

function agentList(n: number): AgentDockTabsProps['agents'] {
  return Array.from({ length: n }, (_, i) => ({ id: `a${i + 1}`, name: `Agent ${i + 1}` }))
}

const ASSISTANT: AgentDockTabsProps['assistant'] = {
  id: 'assistant',
  name: 'AI 도우미',
  content: createElement('div', { 'data-assistant-slot': '' }, '기존 AI 도우미 채팅') as ReactNode,
}

interface CaseConfig {
  key: string
  assistant: boolean
  agents: number
  open?: boolean
}

/** bounded case list — one page, one Chrome run */
const CASES: CaseConfig[] = [
  { key: 'total-1-assistant-only', assistant: true, agents: 0 },
  { key: 'total-1-agent-only', assistant: false, agents: 1 },
  { key: 'total-2', assistant: true, agents: 1 },
  { key: 'total-3', assistant: true, agents: 2 },
  { key: 'total-5', assistant: true, agents: 4 },
  { key: 'total-6', assistant: true, agents: 5 },
  { key: 'total-8', assistant: true, agents: 7 },
  { key: 'legacy-agents-only-6', assistant: false, agents: 6 },
  { key: 'switching-open', assistant: true, agents: 3, open: true },
  { key: 'motion-open', assistant: true, agents: 3, open: true },
  // the live 5↔6 crossing starts at total 5 (assistant + 4 agents)
  { key: 'crossing', assistant: true, agents: 4, open: true },
]

/** the cases the scroll/pinned behavior is measured on */
const SCROLL_CASES = ['total-6', 'total-8', 'legacy-agents-only-6']

interface DockHandle {
  host: HTMLElement
  render: (selectedAgentId: string | null, agents?: number) => void
  onSelectAgent: (id: string) => void
}

const asked: string[] = []

function mountCase(config: CaseConfig): DockHandle {
  const host = document.createElement('div')
  host.setAttribute('data-dock-case', config.key)
  // fixture: the host owns the dock's height (the component divides it — no
  // product pixel is invented here; the gate judges rail-relative fractions)
  host.style.height = '420px'
  host.style.width = '320px'
  host.style.display = 'flex'
  host.style.flexDirection = 'column'
  host.style.boxSizing = 'border-box'
  document.body.appendChild(host)
  const root = createRoot(host)
  let agentCount = config.agents
  const render = (selectedAgentId: string | null, agents?: number): void => {
    if (agents !== undefined) agentCount = agents
    flushSync(() => {
      root.render(
        createElement(AgentDockTabs, {
          assistant: config.assistant ? ASSISTANT : undefined,
          agents: agentList(agentCount),
          selectedAgentId,
          onSelectAgent: (id: string) => asked.push(id),
          open: config.open ?? false,
          labels: HARNESS_LABELS,
        }),
      )
    })
  }
  render(config.open ? 'assistant' : null)
  return { host, render, onSelectAgent: noop }
}

function measureGeometry(host: HTMLElement): Record<string, unknown> {
  const rootEl = host.querySelector<HTMLElement>('[data-agent-dock-tabs]')!
  const rail = rootEl.querySelector<HTMLElement>('[role="tablist"]')!
  const region = rootEl.querySelector<HTMLElement>('[data-agent-scroll]')
  // the agent scroll REGION is a box that can scroll. In even mode the
  // wrapper generates no box at all (display:contents — stable DOM without a
  // scroll region), so there is nothing to measure and no region exists.
  const regionDisplay = region ? getComputedStyle(region).display : null
  const regionBox = region && regionDisplay !== 'contents' ? rectOf(region) : null
  const tabs = Array.from(rootEl.querySelectorAll<HTMLElement>('[data-agent-tab]')).map((el) => ({
    id: el.getAttribute('data-agent-tab'),
    kind: el.getAttribute('data-agent-tab-kind'),
    rect: rectOf(el),
  }))
  return {
    total: Number(rail.getAttribute('data-total')),
    mode: rail.getAttribute('data-rail-mode'),
    assistantAttr: rail.getAttribute('data-assistant'),
    rail: rectOf(rail),
    tabs,
    agentRegion: regionBox,
    agentWrapper: region ? { display: regionDisplay } : null,
  }
}

function measureScroll(host: HTMLElement): Record<string, unknown> {
  const rootEl = host.querySelector<HTMLElement>('[data-agent-dock-tabs]')!
  const region = rootEl.querySelector<HTMLElement>('[data-agent-scroll]')!
  const assistantEl = rootEl.querySelector<HTMLElement>('[data-agent-tab-kind="assistant"]')
  const firstAgentEl = rootEl.querySelector<HTMLElement>('[data-agent-tab-kind="agent"]')!
  const order = () =>
    Array.from(rootEl.querySelectorAll('[data-agent-tab]')).map((el) =>
      el.getAttribute('data-agent-tab'),
    )
  const before = {
    assistant: assistantEl ? rectOf(assistantEl) : null,
    firstAgent: rectOf(firstAgentEl),
  }
  const orderBefore = order()
  // scroll exactly one tab slot, then force layout by reading rects
  const oneTab = firstAgentEl.getBoundingClientRect().height
  region.scrollTop = Math.round(oneTab)
  const after = {
    assistant: assistantEl ? rectOf(assistantEl) : null,
    firstAgent: rectOf(firstAgentEl),
  }
  const sample = {
    assistant:
      before.assistant && after.assistant
        ? { before: before.assistant, after: after.assistant }
        : null,
    firstAgent: { before: before.firstAgent, after: after.firstAgent },
    region: {
      scrollTop: region.scrollTop,
      scrollHeight: region.scrollHeight,
      clientHeight: region.clientHeight,
    },
    orderBefore,
    orderAfter: order(),
  }
  region.scrollTop = 0
  return sample
}

function measureSwitching(handle: DockHandle): Record<string, unknown> {
  handle.render('assistant')
  const pane1 = handle.host.querySelector('[data-agent-pane]')
  const count1 = handle.host.querySelectorAll('[data-agent-pane]').length
  const text1 = pane1?.textContent ?? null
  handle.render('a3')
  const pane2 = handle.host.querySelector('[data-agent-pane]')
  const count2 = handle.host.querySelectorAll('[data-agent-pane]').length
  const text2 = pane2?.textContent ?? null
  handle.render('assistant')
  const pane3 = handle.host.querySelector('[data-agent-pane]')
  const count3 = handle.host.querySelectorAll('[data-agent-pane]').length
  return {
    paneCounts: [count1, count2, count3],
    samePaneNode: pane1 !== null && pane1 === pane2 && pane2 === pane3,
    textAssistant: text1,
    textAgent: text2,
    textBack: pane3?.textContent ?? null,
  }
}

function measureKeyboard(host: HTMLElement): Record<string, unknown> {
  const rootEl = host.querySelector<HTMLElement>('[data-agent-dock-tabs]')!
  const tabs = Array.from(rootEl.querySelectorAll<HTMLElement>('[data-agent-tab]'))
  const first = tabs[0]!
  first.focus()
  const focusBefore = document.activeElement?.getAttribute('data-agent-tab') ?? null
  first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
  const focusAfter = document.activeElement?.getAttribute('data-agent-tab') ?? null
  return { focusBefore, focusAfter, tabIds: tabs.map((t) => t.getAttribute('data-agent-tab')) }
}

function animationsOf(el: Element): Animation[] {
  return typeof el.getAnimations === 'function' ? el.getAnimations({ subtree: true }) : []
}

function activeMotionOf(el: Element, role: string): Record<string, unknown>[] {
  return animationsOf(el).map((anim) => {
    const isTransition = typeof CSSTransition !== 'undefined' && anim instanceof CSSTransition
    const isAnimation = typeof CSSAnimation !== 'undefined' && anim instanceof CSSAnimation
    const timing = anim.effect?.getTiming()
    return {
      role,
      kind: isTransition ? 'transition' : isAnimation ? 'animation' : 'other',
      name: isTransition
        ? anim.transitionProperty
        : isAnimation
          ? anim.animationName
          : 'unknown',
      durationMs: typeof timing?.duration === 'number' ? timing.duration : 0,
    }
  })
}

/**
 * MOTION (§5.1): computed styles + the motions the browser really creates on
 * a LIVE selection switch ('a2' → 'a3'). The page reports its media context —
 * the test runs the same bundle once normal and once with
 * --force-prefers-reduced-motion. Chrome creates CSSTransition/CSSAnimation
 * objects at the style change itself (verified against real headless Chrome),
 * so sampling is synchronous right after the flushSync render — no frame
 * wait, no invented timing.
 */
function measureMotion(handle: DockHandle): Record<string, unknown> {
  const media = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ? 'reduced'
    : 'normal'
  // establish a selection first (a forced recalc commits it), then switch it:
  // the switch is what must create the selection-highlight transition and the
  // content fade
  handle.render('a2')
  void handle.host.offsetWidth
  handle.render('a3')
  const rootEl = handle.host.querySelector<HTMLElement>('[data-agent-dock-tabs]')!
  // force a style recalc before reading computed styles
  void rootEl.offsetWidth
  const tabs = Array.from(rootEl.querySelectorAll<HTMLElement>('[data-agent-tab]'))
  const body = rootEl.querySelector<HTMLElement>('[data-agent-pane-body]')
  const pane = rootEl.querySelector<HTMLElement>('[data-agent-pane]')
  const sampled: Array<[HTMLElement | null, string]> = [
    ...tabs.map((t): [HTMLElement, string] => [t, 'tab']),
    [body, 'pane-body'],
    [pane, 'other'],
  ]
  const elements = sampled.map(([el, role]) => {
    const style = el ? getComputedStyle(el) : null
    return {
      tag: el?.tagName.toLowerCase() ?? 'missing',
      role,
      transitionProperty: style?.transitionProperty ?? 'none',
      transitionDuration: style?.transitionDuration ?? '0s',
      animationName: style?.animationName ?? 'none',
      animationDuration: style?.animationDuration ?? '0s',
    }
  })
  const active = sampled.flatMap(([el, role]) => (el ? activeMotionOf(el, role) : []))
  return { media, elements, active }
}

/**
 * CROSSING (§4.2): a live 5 → 6 → 5 tab-count crossing on one dock. The
 * keyboard-focused tab, every surviving tab node, the single pane node and
 * its content body must survive the count flips (=== identity), and the tab
 * order never changes.
 */
function measureCrossing(handle: DockHandle): Record<string, unknown> {
  const rootEl = handle.host.querySelector<HTMLElement>('[data-agent-dock-tabs]')!
  const rail = rootEl.querySelector<HTMLElement>('[role="tablist"]')!
  const tabNode = (id: string): HTMLElement | null =>
    rootEl.querySelector<HTMLElement>(`[data-agent-tab="${id}"]`)
  const order = (): (string | null)[] =>
    Array.from(rootEl.querySelectorAll('[data-agent-tab]')).map((el) =>
      el.getAttribute('data-agent-tab'),
    )
  // total 5 (assistant + 4 agents), a real selection, real keyboard focus
  handle.render('a2', 4)
  const paneNode = rootEl.querySelector('[data-agent-pane]')
  const bodyNode = rootEl.querySelector('[data-agent-pane-body]')
  const focused = tabNode('a2')
  focused?.focus()
  const focusBefore = document.activeElement === focused ? 'a2' : null
  const originalNodes = new Map<string, Element>()
  for (const el of Array.from(rootEl.querySelectorAll('[data-agent-tab]'))) {
    originalNodes.set(el.getAttribute('data-agent-tab')!, el)
  }
  const steps: Record<string, unknown>[] = []
  const snapshot = (previousOrder: (string | null)[] | null): void => {
    const orderNow = order()
    const identityPreserved = Array.from(originalNodes.entries()).every(
      ([id, el]) => !orderNow.includes(id) || tabNode(id) === el,
    )
    const activeEl = document.activeElement
    steps.push({
      total: orderNow.length,
      mode: rail.getAttribute('data-rail-mode'),
      order: orderNow,
      previousOrder,
      identityPreserved,
      focus: activeEl?.getAttribute('data-agent-tab') ?? null,
      focusPreserved: activeEl === focused,
      panePreserved: rootEl.querySelector('[data-agent-pane]') === paneNode,
      paneBodyPreserved: rootEl.querySelector('[data-agent-pane-body]') === bodyNode,
    })
  }
  const order5 = order()
  snapshot(null) // total 5, 'even'
  handle.render('a2', 5) // → total 6: 'even' → 'scroll'
  const order6 = order()
  snapshot(order5)
  handle.render('a2', 4) // → back to total 5: 'scroll' → 'even'
  snapshot(order6)
  return { focusBefore, steps }
}

function emit(results: unknown): void {
  const pre = document.createElement('pre')
  pre.id = 'geometry-results'
  pre.textContent = JSON.stringify(results)
  document.body.appendChild(pre)
}

function main(): void {
  try {
    const handles = new Map<string, DockHandle>()
    for (const config of CASES) handles.set(config.key, mountCase(config))
    const cases: Record<string, unknown> = {}
    for (const config of CASES) {
      const host = handles.get(config.key)!.host
      cases[config.key] = measureGeometry(host)
    }
    const scroll: Record<string, unknown> = {}
    for (const key of SCROLL_CASES) {
      scroll[key] = measureScroll(handles.get(key)!.host)
    }
    const switching = measureSwitching(handles.get('switching-open')!)
    const keyboard = measureKeyboard(handles.get('switching-open')!.host)
    const motion = measureMotion(handles.get('motion-open')!)
    const crossing = measureCrossing(handles.get('crossing')!)
    emit({ cases, scroll, switching, keyboard, motion, crossing, asked })
  } catch (err) {
    emit({ error: String((err as Error).stack || err) })
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', main)
} else {
  main()
}
