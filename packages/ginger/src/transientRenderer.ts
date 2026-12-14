// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    type EdgeMeshData,
    type FaceMeshData,
    type Matrix4,
    MeshDataUtils,
    type MeshLike,
    type MeshOption,
    type ShapeMeshData,
    type VertexMeshData,
    VisualConfig,
} from "@chili3d/core";
import type { AnnotationDraw } from "./annotations";
import { lineWidthPx as physicalLineWidthPx } from "./gcad";
import { edgeColorRuns } from "./sceneAdapter";
import type { SectionFrameDraw } from "./sectionFrame";
import { keepNonDegenerateSegments } from "./segments";
import { unsupported } from "./types";

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/// The engine transient layer's face/line flags: bit0 unlit, bit1 on top, bit2 dashed,
/// bit3 coplanar push (annotations only).
const UNLIT = 1;
const ON_TOP = 2;
const DASH = 4;
/// Coplanar overlay bias: annotation triangles sit on the surface they annotate, so they are
/// pushed a few depth steps toward the camera (Three's `polygonOffsetFactor = -10`) and do not
/// write depth. Previews do not use it: the ghost is drawn first without writing depth, so the
/// later opaque preview overwrites it; a pushed preview face would skip depth write and could not
/// occlude its own back faces.
const PUSH = 8;
/// World-origin axes: Three's `ThreeVisual.initScene` uses `AxesHelper(250)`—solid lines from the origin
/// 250 mm along each of +X/+Y/+Z, colored pure red/green/blue. The transient layer draws them in world
/// coordinates and takes part in the depth test normally (occluded by solids), matching Three.
const AXIS_LENGTH = 250;
const AXIS_COLORS: readonly [number, number, number] = [0xff0000, 0x00ff00, 0x0000ff];

/// The engine's two transient layers, drawn in index order. The engine always paints a layer's faces,
/// then its lines, then its points, so a line uploaded after a face still covers it; separating the
/// on-top visuals into their own layer is the only way an on-top face (a drag arrow) can cover the
/// base layer's lines (the preview body's edges).
export const TRANSIENT_BASE_LAYER = 0;
export const TRANSIENT_OVERLAY_LAYER = 1;

function lineWidthPx(width: number | undefined, pixelRatio: number): number | undefined {
    return width === undefined ? undefined : physicalLineWidthPx(width, pixelRatio);
}

type TransientEntry =
    | { kind: "group"; datas: ShapeMeshData[]; options?: MeshOption }
    | { kind: "instanced"; data: MeshLike; matrixs: Matrix4[]; options?: MeshOption }
    | { kind: "lines"; data: EdgeMeshData };

/// Per-segment color overlay for document edges: the engine's line geometry has only one color and an
/// entity can have only one line mesh, so the sketch's per-edge coloring by constraint state is drawn
/// by the transient layer on top of the document lines (same position, later draw wins).
export interface TransientLineOverlay {
    readonly segments: Float32Array;
    readonly color: number;
    readonly dashed: boolean;
    /// Per-run line width in CSS pixels; absent means the scene-wide uniform width. Matches the document
    /// line mesh's `lineWidth`, so the overlay remains aligned with the document line it covers.
    readonly width?: number;
    /// Drawn at the near plane like the document line it covers. A sketch being edited is on-top, and
    /// its document lines are drawn at the near plane; an overlay at the true depth would lose to them
    /// and the per-segment colour would never show.
    readonly onTop: boolean;
}

/// Semi-transparent original geometry (Three's `faceTransparent`/ghost): world-transformed face geometry
/// overlaid on the solids at a fixed low opacity.
export interface TransientGhostMesh {
    position: Float32Array;
    normal: Float32Array;
    uv: Float32Array;
    index: Uint32Array;
    transform: readonly number[];
}

/// One frame of content handed to the engine's transient layer: the JSON only describes structure;
/// geometry goes through binary slices. `points` carries four floats per point (`x, y, z, size`), with
/// `size` the screen-space diameter in physical pixels.
export interface TransientPayload {
    json: string;
    vertices: Float32Array;
    indices: Uint32Array;
    segments: Float32Array;
    points: Float32Array;
}

interface FaceMeshJson {
    vertexOffset: number;
    vertexCount: number;
    indexOffset: number;
    indexCount: number;
}

interface FaceJson {
    mesh: number;
    transform: number[];
    color: [number, number, number, number];
    emissive: [number, number, number];
    flags: number;
}

interface LineRunJson {
    start: number;
    count: number;
    color: [number, number, number, number];
    emissive: [number, number, number];
    flags: number;
    /// Per-run line width (physical pixels); absent/0 means the scene-wide uniform width.
    width?: number;
}

/// The point analogue of `LineRunJson`: `start`/`count` are in points (four floats each).
interface PointRunJson {
    start: number;
    count: number;
    color: [number, number, number, number];
    emissive: [number, number, number];
    flags: number;
}

class PayloadBuilder {
    private readonly vertices: number[] = [];
    private readonly indices: number[] = [];
    private readonly segments: number[] = [];
    private readonly meshes: FaceMeshJson[] = [];
    private readonly faces: FaceJson[] = [];
    private readonly lineRuns: LineRunJson[] = [];
    /// Four floats per point: x, y, z, physical-pixel diameter.
    private readonly points: number[] = [];
    private readonly pointRuns: PointRunJson[] = [];
    /// Key of the run last written; consecutive points with the same key share the run.
    private pointRunKey = "";

    /// Face geometry + a set of instance matrices. Unlit faces read their base color directly, like
    /// transient lines and points; lighting is disabled by the flag rather than by an emissive material.
    addFaces(
        data: FaceMeshData,
        transforms: number[][],
        color: number,
        opacity: number,
        unlit: boolean,
        onTop: boolean,
        push = false,
    ): void {
        if (!data.position.length || !data.index.length || transforms.length === 0) return;
        const mesh = this.appendMesh(data.position, data.normal, data.index);
        const [r, g, b] = rgb(color);
        const flags = (unlit ? UNLIT : 0) | (onTop ? ON_TOP : 0) | (push ? PUSH : 0);
        for (const transform of transforms) {
            this.faces.push({
                mesh,
                transform: [...transform],
                color: [r, g, b, opacity],
                emissive: [0, 0, 0],
                flags,
            });
        }
    }

    /// Semi-transparent original geometry: Three faceTransparent's selectedFaceColor at 10% opacity,
    /// drawn unlit. A lit ghost takes the transient layer's lighting, which is much harsher than the
    /// document's, and lands as a dark green film over the geometry; unlit it is one even tint.
    ///
    /// Drawn before the preview entries and without a depth bias: the ghost blends first, the
    /// opaque preview then overwrites it on every pixel the preview covers (kept faces and removed
    /// geometry that happens to project inside the preview silhouette alike). The ghost therefore
    /// shows only where the original projects outside the preview — unlike Three, whose depth test
    /// also blends the ghost over the preview where removed geometry lies in front of it. It does
    /// not write depth (alpha < 1), so it never occludes transient geometry or lines behind it.
    addGhost(mesh: TransientGhostMesh): void {
        if (!mesh.position.length || !mesh.index.length) return;
        const index = this.appendMesh(mesh.position, mesh.normal, mesh.index);
        const [r, g, b] = rgb(VisualConfig.selectedFaceColor);
        this.faces.push({
            mesh: index,
            transform: [...mesh.transform],
            color: [r, g, b, 0.1],
            emissive: [0, 0, 0],
            flags: UNLIT,
        });
    }

    addLines(
        segments: Float32Array,
        color: number,
        opacity: number,
        onTop: boolean,
        dashed: boolean,
        width?: number,
    ): void {
        const kept = keepNonDegenerateSegments(segments);
        if (!kept) return;
        const start = this.segments.length / 7;
        let distance = 0;
        for (let at = 0; at + 5 < kept.position.length; at += 6) {
            const [ax, ay, az, bx, by, bz] = kept.position.slice(at, at + 6);
            this.segments.push(ax, ay, az, bx, by, bz, distance);
            distance += Math.hypot(bx - ax, by - ay, bz - az);
        }
        const [r, g, b] = rgb(color);
        this.lineRuns.push({
            start,
            count: kept.position.length / 6,
            color: [r, g, b, opacity],
            emissive: [0, 0, 0],
            flags: UNLIT | (onTop ? ON_TOP : 0) | (dashed ? DASH : 0),
            ...(width !== undefined ? { width } : {}),
        });
    }

    /// Screen-space points: `positions` holds three floats per point, `sizePx` is the diameter in
    /// physical pixels. Consecutive points with the same size/colour/flags share one run. The engine
    /// rejects the whole transient scene when any point has a non-finite coordinate/diameter or a
    /// non-positive diameter (taking previews, axes and annotations down with it), so such a marker is
    /// dropped here and only the bad marker is lost.
    addPoints(positions: Float32Array, sizePx: number, color: number, opacity: number, onTop: boolean): void {
        if (positions.length < 3) return;
        if (!Number.isFinite(sizePx) || sizePx <= 0) return;
        const start = this.points.length / 4;
        for (let at = 0; at + 2 < positions.length; at += 3) {
            const [x, y, z] = [positions[at], positions[at + 1], positions[at + 2]];
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
            this.points.push(x, y, z, sizePx);
        }
        const count = this.points.length / 4 - start;
        if (count === 0) return;
        const [r, g, b] = rgb(color);
        const flags = UNLIT | (onTop ? ON_TOP : 0);
        const key = `${sizePx}:${color}:${opacity}:${flags}`;
        if (key === this.pointRunKey && this.pointRuns.length > 0) {
            const previous = this.pointRuns[this.pointRuns.length - 1];
            previous.count += count;
            return;
        }
        this.pointRuns.push({ start, count, color: [r, g, b, opacity], emissive: [0, 0, 0], flags });
        this.pointRunKey = key;
    }

    build(): TransientPayload {
        return {
            json: JSON.stringify({
                meshes: this.meshes,
                faces: this.faces,
                lineRuns: this.lineRuns,
                pointRuns: this.pointRuns,
            }),
            vertices: new Float32Array(this.vertices),
            indices: new Uint32Array(this.indices),
            segments: new Float32Array(this.segments),
            points: new Float32Array(this.points),
        };
    }

    private appendMesh(position: Float32Array, normal: Float32Array, index: Uint32Array): number {
        const mesh = this.meshes.length;
        this.meshes.push({
            vertexOffset: this.vertices.length / 6,
            vertexCount: position.length / 3,
            indexOffset: this.indices.length,
            indexCount: index.length,
        });
        for (let at = 0; at < position.length; at += 3) {
            this.vertices.push(position[at], position[at + 1], position[at + 2]);
            this.vertices.push(normal[at] ?? 0, normal[at + 1] ?? 0, normal[at + 2] ?? 1);
        }
        for (const value of index) this.indices.push(value);
        return mesh;
    }
}

/// Transient visuals do not support per-vertex/per-segment colors; an array from the caller is
/// meaningless input.
function colorOf(data: { color?: number | number[] }, fallback = 0xcccccc): number {
    if (Array.isArray(data.color)) unsupported("Transient per-vertex/per-segment colors (M2)");
    return data.color ?? fallback;
}

/// Average color of a triangle's three vertices (per-vertex colors are linear RGB, converted back to
/// sRGB bytes).
function triangleColor(colors: number[], index: Uint32Array, triangle: number): number {
    let red = 0;
    let green = 0;
    let blue = 0;
    for (let corner = 0; corner < 3; corner++) {
        const vertex = index[triangle * 3 + corner];
        red += colors[vertex * 3] ?? 0;
        green += colors[vertex * 3 + 1] ?? 0;
        blue += colors[vertex * 3 + 2] ?? 0;
    }
    return (srgbByte(red / 3) << 16) | (srgbByte(green / 3) << 8) | srgbByte(blue / 3);
}

function srgbByte(value: number): number {
    const linear = Math.min(1, Math.max(0, value));
    const encoded = linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055;
    return Math.round(Math.min(1, Math.max(0, encoded)) * 255);
}

function rgb(color: number): [number, number, number] {
    return [((color >> 16) & 0xff) / 255, ((color >> 8) & 0xff) / 255, (color & 0xff) / 255];
}

export class GingerTransientRenderer {
    private readonly entries = new Map<number, TransientEntry>();
    private nextId = 1;

    get count(): number {
        return this.entries.size;
    }

    displayMesh(datas: ShapeMeshData[], options?: MeshOption): number {
        return this.add({ kind: "group", datas, options });
    }

    displayInstancedMesh(data: MeshLike, matrixs: Matrix4[], options?: MeshOption): number {
        return this.add({ kind: "instanced", data, matrixs: [...matrixs], options });
    }

    displayLineSegments(data: EdgeMeshData): number {
        return this.add({ kind: "lines", data });
    }

    setMeshColor(id: number, color: number): void {
        const entry = this.entries.get(id);
        if (!entry) return;
        if (entry.kind === "instanced") entry.data = { ...entry.data, color };
        if (entry.kind === "lines") entry.data = { ...entry.data, color };
        if (entry.kind === "group") {
            entry.datas = entry.datas.map((data) => ({ ...data, color }) as ShapeMeshData);
        }
    }

    setMeshOpacity(id: number, opacity: number): void {
        const entry = this.entries.get(id);
        if (!entry || entry.kind === "lines") return;
        entry.options = {
            ...entry.options,
            meshOpacity: opacity,
            lineOpacity: opacity,
            vertexOpacity: opacity,
        };
    }

    setPosition(id: number, position: Float32Array): void {
        const entry = this.entries.get(id);
        if (!entry || entry.kind === "instanced") return;
        if (entry.kind === "lines") {
            entry.data = { ...entry.data, position };
            return;
        }
        entry.datas = entry.datas.map((data) => ({ ...data, position }) as ShapeMeshData);
    }

    setInstanceMatrix(id: number, matrixs: Matrix4[]): void {
        const entry = this.entries.get(id);
        if (entry?.kind === "instanced") entry.matrixs = [...matrixs];
    }

    removeMesh(id: number): void {
        this.entries.delete(id);
    }

    clear(): void {
        this.entries.clear();
    }

    /// Encode one layer of the current entries for the engine's transient layers; `ghosts` is the
    /// semi-transparent original geometry, `annotations` are the document's annotations (dimension
    /// lines/arrows/text). `axes` appends the world-origin axes (enabled on the production path;
    /// disabled by default in tests to keep payload assertions simple). `pixelRatio` converts the
    /// CSS-pixel marker sizes (`VertexMeshData.size`, Three's `PointsMaterial` semantics) and line
    /// widths into physical pixels for the engine's screen-space primitives.
    ///
    /// `layer` selects what belongs in the payload. `TRANSIENT_BASE_LAYER` carries previews, ghosts,
    /// axes, document points and overlays that test depth (sketch constraint colours); the
    /// `TRANSIENT_OVERLAY_LAYER` carries the on-top visuals — drag arrows and annotations, the things
    /// that must stay readable over a preview — so their faces paint over the base layer's lines.
    buildPayload(
        ghosts: readonly TransientGhostMesh[] = [],
        axes = false,
        annotations: readonly AnnotationDraw[] = [],
        edges: readonly TransientLineOverlay[] = [],
        frames: readonly SectionFrameDraw[] = [],
        points: readonly { position: Float32Array; size: number; color: number }[] = [],
        pixelRatio = 1,
        layer: number = TRANSIENT_BASE_LAYER,
    ): TransientPayload {
        const builder = new PayloadBuilder();
        const overlay = layer === TRANSIENT_OVERLAY_LAYER;
        if (overlay) {
            this.appendAnnotations(builder, annotations);
            for (const frame of frames) this.appendSectionFrame(builder, frame);
        } else if (axes) {
            this.appendAxes(builder);
        }
        for (const edge of edges) {
            if (edge.onTop !== overlay) continue;
            builder.addLines(
                edge.segments,
                edge.color,
                1,
                edge.onTop,
                edge.dashed,
                lineWidthPx(edge.width, pixelRatio),
            );
        }
        if (!overlay) {
            // Ghosts go in before the transient entries: a preview that stands in for the result is
            // coplanar with the ghost on every face the operation keeps, and an equal-depth draw of the
            // ghost would veil it. Drawn first, the ghost keeps the pixels the preview does not cover —
            // the material the operation removes — which is what a ghost is for.
            for (const ghost of ghosts) builder.addGhost(ghost);
        }
        for (const entry of this.entries.values()) {
            if (entry.kind === "group" && entry.options?.onTop === undefined) {
                // Vertex markers default to on-top even without an option, so a mixed group splits
                // by kind: faces/edges test depth in the base layer, markers join the overlay so
                // annotations and drag arrows cannot paint over them.
                const datas = entry.datas.filter((data) => MeshDataUtils.isVertexMesh(data) === overlay);
                if (datas.length > 0) this.appendGroup(builder, datas, entry.options, pixelRatio);
                continue;
            }
            const entryOnTop = entry.kind !== "lines" && !!entry.options?.onTop;
            if (entryOnTop !== overlay) continue;
            if (entry.kind === "group") {
                this.appendGroup(builder, entry.datas, entry.options, pixelRatio);
            }
            if (entry.kind === "instanced") {
                builder.addFaces(
                    { ...entry.data, range: [], groups: [] } as FaceMeshData,
                    entry.matrixs.map((matrix) => [...matrix.toArray()]),
                    colorOf(entry.data),
                    entry.options?.meshOpacity ?? 1,
                    !!entry.options?.unlit,
                    !!entry.options?.onTop,
                );
            }
            if (entry.kind === "lines") {
                builder.addLines(
                    entry.data.position,
                    colorOf(entry.data),
                    1,
                    false,
                    entry.data.lineType === "dash",
                    lineWidthPx(entry.data.lineWidth, pixelRatio),
                );
            }
        }
        if (!overlay) {
            // Standalone points in the document use the same implementation as transient vertex markers
            // (world position plus a CSS-pixel diameter scaled by the canvas ratio).
            for (const point of points) {
                this.appendVertices(
                    builder,
                    {
                        position: point.position,
                        range: [],
                        size: point.size,
                        color: point.color,
                    } as VertexMeshData,
                    undefined,
                    pixelRatio,
                );
            }
        }
        return builder.build();
    }

    /// World-origin axes: added before the document's transient objects, so when the two overlap the
    /// later-drawn document visual wins; the axis segments write real depth like other transient segments
    /// and are properly occluded by model solids.
    private appendAxes(builder: PayloadBuilder): void {
        const ends: readonly [number, number, number][] = [
            [AXIS_LENGTH, 0, 0],
            [0, AXIS_LENGTH, 0],
            [0, 0, AXIS_LENGTH],
        ];
        ends.forEach((end, index) => {
            builder.addLines(
                new Float32Array([0, 0, 0, end[0], end[1], end[2]]),
                AXIS_COLORS[index],
                1,
                false,
                false,
            );
        });
    }

    /// Annotation geometry: dimension lines are unlit lines; arrows and text are unlit faces. The faces
    /// carry `PUSH`, corresponding to Three `AnnotationBatch`'s `polygonOffsetFactor = -10`—annotations
    /// often sit on the surface they annotate, and without separating them from the surface they would
    /// fight coplanar triangles pixel by pixel over depth.
    private appendAnnotations(builder: PayloadBuilder, annotations: readonly AnnotationDraw[]): void {
        for (const draw of annotations) {
            if (draw.segments.length > 0) {
                builder.addLines(new Float32Array(draw.segments), draw.color, 1, false, false);
            }
            if (draw.triangles.length === 0) continue;
            const position = new Float32Array(draw.triangles);
            const index = new Uint32Array(position.length / 3);
            for (let at = 0; at < index.length; at++) index[at] = at;
            builder.addFaces(
                {
                    position,
                    normal: new Float32Array(0),
                    uv: new Float32Array(0),
                    index,
                    range: [],
                    groups: [],
                    color: draw.color,
                } as FaceMeshData,
                [IDENTITY],
                draw.color,
                1,
                true,
                false,
                true,
            );
        }
    }

    /// Section plane reference frame: like Three's `ThreeSectionPlaneObject` it does not test depth
    /// (on top); the frame lines are unlit lines and the name is an unlit face.
    private appendSectionFrame(builder: PayloadBuilder, frame: SectionFrameDraw): void {
        if (frame.segments.length > 0) {
            builder.addLines(new Float32Array(frame.segments), frame.color, 1, true, false);
        }
        if (frame.triangles.length === 0) return;
        const position = new Float32Array(frame.triangles);
        const index = new Uint32Array(position.length / 3);
        for (let at = 0; at < index.length; at++) index[at] = at;
        builder.addFaces(
            {
                position,
                normal: new Float32Array(0),
                uv: new Float32Array(0),
                index,
                range: [],
                groups: [],
                color: frame.color,
            } as FaceMeshData,
            [IDENTITY],
            frame.color,
            1,
            true,
            true,
        );
    }

    private appendGroup(
        builder: PayloadBuilder,
        datas: ShapeMeshData[],
        options?: MeshOption,
        pixelRatio = 1,
    ): void {
        for (const data of datas) {
            if (MeshDataUtils.isVertexMesh(data)) {
                this.appendVertices(builder, data, options, pixelRatio);
            } else if (MeshDataUtils.isEdgeMesh(data)) {
                // Per-segment colors (sketch constraint coloring): split into multiple line runs by
                // color, since the engine's line geometry has only one color.
                if (Array.isArray(data.color)) {
                    for (const run of edgeColorRuns(data)) {
                        builder.addLines(
                            new Float32Array(run.segments),
                            run.color || VisualConfig.defaultEdgeColor,
                            options?.lineOpacity ?? 1,
                            !!options?.onTop,
                            run.lineType === "dash",
                            lineWidthPx(data.lineWidth, pixelRatio),
                        );
                    }
                    continue;
                }
                builder.addLines(
                    data.position,
                    colorOf(data),
                    options?.lineOpacity ?? 1,
                    !!options?.onTop,
                    data.lineType === "dash",
                    lineWidthPx(data.lineWidth, pixelRatio),
                );
            } else if (MeshDataUtils.isFaceMesh(data)) {
                // Per-vertex colors: an engine transient face instance has one color each, so this is
                // approximated by grouping triangles by average color.
                if (Array.isArray(data.color)) {
                    this.appendVertexColoredFaces(builder, data, options);
                    continue;
                }
                builder.addFaces(
                    data,
                    [IDENTITY],
                    colorOf(data),
                    options?.meshOpacity ?? 1,
                    !!options?.unlit,
                    !!options?.onTop,
                );
            }
        }
    }

    /// Vertex markers are screen-space points: the engine expands each one to a pixel-space quad in clip
    /// space and anti-aliases a circle in the fragment shader, so the marker always faces the camera at a
    /// fixed on-screen size. `data.size` is the CSS-pixel diameter (same semantics as Three's
    /// `PointsMaterial.size`); multiplying it by `pixelRatio` gives the physical-pixel diameter the
    /// engine expects. Invalid sizes are dropped by `addPoints` rather than coerced to 1 px, which would
    /// draw the marker at the wrong size/place.
    private appendVertices(
        builder: PayloadBuilder,
        data: VertexMeshData,
        options?: MeshOption,
        pixelRatio = 1,
    ): void {
        if (!data.position.length) return;
        builder.addPoints(
            data.position,
            data.size * pixelRatio,
            colorOf(data, 0x33ff33),
            options?.vertexOpacity ?? 1,
            options?.onTop ?? true,
        );
    }

    /// Per-vertex-colored transient faces: Three interpolates vertices, but an engine face instance has
    /// only one color; group consecutive triangles by average color, one face instance per group (color
    /// boundaries follow triangles, visually equivalent to flat shading).
    private appendVertexColoredFaces(
        builder: PayloadBuilder,
        data: FaceMeshData,
        options?: MeshOption,
    ): void {
        const colors = data.color as number[];
        const triangles = data.index.length / 3;
        let group: number[] = [];
        let color: number | undefined;
        const flush = () => {
            if (group.length === 0 || color === undefined) return;
            builder.addFaces(
                this.subFace(data, group),
                [IDENTITY],
                color,
                options?.meshOpacity ?? 1,
                !!options?.unlit,
                !!options?.onTop,
            );
            group = [];
        };
        for (let triangle = 0; triangle < triangles; triangle++) {
            const next = triangleColor(colors, data.index, triangle);
            if (color === undefined || next === color) {
                color = next;
                group.push(triangle);
                continue;
            }
            flush();
            color = next;
            group.push(triangle);
        }
        flush();
    }

    /// Extract standalone face data for a set of triangles (positions/normals expanded by the original
    /// vertex indexes, with indexes remapped).
    private subFace(data: FaceMeshData, triangles: number[]): FaceMeshData {
        const vertexIndexes = new Map<number, number>();
        const position: number[] = [];
        const normal: number[] = [];
        const index: number[] = [];
        for (const triangle of triangles) {
            for (let corner = 0; corner < 3; corner++) {
                const source = data.index[triangle * 3 + corner];
                let mapped = vertexIndexes.get(source);
                if (mapped === undefined) {
                    mapped = vertexIndexes.size;
                    vertexIndexes.set(source, mapped);
                    position.push(
                        data.position[source * 3],
                        data.position[source * 3 + 1],
                        data.position[source * 3 + 2],
                    );
                    normal.push(
                        data.normal[source * 3] ?? 0,
                        data.normal[source * 3 + 1] ?? 0,
                        data.normal[source * 3 + 2] ?? 1,
                    );
                }
                index.push(mapped);
            }
        }
        return {
            position: new Float32Array(position),
            normal: new Float32Array(normal),
            uv: new Float32Array(0),
            index: new Uint32Array(index),
            range: [],
            groups: [],
        } as FaceMeshData;
    }

    private add(entry: TransientEntry): number {
        const id = this.nextId++;
        this.entries.set(id, entry);
        return id;
    }
}
