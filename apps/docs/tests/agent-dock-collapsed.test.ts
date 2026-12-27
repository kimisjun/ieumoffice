// DESIGN §4–5 collapsed dock — assistant-first composition and in-place pane
// switching (DOCX renderer production component, isolated slice).
//
// What this file pins on top of agent-dock-tabs.test.ts (whose agents-only
// contract stays exactly as it is when no assistant is supplied):
//  - §4.1: the first collapsed tab is ALWAYS the AI assistant; the external
//    agent tabs follow in the caller's supplied first-access order. The total
//    tab count (which drives §4.2 heights, verified in the real-browser
//    geometry harness) includes the assistant.
//  - §4.2 structure: totals split as 'even' (≤5) vs 'scroll' (≥6) rails — the
//    assistant sits OUTSIDE the agent scroll region so it can stay pinned
//    while only agent tabs scroll. Real heights are measured in Chrome
//    (tests/agent-dock-geometry.test.ts); jsdom has no layout.
//  - §5: activating a tab opens exactly one pane; while open, switching
//    subjects swaps content IN PLACE — the pane node is never closed and
//    reopened. The assistant's pane content is the CALLER's slot (the
//    existing AI assistant chat — a later wiring decision; this slice
//    invents no assistant content beyond the caller's own props).
//  - keyboard navigation spans assistant + agents as one tablist (§8).
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  AgentDockTabs,
  type AgentDockTabsProps,
} from '../src/renderer/components/AgentDockTabs'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function mount(element: React.ReactElement): {
  container: HTMLElement
  root: Root
  cleanup: () => void
} {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => root.render(element))
  return {
    container,
    root,
    cleanup: () => {
      act(() => root.unmount())
      container.remove()
    },
  }
}

function pressKey(element: Element, key: string): void {
  act(() => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
}

function tabNodes(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
}

const KO_LABELS: NonNullable<AgentDockTabsProps['labels']> = {
  tabList: '에이전트 도크 탭',
  tab: (agent) => `${agent.name} 탭`,
  activeCount: (count) => `현재 문서 접근 에이전트 ${count}명`,
  dockToggle: (open) => (open ? '에이전트 도크 닫기' : '에이전트 도크 열기'),
}

const ASSISTANT = { id: 'assistant', name: 'AI 도우미' }

const THREE_AGENTS: AgentDockTabsProps['agents'] = [
  { id: 'claude', name: 'Claude Code' },
  { id: 'hermes', name: 'Hermes', activeCount: 1 },
  { id: 'codex', name: 'Codex' },
]

describe('DESIGN §4.1 — the AI assistant is the first collapsed tab, agents follow in supplied order', () => {
  beforeEach(() => {
    document.body.replaceChildren()
  })

  it('renders the assistant tab first and the agent tabs in the caller’s supplied first-access order', () => {
    const { container, cleanup } = mount(
      createElement(AgentDockTabs, {
        assistant: ASSISTANT,
        agents: THREE_AGENTS,
        selectedAgentId: 'hermes',
        labels: KO_LABELS,
      }),
    )
    const tabs = tabNodes(container)
    expect(tabs.length).toBe(4) // total counts the assistant
    expect(tabs.map((tab) => tab.getAttribute('data-agent-tab'))).toEqual([
      'assistant',
      'claude',
      'hermes',
      'codex',
    ])
    // the assistant is distinguishable from external agent tabs
    expect(tabs[0]!.getAttribute('data-agent-tab-kind')).toBe('assistant')
    expect(tabs[1]!.getAttribute('data-agent-tab-kind')).toBe('agent')
    // the assistant's accessible name is the caller's localized name
    expect(tabs[0]!.getAttribute('aria-label')).toBe('AI 도우미 탭')
    cleanup()
  })

  it('renders the assistant-only rail (total 1); empty agents without an assistant still renders nothing', () => {
    const only = mount(createElement(AgentDockTabs, { assistant: ASSISTANT, agents: [], labels: KO_LABELS }))
    const tabs = tabNodes(only.container)
    expect(tabs.length).toBe(1)
    expect(tabs[0]!.getAttribute('data-agent-tab')).toBe('assistant')
    only.cleanup()

    const none = mount(createElement(AgentDockTabs, { agents: [] }))
    expect(none.container.querySelector('[data-agent-dock-tabs]')).toBeNull()
    none.cleanup()
  })

  it('activating the assistant tab asks once with the assistant id and expands when collapsed', () => {
    const onSelectAgent = vi.fn()
    const onExpand = vi.fn()
    const { container, cleanup } = mount(
      createElement(AgentDockTabs, {
        assistant: ASSISTANT,
        agents: THREE_AGENTS,
        selectedAgentId: 'hermes',
        onSelectAgent,
        onExpand,
        open: false,
        labels: KO_LABELS,
      }),
    )
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-agent-tab="assistant"]')!.click()
    })
    expect(onSelectAgent).toHaveBeenCalledTimes(1)
    expect(onSelectAgent).toHaveBeenCalledWith('assistant')
    expect(onExpand).toHaveBeenCalledTimes(1)
    cleanup()
  })

  it('selecting the assistant shows exactly one pane with the caller’s content slot — nothing invented', () => {
    const assistantContent = createElement('div', { 'data-assistant-slot': '' }, '기존 AI 도우미 채팅')
    const { container, cleanup } = mount(
      createElement(AgentDockTabs, {
        assistant: { ...ASSISTANT, content: assistantContent as ReactNode },
        agents: THREE_AGENTS,
        selectedAgentId: 'assistant',
        labels: KO_LABELS,
      }),
    )
    const panes = container.querySelectorAll('[data-agent-pane]')
    expect(panes.length).toBe(1)
    const pane = panes[0]! as HTMLElement
    // the pane is named by the assistant tab (complete APG relationship)
    expect(pane.getAttribute('aria-labelledby')).toBe(
      container.querySelector('[data-agent-tab="assistant"]')!.id,
    )
    // the caller's slot renders; the component adds no agent facts for the
    // assistant (no active-count row, no invented status)
    expect(pane.querySelector('[data-assistant-slot]')?.textContent).toBe('기존 AI 도우미 채팅')
    expect(pane.querySelector('.agent-dock-pane-row')).toBeNull()
    // without a slot the assistant pane is just its name (still no invented rows)
    const bare = mount(
      createElement(AgentDockTabs, {
        assistant: ASSISTANT,
        agents: THREE_AGENTS,
        selectedAgentId: 'assistant',
        labels: KO_LABELS,
      }),
    )
    const barePane = bare.container.querySelector('[data-agent-pane]')!
    expect(barePane.textContent).toBe('AI 도우미')
    expect(barePane.querySelector('.agent-dock-pane-row')).toBeNull()
    bare.cleanup()
    cleanup()
  })

  it('while open, switching subjects swaps the pane content in place — one pane node, never closed and reopened (§5)', () => {
    const props = {
      assistant: ASSISTANT,
      agents: THREE_AGENTS,
      labels: KO_LABELS,
    }
    const { container, root, cleanup } = mount(
      createElement(AgentDockTabs, { ...props, selectedAgentId: 'assistant' }),
    )
    const paneBefore = container.querySelector('[data-agent-pane]')!
    expect(paneBefore.textContent).toContain('AI 도우미')

    // assistant → agent: same pane node, content replaced
    act(() => {
      root.render(createElement(AgentDockTabs, { ...props, selectedAgentId: 'hermes' }))
    })
    expect(container.querySelectorAll('[data-agent-pane]').length).toBe(1)
    expect(container.querySelector('[data-agent-pane]')).toBe(paneBefore)
    expect(paneBefore.textContent).toContain('Hermes')
    expect(paneBefore.textContent).not.toContain('AI 도우미')

    // …and back: still the same open pane
    act(() => {
      root.render(createElement(AgentDockTabs, { ...props, selectedAgentId: 'assistant' }))
    })
    expect(container.querySelector('[data-agent-pane]')).toBe(paneBefore)
    expect(paneBefore.textContent).toContain('AI 도우미')
    cleanup()
  })

  it('keyboard navigation spans the assistant tab and the agent tabs as one tablist', () => {
    const onSelectAgent = vi.fn()
    const { container, cleanup } = mount(
      createElement(AgentDockTabs, {
        assistant: ASSISTANT,
        agents: THREE_AGENTS,
        selectedAgentId: 'assistant',
        onSelectAgent,
        labels: KO_LABELS,
      }),
    )
    const tabs = tabNodes(container)
    // roving stop is the assistant (first tab, no selection moves yet)
    expect(tabs.filter((tab) => tab.tabIndex === 0).length).toBe(1)
    expect(tabs[0]!.tabIndex).toBe(0)

    // Down: assistant → first agent
    pressKey(tabs[0]!, 'ArrowDown')
    expect(document.activeElement).toBe(tabs[1])
    expect(onSelectAgent).toHaveBeenLastCalledWith('claude')

    // wrap-around: Up from the first agent lands on the assistant
    pressKey(tabs[1]!, 'ArrowUp')
    expect(document.activeElement).toBe(tabs[0])
    expect(onSelectAgent).toHaveBeenLastCalledWith('assistant')

    // End: the last agent is part of the same ring
    pressKey(tabs[0]!, 'End')
    expect(document.activeElement).toBe(tabs[3])
    expect(onSelectAgent).toHaveBeenLastCalledWith('codex')
    // …and Down from the last wraps to the assistant
    pressKey(tabs[3]!, 'ArrowDown')
    expect(document.activeElement).toBe(tabs[0])
    expect(onSelectAgent).toHaveBeenLastCalledWith('assistant')
    expect(onSelectAgent).toHaveBeenCalledTimes(4)
    cleanup()
  })
})

describe('DESIGN §4.2 structure — totals incl. the assistant split even (≤5) vs scroll (≥6)', () => {
  beforeEach(() => {
    document.body.replaceChildren()
  })

  const agentsOf = (n: number): AgentDockTabsProps['agents'] =>
    Array.from({ length: n }, (_, i) => ({ id: `a${i}`, name: `Agent ${i}` }))

  it('totals 1–5 (assistant incl.) render an even rail; 6+ render the pinned assistant + agent scroll region', () => {
    for (const total of [1, 2, 3, 5]) {
      const { container, cleanup } = mount(
        createElement(AgentDockTabs, {
          assistant: ASSISTANT,
          agents: agentsOf(total - 1),
          labels: KO_LABELS,
        }),
      )
      const rail = container.querySelector('[role="tablist"]')!
      expect(rail.getAttribute('data-total')).toBe(String(total))
      expect(rail.getAttribute('data-rail-mode')).toBe('even')
      expect(rail.getAttribute('data-assistant')).toBe('true')
      // the agent scroll wrapper is always mounted (stable DOM: crossing the
      // 5→6 boundary must not remount tabs and drop keyboard focus); in even
      // mode it does not clip (display:contents — real heights are Chrome-
      // verified in tests/agent-dock-geometry.test.ts)
      const scroll = container.querySelector('[data-agent-scroll]')!
      expect(scroll).not.toBeNull()
      expect(scroll.querySelectorAll('[data-agent-tab-kind="agent"]').length).toBe(total - 1)
      cleanup()
    }

    for (const total of [6, 8]) {
      const { container, cleanup } = mount(
        createElement(AgentDockTabs, {
          assistant: ASSISTANT,
          agents: agentsOf(total - 1),
          labels: KO_LABELS,
        }),
      )
      const rail = container.querySelector('[role="tablist"]')!
      expect(rail.getAttribute('data-total')).toBe(String(total))
      expect(rail.getAttribute('data-rail-mode')).toBe('scroll')
      expect(rail.getAttribute('data-assistant')).toBe('true')
      // the assistant sits OUTSIDE the scroll region (pinned); only agent
      // tabs live inside it and scroll (§4.2)
      const scroll = container.querySelector('[data-agent-scroll]')!
      expect(scroll).not.toBeNull()
      expect(scroll.querySelector('[data-agent-tab="assistant"]')).toBeNull()
      expect(scroll.querySelectorAll('[data-agent-tab-kind="agent"]').length).toBe(total - 1)
      expect(rail.querySelector('[data-agent-tab="assistant"]')).not.toBeNull()
      // DOM order (first-access) is untouched by the split
      expect(
        Array.from(rail.querySelectorAll('[data-agent-tab]')).map((t) =>
          t.getAttribute('data-agent-tab'),
        ),
      ).toEqual(['assistant', ...agentsOf(total - 1).map((a) => a.id)])
      cleanup()
    }
  })

  it('the agents-only contract (no assistant) keeps its counts and structure', () => {
    const { container, cleanup } = mount(
      createElement(AgentDockTabs, { agents: agentsOf(2), labels: KO_LABELS }),
    )
    const rail = container.querySelector('[role="tablist"]')!
    expect(rail.getAttribute('data-total')).toBe('2')
    expect(rail.getAttribute('data-rail-mode')).toBe('even')
    expect(rail.getAttribute('data-assistant')).toBe('false')
    expect(container.querySelector('[data-agent-tab="assistant"]')).toBeNull()
    cleanup()

    const many = mount(createElement(AgentDockTabs, { agents: agentsOf(6), labels: KO_LABELS }))
    expect(many.container.querySelector('[role="tablist"]')!.getAttribute('data-rail-mode')).toBe(
      'scroll',
    )
    // with no pinned assistant the whole rail is the scroll region
    expect(many.container.querySelector('[data-agent-scroll]')).not.toBeNull()
    many.cleanup()
  })
})
