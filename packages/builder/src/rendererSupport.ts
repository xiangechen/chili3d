// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

/** The backend the capability probe picked: WebGPU for Ginger, WebGL2 for Three. */
export type RendererBackend = "ginger" | "three";

interface GpuLike {
    requestAdapter(): Promise<unknown>;
}

/**
 * Picks a backend from what the browser can do, for a page that names no renderer: Ginger
 * needs WebGPU and Three needs WebGL2. `navigator.gpu` alone is not proof — a browser can
 * expose the object and still hand back no adapter (no compatible GPU, or a headless Chrome
 * started without the WebGPU flag) — so WebGPU counts only once an adapter resolves.
 */
export async function detectRenderer(): Promise<RendererBackend | undefined> {
    if (await hasWebGPU()) return "ginger";
    return hasWebGL2() ? "three" : undefined;
}

export async function hasWebGPU(): Promise<boolean> {
    const gpu = (navigator as Navigator & { gpu?: GpuLike }).gpu;
    if (!gpu) return false;
    try {
        return Boolean(await gpu.requestAdapter());
    } catch {
        return false;
    }
}

/** Three's renderer requires WebGL2, so a WebGL1-only browser is not counted as supported. */
export function hasWebGL2(): boolean {
    try {
        return document.createElement("canvas").getContext("webgl2") !== null;
    } catch {
        return false;
    }
}
