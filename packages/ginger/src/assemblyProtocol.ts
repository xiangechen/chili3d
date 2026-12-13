// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

export const ASSEMBLY_MESH_FORMAT_VERSION = 1;

export interface AssemblyMeshRequest {
    requestId: number;
    partId: string;
    revision: number;
    brep: string;
}

export interface AssemblyRangeData {
    start: number;
    count: number;
    index: number;
}

export interface AssemblyFaceData {
    position: Float32Array;
    normal: Float32Array;
    uv: Float32Array;
    index: Uint32Array;
    range: AssemblyRangeData[];
}

export interface AssemblyEdgeData {
    position: Float32Array;
    range: AssemblyRangeData[];
}

export interface AssemblyMeshPayload {
    version: number;
    partId: string;
    revision: number;
    faces?: AssemblyFaceData;
    edges?: AssemblyEdgeData;
    byteLength: number;
    workerMeshMs: number;
    wasmMemoryBytes?: number;
}

export interface AssemblyMeshResponse {
    requestId: number;
    payload?: AssemblyMeshPayload;
    error?: string;
}

/** One part of a batch: everything a single request carries except its own id. */
export interface AssemblyMeshBatchPart {
    partId: string;
    revision: number;
    brep: string;
}

/**
 * Several parts meshed by one Worker message. A request costs a round trip — the Worker has to be
 * woken, the BREP parsed there and the mesh transferred back — and that cost is per message, not
 * per shape. The shapes of a document being prepared for a frame are meshed in batches so the trip
 * is paid once for the batch instead of once per shape.
 */
export interface AssemblyMeshBatchRequest {
    requestId: number;
    parts: AssemblyMeshBatchPart[];
}

/**
 * One part's outcome inside a batch. A part that failed reports its own error so the rest of the
 * batch still lands; the caller falls back to the synchronous mesher for that one.
 */
export interface AssemblyMeshBatchResult {
    partId: string;
    payload?: AssemblyMeshPayload;
    error?: string;
}

export interface AssemblyMeshBatchResponse {
    requestId: number;
    results: AssemblyMeshBatchResult[];
}
