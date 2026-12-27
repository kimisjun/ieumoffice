/**
 * Localized names for the DOCX external-agent dock UI (U02 read-only
 * candidate). The ribbon i18n catalogs are all-locale complete-by-contract
 * (`satisfies Record<keyof typeof zh, string>`), so this candidate keeps its
 * few new strings here: Korean and English covered, every other UI language
 * falls back to English with the components' accessible defaults. Folding
 * these into the regular ribbon catalogs for all 22 locales is a follow-up
 * (see the handoff note).
 */
export interface AgentDockStrings {
  /** rocket button: the action name (spoken at history state) */
  openDock: string
  /** rocket button: the live-count phrase merged into the accessible name */
  activeBadge: (count: number) => string
  /** ribbon: the consolidated AI tool list button (DESIGN §3.1 "AI 도구 목록") */
  toolList: string
  /** ribbon: the consolidated AI tool list button's tooltip */
  toolListTip: string
  /** dock: accessible name of the collapsed tab rail */
  tabList: string
  /** dock: accessible name of one tab (carries the active count) */
  tab: (agent: { name: string; activeCount: number }) => string
  /** dock: accessible name of the active-count row */
  activeCount: (count: number) => string
  /** dock: the expand/collapse control */
  dockToggle: (open: boolean) => string
  /** the AI assistant tab name (DESIGN §4.1) */
  assistantName: string
  /** agent tab status line while the agent is accessing right now */
  statusActive: string
  /** agent tab status line after the connection ended (history, read-only) */
  statusHistory: string
}

const KO: AgentDockStrings = {
  openDock: '에이전트 도크 열기',
  activeBadge: (count) => `현재 이 문서에 접근 중인 외부 에이전트 ${count}명`,
  toolList: 'AI 도구 목록',
  toolListTip: 'AI 도구 목록 (기존 AI 기능을 여기에 모았습니다)',
  tabList: '에이전트 도크 탭',
  tab: (agent) =>
    agent.activeCount > 0
      ? `${agent.name} 탭, 현재 접근 ${agent.activeCount}`
      : `${agent.name} 탭`,
  activeCount: (count) => `현재 이 문서에 접근 중인 외부 에이전트 ${count}명`,
  dockToggle: (open) => (open ? '에이전트 도크 닫기' : '에이전트 도크 열기'),
  assistantName: 'AI 도우미',
  statusActive: '이 문서에 접근 중',
  statusHistory: '연결 종료 · 기록 보기 전용',
}

const EN: AgentDockStrings = {
  openDock: 'Open the agent dock',
  activeBadge: (count) => `${count} agents accessing this document`,
  toolList: 'AI tools',
  toolListTip: 'AI tools (the existing AI features, collected here)',
  tabList: 'Agent dock tabs',
  tab: (agent) =>
    agent.activeCount > 0 ? `${agent.name} tab, ${agent.activeCount} active` : `${agent.name} tab`,
  activeCount: (count) => `${count} agents accessing this document`,
  dockToggle: (open) => (open ? 'Collapse the agent dock' : 'Open the agent dock'),
  assistantName: 'AI assistant',
  statusActive: 'Accessing this document',
  statusHistory: 'Disconnected · history only',
}

/** the dock's strings for a UI language (Korean and English; English fallback) */
export function agentDockStrings(lang: string | undefined): AgentDockStrings {
  return lang === 'ko' ? KO : EN
}
