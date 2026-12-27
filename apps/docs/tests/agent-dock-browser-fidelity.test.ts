/**
 * U02R — browser fidelity for the real Ribbon and the dock's draft/scroll
 * survival (real headless Chrome over an isolated harness page; the installed
 * app is never launched).
 *
 * What jsdom cannot prove, this pins in a real browser against the REAL
 * components and the REAL product stylesheets:
 *  - the armed Home ribbon renders the canonical right slot
 *    (`AI 도우미 | 로켓 | AI 도구 목록 ▾`) with genuine gaps and the production
 *    Korean labels,
 *  - switching the dock between the assistant and an agent tab NEVER remounts
 *    the assistant body: the same input node survives with the user's
 *    half-typed draft, and the transcript's real scroll offset survives —
 *    hidden by `visibility` only, because `display: none` resets scroll in
 *    real Chrome.
 */
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { copyFileSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'
import { agentDockStrings } from '../src/renderer/agent-dock/strings'

const here = dirname(fileURLToPath(import.meta.url))
const appsDocs = join(here, '..')
const repoRoot = join(appsDocs, '..', '..')
const scratch = join(process.env.TMPDIR ?? '/tmp', 'agent-dock-browser-fidelity')

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Google Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
]

const KO = agentDockStrings('ko')

interface FidelityResults {
  ribbon: {
    error?: string
    orderCanonical?: boolean
    assistantIdx?: number
    rocketIdx?: number
    toolListIdx?: number
    gapAssistantToRocket?: number
    gapRocketToToolList?: number
    buttonName?: string | null
  }
  dock: {
    sameInputNode: boolean
    draftValue: string | null
    scrollTopBeforeSwitch: number
    scrollTopWhileAgent: number
    scrollTopAfterSwitch: number
    assistantVisibilityWhileAgent: string
    assistantDisplayWhileAgent: string
    singleVisibleBody: number
  }
}

function findChrome(): string | null {
  return CHROME_CANDIDATES.find((p) => existsSync(p)) ?? null
}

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

let prepared = false

function prepareScratch(): void {
  if (prepared) return
  mkdirSync(scratch, { recursive: true })
  copyFileSync(join(appsDocs, 'src/renderer/styles.css'), join(scratch, 'styles.css'))
  copyFileSync(join(repoRoot, 'packages/ui/src/tokens.css'), join(scratch, 'tokens.css'))

  const esbuildBin = join(repoRoot, 'node_modules/.bin/esbuild')
  const build = spawnSync(
    esbuildBin,
    [
      join(here, 'harness/agent-dock-browser-fidelity/entry.tsx'),
      '--bundle',
      `--outfile=${join(scratch, 'bundle.js')}`,
      '--format=iife',
      '--target=chrome110',
      '--jsx=automatic',
      `--tsconfig=${join(appsDocs, 'tsconfig.json')}`,
      '--loader:.png=dataurl',
      '--loader:.svg=dataurl',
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
window.desktop = new Proxy({}, { get: () => () => Promise.resolve(undefined) });
window.addEventListener('load', () => setTimeout(() => {
  const pre = document.createElement('pre');
  pre.id = 'js-errors';
  pre.textContent = JSON.stringify(window.__errors);
  document.body.appendChild(pre);
}, 4000));
`,
  )
  writeFileSync(
    join(scratch, 'index.html'),
    `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="tokens.css">
<link rel="stylesheet" href="styles.css">
<link rel="stylesheet" href="bundle.css">
<style>
  body { margin: 0; }
</style>
<script src="stub.js"></script>
<script src="bundle.js"></script>
</head><body></body></html>`,
  )
  prepared = true
}

async function measureInChrome(): Promise<FidelityResults> {
  prepareScratch()
  const { url, close } = await serve(scratch)
  const chrome = findChrome()
  if (!chrome) throw new Error('headless Chrome unavailable')
  const { spawn } = await import('node:child_process')
  const run = spawn(
    chrome,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--force-prefers-reduced-motion',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${join(scratch, 'chrome-profile')}`,
      '--window-size=1280,900',
      '--virtual-time-budget=8000',
      '--dump-dom',
      url,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let stdout = ''
  let stderr = ''
  run.stdout.on('data', (d) => (stdout += String(d)))
  run.stderr.on('data', (d) => (stderr += String(d)))
  const status: number = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      run.kill('SIGKILL')
      reject(new Error(`chrome timed out; stderr: ${stderr.slice(-800)}`))
    }, 60000)
    run.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    run.on('exit', (code) => {
      clearTimeout(timer)
      resolve(code ?? -1)
    })
  })
  close()
  const dom = stdout
  const match = dom.match(/<pre id="fidelity-results">([\s\S]*?)<\/pre>/)
  if (!match) {
    const errs = dom.match(/<pre id="js-errors">([\s\S]*?)<\/pre>/)
    throw new Error(
      `harness produced no measurement (chrome exit ${status}); js errors: ${
        errs ? errs[1] : 'none captured'
      }; dom tail: ${dom.slice(-2000)}`,
    )
  }
  return JSON.parse(match[1]) as FidelityResults
}

const chrome = findChrome()

describe('U02R — real-Ribbon right slot and dock draft/scroll survival (real browser)', () => {
  it.runIf(chrome)(
    'the real ribbon keeps the canonical right slot and the real draft/scroll survives subject switches',
    async () => {
      const r = await measureInChrome()
      console.log(JSON.stringify(r, null, 1))

      // ---- real Ribbon: canonical order with genuine gaps ------------------
      expect(r.ribbon.error).toBeUndefined()
      expect(r.ribbon.orderCanonical).toBe(true)
      expect(r.ribbon.gapAssistantToRocket!).toBeGreaterThanOrEqual(2)
      expect(r.ribbon.gapRocketToToolList!).toBeGreaterThanOrEqual(2)
      // the production label pipeline (Korean, live count merged)
      expect(r.ribbon.buttonName).toBe(`${KO.openDock}, ${KO.activeBadge(1)}`)

      // ---- dock draft/scroll survival in a REAL browser --------------------
      // the assistant body is never remounted: same DOM node, same draft
      expect(r.dock.sameInputNode).toBe(true)
      expect(r.dock.draftValue).toBe('a half-typed draft the user must not lose')
      // real scroll offsets survive the switch (visibility only — a display:
      // none anywhere would zero these in real Chrome)
      expect(r.dock.scrollTopBeforeSwitch).toBe(120)
      expect(r.dock.scrollTopWhileAgent).toBe(120)
      expect(r.dock.scrollTopAfterSwitch).toBe(120)
      // the hidden host is hidden by visibility, never display:none
      expect(r.dock.assistantVisibilityWhileAgent).toBe('hidden')
      expect(r.dock.assistantDisplayWhileAgent).not.toBe('none')
      // one agent pane at a time
      expect(r.dock.singleVisibleBody).toBe(1)
    },
    120000,
  )

  it.skipIf(chrome)('requires headless Chrome for browser fidelity (NOT_RUN)', () => {
    expect(chrome).toBeTruthy()
  })
})
