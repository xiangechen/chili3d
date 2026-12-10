// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { AssemblyMeshRequest, AssemblyMeshResponse } from "../src/assemblyProtocol";

const wasmMock = rs.hoisted(() => ({
    initWasm: rs.fn(async () => {}),
}));

rs.mock("@chili3d/wasm", () => ({ initWasm: wasmMock.initWasm }));

// Importing installs the worker's `self.onmessage` handler.
import "../src/assemblyWorker";

describe("assembly worker initialization", () => {
    test("retries wasm initialization after a transient failure", async () => {
        wasmMock.initWasm.mockRejectedValueOnce(new Error("transient init"));
        wasmMock.initWasm.mockResolvedValueOnce(undefined);
        const posted: AssemblyMeshResponse[] = [];
        rs.stubGlobal(
            "postMessage",
            rs.fn((message: unknown) => {
                posted.push(message as AssemblyMeshResponse);
            }),
        );
        // Once initialization succeeds the handler proceeds into the kernel; a sentinel here proves the
        // second message got past the previously rejected initialization.
        rs.stubGlobal("wasm", {
            Converter: {
                convertFromBrep: () => {
                    throw new Error("reached after init");
                },
            },
        });
        try {
            const handler = self.onmessage as unknown as (
                event: MessageEvent<AssemblyMeshRequest>,
            ) => Promise<void>;
            const request = (requestId: number): MessageEvent<AssemblyMeshRequest> =>
                ({
                    data: { requestId, partId: "p0", revision: 0, brep: "" },
                }) as MessageEvent<AssemblyMeshRequest>;

            await handler(request(1));
            await handler(request(2));
        } finally {
            rs.unstubAllGlobals();
        }

        expect(posted).toHaveLength(2);
        expect(posted[0].error).toContain("transient init");
        expect(wasmMock.initWasm).toHaveBeenCalledTimes(2);
        expect(posted[1].error).toContain("reached after init");
    });
});
