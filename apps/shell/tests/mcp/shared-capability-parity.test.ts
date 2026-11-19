import { afterEach, describe, expect, it } from 'vitest'
import { join, resolve } from 'node:path'
import { cwd } from 'node:process'
import { createDocumentTools, type DocToolDeps, type SessionHost } from '../../src/main/mcp/tools/document-tools'
import {
  buildCollaborationArtifact,
  loadCollaborationArtifact,
  COLLAB_FIXTURE_NAME,
  collaborationCapabilityFixture,
  compileCollaborationFixtureWiring,
  makeCollaborationFixture,
} from '../../../docs/tests/support/collaboration-capability.fixture'

/**
 * C01 app-MCP surface parity (SPEC r1 regression): the app-MCP listing is
 * SUPPLIED from the common catalog through the approved boundary API
 * (`collaborationCapabilityListings('app-mcp')`) — registration → catalog →
 * policy-filtered listing → `get_app_info` — never hand-copied and never
 * bypassed by injecting the fixture directly. The app-MCP support decision
 * (private hidden, live route required) is the catalog's common policy, not a
 * second rule in this module. And in a standard distributable build (no
 * test-only input) the `get_app_info` response keeps its exact previous shape:
 * no `collaborationCapabilities` field at all. The r7 regressions verify the
 * supply at the BUILT-artifact level: one approved build input feeds both the
 * shell bundle's `get_app_info` and the renderer bundle's built-in list, and
 * the standard shell bundle ignores any runtime environment variable.
 */

const REPO = resolve(cwd(), '../..')
const FIXTURE_SOURCE = join(REPO, 'apps/docs/tests/support/collaboration-capability.fixture.ts')

type Info = {
  collaborationCapabilities?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
} & Record<string, unknown>

async function appInfo(deps: DocToolDeps): Promise<Info> {
  return appInfoFrom(createDocumentTools, deps)
}

/** same as `appInfo` but through a factory from a BUILT artifact (r7 regressions) */
async function appInfoFrom(factory: typeof createDocumentTools, deps: DocToolDeps): Promise<Info> {
  const tools = factory(deps, {} as SessionHost)
  const info = tools.find((t) => t.name === 'get_app_info')
  expect(info).toBeDefined()
  return (await info!.handler({})) as Info
}

async function toolsModule() {
  const { ensureDom } = await import('../../../../packages/cli/src/dom')
  await ensureDom()
  return import('../../../docs/src/renderer/ai/tools')
}

afterEach(async () => {
  const tools = await toolsModule()
  tools.resetCollaborationCapabilities()
  delete process.env.GENOFFICE_COLLABORATION_FIXTURE_WIRING
})

describe('app-MCP listing derives through the shared catalog boundary API', () => {
  it('registration surfaces through the catalog policy into get_app_info (no direct fixture injection)', async () => {
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([collaborationCapabilityFixture])
    // the approved boundary API is the ONLY supply: the same identifier and
    // input description every surface derives from the one definition
    const listing = await appInfo({
      version: 'test',
      defaultSaveDir: () => '/tmp',
      collaborationCapabilities: () => tools.collaborationCapabilityListings('app-mcp'),
    })
    expect(listing.collaborationCapabilities).toHaveLength(1)
    const shown = listing.collaborationCapabilities![0]!
    expect(shown.name).toBe(COLLAB_FIXTURE_NAME)
    expect(shown.description).toBe(collaborationCapabilityFixture.description)
    // no second schema: exactly the definition's input schema
    expect(shown.inputSchema).toEqual(collaborationCapabilityFixture.inputSchema)
  })

  it('a private registration never reaches the app-MCP listing through the chain', async () => {
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([
      makeCollaborationFixture({ support: { formats: ['docx'], live: true, headless: true, visibility: 'private' } }),
    ])
    // the catalog's app-mcp policy filtered it out BEFORE the boundary API
    expect(tools.collaborationCapabilityListings('app-mcp')).toEqual([])
    const listing = await appInfo({
      version: 'test',
      defaultSaveDir: () => '/tmp',
      collaborationCapabilities: () => tools.collaborationCapabilityListings('app-mcp'),
    })
    expect(listing.collaborationCapabilities ?? []).toHaveLength(0)
  })

  it('a live-unsupported registration is refused on the live app-MCP surface by the same policy', async () => {
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([
      makeCollaborationFixture({ support: { formats: ['docx'], live: false, headless: true, visibility: 'public' } }),
    ])
    expect(tools.collaborationCapabilityListings('app-mcp')).toEqual([])
  })
})

describe('get_app_info re-queries the catalog at call time (SPEC r2 regression)', () => {
  it('a catalog change is visible on a re-query of the SAME server instance (no rebuild)', async () => {
    const tools = await toolsModule()
    const deps: DocToolDeps = {
      version: 'test',
      defaultSaveDir: () => '/tmp',
      collaborationCapabilities: () => tools.collaborationCapabilityListings('app-mcp'),
    }
    // ONE tool construction, ONE handler: a snapshot taken at creation time
    // would freeze the empty list here and fail the re-query assertion below
    const instance = createDocumentTools(deps, {} as SessionHost)
    const info = instance.find((t) => t.name === 'get_app_info')
    expect(info).toBeDefined()
    const query = async () => (await info!.handler({})) as Info
    expect((await query()).collaborationCapabilities ?? []).toHaveLength(0)
    tools.registerCollaborationCapabilities([collaborationCapabilityFixture])
    // same handler on the same instance, no rebuild — the query-time fetcher
    // re-reads the catalog on every call
    expect((await query()).collaborationCapabilities).toHaveLength(1)
  })
})

describe('standard distributable build keeps the existing get_app_info shape', () => {
  it('without the test-only input the response carries no collaborationCapabilities field at all', async () => {
    const info = await appInfo({ version: 'test', defaultSaveDir: () => '/tmp' })
    // not merely empty — the field must not be added (existing MCP response format)
    expect('collaborationCapabilities' in info).toBe(false)
  })
})

describe('regression r7: the built shell and the built renderer derive the same list from one approved input', () => {
  it('r7 지적 2: one build input — the built shell get_app_info matches the built renderer built-in list (identifiers + input formats)', async () => {
    const wiring = await compileCollaborationFixtureWiring(FIXTURE_SOURCE)
    const shell = await buildCollaborationArtifact({
      entryCode: `export { createDocumentTools } from '${join(REPO, 'apps/shell/src/main/mcp/tools/document-tools')}'`,
      wiringPath: wiring,
    })
    const renderer = await buildCollaborationArtifact({
      entryCode: `export { collaborationCapabilityTools } from '${join(REPO, 'apps/docs/src/renderer/ai/tools')}'`,
      wiringPath: wiring,
    })
    delete process.env.GENOFFICE_COLLABORATION_FIXTURE_WIRING
    const shellMod = loadCollaborationArtifact<{ createDocumentTools: typeof createDocumentTools }>(shell.artifactPath)
    const rendererMod = loadCollaborationArtifact<{ collaborationCapabilityTools: typeof import('../../../docs/src/renderer/ai/tools').collaborationCapabilityTools }>(renderer.artifactPath)
    // shell side: the REAL get_app_info with NO injected provider — the build
    // boundary's static supply is the only route in the built shell
    const info = await appInfoFrom(shellMod.createDocumentTools, {
      version: 'test',
      defaultSaveDir: () => '/tmp',
    })
    const builtin = rendererMod.collaborationCapabilityTools()
    expect(info.collaborationCapabilities).toHaveLength(1)
    expect(builtin.map((t) => t.name)).toContain(COLLAB_FIXTURE_NAME)
    // identifiers and input formats agree — one definition object, two bundles
    const byName = new Map(builtin.map((t) => [t.name, t]))
    for (const shown of info.collaborationCapabilities!) {
      const def = byName.get(shown.name)
      expect(def).toBeDefined()
      expect(shown.inputSchema).toEqual(def!.inputSchema)
    }
    // no source-checkout dependency: the shell artifact never names the
    // renderer catalog module by path (the old dynamic-import route)
    expect(shell.bundleText).not.toContain('docs/src/renderer/ai/tools')
  }, 180_000)

  it('r7 지적 3: the standard shell bundle keeps the get_app_info shape and IGNORES the runtime env', async () => {
    const wiring = await compileCollaborationFixtureWiring(FIXTURE_SOURCE)
    const shell = await buildCollaborationArtifact({
      entryCode: `export { createDocumentTools } from '${join(REPO, 'apps/shell/src/main/mcp/tools/document-tools')}'`,
      // standard distributable build: no approved input
    })
    expect(shell.bundleText).not.toContain(COLLAB_FIXTURE_NAME)
    expect(shell.bundleText).not.toContain('GENOFFICE_COLLABORATION_FIXTURE_WIRING')
    // an inherited runtime environment variable cannot change a built artifact
    process.env.GENOFFICE_COLLABORATION_FIXTURE_WIRING = wiring
    const shellMod = loadCollaborationArtifact<{ createDocumentTools: typeof createDocumentTools }>(shell.artifactPath)
    const info = await appInfoFrom(shellMod.createDocumentTools, {
      version: 'test',
      defaultSaveDir: () => '/tmp',
    })
    // not merely empty — the field must not be added (existing MCP response format)
    expect('collaborationCapabilities' in info).toBe(false)
  }, 120_000)
})
