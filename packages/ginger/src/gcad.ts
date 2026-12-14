// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { GingerDocument, GingerMesh, GingerPatch } from "./types";

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const ALPHA_MODES = { opaque: 0, mask: 1, blend: 2 } as const;
/// The engine accepts per-geometry line widths in this range (render-target physical pixels).
/// Out-of-range widths are clamped, never dropped: a dropped width silently falls back to the
/// wider scene-wide uniform width instead of getting as close to the requested size as allowed.
/// The range is in physical pixels, so the usable CSS range narrows with the device pixel ratio.
const MIN_LINE_WIDTH_PX = 0.25;
const MAX_LINE_WIDTH_PX = 8;
const MIN_RENDER_PIXEL_RATIO = 0.25;
const MAX_RENDER_PIXEL_RATIO = 4;

export function renderPixelRatio(pixelRatio: number): number {
    if (!Number.isFinite(pixelRatio) || pixelRatio <= 0) return 1;
    const quantized = 2 ** Math.round(Math.log2(pixelRatio));
    return Math.min(MAX_RENDER_PIXEL_RATIO, Math.max(MIN_RENDER_PIXEL_RATIO, quantized));
}

function clampLineWidthPx(width: number): number {
    return Math.min(MAX_LINE_WIDTH_PX, Math.max(MIN_LINE_WIDTH_PX, width));
}

export function lineWidthPx(lineWidth: number, pixelRatio = 1): number {
    // 0 is the engine's "scene-wide uniform width" code, so an explicit 0 keeps that meaning.
    if (!Number.isFinite(lineWidth) || lineWidth === 0) return 0;
    return clampLineWidthPx(lineWidth * renderPixelRatio(pixelRatio));
}

export function lineWidthCode(lineWidth: number | undefined, pixelRatio = 1): number {
    return lineWidth === undefined ? 0 : Math.round(lineWidthPx(lineWidth, pixelRatio) * 10);
}

function vertexCount(mesh: GingerMesh): number {
    return mesh.positions ? mesh.positions.length / 3 : mesh.vertices.length;
}

function byteLength(document: GingerDocument): number {
    let bytes = 32 + document.materials.length * 44;
    for (const mesh of document.meshes) {
        bytes +=
            24 +
            vertexCount(mesh) * 32 +
            mesh.indices.length * 4 +
            mesh.faceOfTriangle.length * 8 +
            (mesh.materialOfTriangle?.length ?? 0) * 4;
    }
    for (const mesh of document.lineMeshes) {
        bytes += 24 + (mesh.segments.length / 6) * 24 + mesh.edgeOfSegment.length * 8;
    }
    return bytes + (document.instances.length + document.lineInstances.length) * 88;
}

function writePackedVertices(mesh: GingerMesh, f32: (value: number) => void): void {
    const positions = mesh.positions;
    const normals = mesh.normals;
    const uvs = mesh.uvs;
    const count = vertexCount(mesh);
    if (!positions || !normals || !uvs || normals.length !== count * 3 || uvs.length !== count * 2) {
        throw new Error("Packed vertex attribute lengths do not match");
    }
    for (let index = 0; index < count; index++) {
        for (let axis = 0; axis < 3; axis++) f32(positions[index * 3 + axis]);
        for (let axis = 0; axis < 3; axis++) f32(normals[index * 3 + axis]);
        for (let axis = 0; axis < 2; axis++) f32(uvs[index * 2 + axis]);
    }
}

export function encodeCadBinary(document: GingerDocument, pixelRatio = 1): Uint8Array {
    const bytes = new Uint8Array(byteLength(document));
    const view = new DataView(bytes.buffer);
    let offset = 0;
    const u32 = (value: number) => {
        view.setUint32(offset, value, true);
        offset += 4;
    };
    const u64 = (value: string) => {
        view.setBigUint64(offset, BigInt(value), true);
        offset += 8;
    };
    const f32 = (value: number) => {
        view.setFloat32(offset, value, true);
        offset += 4;
    };
    bytes.set([71, 67, 65, 68], offset);
    offset += 4;
    u32(1);
    u32(0);
    u32(document.materials.length);
    u32(document.meshes.length);
    u32(document.lineMeshes.length);
    u32(document.instances.length);
    u32(document.lineInstances.length);
    for (const material of document.materials) {
        material.baseColor.forEach(f32);
        f32(material.metallic);
        f32(material.roughness);
        material.emissive.forEach(f32);
        u32(ALPHA_MODES[material.alphaMode ?? "opaque"]);
        f32(material.alphaCutoff ?? 0.5);
    }
    for (const mesh of document.meshes) {
        u64(mesh.key);
        u32(vertexCount(mesh));
        u32(mesh.indices.length);
        u32(mesh.faceOfTriangle.length);
        // This slot was originally reserved zero; it now carries the per-triangle material count (0 = the whole mesh uses the instance material).
        u32(mesh.materialOfTriangle?.length ?? 0);
        if (mesh.positions) {
            writePackedVertices(mesh, f32);
        } else {
            for (const vertex of mesh.vertices) {
                for (const value of vertex.position) f32(value);
                for (const value of vertex.normal) f32(value);
                for (const value of vertex.uv) f32(value);
            }
        }
        mesh.indices.forEach(u32);
        mesh.faceOfTriangle.forEach(u64);
        mesh.materialOfTriangle?.forEach(u32);
    }
    for (const mesh of document.lineMeshes) {
        u64(mesh.key);
        u32(mesh.segments.length / 6);
        u32(mesh.edgeOfSegment.length);
        // style u32: bit 0 = dashed, bits 8..16 = line width (a code in units of 0.1 physical pixel,
        // 0 = uniform line width); the second u32 is the edge color 0xRRGGBB (0 = the globally uniform
        // edge color). MeshData and Three use CSS pixels, so convert at the engine boundary.
        u32((mesh.lineType === "dash" ? 1 : 0) | (lineWidthCode(mesh.lineWidth ?? 1, pixelRatio) << 8));
        u32(mesh.color ?? 0);
        mesh.segments.forEach(f32);
        mesh.edgeOfSegment.forEach(u64);
    }
    for (const instance of [...document.instances, ...document.lineInstances]) {
        u64(instance.mesh);
        u64(instance.entityId);
        (instance.transform.length ? instance.transform : IDENTITY).forEach(f32);
        u32(instance.materialId);
        u32(instance.flags);
    }
    if (offset !== bytes.length)
        throw new Error(`GCAD encoding length mismatch: ${offset} != ${bytes.length}`);
    return bytes;
}

/// The JSON fallback for a mesh whose vertices are per-vertex objects rather than packed arrays.
function patchMeshJson(mesh: GingerMesh): object {
    const { positions, normals, uvs, ...json } = mesh;
    if (!positions) return json;
    const count = vertexCount(mesh);
    if (!normals || !uvs || normals.length !== count * 3 || uvs.length !== count * 2) {
        throw new Error("Packed vertex attribute lengths do not match");
    }
    const vertices = Array.from({ length: count }, (_, index) => ({
        position: Array.from(positions.subarray(index * 3, index * 3 + 3)),
        normal: Array.from(normals.subarray(index * 3, index * 3 + 3)),
        uv: Array.from(uvs.subarray(index * 2, index * 2 + 2)),
    }));
    return { ...json, vertices };
}

/// A patch encoded for the engine's binary vertex buffer: the JSON carries keys, indices and face
/// ids, while the vertices of every mesh that holds packed arrays go into `vertices` back to back
/// (position, normal, uv per vertex — the GCAD layout the engine already reads). Sending vertices
/// as JSON costs an object and three arrays per vertex, measured at about an order of magnitude
/// more per shape than the whole-scene binary build; for a batch that is not worth a rebuild, this
/// is what keeps the patch incremental.
export interface GingerPatchBinary {
    json: string;
    vertices: Float32Array;
}

const PATCH_VERTEX_FLOATS = 8;

export function cadPatchBinary(patch: GingerPatch, pixelRatio = 1): GingerPatchBinary {
    const interleaved: Float32Array[] = [];
    let offset = 0;
    const meshes = patch.meshes.map((mesh) => {
        const packed = packedPatchMesh(mesh, offset);
        if (packed === undefined) return patchMeshJson(mesh);
        interleaved.push(packed.vertices);
        offset += packed.count;
        return packed.json;
    });
    const vertices = new Float32Array(offset * PATCH_VERTEX_FLOATS);
    let at = 0;
    for (const buffer of interleaved) {
        vertices.set(buffer, at);
        at += buffer.length;
    }
    return {
        json: JSON.stringify({
            ...patch,
            meshes,
            lineMeshes: patch.lineMeshes.map((mesh) => ({
                ...mesh,
                lineWidth: lineWidthPx(mesh.lineWidth ?? 1, pixelRatio),
            })),
        }),
        vertices,
    };
}

/// Interleaves a packed mesh's vertices and returns the JSON entry that points at them, or
/// `undefined` when the mesh carries per-vertex objects and has to travel as JSON.
function packedPatchMesh(
    mesh: GingerMesh,
    offset: number,
): { json: object; vertices: Float32Array; count: number } | undefined {
    const { positions, normals, uvs, ...json } = mesh;
    if (!positions) return undefined;
    const count = vertexCount(mesh);
    if (!normals || !uvs || normals.length !== count * 3 || uvs.length !== count * 2) {
        throw new Error("Packed vertex attribute lengths do not match");
    }
    const vertices = new Float32Array(count * PATCH_VERTEX_FLOATS);
    for (let index = 0; index < count; index++) {
        const to = index * PATCH_VERTEX_FLOATS;
        for (let axis = 0; axis < 3; axis++) {
            vertices[to + axis] = positions[index * 3 + axis];
            vertices[to + 3 + axis] = normals[index * 3 + axis];
        }
        vertices[to + 6] = uvs[index * 2];
        vertices[to + 7] = uvs[index * 2 + 1];
    }
    return {
        json: { ...json, vertices: [], vertexOffset: offset, vertexCount: count },
        vertices,
        count,
    };
}
