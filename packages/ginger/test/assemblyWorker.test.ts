// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type {
    AssemblyMeshBatchRequest,
    AssemblyMeshBatchResponse,
    AssemblyMeshRequest,
    AssemblyMeshResponse,
} from "../src/assemblyProtocol";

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

describe("assembly worker batches", () => {
    test("one message meshes every part and reports each outcome on its own", async () => {
        const posted: { message: AssemblyMeshBatchResponse; transfer?: unknown }[] = [];
        rs.stubGlobal(
            "postMessage",
            rs.fn((message: unknown, options?: { transfer?: unknown }) => {
                posted.push({ message: message as AssemblyMeshBatchResponse, transfer: options?.transfer });
            }),
        );
        const faceMeshData = {
            position: new Float32Array(9),
            normal: new Float32Array(9),
            uv: new Float32Array(6),
            index: new Uint32Array([0, 1, 2]),
            group: [0, 3],
            delete() {},
        };
        const edgeMeshData = { position: new Float32Array(6), group: [0, 2], delete() {} };
        const mesh = { faceMeshData, edgeMeshData, delete() {} };
        rs.stubGlobal("wasm", {
            Converter: {
                convertFromBrep: (brep: string) => {
                    if (brep === "bad") throw new Error("bad brep");
                    return { delete() {} };
                },
            },
            Mesher: class {
                mesh() {
                    return mesh;
                }
                delete() {}
            },
        });
        try {
            const handler = self.onmessage as unknown as (
                event: MessageEvent<AssemblyMeshBatchRequest>,
            ) => Promise<void>;
            await handler({
                data: {
                    requestId: 7,
                    parts: [
                        { partId: "ok", revision: 0, brep: "good" },
                        { partId: "bad", revision: 0, brep: "bad" },
                    ],
                },
            } as MessageEvent<AssemblyMeshBatchRequest>);
        } finally {
            rs.unstubAllGlobals();
        }

        expect(posted).toHaveLength(1);
        const response = posted[0].message;
        expect(response.requestId).toBe(7);
        // A part the kernel refused keeps its own error; the rest of the batch still lands.
        expect(response.results.map((result) => result.partId)).toEqual(["ok", "bad"]);
        expect(response.results[0].payload?.faces?.position.length).toBe(9);
        expect(response.results[1].payload).toBeUndefined();
        expect(response.results[1].error).toContain("bad brep");
        // The mesh arrays travel with the message instead of being copied.
        expect((posted[0].transfer as ArrayBuffer[]).length).toBe(5);
    });
});
