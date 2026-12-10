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
