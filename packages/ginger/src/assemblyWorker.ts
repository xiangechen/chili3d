// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { initWasm } from "@chili3d/wasm";
import {
    ASSEMBLY_MESH_FORMAT_VERSION,
    type AssemblyMeshBatchPart,
    type AssemblyMeshBatchRequest,
    type AssemblyMeshBatchResponse,
    type AssemblyMeshBatchResult,
    type AssemblyMeshRequest,
    type AssemblyMeshResponse,
    type AssemblyRangeData,
} from "./assemblyProtocol";
import { installWasmMemoryCapture, wasmMemoryBytes } from "./wasmMemory";

// Must be installed before initWasm; otherwise Emscripten has already finished instantiating and memory can't be captured.
installWasmMemoryCapture();

let initialization: Promise<unknown> | undefined;

type WorkerRequest = AssemblyMeshRequest | AssemblyMeshBatchRequest;

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
    const request = event.data;
    try {
        // Clear a rejected initialization so one transient failure doesn't brick the worker for the whole session.
        initialization ??= initWasm().catch((error) => {
            initialization = undefined;
            throw error;
        });
        await initialization;
        if ("parts" in request) {
            const results = request.parts.map(meshPart);
            const response: AssemblyMeshBatchResponse = { requestId: request.requestId, results };
            self.postMessage(response, { transfer: transferredBuffers(results) });
            return;
        }
        const result = meshPart(request);
        const response: AssemblyMeshResponse = result.payload
            ? { requestId: request.requestId, payload: result.payload }
            : { requestId: request.requestId, error: result.error };
        self.postMessage(response, { transfer: transferredBuffers([result]) });
    } catch (error) {
        const response: AssemblyMeshResponse = {
            requestId: request.requestId,
            error: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error),
        };
        self.postMessage(response);
    }
};

/// Meshes one BREP. Disposables are released before this returns — the arrays it hands back are
/// copies — and a failure is reported in the result so a batch keeps its other parts.
function meshPart(part: AssemblyMeshBatchPart): AssemblyMeshBatchResult {
    const disposables: { delete(): void }[] = [];
    try {
        const started = performance.now();
        const shape = wasm.Converter.convertFromBrep(part.brep);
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
        return {
            partId: part.partId,
            payload: {
                version: ASSEMBLY_MESH_FORMAT_VERSION,
                partId: part.partId,
                revision: part.revision,
                faces: faces.index.length ? faces : undefined,
                edges: edges.position.length ? edges : undefined,
                byteLength,
                workerMeshMs: performance.now() - started,
                ...(memoryBytes === undefined ? {} : { wasmMemoryBytes: memoryBytes }),
            },
        };
    } catch (error) {
        return {
            partId: part.partId,
            error: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error),
        };
    } finally {
        for (const disposable of disposables.reverse()) disposable.delete();
    }
}

/// The arrays inside the results, handed over instead of copied.
function transferredBuffers(results: AssemblyMeshBatchResult[]): ArrayBufferLike[] {
    const buffers: ArrayBufferLike[] = [];
    for (const { payload } of results) {
        const { faces, edges } = payload ?? {};
        if (faces)
            buffers.push(faces.position.buffer, faces.normal.buffer, faces.uv.buffer, faces.index.buffer);
        if (edges) buffers.push(edges.position.buffer);
    }
    return buffers;
}
