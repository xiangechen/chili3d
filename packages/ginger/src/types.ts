// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

export interface GingerMaterial {
    baseColor: [number, number, number, number];
    metallic: number;
    roughness: number;
    emissive: [number, number, number];
    alphaMode?: "opaque" | "mask" | "blend";
    alphaCutoff?: number;
}

export interface GingerVertex {
    position: [number, number, number];
    normal: [number, number, number];
    uv: [number, number];
}

export interface GingerMesh {
    key: string;
    /// Per-vertex objects. The scene adapter leaves this empty and fills the packed arrays below; GCAD
    /// encoding reads whichever representation is present, and the JSON patch expands the packed form.
    vertices: GingerVertex[];
    positions?: Float32Array;
    normals?: Float32Array;
    uvs?: Float32Array;
    indices: number[];
    faceOfTriangle: string[];
    /// Per-triangle material palette index (per-face material, from `FaceMeshData.groups`); when absent, the
    /// whole mesh uses the instance's material. GCAD face records carry the count in their formerly reserved
    /// field, and the material table follows the FaceId table.
    materialOfTriangle?: number[];
}

export interface GingerLineMesh {
    key: string;
    segments: number[];
    edgeOfSegment: string[];
    /// Line type: solid by default; "dash" draws a dashed line at a 30/30 world-length pattern (matching Three's default).
    lineType?: "solid" | "dash";
    /// Edge color `0xRRGGBB` (display space); defaults to the globally uniform edge color. Sketches use it to
    /// color each edge by constraint state; the MDI edge pipeline doesn't read the geometry table and falls
    /// back to the uniform color.
    color?: number;
    /// Per-geometry line width in CSS pixels, matching Three's LineMaterial; defaults to 1. GCAD encoding
    /// converts it to render-target physical pixels, clamps it to the engine's 0.25..8 physical-pixel
    /// range, and carries it in style's high 8 bits (in units of 0.1 pixel); the MDI edge pipeline
    /// doesn't read the geometry table.
    lineWidth?: number;
}

export interface GingerInstance {
    entityId: string;
    mesh: string;
    transform: number[];
    materialId: number;
    flags: number;
}

/// A texture's range and dimensions within the binary buffer. The adapter layer has already rasterized it in
/// the browser; `width`/`height` give the dimensions, and `bytes` are RGBA8 pixels (the engine reads raw
/// pixels and no longer decodes image files).
export interface GingerTextureImage {
    offset: number;
    length: number;
    width: number;
    height: number;
}

/// A material's reference to one texture slot; `image` is an index into `GingerTextureImages.images`.
export interface GingerTextureSlot {
    image: number;
    /// wrap bit encoding: 0 repeat, 1 mirrored repeat, 2 clamp.
    wrapS: number;
    wrapT: number;
    nearest?: boolean;
    /// UV transform applied before sampling (semantics of Three's `Matrix3.setUvTransform`): transform first,
    /// then wrap by wrap mode, and finally map into the atlas. `rotation` is in radians.
    offset?: [number, number];
    repeat?: [number, number];
    rotation?: number;
    center?: [number, number];
}

/// Texture payload: `images` pairs with `GingerTexturePayload.bytes`, and `materials` shares the material
/// palette's order. GCAD only describes untextured materials; textures are handed to the engine separately
/// (`applyCadTextures`).
export interface GingerTexturePayload {
    json: string;
    bytes: Uint8Array;
}

export interface GingerDocument {
    materials: GingerMaterial[];
    meshes: GingerMesh[];
    lineMeshes: GingerLineMesh[];
    instances: GingerInstance[];
    lineInstances: GingerInstance[];
    /// Texture payload; absent when no material uses a texture.
    textures?: GingerTexturePayload;
}

export interface GingerEntityOperation {
    kind: "upsert" | "remove";
    entityId: string;
    mesh?: string;
    role: "surface" | "line";
    transform?: number[];
    materialId?: number;
    flags?: number;
}

/// Geometry for a line patch: either embed `segments` directly, or give an offset/length into the binary
/// buffer (the third argument of `applyCadPatch`), avoiding large numbers of coordinates passing through JSON.
export interface GingerPatchLineMesh extends Omit<GingerLineMesh, "segments" | "edgeOfSegment"> {
    segments?: number[];
    segmentsOffset?: number;
    segmentsCount?: number;
    /// Transient lines are not pickable and may omit the per-segment EdgeId.
    edgeOfSegment?: string[];
}

export interface GingerPatch {
    meshes: GingerMesh[];
    lineMeshes: GingerPatchLineMesh[];
    operations: GingerEntityOperation[];
}

export interface GingerPatchResult {
    instances: number;
    dirtySlots: number[];
    triangles: number;
    binCount: number;
    geometryCopiedBytes: number;
    geometryUploadedBytes: number;
    reclaimedGeometryKeys: string[];
    reclaimedGeometries: number;
    reclaimedNormals: number;
    reclaimedChunks: number;
    geometryRequestedBytesBefore: number;
    geometryRequestedBytesAfter: number;
    geometryReservedBytesBefore: number;
    geometryReservedBytesAfter: number;
    rewrittenChunks: number[];
    cpuPrepareMs: number;
    reclaimMs: number;
    gpuPrepareMs: number;
    drawFrameMs: number;
    operations: { entityId: string; role: "surface" | "line"; instances: number[] }[];
}

export interface GingerPickResult {
    instanceIndex: number;
    entityId?: string;
    faceId?: number;
    edgeId?: number;
    sourceFaceId?: string;
    sourceEdgeId?: string;
    pixel: [number, number];
    depth?: number;
    point?: [number, number, number];
}

export interface GingerSelectionInput {
    instanceIndex: number;
    faceId?: number;
    edgeId?: number;
    /// Draw state: hover or selected. The two use different colors (consistent with Three's VisualConfig).
    state?: "selected" | "highlight";
}

export function unsupported(feature: string): never {
    throw new Error(`Ginger does not support: ${feature}`);
}
