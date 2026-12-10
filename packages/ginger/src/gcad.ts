// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { GingerDocument, GingerPatch } from "./types";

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

function byteLength(document: GingerDocument): number {
    let bytes = 32 + document.materials.length * 44;
    for (const mesh of document.meshes) {
        bytes +=
            24 +
            mesh.vertices.length * 32 +
            mesh.indices.length * 4 +
            mesh.faceOfTriangle.length * 8 +
            (mesh.materialOfTriangle?.length ?? 0) * 4;
    }
    for (const mesh of document.lineMeshes) {
        bytes += 24 + (mesh.segments.length / 6) * 24 + mesh.edgeOfSegment.length * 8;
    }
    return bytes + (document.instances.length + document.lineInstances.length) * 88;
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
        u32(mesh.vertices.length);
        u32(mesh.indices.length);
        u32(mesh.faceOfTriangle.length);
        // This slot was originally reserved zero; it now carries the per-triangle material count (0 = the whole mesh uses the instance material).
        u32(mesh.materialOfTriangle?.length ?? 0);
        for (const vertex of mesh.vertices) {
            [...vertex.position, ...vertex.normal, ...vertex.uv].forEach(f32);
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

export function cadPatchJson(patch: GingerPatch, pixelRatio = 1): string {
    return JSON.stringify({
        ...patch,
        lineMeshes: patch.lineMeshes.map((mesh) => ({
            ...mesh,
            lineWidth: lineWidthPx(mesh.lineWidth ?? 1, pixelRatio),
        })),
    });
}
