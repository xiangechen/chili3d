// Part of the Chili3D Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { gc } from "@chili3d/core";
import { readStepAssembly, type StepImportRequest, type StepImportResponse } from "./stepAssembly";
import { initWasm } from "./wasm";

let initialization: Promise<unknown> | undefined;

const describe = (error: unknown) =>
    error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);

/// Parses a STEP file where the window is not looking. Reading a 33 MB assembly is 10 s of kernel
/// work; on the main thread that is 10 s of a frozen page, and the parts cannot start streaming until
/// it is over. The Worker sends back only the definitions and placements — strings and numbers —
/// and the caller turns them into an `AssemblyNode` on the main thread.
///
/// A failure says whose it is. The kernel failing to start is the Worker's: the caller reads the
/// file on its own thread instead. The kernel failing ON the file — refusing it, raising on it, or
/// running out of memory — is the file's, and reading it again on the main thread would freeze the
/// window for the same seconds to reach the same refusal; when the kernel aborts, it would also
/// leave the module the app models with unusable, so that is reported instead of retried.
self.onmessage = async (event: MessageEvent<StepImportRequest>) => {
    try {
        // Clear a rejected initialization so one transient failure does not brick the Worker.
        initialization ??= initWasm().catch((error) => {
            initialization = undefined;
            throw error;
        });
        await initialization;
    } catch (error) {
        const response: StepImportResponse = { error: describe(error), retryable: true };
        self.postMessage(response);
        return;
    }
    try {
        const root = wasm.Converter.convertFromStep(event.data.step);
        if (!root) {
            const response: StepImportResponse = { error: "can not convert", retryable: false };
            self.postMessage(response);
            return;
        }
        const data = gc((c) => {
            c(root);
            return readStepAssembly(root);
        });
        const response: StepImportResponse = { data };
        self.postMessage(response);
    } catch (error) {
        const response: StepImportResponse = { error: describe(error), retryable: false };
        self.postMessage(response);
    }
};
