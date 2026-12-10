// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { initWasm } from "@chili3d/wasm";
import {
    ASSEMBLY_MESH_FORMAT_VERSION,
    type AssemblyMeshRequest,
    type AssemblyMeshResponse,
    type AssemblyRangeData,
} from "./assemblyProtocol";
import { installWasmMemoryCapture, wasmMemoryBytes } from "./wasmMemory";

// Must be installed before initWasm; otherwise Emscripten has already finished instantiating and memory can't be captured.
installWasmMemoryCapture();

let initialization: Promise<unknown> | undefined;

self.onmessage = async (event: MessageEvent<AssemblyMeshRequest>) => {
    const request = event.data;
    const disposables: { delete(): void }[] = [];
    try {
        // Clear a rejected initialization so one transient failure doesn't brick the worker for the whole session.
        initialization ??= initWasm().catch((error) => {
            initialization = undefined;
            throw error;
        });
        await initialization;
        const started = performance.now();
        const shape = wasm.Converter.convertFromBrep(request.brep);
        disposables.push(shape);
        const mesher = new wasm.Mesher(shape, 0.005, true);
        disposables.push(mesher);
        const mesh = mesher.mesh();
        disposables.push(mesh);
        const face = mesh.faceMeshData;
        disposables.push(face);
        const edge = mesh.edgeMeshData;
        disposables.push(edge);
        const ranges = (group: number[]): AssemblyRangeData[] =>
            Array.from({ length: group.length / 2 }, (_, index) => ({
                start: group[index * 2],
                count: group[index * 2 + 1],
                index,
            }));
        const faces = {
            position: new Float32Array(face.position),
            normal: new Float32Array(face.normal),
            uv: new Float32Array(face.uv),
            index: new Uint32Array(face.index),
            range: ranges(face.group),
        };
        const edges = {
            position: new Float32Array(edge.position),
            range: ranges(edge.group),
        };
        const byteLength =
            faces.position.byteLength +
            faces.normal.byteLength +
            faces.uv.byteLength +
            faces.index.byteLength +
            edges.position.byteLength +
            (faces.range.length + edges.range.length) * 16;
        const memoryBytes = wasmMemoryBytes();
        const response: AssemblyMeshResponse = {
            requestId: request.requestId,
            payload: {
                version: ASSEMBLY_MESH_FORMAT_VERSION,
                partId: request.partId,
                revision: request.revision,
                faces: faces.index.length ? faces : undefined,
                edges: edges.position.length ? edges : undefined,
                byteLength,
                workerMeshMs: performance.now() - started,
                ...(memoryBytes === undefined ? {} : { wasmMemoryBytes: memoryBytes }),
            },
        };
        const transfers = [
            faces.position.buffer,
            faces.normal.buffer,
            faces.uv.buffer,
            faces.index.buffer,
            edges.position.buffer,
        ];
        self.postMessage(response, { transfer: transfers });
    } catch (error) {
        const response: AssemblyMeshResponse = {
            requestId: request.requestId,
            error: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error),
        };
        self.postMessage(response);
    } finally {
        for (const disposable of disposables.reverse()) disposable.delete();
    }
};
