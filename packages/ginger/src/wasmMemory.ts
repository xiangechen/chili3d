// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

// Emscripten's HEAPU8 is a module closure variable and is unreachable inside a Worker; so we wrap
// WebAssembly instantiation here and capture the memory object from the instance's exports. The
// wrapper only forwards arguments and return values: it does not change call semantics or swallow exceptions.

let captured: WebAssembly.Memory | undefined;
let wrappedStreaming: unknown;
let wrappedInstantiate: unknown;

/// Idempotent install: don't re-wrap when the current implementation is already wrapped; re-wrap when the
/// implementation is replaced (e.g. by a test stub).
export function installWasmMemoryCapture(): void {
    const streaming = WebAssembly.instantiateStreaming;
    if (typeof streaming === "function" && streaming !== wrappedStreaming) {
        // When the implementation is swapped for a new one, drop the old capture so we don't keep
        // reporting the byte count of the previous wasm instance.
        captured = undefined;
        const wrapper = wrapStreaming(streaming);
        WebAssembly.instantiateStreaming = wrapper;
        wrappedStreaming = wrapper;
    }
    const instantiate = WebAssembly.instantiate;
    if (typeof instantiate === "function" && instantiate !== wrappedInstantiate) {
        // Same as above: drop the old capture when the implementation is replaced.
        captured = undefined;
        const wrapper = wrapInstantiate(instantiate);
        WebAssembly.instantiate = wrapper;
        wrappedInstantiate = wrapper;
    }
}

/// Returns the byte size of the captured wasm linear memory; undefined when not captured or not a finite positive value.
export function wasmMemoryBytes(): number | undefined {
    const bytes = captured?.buffer.byteLength;
    return typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0 ? bytes : undefined;
}

function wrapStreaming(
    original: typeof WebAssembly.instantiateStreaming,
): typeof WebAssembly.instantiateStreaming {
    return async (...args: Parameters<typeof original>) => {
        const result = await original(...args);
        captureMemory(result);
        return result;
    };
}

function wrapInstantiate(original: typeof WebAssembly.instantiate): typeof WebAssembly.instantiate {
    const forward = original as (...args: unknown[]) => Promise<unknown>;
    const wrapper = async (...args: unknown[]) => {
        const result = await forward(...args);
        captureMemory(result);
        return result;
    };
    return wrapper as unknown as typeof WebAssembly.instantiate;
}

function captureMemory(value: unknown): void {
    const exports = instanceExports(value);
    if (!exports) return;
    const memory = Object.values(exports).find((item) => item instanceof WebAssembly.Memory);
    // When we got exports but there is no memory export, clear the old capture so we stop reporting the
    // previous instance's byte count; when we couldn't get exports (a non-instance return value), keep the
    // status quo so an unknown return value isn't mistakenly judged as "no memory".
    captured = memory instanceof WebAssembly.Memory ? memory : undefined;
}

/// Handles both return shapes of `instantiate`: `Instance` carries exports directly, while byte input returns `{ instance }`.
function instanceExports(value: unknown): Record<string, unknown> | undefined {
    if (typeof value !== "object" || value === null) return undefined;
    const source = value as { exports?: unknown; instance?: { exports?: unknown } };
    const exports = source.exports ?? source.instance?.exports;
    if (typeof exports !== "object" || exports === null) return undefined;
    return exports as Record<string, unknown>;
}
