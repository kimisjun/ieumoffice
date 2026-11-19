import type { CollaborationCapabilityDef } from './collaboration-build-boundary'

/**
 * The C01 build-input SEAM (SPEC r7 지적 1·2·3 — structural fix).
 *
 * This module is the ONLY place a build can substitute test-only capability
 * definitions, and the substitution happens AT BUILD TIME, never at runtime:
 *
 * - Standard distributable builds resolve this file as-is and carry the empty
 *   array below. The fixture is never bundled and no runtime environment
 *   variable can change what a built artifact lists or executes (the product
 *   runtime reads NO wiring env at all — see the r7 regression tests).
 * - The approved test-only build redirects this module's import
 *   (specifier suffix `collaboration-build-input`, see
 *   `COLLABORATION_BUILD_INPUT_MODULE_ID` in the boundary) to the approved
 *   wiring module named by the BUILD-TIME input
 *   `GENOFFICE_COLLABORATION_FIXTURE_WIRING`. The redirect lives in the build
 *   wiring only: apps/docs/electron.vite.config.ts, apps/shell/electron.vite
 *   .config.ts and packages/cli/build.mjs. The wiring module must export
 *   `collaborationCapabilityDefs` (the C01 wiring contract — the fixture
 *   source in the docs test support directory doubles as that module).
 *
 * So the same definitions reach the real document renderer bundle (sandboxed,
 * no Node integration — pure static imports work there), the shell main
 * bundle (`get_app_info`) and the CLI bundle from ONE build input, with no
 * product-source edit per build.
 */
export const collaborationCapabilityDefs: readonly CollaborationCapabilityDef[] = []
