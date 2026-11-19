import type {
  CollaborationCapabilityDef,
  CollaborationRunEnv,
} from '../../src/renderer/ai/tools'

/**
 * C01 test-only supporting capability: the ONE definition object the common
 * capability contract is tested with. It registers through
 * `registerCollaborationCapabilities` (the C01 build-gate input, new — see
 * apps/docs/src/renderer/ai/tools.ts) and is included ONLY in approved
 * test-only builds; standard distributable builds never register it and never
 * bundle this file (product sources must not import tests/support).
 *
 * The definition carries the feature identifier and input format once; every
 * surface (built-in tool list, external MCP op schema, app-MCP listing)
 * derives its exposure from this object, and every execution path runs the
 * same `run` handler on a real editor transaction, so the change lands in the
 * common work log / change card / revert pipeline like any in-app edit.
 */
export const COLLAB_FIXTURE_NAME = 'collab_fixture_append_marker'

/** Build a fixture capability; overrides let tests make private / headless-off variants. */
export function makeCollaborationFixture(
  overrides: Partial<CollaborationCapabilityDef> = {},
): CollaborationCapabilityDef {
  return {
    name: COLLAB_FIXTURE_NAME,
    description:
      'Test-only collaboration capability: append one marker paragraph at the end of the document through a real editor transaction.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', minLength: 1, description: 'marker text appended as a paragraph' },
      },
      required: ['text'],
    },
    support: {
      formats: ['docx'],
      live: true,
      headless: true,
      visibility: 'public',
    },
    validate(input) {
      // semantic-only rule (schema owns required/type/minLength): a blank marker
      return typeof input.text === 'string' && input.text.trim().length > 0
        ? null
        : 'collab fixture usage: "text" must be a non-whitespace string'
    },
    run(input, env: CollaborationRunEnv) {
      const text = String(input.text ?? '')
      // guard message is deliberately different from validate's: tests assert
      // that execution entries refuse with the SHARED VALIDATION text, proving
      // validate ran before the handler rather than the handler throwing
      if (!text) throw new Error('collab fixture run: "text" must be a non-empty string')
      if (!env.dryRun) {
        // real editor transaction: the same path in-app edits take, so undo
        // history, the change card and the rollback snapshot all see it
        const schema = env.editor.state.schema
        const para = schema.nodes.docParagraph.create(null, schema.text(text))
        env.editor.view.dispatch(env.editor.state.tr.insert(env.editor.state.doc.content.size, para))
      }
      return { summary: `appended marker paragraph "${text}"`, mutated: !env.dryRun }
    },
    ...overrides,
  }
}

export const collaborationCapabilityFixture: CollaborationCapabilityDef = makeCollaborationFixture()

/**
 * The approved build input's wiring contract (SPEC r6 지적 1, build-time seam
 * per SPEC r7 지적 1·2·3): this fixture source doubles as the acceptance
 * build's WIRING MODULE. Compiled to a standalone ES module by
 * `compileCollaborationFixtureWiring` (the separate build-input preparation
 * step) and named by the BUILD-TIME input
 * `GENOFFICE_COLLABORATION_FIXTURE_WIRING`, the build wiring
 * (apps/docs/electron.vite.config.ts, apps/shell/electron.vite.config.ts,
 * packages/cli/build.mjs) redirects the shared boundary's
 * `collaboration-build-input` seam to it, so the definitions enter the REAL
 * bundles (sandboxed renderer, shell main `get_app_info`, CLI) without any
 * product-source edit and without any runtime environment variable. Standard
 * distributable builds carry no such input and never bundle this file (the
 * build-gate tests pin that product sources never reference it), so their
 * tool lists, schemas and `get_app_info` responses stay exactly as before.
 */
export const collaborationCapabilityDefs: readonly CollaborationCapabilityDef[] = [
  collaborationCapabilityFixture,
]

/**
 * Test-side build-input preparation (SPEC r6 지적 1, build-time seam per SPEC
 * r7): compile THIS wiring source to a standalone ES module the build wiring
 * can bundle — the "separate build input" of the approved build, named by the
 * BUILD-TIME input `GENOFFICE_COLLABORATION_FIXTURE_WIRING`. Type-only
 * imports erase, so the output has no runtime dependencies. Returns the
 * absolute path the approved build input must carry.
 */
export async function compileCollaborationFixtureWiring(sourcePath: string): Promise<string> {
  const g = globalThis as {
    process?: { getBuiltinModule?: (id: string) => unknown }
  }
  const moduleBuiltin = g.process?.getBuiltinModule?.('module') as
    | { createRequire: (url: string) => (id: string) => unknown }
    | undefined
  if (!moduleBuiltin?.createRequire)
    throw new Error('compileCollaborationFixtureWiring needs Node 22+ (process.getBuiltinModule)')
  const nodeRequire = moduleBuiltin.createRequire(sourcePath)
  const fs = nodeRequire('node:fs') as typeof import('node:fs')
  const os = nodeRequire('node:os') as typeof import('node:os')
  const path = nodeRequire('node:path') as typeof import('node:path')
  const ts = nodeRequire('typescript') as typeof import('typescript')
  const source = fs.readFileSync(sourcePath, 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-fixture-wiring-'))
  const out = path.join(dir, 'collaboration-capability.fixture.mjs')
  fs.writeFileSync(out, js, 'utf8')
  return out
}

/**
 * Real-bundle regression harness (SPEC r7 지적 1·2·3): build a test entry into
 * a standalone artifact through the SAME seam-redirect rule the production
 * build wiring applies (the `collaboration-build-input` suffix — see
 * packages/cli/src/mcp/collaboration-build-boundary.ts
 * `COLLABORATION_BUILD_INPUT_MODULE_ID` and the three build configs). With
 * `wiringPath` the seam resolves to the approved wiring module (the approved
 * test-only build); without it the seam stays the empty stub (the standard
 * distributable build). The build runs in a plain Node child process (the
 * same way `packages/cli/build.mjs` builds the real CLI bundle), and the
 * artifact is plain bundled JS with no runtime environment dependency, so
 * importing it and calling its exports proves what a real bundle discovers
 * and executes.
 */
export async function buildCollaborationArtifact(opts: {
  entryCode: string
  wiringPath?: string
}): Promise<{ artifactPath: string; bundleText: string }> {
  const g = globalThis as {
    process?: { getBuiltinModule?: (id: string) => unknown }
  }
  const moduleBuiltin = g.process?.getBuiltinModule?.('module') as
    | { createRequire: (url: string) => (id: string) => unknown }
    | undefined
  if (!moduleBuiltin?.createRequire)
    throw new Error('buildCollaborationArtifact needs Node 22+ (process.getBuiltinModule)')
  const nodeRequire = moduleBuiltin.createRequire(`${process.cwd()}/package.json`)
  const fs = nodeRequire('node:fs') as typeof import('node:fs')
  const path = nodeRequire('node:path') as typeof import('node:path')
  const childProcess = nodeRequire('node:child_process') as typeof import('node:child_process')
  // artifacts live under the repo's node_modules so the bundle's external
  // requires (electron, jsdom, …) resolve like they do for any dependency
  const artifactBase = path.join(process.cwd(), '..', '..', 'node_modules', '.collab-artifacts')
  fs.mkdirSync(artifactBase, { recursive: true })
  const dir = fs.mkdtempSync(path.join(artifactBase, 'collab-artifact-'))
  const entryPath = path.join(dir, 'entry.cjs')
  fs.writeFileSync(entryPath, opts.entryCode, 'utf8')
  const artifactPath = path.join(dir, 'artifact.cjs')
  // run the build in a plain Node process: jsdom test environments break
  // esbuild's realm invariants, and a child process is also what the real
  // production builds are (node build.mjs / electron-vite)
  const builderPath = path.join(dir, 'build.mjs')
  fs.writeFileSync(
    builderPath,
    `import { createRequire } from 'node:module'
const { build } = createRequire(process.cwd() + '/package.json')('esbuild')
const wiring = process.argv[2] || ''
await build({
  entryPoints: [${JSON.stringify(entryPath)}],
  outfile: ${JSON.stringify(artifactPath)},
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  jsx: 'automatic',
  logLevel: 'silent',
  external: ['electron', 'jsdom', 'mermaid'],
  loader: { '.css': 'empty', '.ttf': 'empty', '.woff': 'empty', '.woff2': 'empty', '.svg': 'empty', '.png': 'empty' },
  plugins: wiring
    ? [{
        name: 'collaboration-build-input',
        setup(b) {
          b.onResolve({ filter: /[./]collaboration-build-input$/ }, () => ({ path: wiring }))
        },
      }]
    : [],
})
`,
    'utf8',
  )
  const result = childProcess.spawnSync(
    process.execPath,
    [builderPath, ...(opts.wiringPath ? [path.resolve(opts.wiringPath)] : [])],
    { cwd: process.cwd(), encoding: 'utf8' },
  )
  if (result.status !== 0)
    throw new Error(`buildCollaborationArtifact: build failed:\n${result.stderr || result.stdout}`)
  return { artifactPath, bundleText: fs.readFileSync(artifactPath, 'utf8') }
}

/**
 * Load a built artifact through plain `require` (the artifact is a
 * self-contained CommonJS bundle outside the test runner's module graph, so
 * the runner's module transformer cannot intercept it).
 */
export function loadCollaborationArtifact<T = Record<string, unknown>>(
  artifactPath: string,
): T {
  const nodeRequire = (
    globalThis as {
      process?: { getBuiltinModule?: (id: string) => unknown }
    }
  ).process?.getBuiltinModule?.('module') as
    | { createRequire: (url: string) => (id: string) => unknown }
    | undefined
  const path = nodeRequire!.createRequire(`${process.cwd()}/package.json`)('node:path') as typeof import('node:path')
  return nodeRequire!.createRequire(`${process.cwd()}/package.json`)(path.resolve(artifactPath)) as T
}
