// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { detectRenderer, hasWebGL2, hasWebGPU } from "../src/rendererSupport";

describe("rendererSupport", () => {
    let originalGetContext: typeof HTMLCanvasElement.prototype.getContext;

    beforeEach(() => {
        originalGetContext = HTMLCanvasElement.prototype.getContext;
    });

    afterEach(() => {
        HTMLCanvasElement.prototype.getContext = originalGetContext;
        delete (navigator as { gpu?: unknown }).gpu;
    });

    const stubGpu = (requestAdapter: () => Promise<unknown>) => {
        Object.defineProperty(navigator, "gpu", { configurable: true, value: { requestAdapter } });
    };

    const stubWebGL2 = (supported: boolean) => {
        HTMLCanvasElement.prototype.getContext = (() =>
            supported ? {} : null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    };

    test("hasWebGPU is false when the browser exposes no gpu object", async () => {
        delete (navigator as { gpu?: unknown }).gpu;

        expect(await hasWebGPU()).toBe(false);
    });

    test("hasWebGPU is false when requestAdapter yields no adapter", async () => {
        stubGpu(async () => null);

        expect(await hasWebGPU()).toBe(false);
    });

    test("hasWebGPU is false when requestAdapter rejects", async () => {
        stubGpu(async () => {
            throw new Error("no adapter");
        });

        expect(await hasWebGPU()).toBe(false);
    });

    test("hasWebGPU is true when an adapter resolves", async () => {
        stubGpu(async () => ({}));

        expect(await hasWebGPU()).toBe(true);
    });

    test("hasWebGL2 follows the canvas context", () => {
        stubWebGL2(true);
        expect(hasWebGL2()).toBe(true);

        stubWebGL2(false);
        expect(hasWebGL2()).toBe(false);
    });

    test("hasWebGL2 is false when getContext throws", () => {
        HTMLCanvasElement.prototype.getContext = (() => {
            throw new Error("not implemented");
        }) as unknown as typeof HTMLCanvasElement.prototype.getContext;

        expect(hasWebGL2()).toBe(false);
    });

    test("detectRenderer prefers WebGPU, then WebGL2, then nothing", async () => {
        stubGpu(async () => ({}));
        expect(await detectRenderer()).toBe("ginger");

        stubGpu(async () => null);
        stubWebGL2(true);
        expect(await detectRenderer()).toBe("three");

        stubWebGL2(false);
        expect(await detectRenderer()).toBeUndefined();
    });
});
