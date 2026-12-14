// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { Matrix4, MeshDataUtils, VisualConfig, XYZ } from "@chili3d/core";
import {
    GingerTransientRenderer,
    TRANSIENT_BASE_LAYER,
    TRANSIENT_OVERLAY_LAYER,
} from "../src/transientRenderer";

const UNLIT = 1;
const ON_TOP = 2;
const DASH = 4;

function face(color = 0x3b82f6) {
    return {
        position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        uv: new Float32Array([0, 0, 1, 0, 0, 1]),
        index: new Uint32Array([0, 1, 2]),
        range: [],
        groups: [],
        color,
    };
}

function parsed(
    transient: GingerTransientRenderer,
    ghosts: Parameters<GingerTransientRenderer["buildPayload"]>[0] = [],
    layer = TRANSIENT_BASE_LAYER,
) {
    const payload = transient.buildPayload(ghosts, false, [], [], [], [], 1, layer);
    return { ...payload, json: JSON.parse(payload.json) };
}

describe("GingerTransientRenderer", () => {
    test("encodes faces, lines and point markers for the engine transient layer", () => {
        const transient = new GingerTransientRenderer();
        transient.displayMesh(
            [
                face(),
                MeshDataUtils.createEdgeMesh(XYZ.zero, XYZ.unitX, 0xff0000, "solid"),
                MeshDataUtils.createVertexMesh(XYZ.zero, 8, 0x00ff00),
            ],
            { meshOpacity: 0.5, onTop: true },
        );
        // On-top visuals are published in the overlay engine layer.
        const payload = parsed(transient, [], TRANSIENT_OVERLAY_LAYER);
        const data = payload.json as {
            meshes: unknown[];
            faces: { color: number[]; emissive: number[]; flags: number }[];
            lineRuns: { color: number[]; flags: number; count: number }[];
            pointRuns: {
                start: number;
                count: number;
                color: number[];
                emissive: number[];
                flags: number;
            }[];
        };

        // Faces keep their mesh instance; every point goes through the screen-space point buffer
        // instead, so the sphere-template mesh path is gone.
        expect(data.meshes).toHaveLength(1);
        expect(data.faces).toHaveLength(1);
        expect(data.lineRuns).toHaveLength(1);
        expect(data.pointRuns).toHaveLength(1);
        expect(payload.vertices.length).toBe(3 * 6);
        expect(payload.indices.length).toBe(3);
        expect(payload.segments.length).toBe(7);

        // Faces: semi-transparent + on top, and non-unlit ones use the base color.
        expect(data.faces[0].color[3]).toBeCloseTo(0.5);
        expect(data.faces[0].flags).toBe(ON_TOP);
        expect(data.faces[0].emissive).toEqual([0, 0, 0]);

        // Lines: unlit + on top, with the color supplied by the caller.
        expect(data.lineRuns[0].flags).toBe(UNLIT | ON_TOP);
        expect(data.lineRuns[0].color.slice(0, 3)).toEqual([1, 0, 0]);
        expect(data.lineRuns[0].count).toBe(1);

        // Points: xyz + physical-pixel diameter in one buffer, unlit + on top, caller's color.
        expect(Array.from(payload.points)).toEqual([0, 0, 0, 8]);
        expect(data.pointRuns[0]).toEqual({
            start: 0,
            count: 1,
            color: [0, 1, 0, 1],
            emissive: [0, 0, 0],
            flags: UNLIT | ON_TOP,
        });
    });

    test("encodes unlit faces with their visible base color", () => {
        const transient = new GingerTransientRenderer();
        transient.displayMesh([face(0xffff00)], { unlit: true, onTop: true });

        const payload = parsed(transient, [], TRANSIENT_OVERLAY_LAYER);
        const data = payload.json as {
            faces: { color: number[]; emissive: number[]; flags: number }[];
        };
        expect(data.faces).toHaveLength(1);
        expect(data.faces[0].color).toEqual([1, 1, 0, 1]);
        expect(data.faces[0].emissive).toEqual([0, 0, 0]);
        expect(data.faces[0].flags).toBe(UNLIT | ON_TOP);
    });

    test("writes each point as xyz plus its pixel diameter without world scaling", () => {
        const transient = new GingerTransientRenderer();
        transient.displayMesh([
            MeshDataUtils.createVertexMesh(new XYZ(1, 2, 3), 10, 0xff0000),
            MeshDataUtils.createVertexMesh(new XYZ(-2, 0, 5), 10, 0xff0000),
        ]);
        const payload = parsed(transient, [], TRANSIENT_OVERLAY_LAYER);
        const data = payload.json as {
            meshes: unknown[];
            faces: unknown[];
            pointRuns: { start: number; count: number; color: number[] }[];
        };
        // Vertex markers default to on-top and therefore live in the overlay layer.
        // The size is the physical-pixel diameter; no worldPerPixel conversion happens any more.
        expect(Array.from(payload.points)).toEqual([1, 2, 3, 10, -2, 0, 5, 10]);
        // Same size + colour + flags share one run.
        expect(data.pointRuns).toEqual([
            { start: 0, count: 2, color: [1, 0, 0, 1], emissive: [0, 0, 0], flags: UNLIT | ON_TOP },
        ]);
        // Points no longer allocate sphere template geometry or face instances.
        expect(data.meshes).toHaveLength(0);
        expect(data.faces).toHaveLength(0);
    });

    test("scales marker diameters from CSS to physical pixels with the view's pixel ratio", () => {
        const transient = new GingerTransientRenderer();
        transient.displayMesh([MeshDataUtils.createVertexMesh(XYZ.zero, 5, 0xff0000)]);
        const payload = transient.buildPayload([], false, [], [], [], [], 2, TRANSIENT_OVERLAY_LAYER);
        // `VertexMeshData.size` is a CSS-pixel diameter (Three's PointsMaterial semantics); the
        // engine expands a quad in physical pixels, so it must be scaled by the canvas ratio.
        expect(Array.from(payload.points)).toEqual([0, 0, 0, 10]);
    });

    test("splits point runs when the size or colour differs", () => {
        const transient = new GingerTransientRenderer();
        transient.displayMesh([
            MeshDataUtils.createVertexMesh(new XYZ(0, 0, 0), 4, 0xff0000),
            MeshDataUtils.createVertexMesh(new XYZ(1, 0, 0), 4, 0xff0000),
            MeshDataUtils.createVertexMesh(new XYZ(2, 0, 0), 6, 0x0000ff),
            MeshDataUtils.createVertexMesh(new XYZ(3, 0, 0), 4, 0xff0000),
        ]);
        const data = parsed(transient, [], TRANSIENT_OVERLAY_LAYER).json as {
            pointRuns: { start: number; count: number; color: number[] }[];
        };
        // Runs are contiguous ranges over the point buffer: red(4) × 2, blue(6), red(4).
        expect(data.pointRuns.map((run) => [run.start, run.count, ...run.color])).toEqual([
            [0, 2, 1, 0, 0, 1],
            [2, 1, 0, 0, 1, 1],
            [3, 1, 1, 0, 0, 1],
        ]);
    });

    test("scales explicit line widths from CSS to physical pixels", () => {
        const transient = new GingerTransientRenderer();
        const edge = MeshDataUtils.createEdgeMesh(XYZ.zero, XYZ.unitX, 0xff0000, "solid");
        edge.lineWidth = 2;
        transient.displayMesh([edge]);
        const payload = transient.buildPayload([], false, [], [], [], [], 2);
        const data = JSON.parse(payload.json) as { lineRuns: { width?: number }[] };
        expect(data.lineRuns[0].width).toBe(4);
        expect(edge.lineWidth).toBe(2);
    });

    test.each([
        [0.1, 1, 0.25],
        [6, 2, 8],
    ])("clamps a transient line width of %s CSS pixels at ratio %s", (width, ratio, expected) => {
        const transient = new GingerTransientRenderer();
        const edge = MeshDataUtils.createEdgeMesh(XYZ.zero, XYZ.unitX, 0xff0000, "solid");
        edge.lineWidth = width;
        transient.displayMesh([edge]);
        const payload = transient.buildPayload([], false, [], [], [], [], ratio);
        const data = JSON.parse(payload.json) as { lineRuns: { width?: number }[] };
        expect(data.lineRuns[0].width).toBe(expected);
    });

    test("emits no point run without points", () => {
        const transient = new GingerTransientRenderer();
        const payload = transient.buildPayload();
        const data = JSON.parse(payload.json) as { pointRuns: unknown[] };
        expect(data.pointRuns).toEqual([]);
        expect(payload.points.length).toBe(0);
    });

    test("reflects position, color and instance matrix updates", () => {
        const transient = new GingerTransientRenderer();
        const instanced = transient.displayInstancedMesh(face(), [Matrix4.identity()]);
        transient.setInstanceMatrix(instanced, [Matrix4.fromTranslation(4, 5, 6)]);
        transient.setMeshColor(instanced, 0x010203);
        const lines = transient.displayLineSegments(
            MeshDataUtils.createEdgeMesh(XYZ.zero, XYZ.unitX, 0xffffff, "solid"),
        );
        transient.setPosition(lines, new Float32Array([0, 0, 1, 1, 0, 1]));

        const payload = parsed(transient);
        const data = payload.json as {
            faces: { transform: number[]; color: number[] }[];
            lineRuns: { color: number[] }[];
        };
        expect(data.faces[0].transform.slice(12, 15)).toEqual([4, 5, 6]);
        expect(data.faces[0].color.slice(0, 3)).toEqual([1 / 255, 2 / 255, 3 / 255]);
        // The segment endpoints are replaced; the cumulative distances are 0 and 1.
        expect(Array.from(payload.segments)).toEqual([0, 0, 1, 1, 0, 1, 0]);
    });

    test("appends semi-transparent ghosts with the Three ghost colour", () => {
        const transient = new GingerTransientRenderer();
        const mesh = face();
        const payload = transient.buildPayload([
            {
                position: mesh.position,
                normal: mesh.normal,
                uv: mesh.uv,
                index: mesh.index,
                transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
            },
        ]);
        const data = JSON.parse(payload.json) as { faces: { color: number[]; flags: number }[] };
        expect(data.faces).toHaveLength(1);
        expect(data.faces[0].color[3]).toBeCloseTo(0.1);
        const [r, g, b] = [
            (VisualConfig.selectedFaceColor >> 16) & 0xff,
            (VisualConfig.selectedFaceColor >> 8) & 0xff,
            VisualConfig.selectedFaceColor & 0xff,
        ];
        expect(data.faces[0].color.slice(0, 3)).toEqual([r / 255, g / 255, b / 255]);
        // Unlit, and with no depth bias: the ghost is one even tint, and a preview that stands in for
        // the result wins the coplanar tie, leaving the ghost only the material the operation removes.
        expect(data.faces[0].flags).toBe(1);
    });

    test("ignores the Three preview depth bias: the transient layer relies on draw order and depth write", () => {
        const transient = new GingerTransientRenderer();
        transient.displayMesh([face()], { meshOpacity: 1, push: true });
        const data = parsed(transient).json as { faces: { flags: number }[] };

        // Bit 3 (coplanar push) is for annotations only. A pushed preview face skips depth write
        // and could not occlude its own back faces; the ghost is drawn first without writing depth,
        // so the unpushed preview overwrites it on the kept faces.
        expect(data.faces[0].flags).toBe(0);
    });

    test("draws the ghosts before the transient entries so a preview covers them", () => {
        const transient = new GingerTransientRenderer();
        const mesh = face();
        transient.displayMesh([face()], { meshOpacity: 1 });
        const data = parsed(transient, [
            {
                position: mesh.position,
                normal: mesh.normal,
                uv: mesh.uv,
                index: mesh.index,
                transform: Matrix4.identity().toArray(),
            },
        ]).json as { faces: { color: number[]; flags: number }[] };

        // Ghost first: at equal depth the later (preview) draw wins, while the ghost still draws
        // where the original stands out of the preview.
        expect(data.faces).toHaveLength(2);
        expect(data.faces[0].color[3]).toBeCloseTo(0.1);
        expect(data.faces[1].color[3]).toBe(1);
    });

    test("splits a group without options: faces stay in the base layer, vertex markers go to the overlay", () => {
        const transient = new GingerTransientRenderer();
        transient.displayMesh([face(0x123456), MeshDataUtils.createVertexMesh(XYZ.zero, 6, 0x00ff00)]);
        const base = parsed(transient).json as { faces: unknown[]; pointRuns: unknown[] };
        const overlay = parsed(transient, [], TRANSIENT_OVERLAY_LAYER).json as {
            faces: unknown[];
            pointRuns: unknown[];
        };
        expect(base.faces).toHaveLength(1);
        expect(base.pointRuns).toEqual([]);
        expect(overlay.faces).toEqual([]);
        expect(overlay.pointRuns).toHaveLength(1);
    });

    test("publishes on-top visuals into the overlay layer, apart from the base layer", () => {
        const transient = new GingerTransientRenderer();
        // The handle goes in first (a drag refreshes it before the preview body). Within one engine
        // layer the faces are painter-ordered by upload, and lines always paint after faces; separate
        // layers are what let the handle's faces cover the body's edges.
        transient.displayMesh([face(0x3b82f6)], { meshOpacity: 1, onTop: true });
        transient.displayMesh([face(0xdedede)], { meshOpacity: 1 });
        transient.displayMesh([face(0xff0000)], { meshOpacity: 1, unlit: true, onTop: true });

        const base = parsed(transient).json as { faces: { color: number[]; flags: number }[] };
        const overlay = parsed(transient, [], TRANSIENT_OVERLAY_LAYER).json as {
            faces: { color: number[]; flags: number }[];
        };

        // The base layer holds only the depth-tested preview body.
        expect(base.faces).toHaveLength(1);
        expect(base.faces[0].color.slice(0, 3)).toEqual([0xde / 255, 0xde / 255, 0xde / 255]);
        expect(base.faces[0].flags & ON_TOP).toBe(0);
        // The overlay layer holds both on-top handles, in upload order.
        expect(overlay.faces.map((entry) => entry.color.slice(0, 3))).toEqual([
            [0x3b / 255, 0x82 / 255, 0xf6 / 255],
            [1, 0, 0],
        ]);
        expect(overlay.faces.every((entry) => (entry.flags & ON_TOP) === ON_TOP)).toBe(true);
    });

    test("splits on-top edge overlays and annotations into the overlay layer", () => {
        const transient = new GingerTransientRenderer();
        const segments = new Float32Array([0, 0, 0, 1, 0, 0]);
        const base = transient.buildPayload(
            [],
            false,
            [],
            [
                { segments, color: 0xff0000, dashed: false, onTop: false },
                { segments, color: 0x00ff00, dashed: false, onTop: true },
            ],
            [],
            [],
            1,
            TRANSIENT_BASE_LAYER,
        );
        const overlay = transient.buildPayload(
            [],
            false,
            [],
            [
                { segments, color: 0xff0000, dashed: false, onTop: false },
                { segments, color: 0x00ff00, dashed: false, onTop: true },
            ],
            [],
            [],
            1,
            TRANSIENT_OVERLAY_LAYER,
        );
        const baseRuns = (JSON.parse(base.json) as { lineRuns: { color: number[]; flags: number }[] })
            .lineRuns;
        const overlayRuns = (JSON.parse(overlay.json) as { lineRuns: { color: number[]; flags: number }[] })
            .lineRuns;
        // The depth-tested overlay stays with the model; the on-top one moves above it.
        expect(baseRuns.map((run) => run.color.slice(0, 3))).toEqual([[1, 0, 0]]);
        expect(overlayRuns.map((run) => run.color.slice(0, 3))).toEqual([[0, 1, 0]]);
        expect(overlayRuns[0].flags & ON_TOP).toBe(ON_TOP);
    });

    test("marks dashed lines for the engine dash shader", () => {
        const transient = new GingerTransientRenderer();
        const edge = MeshDataUtils.createEdgeMesh(XYZ.zero, XYZ.unitX, 0xffffff, "dash");
        transient.displayLineSegments(edge);
        const data = parsed(transient).json as { lineRuns: { flags: number }[] };
        expect(data.lineRuns[0].flags).toBe(UNLIT | DASH);
        transient.clear();
        expect(transient.buildPayload().json).toBe(
            JSON.stringify({ meshes: [], faces: [], lineRuns: [], pointRuns: [] }),
        );
    });

    test("appends the Three-style world origin axes when asked", () => {
        const transient = new GingerTransientRenderer();
        const payload = transient.buildPayload([], true);
        const data = JSON.parse(payload.json) as {
            lineRuns: { color: number[]; flags: number; count: number }[];
        };
        // Three's `AxesHelper(250)`: X red, Y green, Z blue, 250 mm each, ordinary (not on-top) segments.
        expect(data.lineRuns).toHaveLength(3);
        expect(data.lineRuns.map((run) => run.color.slice(0, 3))).toEqual([
            [1, 0, 0],
            [0, 1, 0],
            [0, 0, 1],
        ]);
        expect(data.lineRuns.every((run) => run.flags === UNLIT && run.count === 1)).toBe(true);
        expect(Array.from(payload.segments)).toEqual([
            0, 0, 0, 250, 0, 0, 0, 0, 0, 0, 0, 250, 0, 0, 0, 0, 0, 0, 0, 250, 0,
        ]);
    });
});

describe("GingerTransientRenderer document points", () => {
    test("draws point-only shapes as screen-space points sized in pixels", () => {
        const transient = new GingerTransientRenderer();
        const payload = transient.buildPayload(
            [],
            false,
            [],
            [],
            [],
            [{ position: new Float32Array([1, 2, 3, 4, 5, 6]), size: 8, color: 0x33ff33 }],
        );
        const data = JSON.parse(payload.json) as {
            meshes: unknown[];
            faces: unknown[];
            pointRuns: { start: number; count: number; color: number[]; flags: number }[];
        };
        // Two world-space points, each with its 8 px diameter; no sphere geometry is built.
        expect(data.meshes).toHaveLength(0);
        expect(data.faces).toHaveLength(0);
        expect(Array.from(payload.points)).toEqual([1, 2, 3, 8, 4, 5, 6, 8]);
        // Points are unlit (so the colour is exact) and on top, in one run.
        expect(data.pointRuns).toHaveLength(1);
        expect(data.pointRuns[0].start).toBe(0);
        expect(data.pointRuns[0].count).toBe(2);
        expect(data.pointRuns[0].color).toEqual([0x33 / 255, 1, 0x33 / 255, 1]);
        expect(data.pointRuns[0].flags & UNLIT).toBe(UNLIT);
        expect(data.pointRuns[0].flags & ON_TOP).toBe(ON_TOP);
    });

    test("scales document point diameters by the view's pixel ratio too", () => {
        const transient = new GingerTransientRenderer();
        const payload = transient.buildPayload(
            [],
            false,
            [],
            [],
            [],
            [{ position: new Float32Array([1, 2, 3]), size: 8, color: 0x33ff33 }],
            2,
        );
        // Document points share the transient marker path, so an 8 CSS-pixel point is 16 physical
        // pixels on a 2× device.
        expect(Array.from(payload.points)).toEqual([1, 2, 3, 16]);
    });
});

describe("GingerTransientRenderer invalid point markers", () => {
    test("skips points with a non-finite or non-positive pixel size", () => {
        const transient = new GingerTransientRenderer();
        transient.displayMesh([
            MeshDataUtils.createVertexMesh(new XYZ(1, 2, 3), 8, 0xff0000),
            MeshDataUtils.createVertexMesh(new XYZ(4, 5, 6), Number.NaN, 0xff0000),
            MeshDataUtils.createVertexMesh(new XYZ(7, 8, 9), Number.POSITIVE_INFINITY, 0xff0000),
            MeshDataUtils.createVertexMesh(new XYZ(10, 11, 12), 0, 0xff0000),
            MeshDataUtils.createVertexMesh(new XYZ(13, 14, 15), 8, 0xff0000),
        ]);
        const payload = parsed(transient, [], TRANSIENT_OVERLAY_LAYER);
        // Only the two valid markers are packed; the bad ones neither reach the buffer nor take the
        // valid ones down with them.
        expect(Array.from(payload.points)).toEqual([1, 2, 3, 8, 13, 14, 15, 8]);
        const data = payload.json as { pointRuns: unknown[] };
        expect(data.pointRuns).toEqual([
            { start: 0, count: 2, color: [1, 0, 0, 1], emissive: [0, 0, 0], flags: UNLIT | ON_TOP },
        ]);
    });

    test("skips points whose coordinates are not finite", () => {
        const transient = new GingerTransientRenderer();
        const nanX = {
            position: new Float32Array([Number.NaN, 0, 0, 1, 2, 3]),
            range: [],
            size: 6,
            color: 0x00ff00,
        };
        const infinityY = {
            position: new Float32Array([4, Number.POSITIVE_INFINITY, 5, 6, 7, 8]),
            range: [],
            size: 6,
            color: 0x00ff00,
        };
        transient.displayMesh([nanX, infinityY]);
        const payload = parsed(transient, [], TRANSIENT_OVERLAY_LAYER);
        expect(Array.from(payload.points)).toEqual([1, 2, 3, 6, 6, 7, 8, 6]);
        const data = payload.json as { pointRuns: unknown[] };
        expect(data.pointRuns).toEqual([
            { start: 0, count: 2, color: [0, 1, 0, 1], emissive: [0, 0, 0], flags: UNLIT | ON_TOP },
        ]);
    });

    test("emits no point run when every point is rejected", () => {
        const transient = new GingerTransientRenderer();
        const nonFinite = {
            position: new Float32Array([Number.NaN, Number.NEGATIVE_INFINITY, 0]),
            range: [],
            size: 6,
            color: 0x00ff00,
        };
        transient.displayMesh([MeshDataUtils.createVertexMesh(new XYZ(0, 0, 0), 0, 0xff0000), nonFinite]);
        const payload = parsed(transient);
        expect(payload.points.length).toBe(0);
        expect((payload.json as { pointRuns: unknown[] }).pointRuns).toEqual([]);
    });
});

describe("GingerTransientRenderer per-vertex colours", () => {
    test("splits an edge mesh with per-vertex colours into colour runs", () => {
        const transient = new GingerTransientRenderer();
        const edge = {
            position: new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 0, 2, 0, 0]),
            range: [],
            lineType: "solid" as const,
            color: [0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0],
        };
        transient.displayMesh([edge]);
        const data = JSON.parse(transient.buildPayload().json) as {
            lineRuns: { color: number[] }[];
        };
        // Two runs, blue segment + red segment (linear RGB converted back to sRGB bytes).
        expect(data.lineRuns).toHaveLength(2);
        expect(data.lineRuns[0].color.slice(0, 3)).toEqual([0, 0, 1]);
        expect(data.lineRuns[1].color.slice(0, 3)).toEqual([1, 0, 0]);
    });

    test("groups vertex-coloured triangles by their average colour", () => {
        const transient = new GingerTransientRenderer();
        const face = {
            position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 2, 0, 0, 3, 0, 0, 2, 1, 0]),
            normal: new Float32Array(18).fill(0),
            uv: new Float32Array(0),
            index: new Uint32Array([0, 1, 2, 3, 4, 5]),
            range: [],
            groups: [],
            color: [1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1],
        };
        transient.displayMesh([face]);
        const data = JSON.parse(transient.buildPayload().json) as {
            faces: { color: number[] }[];
        };
        expect(data.faces).toHaveLength(2);
        expect(data.faces[0].color.slice(0, 3)).toEqual([1, 0, 0]);
        expect(data.faces[1].color.slice(0, 3)).toEqual([0, 0, 1]);
    });
});
