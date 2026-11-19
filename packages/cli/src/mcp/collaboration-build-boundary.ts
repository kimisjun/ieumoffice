import type { Editor } from '@tiptap/core'
import { collaborationCapabilityDefs as buildInputDefs } from './collaboration-build-input'

/**
 * The shared collaboration-capability BUILD BOUNDARY (SPEC r7 지적 1·2·3).
 *
 * ONE definition object derives every surface's exposure. This module is the
 * part of that contract every bundle can carry without dragging the editor
 * stack along: the contract types, the ONE exposure policy, the ONE listing
 * derivation, and the build-time seam (`collaboration-build-input`) that the
 * build wiring redirects to the approved wiring module. It is bundled into
 * the real document renderer (apps/docs), the shell main program
 * (`get_app_info`, apps/shell/src/main/mcp/tools/document-tools.ts) and the
 * CLI (packages/cli) — so no surface needs a source-checkout path or a
 * runtime environment variable to discover the same definitions.
 *
 * Runtime environment variables are NEVER consulted here or anywhere else in
 * the product runtime: the wiring input is a BUILD-time input consumed only by
 * the build configs (apps/docs/electron.vite.config.ts,
 * apps/shell/electron.vite.config.ts, packages/cli/build.mjs).
 */

/** the seam module's specifier suffix; the build wiring redirects imports ending in it */
export const COLLABORATION_BUILD_INPUT_MODULE_ID = 'collaboration-build-input'

export type CapabilitySurface = 'builtin' | 'app-mcp' | 'cli-mcp'

export interface CollaborationCapabilitySupport {
  /** document formats the capability works on ('docx', 'odt', …) */
  formats: readonly string[]
  /** live editor route (built-in assistant, app MCP) */
  live: boolean
  /** headless CLI route (`ieumoffice docs apply`, CLI MCP) */
  headless: boolean
  /** 'private' capabilities are never auto-exposed to external surfaces */
  visibility: 'public' | 'private'
}

/**
 * The caller's existing permissions (which surface is calling) plus the target
 * document's format — everything the common policy needs. Not a new permission
 * system: the rights each surface has are the existing per-surface rules
 * (private stays built-in-only; live/headless are the declared route support).
 * List views may omit `format` (they span all documents); EXECUTION uses
 * `CapabilityExecutionContext`, which requires it.
 */
export interface CapabilityCallContext {
  surface: CapabilitySurface
  /** target document format ('docx', 'odt', …); omit only for all-document list views */
  format?: string
}

/**
 * Execution-side context: the target document format is REQUIRED. When an
 * execution entry cannot determine the target format, it refuses before editing
 * — a format-mismatched capability must never reach the handler.
 */
export interface CapabilityExecutionContext {
  surface: CapabilitySurface
  format: string
}

export interface CollaborationRunEnv {
  editor: Editor
  /** batch dry-run: validate/plan only, no transaction dispatched */
  dryRun?: boolean
  /** the caller's existing permissions + target document info, checked by the common policy */
  context: CapabilityExecutionContext
}

export interface CollaborationCapabilityResult {
  summary: string
  detail?: string
  /** whether the run changed the document (default true); feeds the common log/revert signal */
  mutated?: boolean
}

export interface CollaborationCapabilityDef {
  name: string
  description: string
  /** single input definition (JSON Schema, object); every surface derives its input format from this */
  inputSchema: Record<string, unknown>
  support: CollaborationCapabilitySupport
  /** shared validation: usage-line refusal for bad input (null = fine) */
  validate?(input: Record<string, unknown>): string | null
  /** shared execution on the real editor transaction path */
  run(
    input: Record<string, unknown>,
    env: CollaborationRunEnv,
  ): CollaborationCapabilityResult | Promise<CollaborationCapabilityResult>
}

/** the externally visible part of a shared capability definition (identifier + input description) */
export interface CollaborationCapabilityListing {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** The definitions the build carried in (the seam; empty in standard builds). */
export function collaborationBuildInputDefs(): readonly CollaborationCapabilityDef[] {
  return buildInputDefs
}

/**
 * Whether THIS build carried a wiring input at all. Standard distributable
 * builds answer false and external listings keep their previous shape (no
 * `collaborationCapabilities` field at all).
 */
export function collaborationBuildInputAvailable(): boolean {
  return buildInputDefs.length > 0
}

/**
 * THE one exposure policy. Every list derivation AND every execution entry
 * consult this same function with the caller's existing permissions and the
 * target document info — hiding a capability from a surface's list and
 * refusing its execution on that surface are the same decision, never two
 * rules. (The name lookup over the registration catalog stays in
 * apps/docs/src/renderer/ai/tools.ts, which owns the catalog; this function is
 * the pure policy over one definition.)
 */
export function collaborationCapabilityDefRefusal(
  def: CollaborationCapabilityDef,
  ctx: CapabilityCallContext,
): string | null {
  // existing caller permission: private capabilities never leave the built-in surface
  if (def.support.visibility === 'private' && ctx.surface !== 'builtin')
    return `collaboration capability "${def.name}" is private and not exposed on the ${ctx.surface} surface`
  // declared route support: the CLI/headless route needs headless, the live routes need live
  const route = ctx.surface === 'cli-mcp' ? 'headless' : 'live'
  if (!(route === 'headless' ? def.support.headless : def.support.live))
    return `collaboration capability "${def.name}" does not support the ${route} route`
  // target document info
  if (ctx.format !== undefined && !def.support.formats.includes(ctx.format))
    return `collaboration capability "${def.name}" does not support ${ctx.format} documents`
  return null
}

/**
 * THE one listing derivation: the policy-filtered exposure view of a surface,
 * as plain exposure data (identifier + input description from the one
 * definition). A capability is shown exactly when that surface may also
 * execute it. Both external surfaces read this: the app-MCP `get_app_info`
 * (apps/shell) over the build input's definitions, and the CLI-MCP `docs-ops`
 * schema (packages/cli) over the registered catalog.
 */
export function collaborationListingsFrom(
  defs: Iterable<CollaborationCapabilityDef>,
  surface: CapabilitySurface,
  opts?: { format?: string },
): CollaborationCapabilityListing[] {
  const out: CollaborationCapabilityListing[] = []
  for (const def of defs) {
    if (collaborationCapabilityDefRefusal(def, { surface, format: opts?.format })) continue
    out.push({ name: def.name, description: def.description, inputSchema: def.inputSchema })
  }
  return out
}

/**
 * The shell-side boundary API (SPEC r7 지적 2): the app-MCP listing derived
 * from the definitions THIS build carried, through the one policy — no
 * source-checkout path, no dynamic import of the renderer catalog module, no
 * runtime environment variable. The real shell bundle reaches this statically
 * (apps/shell/src/main/mcp/tools/document-tools.ts). Identifiers and input
 * schemas match the renderer's built-in list because both derive from the
 * same definition objects the one build input supplied.
 */
export function collaborationBoundaryListings(
  surface: CapabilitySurface,
  opts?: { format?: string },
): CollaborationCapabilityListing[] {
  return collaborationListingsFrom(buildInputDefs, surface, opts)
}
