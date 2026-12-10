// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { GingerRendererOptions } from "@chili3d/builder";

/**
 * The non-production door a scripted run injects its renderer settings through
 * (`CHILI3D_INIT_SCRIPT`, see `scripts/scenario.mjs`). The runner installs this global
 * with `Page.addScriptToEvaluateOnNewDocument`, so it is present before the app starts and
 * the settings take effect on the first frame instead of after a reload.
 */
export interface TestBootstrap {
    readonly ginger?: GingerRendererOptions;
}

/**
 * Reads the Ginger settings a scripted run asked for, or `undefined` when the page was
 * opened normally. Dev and preview builds only: `__IS_PRODUCTION__` is a compile-time
 * constant, so a production bundle neither reads the global nor keeps this branch.
 */
export function readTestBootstrapGinger(): GingerRendererOptions | undefined {
    if (__IS_PRODUCTION__) return undefined;
    const bootstrap = (globalThis as { __chiliTestBootstrap?: TestBootstrap }).__chiliTestBootstrap;
    return bootstrap?.ginger;
}
