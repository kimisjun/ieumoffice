// U02 left dock — collapsed agent tabs + one read-only selected pane
// (DOCX renderer production component, independent slice).
//
// Contract:
//  - explicit props only: the caller owns agents (first-seen order), selection,
//    open/close and localization; the component holds no state and invents no
//    agent data (no live wiring).
//  - APG tabs pattern: a tablist of role="tab" tabs with a COMPLETE
//    tab ↔ tabpanel relationship (stable ids, aria-controls, aria-labelledby),
//    a roving tab stop and arrow-key navigation. Selection stays the caller's:
//    a key press ASKS (onSelectAgent) and never self-selects.
//  - disclosure (open/close) is the caller's, exactly like the app left dock
//    (App's useAiDock `open` + AiPanel's onExpand/onCollapse). The expand /
//    collapse control is separately named from the tabs (APG), carries
//    aria-expanded, and only ASKS (onExpand/onCollapse) — it never flips its
//    own state. Open/close is supported as controlled props of this standalone
//    component only; it is not wired to the app dock (a later decision).
//  - exactly one READ-ONLY event panel for the selected agent: display-only,
//    no composer and no interactive controls inside.
//  - closed state (desktop spec §2 / §6-5): the collapsed tab rail stays
//    visible (tablist outside the hidden panel area); tab activation while
//    collapsed asks selection once AND expansion once (mouse and keyboard);
//    a controlled close that hides the focused panel hands focus to the
//    toggle; single panel and accessible controls preserved. Standalone —
//    never wired into App.
//  - localized labels where sensible: the caller passes t() results via
//    labels; the tests require the localized (Korean) names to render.
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { AgentDockTabs, type AgentDockTabsProps } from '../src/renderer/components/AgentDockTabs'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const here = dirname(fileURLToPath(import.meta.url))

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

const TWO_AGENTS: AgentDockTabsProps['agents'] = [
  { id: 'hermes', name: 'Hermes', activeCount: 2, statusText: '문서 분석 중' },
  { id: 'claude', name: 'Claude Code' },
]

describe('AgentDockTabs (U02 left dock: collapsed agent tabs + one read-only pane)', () => {
  beforeEach(() => {
    document.body.replaceChildren()
  })

  it('renders nothing until an agent has accessed the document (empty explicit props)', () => {
    const { container, cleanup } = mount(createElement(AgentDockTabs, { agents: [] }))
    expect(container.querySelector('[data-agent-dock-tabs]')).toBeNull()
    expect(container.innerHTML).toBe('')
    cleanup()
  })

  it('renders one collapsed tab per agent, in the caller’s first-seen order, with localized names', () => {
    const { container, cleanup } = mount(
      createElement(AgentDockTabs, {
        agents: TWO_AGENTS,
        selectedAgentId: 'hermes',
        labels: KO_LABELS,
      }),
    )
    const tabs = tabNodes(container)
    expect(tabs.length).toBe(2)
    // localized accessible names from the caller (Korean), not English defaults
    expect(tabs[0]!.getAttribute('aria-label')).toBe('Hermes 탭')
    expect(tabs[0]!.getAttribute('title')).toBe('Hermes 탭')
    expect(tabs[1]!.getAttribute('aria-label')).toBe('Claude Code 탭')
    expect(tabs[0]!.getAttribute('data-agent-tab')).toBe('hermes')
    expect(tabs[1]!.getAttribute('data-agent-tab')).toBe('claude')
    // selection is the caller's prop, expressed on the tab
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('false')
    // active badge carries its localized count name (history-only agent: none)
    const badge = container.querySelector('.agent-dock-tab-badge')
    expect(badge?.getAttribute('aria-label')).toBe('현재 문서 접근 에이전트 2명')
    expect(badge?.textContent).toBe('2')
    expect(tabs[1]!.querySelector('.agent-dock-tab-badge')).toBeNull()
    cleanup()
  })

  it('first-seen order is a props contract: the rail never reorders around the selection', () => {
    // first access order deliberately not alphabetical; the selection points at
    // the LAST-seen agent and the order must still be the caller's
    const firstSeen: AgentDockTabsProps['agents'] = [
      { id: 'claude', name: 'Claude Code' },
      { id: 'hermes', name: 'Hermes', activeCount: 1 },
      { id: 'codex', name: 'Codex' },
    ]
    const order = () =>
      tabNodes(container).map((tab) => tab.getAttribute('data-agent-tab'))
    const { container, root, cleanup } = mount(
      createElement(AgentDockTabs, {
        agents: firstSeen,
        selectedAgentId: 'codex',
        labels: KO_LABELS,
      }),
    )
    expect(order()).toEqual(['claude', 'hermes', 'codex'])
    // …and moving the selection does not reorder the rail either
    act(() => {
      root.render(
        createElement(AgentDockTabs, {
          agents: firstSeen,
          selectedAgentId: 'claude',
          labels: KO_LABELS,
        }),
      )
    })
    expect(order()).toEqual(['claude', 'hermes', 'codex'])
    cleanup()
  })

  it('renders exactly one read-only event panel for the selected agent (no composer, no controls)', () => {
    const { container, cleanup } = mount(
      createElement(AgentDockTabs, {
        agents: TWO_AGENTS,
        selectedAgentId: 'hermes',
        labels: KO_LABELS,
      }),
    )
    const panes = container.querySelectorAll('[data-agent-pane]')
    expect(panes.length).toBe(1)
    const pane = panes[0]!
    expect(pane.getAttribute('data-readonly')).toBe('true')
    // pane shows the selected agent's read-only facts
    expect(pane.textContent).toContain('Hermes')
    expect(pane.textContent).toContain('현재 문서 접근 에이전트 2명')
    expect(pane.textContent).toContain('문서 분석 중')
    // read-only: the pane offers no controls to act on and no composer
    expect(
      pane.querySelectorAll('button, input, select, textarea, a, [contenteditable]').length,
    ).toBe(0)
    expect(pane.querySelectorAll('[role="textbox"], [contenteditable]').length).toBe(0)
    cleanup()
  })

  it('renders no pane without a selection or for an unknown selection', () => {
    const none = mount(createElement(AgentDockTabs, { agents: TWO_AGENTS, labels: KO_LABELS }))
    expect(none.container.querySelectorAll('[data-agent-pane]').length).toBe(0)
    none.cleanup()

    const ghost = mount(
      createElement(AgentDockTabs, {
        agents: TWO_AGENTS,
        selectedAgentId: 'ghost',
        labels: KO_LABELS,
      }),
    )
    expect(ghost.container.querySelectorAll('[data-agent-pane]').length).toBe(0)
    // the tabs themselves still render
    expect(tabNodes(ghost.container).length).toBe(2)
    ghost.cleanup()
  })

  it('selection is caller-controlled: a click asks once and never self-selects (no fake events)', () => {
    const onSelectAgent = vi.fn()
    const { container, root, cleanup } = mount(
      createElement(AgentDockTabs, {
        agents: TWO_AGENTS,
        selectedAgentId: 'hermes',
        onSelectAgent,
        labels: KO_LABELS,
      }),
    )
    const before = container.innerHTML
    const claudeTab = container.querySelector<HTMLButtonElement>('[data-agent-tab="claude"]')!
    act(() => {
      claudeTab.click()
    })
    // a real user click asks the caller exactly once, with the id
    expect(onSelectAgent).toHaveBeenCalledTimes(1)
    expect(onSelectAgent).toHaveBeenCalledWith('claude')
    // …and changes nothing on its own: selection follows props only
    expect(container.innerHTML).toBe(before)

    // without a callback a click is inert — no runtime state, no fake events
    const { container: bare, cleanup: bareCleanup } = mount(
      createElement(AgentDockTabs, { agents: TWO_AGENTS, selectedAgentId: 'hermes' }),
    )
    const bareBefore = bare.innerHTML
    act(() => {
      bare.querySelector<HTMLButtonElement>('[data-agent-tab="claude"]')!.click()
    })
    expect(bare.innerHTML).toBe(bareBefore)
    bareCleanup()

    // the pane moves only when the caller's selection prop moves
    act(() => {
      root.render(
        createElement(AgentDockTabs, {
          agents: TWO_AGENTS,
          selectedAgentId: 'claude',
          onSelectAgent,
          labels: KO_LABELS,
        }),
      )
    })
    expect(container.querySelector('[data-agent-pane]')?.textContent).toContain('Claude Code')
    expect(
      container.querySelector<HTMLButtonElement>('[data-agent-tab="claude"]')!.getAttribute(
        'aria-selected',
      ),
    ).toBe('true')
    cleanup()
  })

  it('wires the complete APG tab ↔ tabpanel relationship with stable ids', () => {
    const { container, root, cleanup } = mount(
      createElement(AgentDockTabs, {
        agents: TWO_AGENTS,
        selectedAgentId: 'hermes',
        labels: KO_LABELS,
      }),
    )
    const tabs = tabNodes(container)
    const pane = container.querySelector('[data-agent-pane]')!

    // stable, unique ids on every tab
    const ids = tabs.map((tab) => tab.id)
    expect(ids.every((id) => id.length > 0)).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)

    // the pane IS a tabpanel named by its selected tab
    expect(pane.getAttribute('role')).toBe('tabpanel')
    const labelledBy = pane.getAttribute('aria-labelledby') ?? ''
    expect(document.getElementById(labelledBy)).toBe(tabs[0])

    // every tab controls that one shared pane, and the reference resolves
    for (const tab of tabs) {
      expect(document.getElementById(tab.getAttribute('aria-controls') ?? '')).toBe(pane)
    }

    // nothing in the dock points at an element that does not exist
    for (const el of container.querySelectorAll('[aria-controls]')) {
      expect(document.getElementById(el.getAttribute('aria-controls') ?? '')).not.toBeNull()
    }

    // the tablist is a real vertical tablist (the rail stacks the tabs)
    const rail = container.querySelector('[role="tablist"]')!
    expect(rail.getAttribute('aria-orientation')).toBe('vertical')
    expect(rail.getAttribute('aria-label')).toBe('에이전트 도크 탭')

    // a read-only tabpanel has no focusable content, so the panel itself is the
    // tab stop (APG recommendation)
    expect((pane as HTMLElement).tabIndex).toBe(0)

    // ids stay stable across re-renders (aria wiring must not churn)
    act(() => {
      root.render(
        createElement(AgentDockTabs, {
          agents: TWO_AGENTS,
          selectedAgentId: 'claude',
          labels: KO_LABELS,
        }),
      )
    })
    expect(tabNodes(container).map((tab) => tab.id)).toEqual(ids)

    cleanup()
  })

  it('without a pane no tab dangles an aria-controls reference', () => {
    const { container, cleanup } = mount(
      createElement(AgentDockTabs, { agents: TWO_AGENTS, labels: KO_LABELS }),
    )
    for (const tab of tabNodes(container)) {
      expect(tab.hasAttribute('aria-controls')).toBe(false)
    }
    for (const el of container.querySelectorAll('[aria-controls]')) {
      expect(document.getElementById(el.getAttribute('aria-controls') ?? '')).not.toBeNull()
    }
    cleanup()
  })

  it('keeps a roving tab stop: exactly one tab follows the caller’s selection', () => {
    const { container, root, cleanup } = mount(
      createElement(AgentDockTabs, {
        agents: TWO_AGENTS,
        selectedAgentId: 'claude',
        labels: KO_LABELS,
      }),
    )
    let tabs = tabNodes(container)
    expect(tabs.filter((tab) => tab.tabIndex === 0).length).toBe(1)
    expect(tabs[1]!.tabIndex).toBe(0) // the selected tab is the stop
    expect(tabs[0]!.tabIndex).toBe(-1)

    // the stop follows the caller's selection prop
    act(() => {
      root.render(
        createElement(AgentDockTabs, {
          agents: TWO_AGENTS,
          selectedAgentId: 'hermes',
          labels: KO_LABELS,
        }),
      )
    })
    tabs = tabNodes(container)
    expect(tabs[0]!.tabIndex).toBe(0)
    expect(tabs[1]!.tabIndex).toBe(-1)

    // without any selection the first tab is the stop (one stop, never zero)
    act(() => {
      root.render(createElement(AgentDockTabs, { agents: TWO_AGENTS, labels: KO_LABELS }))
    })
    tabs = tabNodes(container)
    expect(tabs.filter((tab) => tab.tabIndex === 0).length).toBe(1)
    expect(tabs[0]!.tabIndex).toBe(0)
    cleanup()
  })

  it('arrow keys move the keyboard focus and ask the caller (automatic activation, never self-select)', () => {
    const onSelectAgent = vi.fn()
    const { container, cleanup } = mount(
      createElement(AgentDockTabs, {
        agents: TWO_AGENTS,
        selectedAgentId: 'hermes',
        onSelectAgent,
        labels: KO_LABELS,
      }),
    )
    const tabs = tabNodes(container)

    // Down / Right → next tab: focus moves, the caller is asked once
    pressKey(tabs[0]!, 'ArrowDown')
    expect(document.activeElement).toBe(tabs[1])
    expect(onSelectAgent).toHaveBeenCalledTimes(1)
    expect(onSelectAgent).toHaveBeenLastCalledWith('claude')
    // the rendered selection is still the caller's prop (no self-select)
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')

    pressKey(tabs[1]!, 'ArrowRight')
    // wrap-around: last → first (APG tabs)
    expect(document.activeElement).toBe(tabs[0])
    expect(onSelectAgent).toHaveBeenLastCalledWith('hermes')

    // Up / Left → previous tab, wrapping first → last
    pressKey(tabs[0]!, 'ArrowUp')
    expect(document.activeElement).toBe(tabs[1])
    expect(onSelectAgent).toHaveBeenLastCalledWith('claude')
    pressKey(tabs[1]!, 'ArrowLeft')
    expect(document.activeElement).toBe(tabs[0])
    expect(onSelectAgent).toHaveBeenLastCalledWith('hermes')

    // Home / End → first / last tab
    pressKey(tabs[0]!, 'End')
    expect(document.activeElement).toBe(tabs[1])
    expect(onSelectAgent).toHaveBeenLastCalledWith('claude')
    pressKey(tabs[1]!, 'Home')
    expect(document.activeElement).toBe(tabs[0])
    expect(onSelectAgent).toHaveBeenLastCalledWith('hermes')

    // one ask per key press, never a burst
    expect(onSelectAgent).toHaveBeenCalledTimes(6)
    cleanup()
  })

  it('arrow keys move focus even without a selection callback, and unknown keys are inert', () => {
    const { container, cleanup } = mount(
      createElement(AgentDockTabs, { agents: TWO_AGENTS, selectedAgentId: 'hermes' }),
    )
    const before = container.innerHTML
    const tabs = tabNodes(container)
    pressKey(tabs[0]!, 'ArrowDown')
    expect(document.activeElement).toBe(tabs[1])
    pressKey(tabs[1]!, 'Tab')
    expect(document.activeElement).toBe(tabs[1])
    // only focus moved: the rendered DOM (selection included) is untouched
    expect(container.innerHTML).toBe(before)
    cleanup()
  })

  it('open/close is a controlled prop like the app left dock; the toggle asks and never flips its own state', () => {
    const onExpand = vi.fn()
    const onCollapse = vi.fn()

    // collapsed: real derived disclosure state, content hidden (state survives)
    const closed = mount(
      createElement(AgentDockTabs, {
        agents: TWO_AGENTS,
        selectedAgentId: 'hermes',
        open: false,
        onExpand,
        onCollapse,
        labels: KO_LABELS,
      }),
    )
    const rootEl = closed.container.querySelector('[data-agent-dock-tabs]')!
    const toggle = closed.container.querySelector<HTMLButtonElement>('[data-agent-dock-toggle]')!
    const content = closed.container.querySelector<HTMLElement>('[data-agent-dock-content]')!
    expect(rootEl.getAttribute('data-agent-open')).toBe('false')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(content.hidden).toBe(true)
    // the panel is still exactly one read-only pane, just hidden with the dock
    expect(closed.container.querySelectorAll('[data-agent-pane]').length).toBe(1)
    expect(content.querySelector('[data-agent-pane]')).not.toBeNull()
    // the expand control is separately named from the tabs, with its state name
    expect(toggle.getAttribute('aria-label')).toBe('에이전트 도크 열기')
    expect(toggle.getAttribute('title')).toBe('에이전트 도크 열기')
    // …and it controls the dock content region
    expect(document.getElementById(toggle.getAttribute('aria-controls') ?? '')).toBe(content)

    // a click asks to expand exactly once and never self-opens
    const before = closed.container.innerHTML
    act(() => {
      toggle.click()
    })
    expect(onExpand).toHaveBeenCalledTimes(1)
    expect(onCollapse).not.toHaveBeenCalled()
    expect(closed.container.innerHTML).toBe(before)
    closed.cleanup()

    // expanded: content shown, state name flips
    const opened = mount(
      createElement(AgentDockTabs, {
        agents: TWO_AGENTS,
        selectedAgentId: 'hermes',
        open: true,
        onExpand,
        onCollapse,
        labels: KO_LABELS,
      }),
    )
    const openToggle = opened.container.querySelector<HTMLButtonElement>(
      '[data-agent-dock-toggle]',
    )!
    const openContent = opened.container.querySelector<HTMLElement>('[data-agent-dock-content]')!
    expect(
      opened.container.querySelector('[data-agent-dock-tabs]')!.getAttribute('data-agent-open'),
    ).toBe('true')
    expect(openToggle.getAttribute('aria-expanded')).toBe('true')
    expect(openContent.hidden).toBe(false)
    expect(openToggle.getAttribute('aria-label')).toBe('에이전트 도크 닫기')

    // a click here asks to collapse exactly once and never self-closes
    const openBefore = opened.container.innerHTML
    act(() => {
      openToggle.click()
    })
    expect(onCollapse).toHaveBeenCalledTimes(1)
    expect(onExpand).toHaveBeenCalledTimes(1) // still just the one earlier ask
    expect(opened.container.innerHTML).toBe(openBefore)
    opened.cleanup()

    // without callbacks the toggle is inert — no runtime state, no fake events
    const bare = mount(createElement(AgentDockTabs, { agents: TWO_AGENTS, open: false }))
    const bareBefore = bare.container.innerHTML
    act(() => {
      bare.container.querySelector<HTMLButtonElement>('[data-agent-dock-toggle]')!.click()
    })
    expect(bare.container.innerHTML).toBe(bareBefore)
    bare.cleanup()

    // disclosure follows the caller's prop exactly like selection does
    const controlled = mount(
      createElement(AgentDockTabs, { agents: TWO_AGENTS, selectedAgentId: 'hermes', open: false }),
    )
    act(() => {
      controlled.root.render(
        createElement(AgentDockTabs, {
          agents: TWO_AGENTS,
          selectedAgentId: 'hermes',
          open: true,
        }),
      )
    })
    expect(
      controlled.container.querySelector<HTMLButtonElement>('[data-agent-dock-toggle]')!
        .getAttribute('aria-expanded'),
    ).toBe('true')
    expect(
      controlled.container.querySelector<HTMLElement>('[data-agent-dock-content]')!.hidden,
    ).toBe(false)
    controlled.cleanup()
  })

  it('keeps the active count accessible: badge name and tab name both carry it', () => {
    // default labels (no i18n): the tab's accessible name carries the count,
    // so the count survives even where the badge text is not announced
    const { container, cleanup } = mount(
      createElement(AgentDockTabs, {
        agents: [{ id: 'hermes', name: 'Hermes', activeCount: 2 }],
        selectedAgentId: 'hermes',
      }),
    )
    const tab = tabNodes(container)[0]!
    expect(tab.getAttribute('aria-label')).toContain('Hermes')
    expect(tab.getAttribute('aria-label')).toContain('2')
    // …and the badge keeps its own localized name (Korean in the other tests)
    expect(container.querySelector('.agent-dock-tab-badge')?.getAttribute('aria-label')).toBe(
      '2 agents accessing this document',
    )
    cleanup()
  })

  it('closed-state tab activation (desktop spec §2 / §6-5): the collapsed rail stays visible outside the hidden panel area, single pane preserved', () => {
    const { container, cleanup } = mount(
      createElement(AgentDockTabs, {
        agents: TWO_AGENTS,
        selectedAgentId: 'hermes',
        open: false,
        labels: KO_LABELS,
      }),
    )
    // the collapsed tab rail is reachable: no hidden ancestor, tabs operable
    const rail = container.querySelector<HTMLElement>('[role="tablist"]')!
    expect(rail.hidden).toBe(false)
    expect(rail.closest('[hidden]')).toBeNull()
    const tabs = tabNodes(container)
    expect(tabs.length).toBe(2)
    for (const tab of tabs) {
      expect(tab.hidden).toBe(false)
      expect(tab.closest('[hidden]')).toBeNull()
      expect(tab.disabled).toBe(false)
    }
    // what collapses is the panel area — still exactly one read-only pane
    const content = container.querySelector<HTMLElement>('[data-agent-dock-content]')!
    expect(content.hidden).toBe(true)
    expect(container.querySelectorAll('[data-agent-pane]').length).toBe(1)
    expect(content.querySelector('[data-agent-pane]')).not.toBeNull()
    // the accessible controls survive the collapse
    const toggle = container.querySelector<HTMLButtonElement>('[data-agent-dock-toggle]')!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById(toggle.getAttribute('aria-controls') ?? '')).toBe(content)
    cleanup()
  })

  it('activating a tab while collapsed asks selection once and expansion once (mouse)', () => {
    const onSelectAgent = vi.fn()
    const onExpand = vi.fn()
    const onCollapse = vi.fn()
    const { container, root, cleanup } = mount(
      createElement(AgentDockTabs, {
        agents: TWO_AGENTS,
        selectedAgentId: 'hermes',
        open: false,
        onSelectAgent,
        onExpand,
        onCollapse,
        labels: KO_LABELS,
      }),
    )
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-agent-tab="claude"]')!.click()
    })
    // one activation = one selection ask + one expansion ask (opens its panel)
    expect(onSelectAgent).toHaveBeenCalledTimes(1)
    expect(onSelectAgent).toHaveBeenCalledWith('claude')
    expect(onExpand).toHaveBeenCalledTimes(1)
    expect(onCollapse).not.toHaveBeenCalled()

    // while open the same activation is selection only — no disclosure ask
    act(() => {
      root.render(
        createElement(AgentDockTabs, {
          agents: TWO_AGENTS,
          selectedAgentId: 'hermes',
          open: true,
          onSelectAgent,
          onExpand,
          onCollapse,
          labels: KO_LABELS,
        }),
      )
    })
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-agent-tab="claude"]')!.click()
    })
    expect(onSelectAgent).toHaveBeenCalledTimes(2)
    expect(onExpand).toHaveBeenCalledTimes(1)
    expect(onCollapse).not.toHaveBeenCalled()
    cleanup()
  })

  it('keyboard activation while collapsed asks selection once and expansion once (arrow, Enter, Space)', () => {
    const onSelectAgent = vi.fn()
    const onExpand = vi.fn()
    const onCollapse = vi.fn()
    const { container, root, cleanup } = mount(
      createElement(AgentDockTabs, {
        agents: TWO_AGENTS,
        selectedAgentId: 'hermes',
        open: false,
        onSelectAgent,
        onExpand,
        onCollapse,
        labels: KO_LABELS,
      }),
    )
    const tabs = tabNodes(container)

    // arrow selection (APG automatic activation) while collapsed
    pressKey(tabs[0]!, 'ArrowDown')
    expect(document.activeElement).toBe(tabs[1])
    expect(onSelectAgent).toHaveBeenCalledTimes(1)
    expect(onSelectAgent).toHaveBeenLastCalledWith('claude')
    expect(onExpand).toHaveBeenCalledTimes(1)

    // explicit activation of the focused tab
    pressKey(tabs[1]!, 'Enter')
    expect(onSelectAgent).toHaveBeenCalledTimes(2)
    expect(onSelectAgent).toHaveBeenLastCalledWith('claude')
    expect(onExpand).toHaveBeenCalledTimes(2)
    pressKey(tabs[1]!, ' ')
    expect(onSelectAgent).toHaveBeenCalledTimes(3)
    expect(onSelectAgent).toHaveBeenLastCalledWith('claude')
    expect(onExpand).toHaveBeenCalledTimes(3)

    // one ask per press, never a burst, and never a collapse ask
    expect(onCollapse).not.toHaveBeenCalled()

    // while open, keyboard activation stays selection-only
    act(() => {
      root.render(
        createElement(AgentDockTabs, {
          agents: TWO_AGENTS,
          selectedAgentId: 'hermes',
          open: true,
          onSelectAgent,
          onExpand,
          onCollapse,
          labels: KO_LABELS,
        }),
      )
    })
    pressKey(tabs[1]!, 'Enter')
    expect(onSelectAgent).toHaveBeenCalledTimes(4)
    expect(onExpand).toHaveBeenCalledTimes(3)
    cleanup()
  })

  it('a controlled close that hides the focused panel hands focus to the toggle (and steals none otherwise)', () => {
    const props = {
      agents: TWO_AGENTS,
      selectedAgentId: 'hermes',
      labels: KO_LABELS,
    }
    const { container, root, cleanup } = mount(createElement(AgentDockTabs, { ...props, open: true }))
    const pane = container.querySelector<HTMLElement>('[data-agent-pane]')!
    act(() => {
      pane.focus()
    })
    expect(document.activeElement).toBe(pane)

    // the caller closes (controlled prop) → the focused panel hides →
    // focus must land on the visible toggle, never be dropped
    act(() => {
      root.render(createElement(AgentDockTabs, { ...props, open: false }))
    })
    const toggle = container.querySelector<HTMLButtonElement>('[data-agent-dock-toggle]')!
    expect(document.activeElement).toBe(toggle)

    // closing while focus sits on the still-visible rail steals nothing
    const tab = container.querySelector<HTMLButtonElement>('[data-agent-tab="hermes"]')!
    act(() => {
      tab.focus()
    })
    act(() => {
      root.render(createElement(AgentDockTabs, { ...props, open: true }))
    })
    act(() => {
      root.render(createElement(AgentDockTabs, { ...props, open: false }))
    })
    expect(document.activeElement).toBe(tab)
    cleanup()
  })

  it('keeps the existing native dock untouched and is wired through AgentDockArea exactly once', () => {
    const appSource = readFileSync(join(here, '..', 'src', 'renderer', 'App.tsx'), 'utf8')
    // the native left dock (ai-dock + AiPanel) is preserved as it ships
    expect(appSource).toContain('ai-dock')
    expect(appSource).toContain('AiPanel')
    // wiring (2026-11-23, the U02 read-only candidate): App composes exactly
    // ONE AgentDockArea around the untouched AiPanel and never mounts this
    // component directly — the composition contract lives in AgentDockArea
    expect(appSource.match(/<AgentDockArea/g)).toHaveLength(1)
    expect(appSource).not.toContain('<AgentDockTabs')
  })
})
