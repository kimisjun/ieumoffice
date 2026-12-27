// U02R — canonical right-slot placement gate for the production rocket entry
// (AgentDockEntry) against the REAL Home ribbon, with anchoring, order,
// protection and honest reporting pinned.
//
// This replaces the obsolete left-slot placement gate (the rocket-left-of-
// assistant proposal of the earlier SPEC P1 round is retired: the placement
// direction of 2026-11-23 and DESIGN §3.1/§7 put the rocket IMMEDIATELY RIGHT
// of the existing AI assistant — `AI 도우미 | 로켓 | AI 도구 목록 ▾`).
//
// What this file pins:
//  1. PRODUCTION SLOT ONLY — the harness measures the rocket the REAL Ribbon
//     wires (agentDock prop → AgentDockEntry). There is no test-only proposal
//     any more, so `productionSlotWired` must be TRUE and any measurement is
//     actual placement verification.
//  2. CANONICAL ORDER — assistant first, the rocket immediately right of it,
//     the AI tool list immediately right of the rocket.
//  3. ANCHOR SEMANTICS — the rocket lives in the actual existing assistant's
//     OWNING ribbon group (found through the assistant, never "the first
//     group"), and the assistant is semantically the existing AI assistant
//     (the product's own i18n "open AI assistant" tooltip).
//  4. STABILITY — the assistant sits exactly where the pre-access baseline
//     puts it, continuing row controls never move (the four AI features moving
//     INTO the tool list is the approved §3.1 restructure), and the rocket
//     footprint (incl. badge overhang) covers no control.
//  5. PROTECTION — simulated failing samples (shifted control, overlapping
//     footprint, wrong anchor, wrong order, crowded neighbor, unfit slot,
//     understated width) MUST be caught by the gate. These run without a
//     browser, always.
//  6. HONEST WIDTHS — the reported widths reconcile (lane = clearances +
//     footprint decompose; footprint includes the badge overhang; deficit =
//     footprint − lane).
//  7. BOUNDED VIEWPORT SAMPLES — the measurement runs at a bounded list of
//     viewport widths and every sample is asserted.
//  8. LOCALIZED LABELS ON THE BUTTON — the rendered button accessible name is
//     the production Korean labels (agentDockStrings('ko')) merged with the
//     live count, never the English default; the visible badge is the
//     decorative echo of that count (aria-hidden, no label of its own).
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { copyFileSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'
import {
  evaluateLayoutGate,
  widthMismatches,
  type GateSample,
  type WidthReport,
} from './harness/agent-rocket-placement/gate'
import { agentDockStrings } from '../src/renderer/agent-dock/strings'

const here = dirname(fileURLToPath(import.meta.url))
const appsDocs = join(here, '..')
const repoRoot = join(appsDocs, '..', '..')
const scratch = join(process.env.TMPDIR ?? '/tmp', 'agent-rocket-placement')

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Google Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
]

/** bounded viewport samples — narrow-ish, default, wide (bounded on purpose:
 * every added width costs a full Chrome run; keep the list deliberate) */
const VIEWPORT_SAMPLES = [1024, 1280, 1600]

/** the production Korean labels (the labels pipeline the Ribbon wires) */
const KO = agentDockStrings('ko')
const EN_DEFAULT_OPEN_DOCK = 'Open the agent dock'

interface Rect {
  left: number
  right: number
  top: number
  bottom: number
}

interface PlacementResults {
  viewport: { width: number; height: number }
  /** the harness only ever measures the production slot (canonical) */
  productionSlotWired: boolean
  ribbonBody: Rect & { paddingLeft: number }
  anchor: {
    slotHostIsAssistantOwningGroup: boolean
    assistantIsLeadButtonOfOwningGroup: boolean
    assistantSemanticMatch: boolean
    assistantTip: string | null
    owningGroupIndex: number
  }
  order: {
    assistantIdx: number
    rocketIdx: number
    toolListIdx: number
    orderCanonical: boolean
  }
  assistant: Rect
  baselineAssistant: Rect
  assistantUnmoved: boolean
  toolList: Rect
  rocket: Rect
  badge: Rect | null
  rocketFootprint: Rect
  fitsBetweenNeighbors: boolean
  widths: WidthReport
  shiftedControls: Array<{ control: string; baseline: Rect; candidate: Rect }>
  overlapTargets: string[]
  labels: {
    buttonName: string | null
    buttonTitle: string | null
    badgeDecorative: boolean | null
    badgeText: string | null
  }
  /** present only when the harness could not measure (must never happen) */
  error?: string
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

/** build the harness bundle + page once (real product stylesheets copied verbatim) */
function prepareScratch(): void {
  if (prepared) return
  mkdirSync(scratch, { recursive: true })
  copyFileSync(join(appsDocs, 'src/renderer/styles.css'), join(scratch, 'styles.css'))
  copyFileSync(join(repoRoot, 'packages/ui/src/tokens.css'), join(scratch, 'tokens.css'))

  // esbuild CLI (its JS API refuses to run under vitest's jsdom globals)
  const esbuildBin = join(repoRoot, 'node_modules/.bin/esbuild')
  const build = spawnSync(
    esbuildBin,
    [
      join(here, 'harness/agent-rocket-placement/entry.tsx'),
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
    // renderer preload surface the modules touch at import time (test-only),
    // plus error capture so a silent bundle crash is diagnosable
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

async function measureInChrome(viewportWidth: number): Promise<PlacementResults> {
  prepareScratch()
  const { url, close } = await serve(scratch)
  const chrome = findChrome()
  if (!chrome) throw new Error('headless Chrome unavailable')
  // async spawn: spawnSync would block this process's event loop and the
  // http server above could never answer Chrome's requests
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
      `--user-data-dir=${join(scratch, `chrome-profile-${viewportWidth}`)}`,
      `--window-size=${viewportWidth},900`,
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
  const match = dom.match(/<pre id="placement-results">([\s\S]*?)<\/pre>/)
  if (!match) {
    const errs = dom.match(/<pre id="js-errors">([\s\S]*?)<\/pre>/)
    throw new Error(
      `harness produced no measurement (chrome exit ${status}); js errors: ${
        errs ? errs[1] : 'none captured'
      }; dom tail: ${dom.slice(-2000)}`,
    )
  }
  return JSON.parse(match[1]) as PlacementResults
}

const chrome = findChrome()

describe('U02R — canonical right rocket slot against the Home ribbon (real browser)', () => {
  it.runIf(chrome)(
    'the production rocket sits immediately RIGHT of the AI assistant, before the AI tool list',
    async () => {
      const samples: PlacementResults[] = []
      for (const width of VIEWPORT_SAMPLES) {
        samples.push(await measureInChrome(width))
      }
      // declared total must match what was actually measured
      expect(samples.length).toBe(VIEWPORT_SAMPLES.length)

      for (const r of samples) {
        // every sample really ran at its bounded viewport width
        expect(r.viewport.width).toBe(VIEWPORT_SAMPLES[samples.indexOf(r)])
        console.log(
          JSON.stringify(
            {
              viewport: r.viewport,
              productionSlotWired: r.productionSlotWired,
              order: r.order,
              widths: r.widths,
              fitsBetweenNeighbors: r.fitsBetweenNeighbors,
              anchor: r.anchor,
              assistantUnmoved: r.assistantUnmoved,
              shiftedControls: r.shiftedControls.length,
              overlapTargets: r.overlapTargets,
              labels: r.labels,
            },
            null,
            1,
          ),
        )

        // (1) PRODUCTION SLOT ONLY: the canonical slot is the wired one —
        // there is no candidate measurement any more
        expect(r.error).toBeUndefined()
        expect(r.productionSlotWired).toBe(true)

        // (2) CANONICAL ORDER: AI 도우미 | 로켓 | AI 도구 목록 ▾
        expect(r.order.orderCanonical).toBe(true)
        expect(r.order.rocketIdx).toBe(r.order.assistantIdx + 1)
        expect(r.order.toolListIdx).toBe(r.order.rocketIdx + 1)

        // (3) ANCHOR SEMANTICS: the assistant's own group, its lead button,
        // semantically the existing AI assistant
        expect(r.anchor.assistantSemanticMatch).toBe(true)
        expect(r.anchor.assistantTip).toBeTruthy()
        expect(r.anchor.slotHostIsAssistantOwningGroup).toBe(true)
        expect(r.anchor.assistantIsLeadButtonOfOwningGroup).toBe(true)

        // (4) STABILITY: the assistant is where the baseline puts it, no
        // continuing row control moved, nothing under the footprint
        expect(r.assistantUnmoved).toBe(true)
        expect(r.shiftedControls).toEqual([])
        expect(r.overlapTargets).toEqual([])

        // the gate judges the real measurement — and it must genuinely fit
        const sample: GateSample = {
          anchor: {
            slotHostIsAssistantOwningGroup: r.anchor.slotHostIsAssistantOwningGroup,
            assistantIsLeadButtonOfOwningGroup: r.anchor.assistantIsLeadButtonOfOwningGroup,
            assistantSemanticMatch: r.anchor.assistantSemanticMatch,
          },
          orderCanonical: r.order.orderCanonical,
          assistantUnmoved: r.assistantUnmoved,
          shiftedControls: r.shiftedControls,
          overlapTargets: r.overlapTargets,
          rocketFootprint: r.rocketFootprint,
          assistant: r.assistant,
          toolList: r.toolList,
          fitsBetweenNeighbors: r.fitsBetweenNeighbors,
        }
        expect(evaluateLayoutGate(sample).violations).toEqual([])
        expect(r.fitsBetweenNeighbors).toBe(true)

        // (6) HONEST WIDTHS: the printed numbers reconcile
        expect(widthMismatches(r.widths)).toEqual([])
        expect(r.widths.lane).toBeCloseTo(r.toolList.left - r.assistant.right, 1)
        expect(r.widths.footprint).toBeCloseTo(r.rocketFootprint.right - r.rocketFootprint.left, 1)
        // the footprint honestly includes the badge overhang beyond the button
        expect(r.widths.badgeOverhang.right).toBeGreaterThan(0)
        expect(r.widths.footprint).toBeGreaterThan(r.widths.rocketButton)

        // (8) LOCALIZED LABELS: the accessible name is the production Korean
        // labels merged with the live count (2 here), not the English default;
        // the visible badge is decorative with no label of its own
        expect(r.labels.buttonName).toBe(`${KO.openDock}, ${KO.activeBadge(2)}`)
        expect(r.labels.buttonName).not.toBe(EN_DEFAULT_OPEN_DOCK)
        expect(r.labels.buttonTitle).toBe(r.labels.buttonName)
        expect(r.labels.badgeDecorative).toBe(true)
        expect(r.labels.badgeText).toBe('2')
      }
    },
    180000,
  )

  it.skipIf(chrome)('requires headless Chrome for pixel measurement (NOT_RUN)', () => {
    expect(chrome).toBeTruthy()
  })
})

describe('layout gate protection — simulated failures must be caught (pure, no browser)', () => {
  const good: GateSample = {
    anchor: {
      slotHostIsAssistantOwningGroup: true,
      assistantIsLeadButtonOfOwningGroup: true,
      assistantSemanticMatch: true,
    },
    orderCanonical: true,
    assistantUnmoved: true,
    shiftedControls: [],
    overlapTargets: [],
    // canonical right slot: footprint between the assistant and the tool list
    rocketFootprint: { left: 80, right: 126, top: 8, bottom: 44 },
    assistant: { left: 16, right: 68, top: 0, bottom: 60 },
    toolList: { left: 140, right: 220, top: 0, bottom: 60 },
    fitsBetweenNeighbors: true,
  }

  it('accepts a good canonical sample', () => {
    expect(evaluateLayoutGate(good).violations).toEqual([])
  })

  it('catches a simulated shifted control', () => {
    const verdict = evaluateLayoutGate({
      ...good,
      shiftedControls: [{ control: 'AI 도우미' }],
    })
    expect(verdict.ok).toBe(false)
    expect(verdict.violations).toContain('shift')
  })

  it('catches a simulated overlap with an existing control', () => {
    const verdict = evaluateLayoutGate({
      ...good,
      overlapTargets: ['AI 도구 목록'],
    })
    expect(verdict.ok).toBe(false)
    expect(verdict.violations).toContain('overlap')
  })

  it('catches an assistant that moved from its baseline slot', () => {
    const verdict = evaluateLayoutGate({ ...good, assistantUnmoved: false })
    expect(verdict.ok).toBe(false)
    expect(verdict.violations).toContain('assistant-moved')
  })

  it('catches the wrong DESIGN §3.1 order', () => {
    const verdict = evaluateLayoutGate({ ...good, orderCanonical: false })
    expect(verdict.ok).toBe(false)
    expect(verdict.violations).toContain('order')
  })

  it('catches a footprint that crowds the assistant or the tool list', () => {
    const crowdAssistant = evaluateLayoutGate({
      ...good,
      rocketFootprint: { left: 66, right: 112, top: 8, bottom: 44 },
    })
    const crowdToolList = evaluateLayoutGate({
      ...good,
      rocketFootprint: { left: 92, right: 139, top: 8, bottom: 44 },
    })
    expect(crowdAssistant.violations).toContain('clearance-assistant')
    expect(crowdToolList.violations).toContain('clearance-tool-list')
  })

  it('catches a slot anchored to the wrong group / non-lead button / wrong element', () => {
    const wrongGroup = evaluateLayoutGate({
      ...good,
      anchor: { ...good.anchor, slotHostIsAssistantOwningGroup: false },
    })
    const wrongButton = evaluateLayoutGate({
      ...good,
      anchor: { ...good.anchor, assistantIsLeadButtonOfOwningGroup: false },
    })
    const wrongSemantic = evaluateLayoutGate({
      ...good,
      anchor: { ...good.anchor, assistantSemanticMatch: false },
    })
    for (const verdict of [wrongGroup, wrongButton, wrongSemantic]) {
      expect(verdict.ok).toBe(false)
    }
    expect(wrongGroup.violations).toContain('anchor-owning-group')
    expect(wrongButton.violations).toContain('anchor-lead-button')
    expect(wrongSemantic.violations).toContain('anchor-semantic')
  })

  it('a production slot that does not fit must fail, one that fits passes', () => {
    const unfit = evaluateLayoutGate({ ...good, fitsBetweenNeighbors: false })
    expect(unfit.ok).toBe(false)
    expect(unfit.violations).toContain('unfit-slot')
    expect(evaluateLayoutGate(good).violations).toEqual([])
  })
})

describe('honest width reporting — simulated understatement must be caught (pure)', () => {
  // a coherent report: 80px lane = 20 clearance + 46 footprint + 14 clearance
  const honest: WidthReport = {
    lane: 80,
    clearanceLeft: 20,
    clearanceRight: 14,
    rocketButton: 40,
    icon: 21,
    badgeOverhang: { left: -11, right: 6, top: 6 },
    footprint: 46,
    deficit: -34,
    clipsRightOfBodyPx: 0,
  }

  it('accepts the reconciling report (46px footprint in an 80px gap)', () => {
    expect(widthMismatches(honest)).toEqual([])
  })

  it('catches a footprint that ignores the badge overhang', () => {
    expect(widthMismatches({ ...honest, footprint: 40, deficit: -40 })).toContain(
      'badge-overhang-ignored',
    )
  })

  it('catches a deficit that does not equal footprint − lane', () => {
    expect(widthMismatches({ ...honest, deficit: -30 })).toContain('deficit-mismatch')
  })

  it('catches a lane that does not decompose', () => {
    expect(widthMismatches({ ...honest, clearanceLeft: 26, deficit: -34 })).toContain(
      'lane-not-decomposed',
    )
  })

  it('catches clipping reported without a deficit', () => {
    expect(
      widthMismatches({
        ...honest,
        lane: 50,
        clearanceLeft: 2,
        clearanceRight: 2,
        deficit: -4,
        clipsRightOfBodyPx: 36,
      }),
    ).toContain('clip-without-deficit')
  })
})
