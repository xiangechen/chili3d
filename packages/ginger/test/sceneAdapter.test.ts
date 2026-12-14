// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    AssemblyInstance,
    AssemblyNode,
    AssemblyPart,
    BodyInstanceNode,
    Component,
    ComponentNode,
    EditableShapeNode,
    FaceMaterialPair,
    type ISubShape,
    Material,
    Matrix4,
    ShapeTypes,
    VisualConfig,
    type VisualShapeData,
    VisualStates,
    XY,
    XYZ,
} from "@chili3d/core";
import { MockShape, TestDocument } from "@chili3d/core/test-utils";
import type { WebModel } from "../lib/ginger_web";
import { cadPatchBinary, encodeCadBinary } from "../src/gcad";
import { GingerHighlighter } from "../src/highlighter";
import { GingerIdMap } from "../src/idMap";
import { PickMapper } from "../src/pickMapper";
import { edgeColorRuns, SceneAdapter } from "../src/sceneAdapter";
import type { GingerDocument } from "../src/types";
import { GingerVisualObject } from "../src/visualObject";

function scene() {
    const document = new TestDocument();
    const solid = new MockShape({ id: "solid" });
    const face = Object.assign(new MockShape({ id: "face", shapeType: ShapeTypes.face }), {
        index: 0,
        parent: solid,
    }) as unknown as ISubShape;
    const edge = Object.assign(new MockShape({ id: "edge", shapeType: ShapeTypes.edge }), {
        index: 1,
        parent: solid,
    }) as unknown as ISubShape;
    Object.defineProperty(solid, "mesh", {
        value: {
            faces: {
                position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
                normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
                uv: new Float32Array([0, 0, 1, 0, 0, 1]),
                index: new Uint32Array([0, 1, 2]),
                range: [{ start: 0, count: 3, shape: face }],
                groups: [],
            },
            edges: {
                position: new Float32Array([0, 0, 0, 1, 0, 0]),
                range: [{ start: 0, count: 2, shape: edge }],
                lineType: "solid",
            },
            vertexs: undefined,
        },
    });
    const node = new EditableShapeNode({ document, name: "solid", shape: solid });
    const visual = new GingerVisualObject(node, () => {});
    const ids = new GingerIdMap();
    const adapter = new SceneAdapter(document, ids);
    return { document, solid, face, edge, node, visual, ids, adapter };
}

/// Start offset of the first line mesh in the GCAD bytes: header + materials + all face mesh records.
function lineMeshesStart(document: GingerDocument): number {
    let offset = 32 + document.materials.length * 44;
    for (const mesh of document.meshes) {
        const vertices = mesh.positions ? mesh.positions.length / 3 : mesh.vertices.length;
        offset += 24 + vertices * 32 + mesh.indices.length * 4 + mesh.faceOfTriangle.length * 8;
    }
    return offset;
}

function faceMaterialPair(faceIndex: number, materialIndex: number): FaceMaterialPair {
    return new FaceMaterialPair({ faceIndex, materialIndex });
}

/// A two-faced solid with its first face on `base` and its second on `red` — the paint lives in
/// `faceMaterialPair`, so a `BodyInstanceNode` of it can be painted differently.
function paintedScene() {
    const document = new TestDocument();
    const solid = new MockShape({ id: "painted-solid" });
    const faces = [0, 1].map(
        (index) =>
            Object.assign(new MockShape({ id: `painted-face-${index}`, shapeType: ShapeTypes.face }), {
                index,
                parent: solid,
            }) as unknown as ISubShape,
    );
    const edge = Object.assign(new MockShape({ id: "painted-edge", shapeType: ShapeTypes.edge }), {
        index: 0,
        parent: solid,
    }) as unknown as ISubShape;
    Object.defineProperty(solid, "mesh", {
        value: {
            faces: {
                // Two disjoint triangles: `mergeFaceMesh` copies each range's vertex block, so
                // sharing vertices across ranges would overflow its fixed-size buffer.
                position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 2, 0, 0, 3, 0, 0, 2, 1, 0]),
                normal: new Float32Array(18),
                uv: new Float32Array(12),
                index: new Uint32Array([0, 1, 2, 3, 4, 5]),
                range: [
                    { start: 0, count: 3, shape: faces[0] },
                    { start: 3, count: 3, shape: faces[1] },
                ],
                groups: [],
            },
            edges: {
                position: new Float32Array([0, 0, 0, 1, 0, 0]),
                range: [{ start: 0, count: 2, shape: edge }],
                lineType: "solid",
            },
            vertexs: undefined,
        },
    });
    const base = new Material({ document, id: "base", name: "base", color: 0x999999 });
    const red = new Material({ document, id: "red", name: "red", color: 0xff0000 });
    const blue = new Material({ document, id: "blue", name: "blue", color: 0x0000ff });
    document.modelManager.materials.push(base, red, blue);
    const node = new EditableShapeNode({ document, name: "painted", shape: solid });
    node.materialId = [base.id, red.id];
    node.faceMaterialPair = [faceMaterialPair(0, 0), faceMaterialPair(1, 1)];
    document.modelManager.addNode(node);
    return {
        document,
        node,
        visual: new GingerVisualObject(node, () => {}),
        adapter: new SceneAdapter(document, new GingerIdMap()),
        base,
        red,
        blue,
    };
}

/// The base colours the baked per-triangle material table selects, in triangle order.
function bakedMaterialColors(built: GingerDocument, geometryKey: string): number[][] {
    const mesh = built.meshes.find((item) => item.key === geometryKey);
    if (!mesh) throw new Error(`Missing geometry ${geometryKey}`);
    if (!mesh.materialOfTriangle) throw new Error("Geometry is missing the per-triangle material table");
    return mesh.materialOfTriangle.map((index) => Array.from(built.materials[index].baseColor.slice(0, 3)));
}

describe("GCAD packed vertices", () => {
    test("matches the object-based encoding byte for byte", () => {
        const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
        const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
        const uvs = new Float32Array([0, 0, 1, 0, 0, 1]);
        const mesh = {
            key: "1",
            vertices: [],
            positions,
            normals,
            uvs,
            indices: [0, 1, 2],
            faceOfTriangle: ["2"],
        };
        const packed: GingerDocument = {
            materials: [],
            meshes: [mesh],
            lineMeshes: [],
            instances: [],
            lineInstances: [],
        };
        const legacy: GingerDocument = {
            ...packed,
            meshes: [
                {
                    ...mesh,
                    positions: undefined,
                    normals: undefined,
                    uvs: undefined,
                    vertices: [
                        { position: [0, 0, 0], normal: [0, 0, 1], uv: [0, 0] },
                        { position: [1, 0, 0], normal: [0, 0, 1], uv: [1, 0] },
                        { position: [0, 1, 0], normal: [0, 0, 1], uv: [0, 1] },
                    ],
                },
            ],
        };
        expect(encodeCadBinary(packed)).toEqual(encodeCadBinary(legacy));
    });

    test("encodes packed vertices into the binary patch buffer", () => {
        const packed = {
            key: "1",
            vertices: [],
            positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
            normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
            uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
            indices: [0, 1, 2],
            faceOfTriangle: ["2"],
        };
        const legacy = {
            ...packed,
            positions: undefined,
            normals: undefined,
            uvs: undefined,
            vertices: [
                { position: [0, 0, 0], normal: [0, 0, 1], uv: [0, 0] },
                { position: [1, 0, 0], normal: [0, 0, 1], uv: [1, 0] },
                { position: [0, 1, 0], normal: [0, 0, 1], uv: [0, 1] },
            ],
        } as never;
        const encoded = cadPatchBinary({ meshes: [packed, legacy], lineMeshes: [], operations: [] });
        const json = JSON.parse(encoded.json) as {
            meshes: { vertices: unknown[]; vertexOffset?: number; vertexCount?: number }[];
        };

        // A packed mesh points at its vertices in the buffer; the unpacked one keeps JSON vertices.
        expect(json.meshes[0].vertices).toEqual([]);
        expect(json.meshes[0].vertexOffset).toBe(0);
        expect(json.meshes[0].vertexCount).toBe(3);
        expect(json.meshes[1].vertexOffset).toBeUndefined();
        expect(json.meshes[1].vertices).toHaveLength(3);
        // Position, normal and uv interleave per vertex, in the GCAD layout.
        expect(Array.from(encoded.vertices)).toEqual([
            0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 0, 1,
        ]);
    });

    test("offsets a later binary patch mesh past the earlier one", () => {
        const mesh = (key: string) => ({
            key,
            vertices: [],
            positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
            normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
            uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
            indices: [0, 1, 2],
            faceOfTriangle: ["2"],
        });
        const encoded = cadPatchBinary({
            meshes: [mesh("1"), mesh("2")],
            lineMeshes: [],
            operations: [],
        });
        const json = JSON.parse(encoded.json) as { meshes: { vertexOffset: number }[] };

        expect(json.meshes.map((mesh) => mesh.vertexOffset)).toEqual([0, 3]);
        expect(encoded.vertices).toHaveLength(6 * 8);
    });
});

describe("SceneAdapter and PickMapper", () => {
    test("encodes independent face and line meshes with stable source IDs", () => {
        const { solid, face, edge, visual, ids, adapter } = scene();
        const document = adapter.build([visual]);
        expect(document.meshes).toHaveLength(1);
        expect(document.lineMeshes).toHaveLength(1);
        expect(document.instances).toHaveLength(1);
        expect(document.lineInstances).toHaveLength(1);
        expect(document.meshes[0].faceOfTriangle).toEqual([ids.face(face)]);
        expect(document.lineMeshes[0].edgeOfSegment).toEqual([ids.edge(edge)]);
        expect(document.lineMeshes[0].key).not.toBe(document.meshes[0].key);
        // Document order does not determine render slots: the real indexes are filled back in by the
        // renderer (see commitPatch / applyInstanceMapping).
        expect(visual.instanceIndex).toBeUndefined();
        expect(visual.lineInstanceIndex).toBeUndefined();

        const bytes = encodeCadBinary(document);
        const view = new DataView(bytes.buffer);
        expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("GCAD");
        expect(view.getUint32(4, true)).toBe(1);
        expect(view.getUint32(12, true)).toBe(1);
        expect(view.getUint32(16, true)).toBe(1);
        expect(view.getUint32(20, true)).toBe(1);
        expect(view.getUint32(24, true)).toBe(1);
        expect(bytes.length).toBe(32 + 44 + (24 + 96 + 12 + 8) + (24 + 24 + 8) + 176);
    });

    test("leaves a shape the Worker pool is meshing out until its mesh lands", () => {
        const { solid, visual, adapter } = scene();
        adapter.pendingMesh = (shape) => shape === solid;

        // No entity, no geometry: the build must not read `node.mesh` and start the synchronous
        // mesher for a shape the Worker is about to answer.
        const pending = adapter.build([visual]);
        expect(pending.instances).toHaveLength(0);
        expect(pending.meshes).toHaveLength(0);
        expect(visual.entities).toHaveLength(0);

        adapter.pendingMesh = undefined;
        visual.shapeDirty = true;
        const arrived = adapter.build([visual]);
        expect(arrived.instances).toHaveLength(1);
        expect(arrived.meshes).toHaveLength(1);
    });

    test("leaves a pending Component member out and recomputes the range offsets", () => {
        const { document, solid, node, adapter } = scene();
        // A second member with its own sub-shape: the adapter names geometry by it, so a bare
        // `MockShape` (whose default mesh carries no sub-shape id) would not encode.
        const secondShape = new MockShape({ id: "solid-2" });
        const secondFace = Object.assign(new MockShape({ id: "face-2", shapeType: ShapeTypes.face }), {
            index: 0,
            parent: secondShape,
        }) as unknown as ISubShape;
        Object.defineProperty(secondShape, "mesh", {
            value: {
                faces: {
                    position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
                    normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
                    uv: new Float32Array([0, 0, 1, 0, 0, 1]),
                    index: new Uint32Array([0, 1, 2]),
                    range: [{ start: 0, count: 3, shape: secondFace }],
                    groups: [],
                },
                edges: undefined,
                vertexs: undefined,
            },
        });
        const second = new EditableShapeNode({ document, name: "solid 2", shape: secondShape });
        const component = new Component({ name: "pair", nodes: [node, second] });
        document.modelManager.components.push(component);
        const owner = new ComponentNode({
            document,
            name: "pair instance",
            componentId: component.id,
            insert: XYZ.zero,
        });
        const visual = new GingerVisualObject(owner, () => {});

        adapter.pendingMesh = (shape) => shape === solid;
        const partial = adapter.build([visual]);
        expect(partial.instances).toHaveLength(1);
        expect(visual.entities).toHaveLength(1);

        adapter.pendingMesh = undefined;
        visual.shapeDirty = true;
        const full = adapter.build([visual]);
        expect(full.instances).toHaveLength(2);
        expect(visual.entities).toHaveLength(2);
    });

    test("reserves a pending shape's material so its arrival is still a patch", () => {
        const { document, solid, node, visual, adapter } = scene();
        const paint = new Material({ document, name: "paint", color: 0x112233 });
        document.modelManager.materials.push(paint);
        node.materialId = paint.id;
        adapter.pendingMesh = (shape) => shape === solid;

        adapter.build([visual]);

        adapter.pendingMesh = undefined;
        visual.shapeDirty = true;
        // The palette must already hold the paint: the patch channel carries geometry only, so a
        // material first seen on a late arrival would refuse the patch and rebuild the scene.
        expect(adapter.buildPatch([visual], [], true)).toBeDefined();
    });

    test("encodes the default CSS-pixel line width at the view's pixel ratio", () => {
        const { visual, adapter } = scene();
        // Three's default is one CSS pixel. At 2× the engine needs two physical pixels, while the
        // document retains the renderer-independent CSS value for later capture at another ratio.
        const document = adapter.build([visual]);
        expect(document.lineMeshes[0].lineWidth).toBe(1);
        const styleAt = (pixelRatio: number) => {
            const bytes = encodeCadBinary(document, pixelRatio);
            return new DataView(bytes.buffer).getUint32(lineMeshesStart(document) + 16, true);
        };
        expect(styleAt(1)).toBe(10 << 8);
        expect(styleAt(2)).toBe(20 << 8);
    });

    test("carries per-object line width into the line mesh and GCAD style bits", () => {
        const { solid, visual, adapter } = scene();
        const edges = solid.mesh.edges;
        if (!edges) throw new Error("Test is missing the edge mesh");
        edges.lineWidth = 2;
        // A sketch editing session attaches a pixel line width to the edge mesh; the engine writes the
        // per-geometry line width into the line geometry (the top 8 bits of the GCAD style, in
        // 0.1-pixel units) instead of rejecting it.
        const document = adapter.build([visual]);
        expect(document.lineMeshes.length).toBeGreaterThan(0);
        expect(document.lineMeshes[0].segments.length).toBe(edges.position.length);
        expect(document.lineMeshes[0].lineWidth).toBe(2);
        const bytes = encodeCadBinary(document, 2);
        const view = new DataView(bytes.buffer);
        // Byte 16 of the first line mesh is the style (bit0 dashed + line width code, in 0.1-pixel units).
        expect(view.getUint32(lineMeshesStart(document) + 16, true)).toBe((4 * 10) << 8);
        expect(document.lineMeshes[0].lineWidth).toBe(2);
    });

    test("clamps a line width below the engine's pixel range instead of dropping it", () => {
        const { solid, visual, adapter } = scene();
        const edges = solid.mesh.edges;
        if (!edges) throw new Error("Test is missing the edge mesh");
        edges.lineWidth = 0.1;
        const document = adapter.build([visual]);
        expect(document.lineMeshes[0].lineWidth).toBe(0.1);
        // The adapter keeps the original CSS value; GCAD encoding clamps it to 0.25 physical pixels.
        // Dropping the width would silently widen the line to the scene-wide uniform width instead.
        const bytes = encodeCadBinary(document);
        const view = new DataView(bytes.buffer);
        expect(view.getUint32(lineMeshesStart(document) + 16, true)).toBe(3 << 8);
    });

    test("clamps the physical width at high device pixel ratios", () => {
        const { solid, visual, adapter } = scene();
        const edges = solid.mesh.edges;
        if (!edges) throw new Error("Test is missing the edge mesh");
        edges.lineWidth = 6;
        const document = adapter.build([visual]);
        // 6 CSS pixels at 2× is 12 physical pixels, above the engine's 8-pixel limit: encoding clamps
        // rather than falling back to the uniform width, which would draw the line thinner on HiDPI.
        const bytes = encodeCadBinary(document, 2);
        const view = new DataView(bytes.buffer);
        expect(view.getUint32(lineMeshesStart(document) + 16, true)).toBe(80 << 8);
    });

    test("clamps the patch line width to the engine's pixel range", () => {
        const { solid, visual, adapter } = scene();
        const edges = solid.mesh.edges;
        if (!edges) throw new Error("Test is missing the edge mesh");
        edges.lineWidth = 6;
        adapter.build([visual]);
        visual.shapeDirty = true;
        const candidate = adapter.buildPatch([visual], [], true);
        if (!candidate) throw new Error("Expected a structural patch");
        const encoded = JSON.parse(cadPatchBinary(candidate.patch, 2).json) as {
            lineMeshes: { lineWidth: number }[];
        };
        // The JSON patch carries physical pixels directly; it is clamped the same way as the binary.
        expect(encoded.lineMeshes[0].lineWidth).toBe(8);
    });

    test.each([0, Number.NaN, Number.POSITIVE_INFINITY])(
        "uses the uniform width code for a %s line width in both scene encodings",
        (lineWidth) => {
            const { solid, visual, adapter } = scene();
            const edges = solid.mesh.edges;
            if (!edges) throw new Error("Test is missing the edge mesh");
            edges.lineWidth = lineWidth;
            const document = adapter.build([visual]);
            const bytes = encodeCadBinary(document, 2);
            const view = new DataView(bytes.buffer);
            expect(view.getUint32(lineMeshesStart(document) + 16, true)).toBe(0);

            visual.shapeDirty = true;
            const candidate = adapter.buildPatch([visual], [], true);
            if (!candidate) throw new Error("Expected a structural patch");
            const encoded = JSON.parse(cadPatchBinary(candidate.patch, 2).json) as {
                lineMeshes: { lineWidth: number }[];
            };
            expect(encoded.lineMeshes[0].lineWidth).toBe(0);
        },
    );

    test("keeps one line mesh per entity when the edges carry several colours", () => {
        const { solid, visual, adapter } = scene();
        const edges = solid.mesh.edges;
        if (!edges) throw new Error("Test is missing the edge mesh");
        // Two segments, blue and red: Three's vertex color convention is linear RGB. The engine's
        // CAD ID mapping allows only one line mesh per entity, and splitting by color reports
        // "EntityId N is already in the scene" during scene construction (triggered as soon as a
        // sketch edge turns the "constrained" color), so the color stays in the per-segment data and
        // the transient layer draws it as an overlay.
        edges.position = new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 1, 0]);
        edges.range = [{ start: 0, count: 4, shape: edges.range[0].shape }];
        edges.color = [0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0];
        const document = adapter.build([visual]);
        expect(document.lineMeshes).toHaveLength(1);
        // When the colors differ, the document line mesh specifies no color (it uses the scene-wide
        // uniform edge color), and the per-segment colors go to the overlay layer.
        expect(document.lineMeshes[0].color).toBeUndefined();
        expect(document.lineMeshes[0].segments).toEqual([0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 1, 0]);
        expect(document.lineInstances).toHaveLength(1);
        const runs = edgeColorRuns(edges);
        expect(runs.map((run) => run.color)).toEqual([0x0000ff, 0xff0000]);
        expect(runs[1].segments).toEqual([1, 0, 0, 1, 1, 0]);
        expect(runs.map((run) => run.indexes)).toEqual([[0], [1]]);
    });

    test("dashed edges keep their line type through the GCAD encoding", () => {
        const { solid, visual, adapter } = scene();
        const edges = solid.mesh.edges;
        if (!edges) throw new Error("Test is missing the edge mesh");
        edges.lineType = "dash";
        const document = adapter.build([visual]);
        expect(document.lineMeshes.every((mesh) => mesh.lineType === "dash")).toBe(true);
        const bytes = encodeCadBinary(document);
        const view = new DataView(bytes.buffer);
        // Byte 16 of the first line mesh is the style: bit0 = dashed, the top 8 bits = line width code
        // in 0.1-pixel units. At ratio 1, an unspecified width is encoded as the default 1 CSS pixel.
        expect(view.getUint32(lineMeshesStart(document) + 16, true)).toBe(1 | (10 << 8));
    });

    test("maps a GPU face hit to the original range and world point", () => {
        const { face, visual, adapter } = scene();
        const document = adapter.build([visual]);
        const sourceFaceId = document.meshes[0].faceOfTriangle[0];
        const mapper = new PickMapper(() => [visual]);
        const result = mapper.map(
            {
                entityId: visual.metadata!.entityId,
                sourceFaceId,
                instanceIndex: 0,
                pixel: [10, 20],
                depth: 0.5,
                point: [1, 2, 3],
            },
            ShapeTypes.face,
        );
        expect(result).toHaveLength(1);
        expect(result[0].shape).toBe(face);
        expect(result[0].indexes).toEqual([0]);
        expect(result[0].point?.isEqualTo({ x: 1, y: 2, z: 3 })).toBe(true);
        expect(result[0].owner).toBe(visual);
        const data: VisualShapeData = result[0];
        expect(data.transform.toArray()).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    });

    test("reuses entity and geometry IDs across rebuilds and bumps revisions", () => {
        const { solid, node, visual, adapter } = scene();
        adapter.build([visual]);
        const entity = visual.metadata!.entityId;
        const geometry = visual.metadata!.geometryKey;
        const second = adapter.build([visual]);
        expect(second.instances[0].entityId).toBe(entity);
        expect(second.meshes[0].key).toBe(geometry);
        visual.shapeDirty = true;
        const third = adapter.build([visual]);
        expect(third.instances[0].entityId).toBe(entity);
        expect(third.meshes[0].key).not.toBe(geometry);
        expect(node.shape.unchecked()).toBe(solid);
    });

    test("builds local upserts without duplicate removals and commits split slots", () => {
        const { visual, adapter } = scene();
        adapter.build([visual]);
        const before = visual.metadata!.geometryKey;
        const previousEntities = visual.entities;
        visual.shapeDirty = true;
        const candidate = adapter.buildPatch([visual], [], true);
        expect(visual.metadata!.geometryKey).toBe(before);
        expect(visual.entities).toBe(previousEntities);
        if (!candidate) throw new Error("Missing incremental patch");
        expect(candidate.patch.meshes).toHaveLength(1);
        expect(candidate.patch.lineMeshes).toHaveLength(1);
        expect(candidate.patch.operations.map((operation) => operation.kind)).toEqual(["upsert", "upsert"]);
        const pending = candidate.entities.get(visual)![0];
        expect(pending.metadata!.geometryKey).not.toBe(before);
        expect(pending.surfaceInstanceIndexes).toEqual([]);
        expect(pending.lineInstanceIndexes).toEqual([]);
        const entityId = pending.metadata!.entityId;
        adapter.commitPatch(
            candidate,
            {
                instances: 6,
                dirtySlots: [4, 5, 6],
                triangles: 12,
                binCount: 2,
                geometryCopiedBytes: 100,
                geometryUploadedBytes: 50,
                reclaimedGeometryKeys: [before],
                reclaimedGeometries: 2,
                reclaimedNormals: 0,
                reclaimedChunks: 0,
                geometryRequestedBytesBefore: 1000,
                geometryRequestedBytesAfter: 900,
                geometryReservedBytesBefore: 1200,
                geometryReservedBytesAfter: 1000,
                rewrittenChunks: [0],
                cpuPrepareMs: 1,
                reclaimMs: 1,
                gpuPrepareMs: 1,
                drawFrameMs: 1,
                operations: [
                    { entityId, role: "surface", instances: [4, 5] },
                    { entityId, role: "line", instances: [6] },
                ],
            },
            [visual],
        );
        expect(visual.entities[0].surfaceInstanceIndexes).toEqual([4, 5]);
        expect(visual.entities[0].lineInstanceIndexes).toEqual([6]);
        const removed = adapter.buildPatch([], [visual], true);
        expect(removed?.patch.operations.map((operation) => operation.kind)).toEqual(["remove", "remove"]);
        if (!removed) throw new Error("Missing removal patch");
        const reclaimed = visual.metadata!.geometryKey;
        const reclaimedLine = visual.metadata!.lineGeometryKey;
        if (!reclaimedLine) throw new Error("Test is missing a line GeometryKey");
        adapter.commitPatch(
            removed,
            {
                instances: 0,
                dirtySlots: [],
                triangles: 0,
                binCount: 0,
                geometryCopiedBytes: 0,
                geometryUploadedBytes: 0,
                reclaimedGeometryKeys: [reclaimed, reclaimedLine],
                reclaimedGeometries: 2,
                reclaimedNormals: 1,
                reclaimedChunks: 1,
                geometryRequestedBytesBefore: 900,
                geometryRequestedBytesAfter: 0,
                geometryReservedBytesBefore: 1000,
                geometryReservedBytesAfter: 0,
                rewrittenChunks: [0],
                cpuPrepareMs: 1,
                reclaimMs: 1,
                gpuPrepareMs: 1,
                drawFrameMs: 1,
                operations: [],
            },
            [],
        );
        const restored = adapter.buildPatch([visual], [], true);
        expect(restored?.patch.meshes.map((mesh) => mesh.key)).toEqual([reclaimed]);
        expect(restored?.patch.lineMeshes).toHaveLength(1);
        expect(restored?.patch.operations.map((operation) => operation.kind)).toEqual(["upsert", "upsert"]);
    });

    test("rebuilds when structural and material content changes share a transaction", () => {
        const { document, node, visual, adapter } = scene();
        const material = new Material({ document, id: "painted", name: "painted", color: 0xff0000 });
        document.modelManager.materials.push(material);
        node.materialId = material.id;
        adapter.build([visual]);
        material.color = 0x00ff00;
        visual.shapeDirty = true;

        expect(adapter.buildPatch([visual], [], true)).toBeUndefined();
        const rebuilt = adapter.build([visual]);
        expect(rebuilt.materials[0].baseColor).toEqual([0, 1, 0, 1]);
    });

    test("splits a grouped face mesh into per-triangle material indexes", () => {
        const { document, solid, node, visual, adapter } = scene();
        const red = new Material({ document, id: "red", name: "red", color: 0xff0000 });
        document.modelManager.materials.push(red);
        const faces = solid.mesh.faces;
        if (!faces) throw new Error("Test is missing the face mesh");
        // Two triangles and two material groups (Three's multi-material geometry groups).
        faces.position = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
        faces.normal = new Float32Array(12);
        faces.uv = new Float32Array(8);
        faces.index = new Uint32Array([0, 1, 2, 0, 2, 3]);
        faces.range[0] = { ...faces.range[0], count: 6 };
        faces.groups = [
            { start: 0, count: 3, materialIndex: 0 },
            { start: 3, count: 3, materialIndex: 1 },
        ];
        const base = node.materialId as string;
        node.materialId = [base, "red"];

        const built = adapter.build([visual]);
        expect(built.materials).toHaveLength(2);
        expect(built.meshes[0].materialOfTriangle).toEqual([0, 1]);
        // Face instances still start from the first material; per-face materials are covered by
        // the triangle table.
        expect(built.instances[0].materialId).toBe(0);

        // GCAD: the face record's formerly reserved field carries the material count, and the material
        // table is written after the FaceId table.
        const bytes = encodeCadBinary(built);
        const view = new DataView(bytes.buffer);
        const materialCountAt = 32 + built.materials.length * 44 + 20;
        expect(view.getUint32(materialCountAt, true)).toBe(2);
        const materialsAt =
            materialCountAt +
            4 +
            ((built.meshes[0].positions?.length ?? built.meshes[0].vertices.length * 3) / 3) * 32 +
            built.meshes[0].indices.length * 4 +
            built.meshes[0].faceOfTriangle.length * 8;
        expect(view.getUint32(materialsAt, true)).toBe(0);
        expect(view.getUint32(materialsAt + 4, true)).toBe(1);
    });

    test("changing the face-material array bumps the geometry key", () => {
        const { document, node, visual, adapter } = scene();
        const red = new Material({ document, id: "red", name: "red", color: 0xff0000 });
        document.modelManager.materials.push(red);
        const base = node.materialId as string;
        adapter.build([visual]);
        const before = visual.metadata!.geometryKey;
        // Per-face materials are baked into the geometry: a material array change must produce a new
        // geometry key, or the engine reuses the old material table.
        node.materialId = [base, "red"];
        const rebuilt = adapter.build([visual]);
        expect(rebuilt.meshes[0].key).not.toBe(before);
        expect(visual.metadata!.geometryKey).toBe(rebuilt.meshes[0].key);
    });

    test("attaches rasterized textures as a separate payload", () => {
        const { document, node, visual, adapter } = scene();
        const material = new Material({ document, id: "wood", name: "wood", color: 0xffffff });
        material.map.image = "data:image/png;base64,wood";
        material.normalMap.image = "data:image/png;base64,wood-normal";
        document.modelManager.materials.push(material);
        node.materialId = material.id;
        // Pre-decoded: a 2×2 solid red base map and a flat normal map.
        const rgba = new Uint8Array(16);
        for (let i = 0; i < 4; i++) rgba.set([255, 0, 0, 255], i * 4);
        adapter.textures.prime("data:image/png;base64,wood", { width: 2, height: 2, rgba });
        const normal = new Uint8Array(16);
        for (let i = 0; i < 4; i++) normal.set([128, 128, 255, 255], i * 4);
        adapter.textures.prime("data:image/png;base64,wood-normal", { width: 2, height: 2, rgba: normal });

        const built = adapter.build([visual]);
        if (!built.textures) throw new Error("Texture payload should be generated");
        const json = JSON.parse(built.textures.json);
        expect(json.images).toHaveLength(2);
        expect(json.materials[0].baseColor.image).toBe(0);
        expect(json.materials[0].normal.image).toBe(1);
        expect(built.textures.bytes.length).toBe(32);
        // The material itself is still texture-free data: GCAD carries no texture fields.
        expect(built.materials[0].baseColor).toEqual([1, 1, 1, 1]);
    });

    test("carries texture offset, repeat and rotation into the slot", () => {
        const { document, node, visual, adapter } = scene();
        const material = new Material({ document, id: "tiled", name: "tiled", color: 0xffffff });
        material.map.image = "data:image/png;base64,tiled";
        material.map.offset = new XY({ x: 0.25, y: 0.5 });
        material.map.repeat = new XY({ x: 2, y: 3 });
        material.map.rotation = 90;
        document.modelManager.materials.push(material);
        node.materialId = material.id;
        adapter.textures.prime("data:image/png;base64,tiled", {
            width: 1,
            height: 1,
            rgba: new Uint8Array([255, 255, 255, 255]),
        });
        const built = adapter.build([visual]);
        if (!built.textures) throw new Error("Texture payload should be generated");
        const slot = JSON.parse(built.textures.json).materials[0].baseColor;
        expect(slot.offset).toEqual([0.25, 0.5]);
        expect(slot.repeat).toEqual([2, 3]);
        // chili3d's rotation is in degrees, while the engine and Three's UV matrices use radians.
        expect(slot.rotation).toBeCloseTo(Math.PI / 2);
        expect(slot.center).toEqual([0.5, 0.5]);

        // A UV transform change alone must also trigger a full rebuild (the texture transform is baked
        // into the material).
        adapter.build([visual]);
        material.map.rotation = 0;
        expect(adapter.buildPatch([visual], [], true)).toBeUndefined();
    });

    test("composites roughness and metalness maps into one glTF-packed texture", () => {
        const { document, node, visual, adapter } = scene();
        const material = new Material({ document, id: "metal", name: "metal", color: 0xffffff });
        material.roughnessMap.image = "data:image/png;base64,rough";
        material.metalnessMap.image = "data:image/png;base64,metal";
        document.modelManager.materials.push(material);
        node.materialId = material.id;
        adapter.textures.prime("data:image/png;base64,rough", {
            width: 1,
            height: 1,
            rgba: new Uint8Array([0, 64, 0, 255]),
        });
        // glTF packing: metalness lives in B, roughness in G.
        adapter.textures.prime("data:image/png;base64,metal", {
            width: 1,
            height: 1,
            rgba: new Uint8Array([0, 0, 128, 255]),
        });
        const built = adapter.build([visual]);
        if (!built.textures) throw new Error("Texture payload should be generated");
        const json = JSON.parse(built.textures.json);
        expect(json.images).toHaveLength(1);
        expect(json.materials[0].metallicRoughness.image).toBe(0);
        expect(Array.from(built.textures.bytes)).toEqual([255, 64, 128, 255]);
    });

    test("maps material opacity to a blended alpha instead of rejecting it", () => {
        const { document, node, visual, adapter } = scene();
        const material = new Material({ document, id: "glass", name: "glass", color: 0x336699 });
        material.opacity = 0.4;
        document.modelManager.materials.push(material);
        node.materialId = material.id;

        const rebuilt = adapter.build([visual]);
        // Opacity goes into the base color alpha and is published as BLEND (the engine uses WBOIT in
        // the unfold stream).
        expect(rebuilt.materials[0].baseColor[3]).toBeCloseTo(0.4);
        expect(rebuilt.materials[0].alphaMode).toBe("blend");
    });

    test("does not emit duplicate roles when a node is removed and re-added in one frame", () => {
        const { visual, adapter } = scene();
        adapter.build([visual]);
        visual.entities[0].instanceIndex = 0;
        visual.entities[0].surfaceInstanceIndexes = [0];
        visual.entities[0].lineInstanceIndex = 1;
        visual.entities[0].lineInstanceIndexes = [1];
        visual.shapeDirty = true;

        const candidate = adapter.buildPatch([visual], [visual], true);
        if (!candidate) throw new Error("Missing re-add patch");
        const roles = candidate.patch.operations.map(
            (operation) => `${operation.entityId}:${operation.role}`,
        );
        const entityId = visual.entities[0].metadata!.entityId;
        expect(roles.sort()).toEqual([`${entityId}:line`, `${entityId}:surface`]);
        expect(candidate.patch.operations.every((operation) => operation.kind === "upsert")).toBe(true);
    });

    test("shares BodyInstance geometry while keeping entity and placement independent", () => {
        const { document, node, visual, adapter } = scene();
        document.modelManager.addNode(node);
        const instance = new BodyInstanceNode({
            document,
            sourceId: node.id,
            transform: Matrix4.fromTranslation(8, 0, 0),
        });
        const instanceVisual = new GingerVisualObject(instance, () => {});
        const result = adapter.build([visual, instanceVisual]);

        expect(result.meshes).toHaveLength(1);
        expect(result.lineMeshes).toHaveLength(1);
        expect(result.instances).toHaveLength(2);
        expect(result.lineInstances).toHaveLength(2);
        expect(result.instances[0].mesh).toBe(result.instances[1].mesh);
        expect(result.instances[0].entityId).not.toBe(result.instances[1].entityId);
        expect(result.instances[1].transform).toEqual(Matrix4.fromTranslation(8, 0, 0).toArray());
    });

    test("bakes a BodyInstance's paint separately from its source's per-face materials", () => {
        const { document, node, visual, adapter, base, blue } = paintedScene();
        const instance = new BodyInstanceNode({
            document,
            sourceId: node.id,
            materialId: [base.id, blue.id],
            faceMaterialPair: [faceMaterialPair(0, 0), faceMaterialPair(1, 1)],
        });
        const instanceVisual = new GingerVisualObject(instance, () => {});
        const baseColor = [0x99 / 255, 0x99 / 255, 0x99 / 255];
        const redColor = [1, 0, 0];
        const blueColor = [0, 0, 1];

        // Both build orders: whichever visual builds first used to bake the shared shape's table,
        // so the other silently rendered the wrong paint.
        let previousKeys: { source: string; instance: string } | undefined;
        for (const order of [
            [visual, instanceVisual],
            [instanceVisual, visual],
        ]) {
            const built = adapter.build(order);
            expect(built.meshes).toHaveLength(2);
            const sourceKey = visual.entities[0].metadata!.geometryKey;
            const instanceKey = instanceVisual.entities[0].metadata!.geometryKey;
            expect(instanceKey).not.toBe(sourceKey);
            expect(bakedMaterialColors(built, sourceKey)).toEqual([baseColor, redColor]);
            expect(bakedMaterialColors(built, instanceKey)).toEqual([baseColor, blueColor]);
            // The line geometry needs distinct keys too: one document cannot carry two line meshes
            // with the same key.
            expect(new Set(built.lineMeshes.map((mesh) => mesh.key)).size).toBe(2);
            // Neither node's paint changed, so swapping the build order must not bump the shape's
            // revision (the two signatures must not overwrite one another).
            if (previousKeys) {
                expect(sourceKey).toBe(previousKeys.source);
                expect(instanceKey).toBe(previousKeys.instance);
            }
            previousKeys = { source: sourceKey, instance: instanceKey };
        }
    });

    test("shares geometry when a BodyInstance carries the same paint as its source", () => {
        const { node, visual, adapter } = paintedScene();
        const instance = BodyInstanceNode.fromSource(node, Matrix4.identity());
        const instanceVisual = new GingerVisualObject(instance, () => {});
        const baseColor = [0x99 / 255, 0x99 / 255, 0x99 / 255];

        for (const order of [
            [visual, instanceVisual],
            [instanceVisual, visual],
        ]) {
            const built = adapter.build(order);
            expect(built.meshes).toHaveLength(1);
            expect(built.instances).toHaveLength(2);
            expect(built.instances[0].mesh).toBe(built.instances[1].mesh);
            expect(bakedMaterialColors(built, built.meshes[0].key)).toEqual([baseColor, [1, 0, 0]]);
        }
    });

    test("body edge colour follows the theme instead of being baked at mesh time", () => {
        const { solid, visual, adapter } = scene();
        const edges = solid.mesh.edges;
        if (!edges) throw new Error("Test is missing the edge mesh");
        VisualConfig.applyTheme("light");
        edges.color = VisualConfig.defaultEdgeColor;
        try {
            const light = adapter.build([visual]);
            // No per-geometry colour: the engine falls back to `camera.edge_color`, which the shared
            // context re-sends on a theme switch without a scene rebuild.
            expect(light.lineMeshes[0].color).toBeUndefined();

            VisualConfig.applyTheme("dark");
            // The cached edge mesh still carries the light theme's number; a rebuild must not emit
            // it or the body's edges would stay light on the dark background.
            expect(edges.color).not.toBe(VisualConfig.defaultEdgeColor);
            const dark = adapter.build([visual]);
            expect(dark.lineMeshes[0].color).toBeUndefined();
        } finally {
            VisualConfig.applyTheme("light");
        }

        // A deliberately non-default colour is still carried per geometry.
        edges.color = 0xff0000;
        expect(adapter.build([visual]).lineMeshes[0].color).toBe(0xff0000);
    });

    test("refuses a patch when edge visibility changed since the last full build", () => {
        const { visual, adapter } = scene();
        adapter.build([visual], true);
        visual.shapeDirty = true;

        // A patch only touches the changed visuals; it cannot remove the others' line instances,
        // so edges just turned off would keep drawing. The adapter must force a full rebuild.
        expect(adapter.buildPatch([visual], [], false)).toBeUndefined();

        const hidden = adapter.build([visual], false);
        expect(hidden.meshes).toHaveLength(1);
        expect(hidden.lineMeshes).toHaveLength(0);
        visual.shapeDirty = true;
        expect(adapter.buildPatch([visual], [], false)).toBeDefined();
    });

    test("refuses a patch until a texture missing from the last build is uploaded", () => {
        const { document, node, visual, adapter } = scene();
        const material = new Material({ document, id: "wood", name: "wood", color: 0xffffff });
        material.map.image = "data:image/png;base64,wood";
        document.modelManager.materials.push(material);
        node.materialId = material.id;

        const untextured = adapter.build([visual]);
        expect(untextured.textures).toBeUndefined();
        visual.shapeDirty = true;
        // A patch carries no texture payload; consuming the revision here would silently keep the
        // untextured scene after the decode finishes.
        expect(adapter.buildPatch([visual], [], true)).toBeUndefined();

        adapter.textures.prime("data:image/png;base64,wood", {
            width: 1,
            height: 1,
            rgba: new Uint8Array([255, 255, 255, 255]),
        });
        expect(adapter.build([visual]).textures).toBeDefined();
        visual.shapeDirty = true;
        expect(adapter.buildPatch([visual], [], true)).toBeDefined();
    });

    test("retargets instances without bumping the target Shape revision", () => {
        const { document, solid, node, visual, adapter } = scene();
        document.modelManager.addNode(node);
        const instance = new BodyInstanceNode({ document, sourceId: node.id });
        const instanceVisual = new GingerVisualObject(instance, () => {});
        const otherShape = new MockShape({ id: "other" });
        Object.defineProperty(otherShape, "mesh", { value: solid.mesh });
        const other = new EditableShapeNode({ document, name: "other", shape: otherShape });
        document.modelManager.addNode(other);
        const otherVisual = new GingerVisualObject(other, () => {});
        adapter.build([visual, instanceVisual, otherVisual]);
        const nodeGeometry = visual.entities[0].metadata!.geometryKey;
        const otherGeometry = otherVisual.entities[0].metadata!.geometryKey;

        for (const target of [other.id, node.id, other.id]) {
            instance.sourceId = target;
            instanceVisual.shapeDirty = true;
            const result = adapter.build([visual, instanceVisual, otherVisual]);
            const expected = target === node.id ? visual : otherVisual;
            expect(instanceVisual.entities[0].metadata!.geometryKey).toBe(
                expected.entities[0].metadata!.geometryKey,
            );
            // A retarget must not invalidate either target shape's geometry: a bumped revision
            // would change the key and force a re-upload.
            expect(visual.entities[0].metadata!.geometryKey).toBe(nodeGeometry);
            expect(otherVisual.entities[0].metadata!.geometryKey).toBe(otherGeometry);
            expect(result.meshes).toHaveLength(2);
        }
    });

    test("expands nested Components with stable member entities and composed transforms", () => {
        const { document, node, adapter } = scene();
        node.transform = Matrix4.fromTranslation(1, 0, 0);
        const inner = new Component({ name: "inner", nodes: [node] });
        document.modelManager.components.push(inner);
        const innerNode = new ComponentNode({
            document,
            name: "inner instance",
            componentId: inner.id,
            insert: new XYZ({ x: 0, y: 0, z: 0 }),
        });
        innerNode.transform = Matrix4.fromTranslation(2, 0, 0);
        const outer = new Component({ name: "outer", nodes: [innerNode] });
        document.modelManager.components.push(outer);
        const owners = [4, 10].map((x) => {
            const owner = new ComponentNode({
                document,
                name: `outer ${x}`,
                componentId: outer.id,
                insert: new XYZ({ x: 0, y: 0, z: 0 }),
            });
            owner.transform = Matrix4.fromTranslation(x, 0, 0);
            return new GingerVisualObject(owner, () => {});
        });

        const first = adapter.build(owners);
        expect(first.meshes).toHaveLength(1);
        expect(first.lineMeshes).toHaveLength(1);
        expect(first.instances).toHaveLength(2);
        expect(first.instances[0].mesh).toBe(first.instances[1].mesh);
        // The whole composed matrix, not just the translation: nested owner → inner → member.
        expect(first.instances.map((instance) => instance.transform)).toEqual([
            Matrix4.fromTranslation(7, 0, 0).toArray(),
            Matrix4.fromTranslation(13, 0, 0).toArray(),
        ]);
        expect(owners[0].entities[0].metadata!.entityId).not.toBe(owners[1].entities[0].metadata!.entityId);
        const ids = owners.map((owner) => owner.entities[0].metadata!.entityId);
        adapter.build(owners);
        expect(owners.map((owner) => owner.entities[0].metadata!.entityId)).toEqual(ids);
    });

    test("uses tracked face and edge IDs across geometry revisions", () => {
        const { node, visual, adapter } = scene();
        Object.defineProperties(node, {
            faceIdAt: { value: (index: number) => `tracked-face-${index}` },
            edgeIdAt: { value: (index: number) => `tracked-edge-${index}` },
        });
        const first = adapter.build([visual]);
        visual.shapeDirty = true;
        const second = adapter.build([visual]);

        expect(second.meshes[0].key).not.toBe(first.meshes[0].key);
        expect(second.meshes[0].faceOfTriangle).toEqual(first.meshes[0].faceOfTriangle);
        expect(second.lineMeshes[0].edgeOfSegment).toEqual(first.lineMeshes[0].edgeOfSegment);
    });

    test("replays selection by document node and drops removed visuals", () => {
        const { node, visual, adapter } = scene();
        adapter.build([visual]);
        // The renderer fills the real slots back in; here we simulate the same entity's face slot.
        visual.entities[0].instanceIndex = 0;
        visual.entities[0].surfaceInstanceIndexes = [0];
        let active = [visual];
        const highlighter = new GingerHighlighter(
            undefined,
            () => {},
            () => active,
        );
        const setCadSelections = rs.fn((_json: string) => "{}");
        const setHighlightColors = rs.fn((_json: string) => {});
        const renderer = { setCadSelections, setHighlightColors } as unknown as WebModel;
        highlighter.addState(visual, VisualStates.faceSelected, ShapeTypes.face, 0);
        highlighter.apply(renderer);
        expect(JSON.parse(setCadSelections.mock.calls[0][0])).toEqual([
            { instanceIndex: 0, faceId: 0, state: "selected" },
        ]);

        const restored = new GingerVisualObject(node, () => {});
        adapter.build([restored]);
        restored.entities[0].instanceIndex = 0;
        restored.entities[0].surfaceInstanceIndexes = [0];
        active = [restored];
        highlighter.apply(renderer);
        expect(setCadSelections).toHaveBeenCalledTimes(1);

        active = [];
        highlighter.apply(renderer);
        expect(JSON.parse(setCadSelections.mock.calls[1][0])).toEqual([]);
    });

    test("selection covers every slot of a split entity", () => {
        const { visual, adapter } = scene();
        adapter.build([visual]);
        // Simulate two face slots and two line slots after a split.
        visual.entities[0].instanceIndex = 0;
        visual.entities[0].surfaceInstanceIndexes = [0, 4];
        visual.entities[0].lineInstanceIndex = 1;
        visual.entities[0].lineInstanceIndexes = [1, 5];
        const highlighter = new GingerHighlighter(
            undefined,
            () => {},
            () => [visual],
        );
        const setCadSelections = rs.fn((_json: string) => "{}");
        const setHighlightColors = rs.fn((_json: string) => {});
        const renderer = { setCadSelections, setHighlightColors } as unknown as WebModel;

        highlighter.addState(visual, VisualStates.edgeHighlight, ShapeTypes.shape);
        highlighter.apply(renderer);
        expect(JSON.parse(setCadSelections.mock.calls[0][0])).toEqual([
            { instanceIndex: 1, state: "highlight" },
            { instanceIndex: 5, state: "highlight" },
        ]);

        const faceHighlighter = new GingerHighlighter(
            undefined,
            () => {},
            () => [visual],
        );
        const faceSelections = rs.fn((_json: string) => "{}");
        faceHighlighter.addState(visual, VisualStates.faceSelected, ShapeTypes.face, 0);
        faceHighlighter.apply({
            setCadSelections: faceSelections,
            setHighlightColors: rs.fn((_json: string) => {}),
        } as unknown as WebModel);
        expect(JSON.parse(faceSelections.mock.calls[0][0])).toEqual([
            { instanceIndex: 0, faceId: 0, state: "selected" },
            { instanceIndex: 4, faceId: 0, state: "selected" },
        ]);

        // The degenerate empty-index path must still cover every slot.
        const wholeHighlighter = new GingerHighlighter(
            undefined,
            () => {},
            () => [visual],
        );
        const wholeSelections = rs.fn((_json: string) => "{}");
        wholeHighlighter.addState(visual, VisualStates.edgeHighlight, ShapeTypes.shape);
        wholeHighlighter.apply({
            setCadSelections: wholeSelections,
            setHighlightColors: rs.fn((_json: string) => {}),
        } as unknown as WebModel);
        expect(JSON.parse(wholeSelections.mock.calls[0][0])).toEqual([
            { instanceIndex: 1, state: "highlight" },
            { instanceIndex: 5, state: "highlight" },
        ]);

        // A real solid pick carries a face range index: it must hit surface slots rather than line slots.
        const solidHighlighter = new GingerHighlighter(
            undefined,
            () => {},
            () => [visual],
        );
        const solidSelections = rs.fn((_json: string) => "{}");
        solidHighlighter.addState(visual, VisualStates.faceSelected, ShapeTypes.solid, 0);
        solidHighlighter.apply({
            setCadSelections: solidSelections,
            setHighlightColors: rs.fn((_json: string) => {}),
        } as unknown as WebModel);
        expect(JSON.parse(solidSelections.mock.calls[0][0])).toEqual([
            { instanceIndex: 0, faceId: 0, state: "selected" },
            { instanceIndex: 4, faceId: 0, state: "selected" },
        ]);
    });

    test("ghosts the surfaces of a whole-shape faceTransparent state", () => {
        const { visual, adapter } = scene();
        const highlighter = new GingerHighlighter(
            undefined,
            () => {},
            () => [visual],
        );
        // What `PreviewVisualOptions.ghost` adds to the original entity is a whole-entity
        // faceTransparent (fillet/chamfer preview).
        highlighter.addState(visual, VisualStates.faceTransparent, ShapeTypes.shape);
        expect(visual.ghostFaces).toBe(true);
        // Surface instances carry the ghost bit (bit 7, not the hidden bit 4 used by wireframe); edge
        // instances keep ordinary flags.
        expect(visual.surfaceFlags & (1 << 7)).toBe(1 << 7);
        expect(visual.surfaceFlags & (1 << 4)).toBe(0);
        expect(visual.flags & (1 << 7)).toBe(0);

        // ghost is not a selection highlight: the selection set is empty, so the original entity is not
        // fully tinted with the selected color.
        const setCadSelections = rs.fn((_json: string) => "{}");
        highlighter.apply({
            setCadSelections,
            setHighlightColors: rs.fn((_json: string) => {}),
        } as unknown as WebModel);
        expect(JSON.parse(setCadSelections.mock.calls[0][0])).toEqual([]);

        // Full build: surface instances carry the ghost bit, line instances do not.
        const document = adapter.build([visual]);
        expect(document.instances[0].flags & (1 << 7)).toBe(1 << 7);
        expect(document.lineInstances[0].flags & (1 << 7)).toBe(0);

        highlighter.removeState(visual, VisualStates.faceTransparent, ShapeTypes.shape);
        expect(visual.ghostFaces).toBe(false);
        expect(visual.surfaceFlags & (1 << 7)).toBe(0);
    });

    test("a per-face faceTransparent stays a selection instead of ghosting the body", () => {
        const { visual, adapter } = scene();
        adapter.build([visual]);
        visual.entities[0].instanceIndex = 0;
        visual.entities[0].surfaceInstanceIndexes = [0];
        const highlighter = new GingerHighlighter(
            undefined,
            () => {},
            () => [visual],
        );
        // Commands such as shell/split add a face-level faceTransparent to the selected faces: only that
        // piece is highlighted, not the whole entity.
        highlighter.addState(visual, VisualStates.faceTransparent, ShapeTypes.face, 0);
        expect(visual.ghostFaces).toBe(false);
        const setCadSelections = rs.fn((_json: string) => "{}");
        highlighter.apply({
            setCadSelections,
            setHighlightColors: rs.fn((_json: string) => {}),
        } as unknown as WebModel);
        expect(JSON.parse(setCadSelections.mock.calls[0][0])).toEqual([
            { instanceIndex: 0, faceId: 0, state: "highlight" },
        ]);
    });

    test("builds assembly parts incrementally with a shared palette and merged entities", () => {
        const document = new TestDocument();
        const red = new Material({ document, id: "red", name: "red", color: 0xff0000 });
        const blue = new Material({ document, id: "blue", name: "blue", color: 0x0000ff });
        document.modelManager.materials.push(red);
        document.modelManager.materials.push(blue);
        const parts = ["a", "b"].map((id) => new AssemblyPart({ id, brep: id, bounds: [0, 0, 0, 1, 1, 1] }));
        const node = new AssemblyNode({
            document,
            name: "assembly",
            parts,
            instances: [
                new AssemblyInstance({ id: "a0", partId: "a", materialId: "red" }),
                new AssemblyInstance({
                    id: "a1",
                    partId: "a",
                    transform: Matrix4.fromTranslation(5, 0, 0),
                    materialId: "blue",
                }),
                new AssemblyInstance({ id: "b0", partId: "b", materialId: "blue" }),
            ],
        });
        const meshFor = (partId: string) => ({
            faces: {
                position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
                normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
                uv: new Float32Array(6),
                index: new Uint32Array([0, 1, 2]),
                range: [
                    {
                        start: 0,
                        count: 3,
                        shape: {
                            id: `${partId}_f`,
                            index: 0,
                            shapeType: ShapeTypes.face,
                        } as unknown as ISubShape,
                    },
                ],
                groups: [],
            },
            edges: {
                position: new Float32Array([0, 0, 0, 1, 0, 0]),
                range: [
                    {
                        start: 0,
                        count: 2,
                        shape: {
                            id: `${partId}_e`,
                            index: 0,
                            shapeType: ShapeTypes.edge,
                        } as unknown as ISubShape,
                    },
                ],
                lineType: "solid" as const,
            },
            vertexs: undefined,
        });
        for (const part of parts) node.setMesh(part.id, meshFor(part.id));
        const visual = new GingerVisualObject(node, () => {});
        const ids = new GingerIdMap();

        const full = new SceneAdapter(document, ids).build([visual], true);
        const previousEntities = visual.entities;
        const fullMaterials = full.materials;
        const fullInstances = new Map(full.instances.map((instance) => [instance.entityId, instance]));
        const fullEntityIds = new Set(fullInstances.keys());
        const fullMeshKeys = new Set([...full.meshes, ...full.lineMeshes].map((mesh) => mesh.key));

        const adapter = new SceneAdapter(document, ids);
        const builder = adapter.prepareAssemblyParts([visual], true);
        const documents = parts.map((part) => {
            node.setMesh(part.id, meshFor(part.id));
            const doc = builder.build(node, part);
            node.evictMesh(part.id);
            return doc;
        });

        for (const doc of documents) expect(doc.materials).toEqual(fullMaterials);
        expect(documents[0].instances).toHaveLength(2);
        expect(documents[1].instances).toHaveLength(1);
        for (const doc of documents) {
            for (const instance of doc.instances) {
                const expected = fullInstances.get(instance.entityId);
                if (!expected)
                    throw new Error(`Part instance is not in the whole document: ${instance.entityId}`);
                expect(instance.materialId).toBe(expected.materialId);
                expect(instance.mesh).toBe(expected.mesh);
            }
        }
        expect(documents[0].meshes[0].key).toBe(ids.assemblyGeometry(node, parts[0]));
        expect(documents[0].lineMeshes[0].key).toBe(ids.assemblyLineGeometry(node, parts[0]));
        for (const doc of documents) {
            for (const mesh of [...doc.meshes, ...doc.lineMeshes]) {
                expect(fullMeshKeys.has(mesh.key)).toBe(true);
            }
        }

        // Entities are committed only after the whole directory succeeds; the old directory's entities
        // are kept until then (so a failure can recover).
        expect(visual.entities).toBe(previousEntities);
        builder.commit();
        expect(visual.entities).not.toBe(previousEntities);
        const entityIds = visual.entities.map((entity) => entity.metadata!.entityId);
        expect(entityIds).toHaveLength(full.instances.length);
        expect(new Set(entityIds)).toEqual(fullEntityIds);
        expect(visual.entities.every((entity) => entity.metadata?.geometryKey !== "")).toBe(true);
    });

    test("restores build caches when prepareAssemblyParts throws synchronously", () => {
        const document = new TestDocument();
        const part = new AssemblyPart({ id: "a", brep: "a", bounds: [0, 0, 0, 1, 1, 1] });
        const node = new AssemblyNode({
            document,
            name: "assembly",
            parts: [part],
            instances: [new AssemblyInstance({ id: "a0", partId: "a" })],
        });
        node.setMesh(part.id, partMesh(part.id));
        const visual = new GingerVisualObject(node, () => {});
        const adapter = new SceneAdapter(document, new GingerIdMap());
        adapter.build([visual], true);
        const internals = adapter as unknown as {
            geometries: Map<string, unknown>;
            materialIndexes: Map<string, unknown>;
            residentGeometryKeys: Set<string>;
        };
        const before = {
            geometries: new Map(internals.geometries),
            materialIndexes: new Map(internals.materialIndexes),
            resident: new Set(internals.residentGeometryKeys),
        };

        // The material array synchronously throws unsupported while building the palette; at that point
        // there is no builder to abort.
        const brokenPart = new AssemblyPart({ id: "b", brep: "b", bounds: [0, 0, 0, 1, 1, 1] });
        const brokenNode = new AssemblyNode({
            document,
            name: "broken",
            parts: [brokenPart],
            instances: [
                new AssemblyInstance({
                    id: "b0",
                    partId: "b",
                    materialId: [] as unknown as string,
                }),
            ],
        });
        const brokenVisual = new GingerVisualObject(brokenNode, () => {});

        expect(() => adapter.prepareAssemblyParts([brokenVisual], true)).toThrow(
            "Ginger does not support: faceMaterialPair/material array",
        );
        // A synchronous failure must restore, not leave half-cleared caches.
        expect(internals.geometries).toEqual(before.geometries);
        expect(internals.materialIndexes).toEqual(before.materialIndexes);
        expect(internals.residentGeometryKeys).toEqual(before.resident);
    });

    test("abort restores build caches after a partial incremental build", () => {
        const document = new TestDocument();
        const part = new AssemblyPart({ id: "a", brep: "a", bounds: [0, 0, 0, 1, 1, 1] });
        const node = new AssemblyNode({
            document,
            name: "assembly",
            parts: [part],
            instances: [new AssemblyInstance({ id: "a0", partId: "a" })],
        });
        node.setMesh(part.id, partMesh(part.id));
        const visual = new GingerVisualObject(node, () => {});
        const adapter = new SceneAdapter(document, new GingerIdMap());
        adapter.build([visual], true);
        const internals = adapter as unknown as {
            geometries: Map<string, unknown>;
            materialIndexes: Map<string, unknown>;
            residentGeometryKeys: Set<string>;
        };
        const before = {
            geometries: new Map(internals.geometries),
            materialIndexes: new Map(internals.materialIndexes),
            resident: new Set(internals.residentGeometryKeys),
        };

        const builder = adapter.prepareAssemblyParts([visual], true);
        expect(builder.build(node, part).instances).toHaveLength(1);
        // The build has already written new caches; abort must restore the state from before prepare.
        builder.abort?.();
        expect(internals.geometries).toEqual(before.geometries);
        expect(internals.materialIndexes).toEqual(before.materialIndexes);
        expect(internals.residentGeometryKeys).toEqual(before.resident);
    });
});

/// A mesh with one triangle and a valid range, used by prepareAssemblyParts' build path.
function partMesh(partId: string) {
    const face = { id: `${partId}_f`, index: 0, shapeType: ShapeTypes.face } as unknown as ISubShape;
    return {
        faces: {
            position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
            normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
            uv: new Float32Array([0, 0, 1, 0, 0, 1]),
            index: new Uint32Array([0, 1, 2]),
            range: [{ start: 0, count: 3, shape: face }],
            groups: [],
        },
        edges: undefined,
        vertexs: undefined,
    };
}
