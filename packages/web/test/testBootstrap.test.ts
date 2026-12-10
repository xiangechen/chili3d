// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { readTestBootstrapGinger, type TestBootstrap } from "../src/testBootstrap";

const bootstrapKey = "__chiliTestBootstrap" as const;

function installBootstrap(bootstrap: TestBootstrap | undefined): void {
    if (bootstrap === undefined) {
        delete (globalThis as { __chiliTestBootstrap?: TestBootstrap }).__chiliTestBootstrap;
        return;
    }
    (globalThis as { __chiliTestBootstrap?: TestBootstrap }).__chiliTestBootstrap = bootstrap;
}

describe("readTestBootstrapGinger", () => {
    afterEach(() => installBootstrap(undefined));

    test("returns the renderer options a scripted run injected", () => {
        const ginger = { assemblyStreaming: "native" as const, assemblyBudgetBytes: 4096 };
        installBootstrap({ ginger });

        // The very object the init script wrote: the builder is handed the settings
        // as-is, not a copy that could drift from what the scenario observed.
        expect(readTestBootstrapGinger()).toBe(ginger);
    });

    test("returns undefined when the page was opened without a bootstrap", () => {
        expect(bootstrapKey in globalThis).toBe(false);

        expect(readTestBootstrapGinger()).toBeUndefined();
    });

    test("returns undefined when the bootstrap names no ginger settings", () => {
        installBootstrap({});

        expect(readTestBootstrapGinger()).toBeUndefined();
    });
});
