// U01 rocket entry — real Chromium accessibility-tree regression (Chrome AX).
//
// The QUALITY review proved the stationary icon but found the badge count is
// never spoken ON THE BUTTON in Chrome's computed accessibility tree: the
// count lived in an `aria-label` on the badge child, and a toolbar button is
// announced by ITS OWN AX node name/description. This file pins what the
// screen reader actually hears — the AX node Chrome computes for the BUTTON
// (Accessibility.getFullAXTree over CDP), never a DOM attribute on a child:
//
//  - ACTIVE (count > 0): the button's accessible name/description includes
//    the CURRENT count — proven at active 2 → history 0 → active 1 on one
//    mount, with the exact localized strings.
//  - HISTORY (access ended, count 0): the button speaks the action name only.
//  - NEVER ACCESSED: the button is absent from the DOM and from the AX tree.
//  - The visual count badge is DECORATIVE once the count is on the button:
//    every AX node in the badge subtree must be ignored (aria-hidden), so the
//    count is never announced twice.
//
// The same run also proves, in a real engine and NORMAL motion mode, that the
// actual icon subtree carries no animation or transition computed styles
// (strengthening the stylesheet-level regression in agent-rocket-static.test.ts
// without touching dock motion or the art).
import { describe, expect, it } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'
import WebSocket from 'ws'

const here = dirname(fileURLToPath(import.meta.url))
const appsDocs = join(here, '..')
const repoRoot = join(appsDocs, '..', '..')

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
]

function findChrome(): string | null {
  return CHROME_CANDIDATES.find((p) => existsSync(p)) ?? null
}

/** the localized labels the harness feeds the rocket (labels prop contract) */
const ACTION = '에이전트 도크 열기'
const countName = (n: number): string => `${ACTION}, 현재 문서 접근 에이전트 ${n}명`
const EN_DEFAULT = 'Open the agent dock'

// ---------------------------------------------------------------------------
// tiny CDP client (installed `ws` only — no downloads)
// ---------------------------------------------------------------------------
interface CdpSession {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any>
  close(): void
}

function connectCdp(url: string): Promise<CdpSession> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
    let nextId = 1
    ws.on('open', () => {
      resolve({
        send(method, params = {}, sessionId) {
          const id = nextId++
          return new Promise<any>((res, rej) => {
            pending.set(id, { resolve: res, reject: rej })
            ws.send(
              JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }),
            )
          })
        },
        close() {
          ws.close()
        },
      })
    })
    ws.on('message', (data: unknown) => {
      const msg = JSON.parse(String(data)) as {
        id?: number
        error?: { message?: string }
        result?: unknown
      }
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const p = pending.get(msg.id)!
        pending.delete(msg.id)
        if (msg.error) p.reject(new Error(`CDP error: ${msg.error.message ?? '?'}`))
        else p.resolve(msg.result)
      }
    })
    ws.on('error', (err: Error) => reject(err))
  })
}

// ---------------------------------------------------------------------------
// harness page: real product stylesheet + the AgentDockEntry mount
// ---------------------------------------------------------------------------
async function serve(dir: string): Promise<{ url: string; close: () => void }> {
  const server = createServer((req, res) => {
    const path = join(dir, (req.url ?? '/').replace(/^\/+|\/+$/g, '') || 'index.html')
    try {
      const body = readFileSync(path)
      const type = path.endsWith('.html')
        ? 'text/html'
        : path.endsWith('.js')
          ? 'text/javascript'
          : 'text/css'
      res.writeHead(200, { 'content-type': `${type}; charset=utf-8` })
      res.end(body)
    } catch {
      res.writeHead(404)
      res.end('not found')
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/index.html`, close: () => server.close() }
}

/** unique scratch per run (no shared temp state) */
function prepareScratch(): string {
  const scratch = mkdtempSync(join(tmpdir(), 'agent-dock-entry-ax-'))
  mkdirSync(join(scratch, 'chrome-profile'), { recursive: true })
  copyFileSync(join(appsDocs, 'src/renderer/styles.css'), join(scratch, 'styles.css'))
  copyFileSync(join(repoRoot, 'packages/ui/src/tokens.css'), join(scratch, 'tokens.css'))

  // esbuild CLI (its JS API refuses to run under vitest's jsdom globals)
  const esbuildBin = join(repoRoot, 'node_modules/.bin/esbuild')
  const build = spawnSync(
    esbuildBin,
    [
      join(here, 'harness/agent-dock-entry-ax/entry.tsx'),
      '--bundle',
      `--outfile=${join(scratch, 'bundle.js')}`,
      '--format=iife',
      '--target=chrome110',
      '--jsx=automatic',
      `--tsconfig=${join(appsDocs, 'tsconfig.json')}`,
      '--define:process.env.NODE_ENV="development"',
    ],
    { encoding: 'utf8', timeout: 120000 },
  )
  if (build.status !== 0) {
    throw new Error(`esbuild bundle failed: ${build.stderr || build.stdout}`)
  }
  writeFileSync(
    join(scratch, 'stub.js'),
    `window.__errors = [];
window.addEventListener('error', (e) => window.__errors.push(String((e.error && e.error.stack) || e.message)));
window.addEventListener('unhandledrejection', (e) => window.__errors.push('rejection: ' + String((e.reason && e.reason.stack) || e.reason)));
`,
  )
  writeFileSync(
    join(scratch, 'index.html'),
    `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="tokens.css">
<link rel="stylesheet" href="styles.css">
<style>body { margin: 0; }</style>
<script src="stub.js"></script>
<script src="bundle.js"></script>
</head><body></body></html>`,
  )
  return scratch
}

// ---------------------------------------------------------------------------
// Chrome + CDP bring-up
// ---------------------------------------------------------------------------
async function launchChrome(chrome: string, scratch: string, url: string) {
  // async spawn: spawnSync would block this process's event loop and the http
  // server above could never answer Chrome's requests
  const run = spawn(
    chrome,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${join(scratch, 'chrome-profile')}`,
      '--window-size=1024,900',
      // port 0: Chrome picks one and writes it to DevToolsActivePort
      '--remote-debugging-port=0',
      url,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let stderr = ''
  run.stderr.on('data', (d) => (stderr += String(d)))
  const portFile = join(scratch, 'chrome-profile', 'DevToolsActivePort')
  const deadline = Date.now() + 30000
  while (!existsSync(portFile)) {
    if (run.exitCode !== null) {
      throw new Error(`chrome exited ${run.exitCode}; stderr: ${stderr.slice(-800)}`)
    }
    if (Date.now() > deadline) {
      run.kill('SIGKILL')
      throw new Error(`DevToolsActivePort never appeared; stderr: ${stderr.slice(-800)}`)
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  const [portLine, wsPath] = readFileSync(portFile, 'utf8').trim().split('\n')
  return {
    run,
    wsUrl: `ws://127.0.0.1:${portLine}${wsPath}`,
  }
}

async function attachPage(cdp: CdpSession): Promise<string> {
  const deadline = Date.now() + 30000
  for (;;) {
    const { targetInfos } = (await cdp.send('Target.getTargets')) as {
      targetInfos: Array<{ targetId: string; type: string; url: string }>
    }
    const page = targetInfos.find((t) => t.type === 'page' && t.url.startsWith('http'))
    if (page) {
      const { sessionId } = (await cdp.send('Target.attachToTarget', {
        targetId: page.targetId,
        flatten: true,
      })) as { sessionId: string }
      return sessionId
    }
    if (Date.now() > deadline) throw new Error('harness page target never appeared')
    await new Promise((r) => setTimeout(r, 100))
  }
}

async function evalJs(cdp: CdpSession, sessionId: string, expression: string): Promise<any> {
  const res = (await cdp.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    sessionId,
  )) as { result: { value: unknown }; exceptionDetails?: unknown }
  if (res.exceptionDetails) {
    throw new Error(`page expression failed: ${JSON.stringify(res.exceptionDetails)}`)
  }
  return res.result.value
}

// ---------------------------------------------------------------------------
// what the screen reader actually hears
// ---------------------------------------------------------------------------
interface AxSnap {
  absent: boolean
  role?: string
  name?: string
  description?: string
  badgePresent?: boolean
  badgeIgnored?: boolean
  badgeNodes?: number
  /** un-ignored non-button AX nodes whose name carries the count phrase —
   * must stay 0: the count is announced from the button, never twice */
  countPhraseElsewhere?: number
}

async function axButton(
  cdp: CdpSession,
  sessionId: string,
  selector: string,
): Promise<{ backendId: number | null; nodeId: number }> {
  const doc = (await cdp.send('DOM.getDocument', { depth: 0 }, sessionId)) as {
    root: { nodeId: number }
  }
  const q = (await cdp.send(
    'DOM.querySelector',
    { nodeId: doc.root.nodeId, selector },
    sessionId,
  )) as { nodeId: number }
  if (!q.nodeId) return { backendId: null, nodeId: 0 }
  const desc = (await cdp.send('DOM.describeNode', { nodeId: q.nodeId }, sessionId)) as {
    node: { backendNodeId: number }
  }
  return { backendId: desc.node.backendNodeId, nodeId: q.nodeId }
}

function collectBackendIds(node: any, into: Set<number>): void {
  if (typeof node.backendNodeId === 'number') into.add(node.backendNodeId)
  for (const child of node.children ?? []) collectBackendIds(child, into)
}

async function snapshot(cdp: CdpSession, sessionId: string): Promise<AxSnap> {
  const btn = await axButton(cdp, sessionId, '[data-agent-dock-entry]')
  if (btn.backendId === null) return { absent: true }
  const tree = (await cdp.send('Accessibility.getFullAXTree', {}, sessionId)) as {
    nodes: Array<{
      backendDOMNodeId?: number
      ignored?: boolean
      role?: { value: string }
      name?: { value: string }
      description?: { value: string }
    }>
  }
  const node = tree.nodes.find((n) => n.backendDOMNodeId === btn.backendId)
  if (!node) throw new Error('rocket button has no AX node although it is in the DOM')
  // the visible badge: decorative => nothing of it is ever spoken. Chrome
  // either prunes the aria-hidden subtree from the AX tree entirely (0 nodes)
  // or exposes it as ignored — both mean "not announced".
  const badge = await axButton(cdp, sessionId, '.agent-rocket-badge')
  let badgePresent = false
  let badgeIgnored: boolean | undefined
  let badgeNodes = 0
  if (badge.backendId !== null) {
    badgePresent = true
    const desc = (await cdp.send('DOM.describeNode', { nodeId: badge.nodeId, depth: -1 }, sessionId)) as {
      node: unknown
    }
    const ids = new Set<number>()
    collectBackendIds(desc.node, ids)
    const axBadge = tree.nodes.filter((n) => ids.has(n.backendDOMNodeId ?? -1))
    badgeNodes = axBadge.length
    badgeIgnored = axBadge.every((n) => n.ignored === true)
  }
  // screen-reader contract: the count phrase may appear on NO other spoken node
  const countPhraseElsewhere = tree.nodes.filter(
    (n) =>
      n.ignored !== true &&
      n.backendDOMNodeId !== btn.backendId &&
      (n.name?.value ?? '').includes('현재 문서 접근'),
  ).length
  return {
    absent: false,
    role: node.role?.value,
    name: node.name?.value ?? '',
    description: node.description?.value ?? '',
    badgePresent,
    badgeIgnored,
    badgeNodes,
    countPhraseElsewhere,
  }
}

interface IconMotion {
  tag: string
  cls: string | null
  animationName: string
  animationDuration: string
  transitionProperty: string
  transitionDuration: string
  transitionDelay: string
}

const chrome = findChrome()

describe('U01 rocket entry in the Chrome accessibility tree (real Chromium, CDP)', () => {
  it.runIf(chrome)(
    'speaks the live count on the button at active 2 → history 0 → active 1; badge decorative; absence before access',
    async () => {
      const scratch = prepareScratch()
      const { url, close } = await serve(scratch)
      const launched = await launchChrome(chrome!, scratch, url)
      const cdp = await connectCdp(launched.wsUrl)
      try {
        const sessionId = await attachPage(cdp)
        await cdp.send('Runtime.enable', {}, sessionId)
        await cdp.send('DOM.enable', {}, sessionId)
        await cdp.send('Accessibility.enable', {}, sessionId)

        // wait for the harness mount (React commit)
        const readyDeadline = Date.now() + 30000
        while (!(await evalJs(cdp, sessionId, 'window.__axReady === true'))) {
          if (Date.now() > readyDeadline) {
            const errs = await evalJs(cdp, sessionId, 'JSON.stringify(window.__errors)')
            throw new Error(`harness never became ready; js errors: ${errs}`)
          }
          await new Promise((r) => setTimeout(r, 100))
        }

        const evidence: unknown[] = []
        const step = async (
          label: string,
          state: { hasAgentAccess: boolean; activeAgentCount: number },
        ): Promise<AxSnap> => {
          await evalJs(cdp, sessionId, `window.__setState(${JSON.stringify(state)})`)
          const snap = await snapshot(cdp, sessionId)
          evidence.push({ label, state, ax: snap })
          return snap
        }

        // walk the exact regression sequence on ONE mount:
        // never accessed (absence) → active 2 → history 0 → active 1
        const never = await step('never-accessed', {
          hasAgentAccess: false,
          activeAgentCount: 0,
        })
        const active2 = await step('active-2', { hasAgentAccess: true, activeAgentCount: 2 })
        const history = await step('history-0', { hasAgentAccess: true, activeAgentCount: 0 })
        const active1 = await step('active-1', { hasAgentAccess: true, activeAgentCount: 1 })

        // ---- normal-motion computed styles on the ACTUAL icon subtree ------
        // (svg + every descendant incl. the flame path), in a real engine
        const reducedMotion = (await evalJs(cdp, sessionId, 'window.__reducedMotion()')) as boolean
        const motion = JSON.parse(
          (await evalJs(cdp, sessionId, 'window.__iconMotion()')) as string,
        ) as IconMotion[]

        // ground truth for the report (printed before asserting so the exact
        // Chrome-computed values are always visible)
        console.log(JSON.stringify({ evidence, reducedMotion, iconMotion: motion }, null, 1))

        // ---- never accessed: absence (prior toolbar unchanged) -------------
        expect(never.absent).toBe(true)

        // ---- ACTIVE 2: name AND description carry the localized count -----
        expect(active2.absent).toBe(false)
        expect(active2.role).toBe('button')
        expect(active2.name).toBe(countName(2))
        expect(active2.name).not.toBe(EN_DEFAULT)
        // the description (Chrome maps the title tooltip into it) carries the
        // same live count — pinned exactly
        expect(active2.description).toBe(countName(2))
        // the visual badge is DECORATIVE: visible, but nothing on it is ever
        // spoken — Chrome prunes the aria-hidden subtree (0 nodes) or exposes
        // it ignored — and the count phrase reaches no other spoken node
        expect(active2.badgePresent).toBe(true)
        expect(active2.badgeNodes === 0 || active2.badgeIgnored === true).toBe(true)
        expect(active2.countPhraseElsewhere).toBe(0)

        // ---- HISTORY 0: the action name only, no count ---------------------
        expect(history.absent).toBe(false)
        expect(history.name).toBe(ACTION)
        expect(history.description).toBe(ACTION)
        expect(history.name).not.toMatch(/\d/)

        // ---- ACTIVE 1: the count tracks again -------------------------------
        expect(active1.absent).toBe(false)
        expect(active1.name).toBe(countName(1))
        expect(active1.description).toBe(countName(1))
        expect(active1.badgePresent).toBe(true)
        expect(active1.badgeNodes === 0 || active1.badgeIgnored === true).toBe(true)
        expect(active1.countPhraseElsewhere).toBe(0)

        // ---- the icon never moves, in NORMAL motion mode -------------------
        expect(reducedMotion).toBe(false)
        expect(motion.length).toBeGreaterThan(2) // svg + paths, flame included
        for (const m of motion) {
          expect(m.animationName, `${m.tag}.${m.cls} animationName`).toBe('none')
          expect(m.animationDuration, `${m.tag}.${m.cls} animationDuration`).toBe('0s')
          // transition computed styles: no property change can ever move the
          // icon while every duration/delay is 0s
          expect(['all', 'none'], `${m.tag}.${m.cls} transitionProperty`).toContain(
            m.transitionProperty,
          )
          expect(m.transitionDuration, `${m.tag}.${m.cls} transitionDuration`).toBe('0s')
          expect(m.transitionDelay, `${m.tag}.${m.cls} transitionDelay`).toBe('0s')
        }
      } finally {
        cdp.close()
        launched.run.kill('SIGKILL')
        close()
      }
    },
    180000,
  )

  it.skipIf(chrome)('requires headless Chrome for AX measurement (NOT_RUN)', () => {
    expect(chrome).toBeTruthy()
  })
})
