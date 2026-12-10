// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { installWasmMemoryCapture, wasmMemoryBytes } from "../src/wasmMemory";

type Instantiate = typeof WebAssembly.instantiate;
type Streaming = typeof WebAssembly.instantiateStreaming;

const originalInstantiate = WebAssembly.instantiate;
const originalStreaming = WebAssembly.instantiateStreaming;

function stubInstantiate(result: unknown): void {
    WebAssembly.instantiate = (async () => result) as unknown as Instantiate;
}

function stubStreaming(result: unknown): void {
    WebAssembly.instantiateStreaming = (async () => result) as unknown as Streaming;
}

describe("wasmMemory", () => {
    afterEach(() => {
        // Restore the real implementation so other tests or later cases are not polluted.
        WebAssembly.instantiate = originalInstantiate;
        WebAssembly.instantiateStreaming = originalStreaming;
    });

    test("captures the byte count from the instantiate result's memory export", async () => {
        const memory = new WebAssembly.Memory({ initial: 1 });
        stubInstantiate({ module: {}, instance: { exports: { memory } } });

        installWasmMemoryCapture();
        await WebAssembly.instantiate(new Uint8Array());

        expect(wasmMemoryBytes()).toBe(memory.buffer.byteLength);
    });

    test("captures the byte count from the instantiateStreaming result's memory export", async () => {
        const memory = new WebAssembly.Memory({ initial: 1 });
        stubStreaming({ module: {}, instance: { exports: { memory } } });

        installWasmMemoryCapture();
        await WebAssembly.instantiateStreaming({} as Response, {});

        expect(wasmMemoryBytes()).toBe(memory.buffer.byteLength);
    });

    test("captures the byte count from an Instance returned directly by instantiate", async () => {
        const memory = new WebAssembly.Memory({ initial: 1 });
        stubInstantiate({ exports: { memory } });

        installWasmMemoryCapture();
        await WebAssembly.instantiate(new Uint8Array());

        expect(wasmMemoryBytes()).toBe(memory.buffer.byteLength);
    });

    test("returns undefined when there is no memory export", async () => {
        stubInstantiate({ module: {}, instance: { exports: {} } });

        installWasmMemoryCapture();
        await WebAssembly.instantiate(new Uint8Array());

        expect(wasmMemoryBytes()).toBeUndefined();
    });

    test("clears the previous capture when a later instantiation has no memory export", async () => {
        const memory = new WebAssembly.Memory({ initial: 1 });
        let calls = 0;
        WebAssembly.instantiate = (async () => {
            calls++;
            return calls === 1
                ? { module: {}, instance: { exports: { memory } } }
                : { module: {}, instance: { exports: {} } };
        }) as unknown as Instantiate;

        installWasmMemoryCapture();
        await WebAssembly.instantiate(new Uint8Array());
        expect(wasmMemoryBytes()).toBe(memory.buffer.byteLength);

        await WebAssembly.instantiate(new Uint8Array());
        expect(wasmMemoryBytes()).toBeUndefined();
    });

    test("repeated installation is idempotent and does not wrap the current implementation twice", async () => {
        let calls = 0;
        WebAssembly.instantiate = (async () => {
            calls++;
            return { module: {}, instance: { exports: {} } };
        }) as unknown as Instantiate;

        installWasmMemoryCapture();
        installWasmMemoryCapture();
        await WebAssembly.instantiate(new Uint8Array());

        expect(calls).toBe(1);
    });
});
