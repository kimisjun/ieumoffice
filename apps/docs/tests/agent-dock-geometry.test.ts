// U02 — DESIGN §4–5 collapsed dock behavior against REAL Chromium geometry.
//
// What this file pins:
//  1. HEIGHTS (§4.2, totals include the AI assistant): totals ≤5 divide the
//     rail's available height EQUALLY by the current total; totals ≥6 keep
//     every tab at the 5-tab height (1/5 of the rail), pin the assistant at
//     the top 1/5, and scroll ONLY the agent tabs in the lower 4/5 — each
//     1/5 of the rail. Verified at totals 1/2/3/5/6/8 plus the preserved
//     agents-only contract (6 agent tabs, no assistant).
//  2. SCROLL/PINNED: scrolling the agent region moves the agent tabs and
//     never the assistant; first-access order survives.
//  3. IN-PLACE SWITCHING (§5): one pane, its DOM node survives a selection
//     change (never closed and reopened).
//  4. KEYBOARD + MOTION (§5.1/§8): real focus movement across assistant +
//     agents; the §5.1 visual transitions must be REAL in the normal media
//     context — the tab selection highlight transitions and the pane content
//     fades in, verified as computed styles AND as motions the browser really
//     creates on a live selection switch (element.getAnimations()). Under
//     prefers-reduced-motion NOTHING may move. Durations/courses stay tunable
//     (§9) — no fixed time is asserted, and this measures the component's own
//     dock area only (no full-app width claim; the fold/unfold width
//     transition stays out of this lane).
//  5. CROSSING (§4.2): a live 5↔6 count crossing keeps keyboard focus and
//     DOM identity (tabs, the one pane, its content body), order unchanged.
//  6. GATE PROTECTION: every violation code of the pure gate
//     (tests/harness/agent-dock-geometry/gate.ts) is reachable via simulated
//     bad samples — the gate runs without a browser, always.
//
// Fractions only: the judge compares measured pixels against rail-derived
// fractions (subpixel tolerance), never against invented pixel constants
// (§9 keeps actual pixel values open).
import { describe, expect, it } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { copyFileSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'
import {
  evaluateDockCrossing,
  evaluateDockGeometry,
  evaluateDockMotion,
  evaluateDockScroll,
  type DockGeometrySample,
  type DockRect,
  type DockTabSample,
} from './harness/agent-dock-geometry/gate'

const here = dirname(fileURLToPath(import.meta.url))
const appsDocs = join(here, '..')
const repoRoot = join(appsDocs, '..', '..')
const scratch = join(process.env.TMPDIR ?? '/tmp', 'agent-dock-geometry')

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
]

const EVEN_CASE_KEYS = [
  'total-1-assistant-only',
  'total-1-agent-only',
  'total-2',
  'total-3',
  'total-5',
] as const
const SCROLL_CASE_KEYS = ['total-6', 'total-8', 'legacy-agents-only-6'] as const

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
      join(here, 'harness/agent-dock-geometry/entry.tsx'),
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
    // error capture so a silent bundle crash is diagnosable
    `window.__errors = [];
window.addEventListener('error', (e) => window.__errors.push(String((e.error && e.error.stack) || e.message)));
window.addEventListener('unhandledrejection', (e) => window.__errors.push('rejection: ' + String((e.reason && e.reason.stack) || e.reason)));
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
<style>
  body { margin: 0; background: #fff; }
</style>
<script src="stub.js"></script>
<script src="bundle.js"></script>
</head><body></body></html>`,
  )
  prepared = true
}

interface GeometryResults {
  cases: Record<
    string,
    {
      total: number
      mode: 'even' | 'scroll'
      assistantAttr: string
      rail: DockRect
      tabs: DockTabSample[]
      agentRegion: DockRect | null
      agentWrapper: { display: string } | null
    }
  >
  scroll: Record<string, Parameters<typeof evaluateDockScroll>[0]>
  switching: {
    paneCounts: number[]
    samePaneNode: boolean
    textAssistant: string | null
    textAgent: string | null
    textBack: string | null
  }
  keyboard: { focusBefore: string | null; focusAfter: string | null; tabIds: (string | null)[] }
  motion: Parameters<typeof evaluateDockMotion>[0]
  crossing: Parameters<typeof evaluateDockCrossing>[0]
  asked: string[]
  error?: string
}

type MediaMode = 'normal' | 'reduced'

const cached: Record<MediaMode, GeometryResults | null> = { normal: null, reduced: null }

/**
 * ONE bounded Chrome run per media context measures every case (the page
 * mounts them all). 'reduced' runs Chrome with --force-prefers-reduced-motion
 * so the page's own matchMedia sees the system preference — the evidence is
 * the component's real computed styles and created motions in that context.
 */
async function measureInChrome(mode: MediaMode): Promise<GeometryResults> {
  if (cached[mode]) return cached[mode]!
  prepareScratch()
  const { url, close } = await serve(scratch)
  const chrome = findChrome()
  if (!chrome) throw new Error('headless Chrome unavailable')
  const run = spawn(
    chrome,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      ...(mode === 'reduced' ? ['--force-prefers-reduced-motion'] : []),
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${join(scratch, `chrome-profile-${mode}`)}`,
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
  const match = dom.match(/<pre id="geometry-results">([\s\S]*?)<\/pre>/)
  if (!match) {
    const errs = dom.match(/<pre id="js-errors">([\s\S]*?)<\/pre>/)
    throw new Error(
      `harness produced no measurement (chrome exit ${status}); js errors: ${
        errs ? errs[1] : 'none captured'
      }; dom tail: ${dom.slice(-2000)}`,
    )
  }
  cached[mode] = JSON.parse(match[1]) as GeometryResults
  return cached[mode]!
}

const chrome = findChrome()

describe('U02 — collapsed dock geometry in real Chrome (DESIGN §4.2)', () => {
  it.runIf(chrome)(
    'totals 1–5 (assistant incl.): the rail’s available height divides equally per tab',
    async () => {
      const results = await measureInChrome('normal')
      expect(results.error).toBeUndefined()
      // declared totals must match what was actually measured
      expect(Object.keys(results.cases).length).toBe(11)
      for (const key of EVEN_CASE_KEYS) {
        const sample = results.cases[key]!
        expect(sample.mode).toBe('even')
        expect(sample.total).toBe(sample.tabs.length)
        // even mode has no scroll region: the wrapper generates no box
        expect(sample.agentWrapper?.display).toBe('contents')
        expect(sample.agentRegion).toBeNull()
        // honest numbers: measured tab heights vs the equal share
        const railH = sample.rail.bottom - sample.rail.top
        console.log(
          JSON.stringify({
            key,
            total: sample.total,
            railH,
            share: railH / sample.total,
            tabHeights: sample.tabs.map((t) => Math.round((t.rect.bottom - t.rect.top) * 100) / 100),
          }),
        )
        expect(evaluateDockGeometry(sample).violations).toEqual([])
      }
    },
    180000,
  )

  it.runIf(chrome)(
    'totals 6+: assistant pinned at the top 1/5, agent region 4/5, every tab 1/5 of the rail',
    async () => {
      const results = await measureInChrome('normal')
      for (const key of SCROLL_CASE_KEYS) {
        const sample = results.cases[key]!
        expect(sample.mode).toBe('scroll')
        expect(sample.total).toBe(sample.tabs.length)
        // scroll mode: the agent region is a real, scrollable box
        expect(sample.agentWrapper?.display).toBe('flex')
        expect(sample.agentRegion).not.toBeNull()
        const railH = sample.rail.bottom - sample.rail.top
        console.log(
          JSON.stringify({
            key,
            total: sample.total,
            railH,
            fifth: railH / 5,
            tabHeights: sample.tabs.map((t) => Math.round((t.rect.bottom - t.rect.top) * 100) / 100),
            regionH: sample.agentRegion
              ? Math.round((sample.agentRegion.bottom - sample.agentRegion.top) * 100) / 100
              : null,
          }),
        )
        expect(evaluateDockGeometry(sample).violations).toEqual([])
      }
    },
    180000,
  )

  it.runIf(chrome)(
    'scrolling moves only the agent tabs — the assistant stays pinned, first-access order survives',
    async () => {
      const results = await measureInChrome('normal')
      // declared total must match what was actually measured
      expect(Object.keys(results.scroll).length).toBe(SCROLL_CASE_KEYS.length)
      for (const key of SCROLL_CASE_KEYS) {
        const sample = results.scroll[key]!
        console.log(JSON.stringify({ key, scroll: sample.region }))
        expect(evaluateDockScroll(sample).violations).toEqual([])
        // the agents really moved while the assistant stood still
        expect(sample.firstAgent.after.top).toBeLessThan(sample.firstAgent.before.top)
        if (sample.assistant) {
          expect(sample.assistant.after).toEqual(sample.assistant.before)
        }
      }
    },
    180000,
  )

  it.runIf(chrome)(
    'one pane switches in place (§5) and keyboard focus moves for real (§8)',
    async () => {
      const results = await measureInChrome('normal')
      const { switching, keyboard, asked } = results
      // §5: exactly one pane, its node never closed and reopened
      expect(switching.samePaneNode).toBe(true)
      expect(switching.paneCounts).toEqual([1, 1, 1])
      expect(switching.textAssistant).toContain('AI 도우미')
      expect(switching.textAgent).toContain('Agent 3')
      expect(switching.textBack).toBe(switching.textAssistant)
      // §8: real focus moves across the assistant/agent ring; the press asks
      // the caller once (never self-selects)
      expect(keyboard.focusBefore).toBe('assistant')
      expect(keyboard.focusAfter).toBe('a1')
      expect(asked[asked.length - 1]).toBe('a1')
    },
    180000,
  )

  it.runIf(chrome)(
    '§5.1 normal motion: the tab selection highlight transitions and the content fades in — for real',
    async () => {
      const results = await measureInChrome('normal')
      const { motion } = results
      // the page really ran in the normal media context
      expect(motion.media).toBe('normal')
      console.log(
        JSON.stringify({
          media: motion.media,
          active: motion.active,
          elements: motion.elements.filter((e) => e.role !== 'other'),
        }),
      )
      // computed styles AND browser-created motions on a live selection
      // switch (gate: selection-transition-* / content-transition-*)
      expect(evaluateDockMotion(motion).violations).toEqual([])
    },
    180000,
  )

  it.runIf(chrome)(
    '§5.1 reduced motion: nothing moves under prefers-reduced-motion',
    async () => {
      const reduced = await measureInChrome('reduced')
      const { motion } = reduced
      // sanity: the emulation really applied (the page's own matchMedia)
      expect(motion.media).toBe('reduced')
      console.log(
        JSON.stringify({ media: motion.media, active: motion.active, durations: motion.elements.map((e) => e.transitionDuration) }),
      )
      expect(evaluateDockMotion(motion).violations).toEqual([])
    },
    180000,
  )

  it.runIf(chrome)(
    '§4.2 live 5↔6 crossing: keyboard focus and DOM identity survive the count flips',
    async () => {
      const results = await measureInChrome('normal')
      const { crossing } = results
      console.log(JSON.stringify({ focusBefore: crossing.focusBefore, steps: crossing.steps }))
      expect(evaluateDockCrossing(crossing).violations).toEqual([])
    },
    180000,
  )

  it.skipIf(chrome)('requires headless Chrome for pixel measurement (NOT_RUN)', () => {
    expect(chrome).toBeTruthy()
  })
})

// ---------------------------------------------------------------------------
// gate protection — simulated failures must be caught (pure, no browser)
// ---------------------------------------------------------------------------
const rect = (top: number, h: number): DockRect => ({ left: 0, right: 200, top, bottom: top + h })

/** mutable sample for the protection tests (the judge takes readonly) */
type MutableSample = Omit<DockGeometrySample, 'tabs'> & { tabs: DockTabSample[] }

function evenSample(total: number, share = 100): MutableSample {
  return {
    total,
    mode: 'even',
    rail: rect(0, total * share),
    tabs: Array.from({ length: total }, (_, i) => ({
      id: `t${i}`,
      kind: (i === 0 ? 'assistant' : 'agent') as DockTabSample['kind'],
      rect: rect(i * share, share),
    })),
    agentRegion: null,
  }
}

function scrollSample(total: number, fifth = 60): MutableSample {
  const tabs: DockTabSample[] = [
    { id: 'assistant', kind: 'assistant', rect: rect(0, fifth) },
    ...Array.from({ length: total - 1 }, (_, i) => ({
      id: `a${i}`,
      kind: 'agent' as const,
      rect: rect(fifth + i * fifth, fifth),
    })),
  ]
  return {
    total,
    mode: 'scroll',
    rail: rect(0, fifth * 5),
    tabs,
    agentRegion: rect(fifth, fifth * 4),
  }
}

describe('geometry gate protection — simulated failures must be caught (pure)', () => {
  it('accepts good even and scroll samples', () => {
    expect(evaluateDockGeometry(evenSample(3)).violations).toEqual([])
    expect(evaluateDockGeometry(evenSample(1)).violations).toEqual([])
    expect(evaluateDockGeometry(scrollSample(6)).violations).toEqual([])
    expect(evaluateDockGeometry(scrollSample(8)).violations).toEqual([])
  })

  it('catches count, assistant placement, order, containment and overlap violations', () => {
    expect(evaluateDockGeometry({ ...evenSample(3), total: 4 }).violations).toContain(
      'count-mismatch',
    )
    const swapped = evenSample(3)
    swapped.tabs = [swapped.tabs[1]!, swapped.tabs[0]!, swapped.tabs[2]!]
    expect(evaluateDockGeometry(swapped).violations).toContain('geometric-order')
    const wrongFirst = evenSample(3)
    wrongFirst.tabs = wrongFirst.tabs.map((t, i) => ({ ...t, kind: i === 0 ? 'agent' : t.kind }))
    wrongFirst.tabs[1] = { ...wrongFirst.tabs[1]!, kind: 'assistant' }
    expect(evaluateDockGeometry(wrongFirst).violations).toContain('assistant-not-first')
    const wide = evenSample(3)
    wide.tabs[0] = { ...wide.tabs[0]!, rect: { left: -10, right: 200, top: 0, bottom: 100 } }
    expect(evaluateDockGeometry(wide).violations).toContain('outside-rail')
    const overlapping = evenSample(3)
    overlapping.tabs[1] = { ...overlapping.tabs[1]!, rect: rect(50, 100) }
    expect(evaluateDockGeometry(overlapping).violations).toContain('overlap')
  })

  it('catches uneven division, broken tiling and an unexpected scroll region in even mode', () => {
    const uneven = evenSample(3)
    uneven.tabs[2] = { ...uneven.tabs[2]!, rect: rect(200, 90) }
    expect(evaluateDockGeometry(uneven).violations).toContain('height-not-equal-share')
    const gapped = evenSample(3)
    gapped.tabs[2] = { ...gapped.tabs[2]!, rect: rect(210, 90) }
    expect(evaluateDockGeometry(gapped).violations).toContain('even-tiles')
    expect(
      evaluateDockGeometry({ ...evenSample(3), agentRegion: rect(0, 300) }).violations,
    ).toContain('even-must-not-scroll')
  })

  it('catches wrong fifth heights, an unpinned assistant and scroll-region violations', () => {
    const short = scrollSample(6)
    short.tabs[5] = { ...short.tabs[5]!, rect: rect(300, 50) }
    expect(evaluateDockGeometry(short).violations).toContain('height-not-fifth')
    const floated = scrollSample(6)
    floated.tabs[0] = { ...floated.tabs[0]!, rect: rect(60, 60) }
    expect(evaluateDockGeometry(floated).violations).toContain('assistant-not-pinned')
    expect(evaluateDockGeometry({ ...scrollSample(6), agentRegion: null }).violations).toContain(
      'agent-region-missing',
    )
    const smallRegion = scrollSample(6)
    smallRegion.agentRegion = rect(60, 180)
    expect(evaluateDockGeometry(smallRegion).violations).toContain('agent-region-size')
    const wrongTop = scrollSample(6)
    wrongTop.agentRegion = rect(70, 240)
    expect(evaluateDockGeometry(wrongTop).violations).toContain('agent-region-top')
    const untiled = scrollSample(6)
    untiled.tabs[1] = { ...untiled.tabs[1]!, rect: rect(130, 60) }
    expect(evaluateDockGeometry(untiled).violations).toContain('agents-not-region-tiled')
  })

  it('accepts an agents-only scroll sample (nothing pinned, region = whole rail)', () => {
    const fifth = 60
    const sample: DockGeometrySample = {
      total: 6,
      mode: 'scroll',
      rail: rect(0, fifth * 5),
      tabs: Array.from({ length: 6 }, (_, i) => ({
        id: `a${i}`,
        kind: 'agent' as const,
        rect: rect(i * fifth, fifth),
      })),
      agentRegion: rect(0, fifth * 5),
    }
    expect(evaluateDockGeometry(sample).violations).toEqual([])
  })
})

describe('scroll gate protection — simulated failures must be caught (pure)', () => {
  const good = {
    assistant: { before: rect(0, 60), after: rect(0, 60) },
    firstAgent: { before: rect(60, 60), after: rect(0, 60) },
    region: { scrollTop: 60, scrollHeight: 300, clientHeight: 240 },
    orderBefore: ['assistant', 'a0', 'a1', 'a2', 'a3', 'a4'],
    orderAfter: ['assistant', 'a0', 'a1', 'a2', 'a3', 'a4'],
  }

  it('accepts a good sample', () => {
    expect(evaluateDockScroll(good).violations).toEqual([])
  })

  it('catches a moved assistant, stuck agents, a non-scrolling region and a changed order', () => {
    expect(
      evaluateDockScroll({ ...good, assistant: { before: rect(0, 60), after: rect(60, 60) } })
        .violations,
    ).toContain('assistant-moved')
    expect(
      evaluateDockScroll({ ...good, firstAgent: { before: rect(60, 60), after: rect(60, 60) } })
        .violations,
    ).toContain('agents-did-not-scroll')
    expect(
      evaluateDockScroll({ ...good, region: { scrollTop: 60, scrollHeight: 240, clientHeight: 240 } })
        .violations,
    ).toContain('region-not-scrollable')
    expect(
      evaluateDockScroll({ ...good, region: { scrollTop: 0, scrollHeight: 300, clientHeight: 240 } })
        .violations,
    ).toContain('region-not-scrolled')
    expect(
      evaluateDockScroll({ ...good, orderAfter: ['assistant', 'a1', 'a0', 'a2', 'a3', 'a4'] })
        .violations,
    ).toContain('order-changed')
  })
})

// -----------------------------------------------------------------------
// motion gate protection — the §5.1 checks must themselves be checkable
// (pure, no browser): normal requires REAL transitions, reduced forbids
// every trace of motion, and each violation code is reachable.
// -----------------------------------------------------------------------
import type {
  DockCrossingSample,
  DockCrossingStep,
  DockMotionSample,
} from './harness/agent-dock-geometry/gate'

const normalMotion: DockMotionSample = {
  media: 'normal',
  elements: [
    {
      tag: 'button',
      role: 'tab',
      transitionProperty: 'background-color',
      transitionDuration: '0.15s',
      animationName: 'none',
      animationDuration: '0s',
    },
    {
      tag: 'div',
      role: 'pane-body',
      transitionProperty: 'none',
      transitionDuration: '0s',
      animationName: 'agent-dock-pane-in',
      animationDuration: '0.15s',
    },
    {
      tag: 'section',
      role: 'other',
      transitionProperty: 'none',
      transitionDuration: '0s',
      animationName: 'none',
      animationDuration: '0s',
    },
  ],
  active: [
    { role: 'tab', kind: 'transition', name: 'background-color', durationMs: 150 },
    { role: 'pane-body', kind: 'animation', name: 'agent-dock-pane-in', durationMs: 150 },
  ],
}

const reducedMotion: DockMotionSample = {
  media: 'reduced',
  elements: [
    {
      tag: 'button',
      role: 'tab',
      transitionProperty: 'background-color',
      transitionDuration: '0s',
      animationName: 'none',
      animationDuration: '0s',
    },
    {
      tag: 'div',
      role: 'pane-body',
      transitionProperty: 'none',
      transitionDuration: '0s',
      animationName: 'none',
      animationDuration: '0s',
    },
  ],
  active: [],
}

describe('motion gate protection — the §5.1 checks must themselves be checkable (pure)', () => {
  it('accepts a normal sample with real selection + content motion', () => {
    expect(evaluateDockMotion(normalMotion).violations).toEqual([])
  })

  it('accepts a reduced sample where nothing moves (0s durations, no animations)', () => {
    expect(evaluateDockMotion(reducedMotion).violations).toEqual([])
    // a declared-but-zero-duration animation is also no motion
    expect(
      evaluateDockMotion({
        ...reducedMotion,
        elements: [
          {
            tag: 'div',
            role: 'pane-body',
            transitionProperty: 'none',
            transitionDuration: '0s',
            animationName: 'agent-dock-pane-in',
            animationDuration: '0s',
          },
        ],
      }).violations,
    ).toEqual([])
  })

  it('rejects an empty sample (a measurement that captured nothing protects nothing)', () => {
    expect(evaluateDockMotion({ media: 'normal', elements: [], active: [] }).violations).toContain(
      'motion-sample-empty',
    )
    expect(evaluateDockMotion({ media: 'reduced', elements: [], active: [] }).violations).toContain(
      'motion-sample-empty',
    )
  })

  it('catches a missing or dead selection-highlight transition in normal mode', () => {
    // computed: no background-color transition on any tab
    expect(
      evaluateDockMotion({
        ...normalMotion,
        elements: normalMotion.elements.map((el) =>
          el.role === 'tab' ? { ...el, transitionDuration: '0s' } : el,
        ),
      }).violations,
    ).toContain('selection-transition-missing')
    expect(
      evaluateDockMotion({
        ...normalMotion,
        elements: normalMotion.elements.map((el) =>
          el.role === 'tab' ? { ...el, transitionProperty: 'opacity' } : el,
        ),
      }).violations,
    ).toContain('selection-transition-missing')
    // computed fine but the browser creates no transition on a live switch
    expect(
      evaluateDockMotion({
        ...normalMotion,
        active: normalMotion.active.filter((a) => a.role !== 'tab'),
      }).violations,
    ).toContain('selection-transition-inert')
  })

  it('catches a missing or dead content fade in normal mode', () => {
    expect(
      evaluateDockMotion({
        ...normalMotion,
        elements: normalMotion.elements.map((el) =>
          el.role === 'pane-body' ? { ...el, animationName: 'none' } : el,
        ),
      }).violations,
    ).toContain('content-transition-missing')
    expect(
      evaluateDockMotion({
        ...normalMotion,
        active: normalMotion.active.filter((a) => a.role !== 'pane-body'),
      }).violations,
    ).toContain('content-transition-inert')
  })

  it('catches any motion under prefers-reduced-motion', () => {
    expect(
      evaluateDockMotion({
        ...reducedMotion,
        elements: reducedMotion.elements.map((el) =>
          el.role === 'tab' ? { ...el, transitionDuration: '0.15s' } : el,
        ),
      }).violations,
    ).toContain('reduced-motion-not-respected')
    expect(
      evaluateDockMotion({
        ...reducedMotion,
        elements: reducedMotion.elements.map((el) =>
          el.role === 'pane-body'
            ? { ...el, animationName: 'agent-dock-pane-in', animationDuration: '0.15s' }
            : el,
        ),
      }).violations,
    ).toContain('reduced-motion-not-respected')
    expect(
      evaluateDockMotion({
        ...reducedMotion,
        active: [{ role: 'tab', kind: 'transition', name: 'background-color', durationMs: 150 }],
      }).violations,
    ).toContain('reduced-motion-not-respected')
  })
})

// -----------------------------------------------------------------------
// crossing gate protection — the 5↔6 identity/focus checks (pure)
// -----------------------------------------------------------------------
const order5 = ['assistant', 'a1', 'a2', 'a3', 'a4']
const order6 = ['assistant', 'a1', 'a2', 'a3', 'a4', 'a5']

function crossingStep(
  total: number,
  mode: 'even' | 'scroll',
  order: string[],
  previousOrder: string[] | null,
): DockCrossingStep {
  return {
    total,
    mode,
    order,
    previousOrder,
    identityPreserved: true,
    focus: 'a2',
    focusPreserved: true,
    panePreserved: true,
    paneBodyPreserved: true,
  }
}

const goodCrossing: DockCrossingSample = {
  focusBefore: 'a2',
  steps: [
    crossingStep(5, 'even', order5, null),
    crossingStep(6, 'scroll', order6, order5),
    crossingStep(5, 'even', order5, order6),
  ],
}

describe('crossing gate protection — 5↔6 identity/focus checks must fail bad samples (pure)', () => {
  it('accepts a clean 5 → 6 → 5 crossing', () => {
    expect(evaluateDockCrossing(goodCrossing).violations).toEqual([])
  })

  it('catches a lost focus anchor and a dropped or misfocused step', () => {
    expect(evaluateDockCrossing({ ...goodCrossing, focusBefore: null }).violations).toContain(
      'focus-not-established',
    )
    const wrongFocus = { ...goodCrossing, steps: [...goodCrossing.steps] }
    wrongFocus.steps[1] = { ...wrongFocus.steps[1]!, focus: 'a3' }
    expect(evaluateDockCrossing(wrongFocus).violations).toContain('focus-lost')
    const dropped = { ...goodCrossing, steps: [...goodCrossing.steps] }
    dropped.steps[2] = { ...dropped.steps[2]!, focusPreserved: false }
    expect(evaluateDockCrossing(dropped).violations).toContain('focus-lost')
  })

  it('catches wrong step counts, totals and modes', () => {
    expect(
      evaluateDockCrossing({ ...goodCrossing, steps: goodCrossing.steps.slice(0, 2) }).violations,
    ).toContain('step-count')
    const wrongTotal = { ...goodCrossing, steps: [...goodCrossing.steps] }
    wrongTotal.steps[0] = { ...wrongTotal.steps[0]!, total: 4 }
    expect(evaluateDockCrossing(wrongTotal).violations).toContain('count-mismatch')
    const wrongLen = { ...goodCrossing, steps: [...goodCrossing.steps] }
    wrongLen.steps[1] = { ...wrongLen.steps[1]!, order: order5 }
    expect(evaluateDockCrossing(wrongLen).violations).toContain('count-mismatch')
    const wrongMode0 = { ...goodCrossing, steps: [...goodCrossing.steps] }
    wrongMode0.steps[0] = { ...wrongMode0.steps[0]!, mode: 'scroll' }
    expect(evaluateDockCrossing(wrongMode0).violations).toContain('mode-not-even')
    const wrongMode1 = { ...goodCrossing, steps: [...goodCrossing.steps] }
    wrongMode1.steps[1] = { ...wrongMode1.steps[1]!, mode: 'even' }
    expect(evaluateDockCrossing(wrongMode1).violations).toContain('mode-not-scroll')
  })

  it('catches lost DOM identity, a lost pane/body and a changed order', () => {
    const remounted = { ...goodCrossing, steps: [...goodCrossing.steps] }
    remounted.steps[1] = { ...remounted.steps[1]!, identityPreserved: false }
    expect(evaluateDockCrossing(remounted).violations).toContain('identity-lost')
    const noPane = { ...goodCrossing, steps: [...goodCrossing.steps] }
    noPane.steps[1] = { ...noPane.steps[1]!, panePreserved: false }
    expect(evaluateDockCrossing(noPane).violations).toContain('pane-lost')
    const noBody = { ...goodCrossing, steps: [...goodCrossing.steps] }
    noBody.steps[2] = { ...noBody.steps[2]!, paneBodyPreserved: false }
    expect(evaluateDockCrossing(noBody).violations).toContain('pane-body-lost')
    const reordered = { ...goodCrossing, steps: [...goodCrossing.steps] }
    reordered.steps[2] = {
      ...reordered.steps[2]!,
      order: ['assistant', 'a2', 'a1', 'a3', 'a4'],
    }
    expect(evaluateDockCrossing(reordered).violations).toContain('order-changed')
  })
})
