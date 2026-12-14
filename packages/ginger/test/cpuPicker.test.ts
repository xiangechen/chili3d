// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    EditableShapeNode,
    type ISubShape,
    Matrix4,
    Plane,
    Ray,
    type ShapeType,
    ShapeTypes,
    type VisualNode,
    XY,
    XYZ,
} from "@chili3d/core";
import { MockShape, TestDocument } from "@chili3d/core/test-utils";
import { GingerCameraController } from "../src/cameraController";
import { type CpuPickProjection, GingerCpuPicker } from "../src/cpuPicker";
import { EntityBvh } from "../src/entityBvh";
import { GingerIdMap } from "../src/idMap";
import { PickMapper } from "../src/pickMapper";
import { SceneAdapter } from "../src/sceneAdapter";
import { GingerVisualEntity, GingerVisualObject } from "../src/visualObject";

function panel(document: TestDocument, id: string, z: number) {
    const shape = new MockShape({ id });
    const face = Object.assign(new MockShape({ id: `${id}-face`, shapeType: ShapeTypes.face }), {
        index: 0,
        parent: shape,
    }) as unknown as ISubShape;
    const edge = Object.assign(new MockShape({ id: `${id}-edge`, shapeType: ShapeTypes.edge }), {
        index: 0,
        parent: shape,
    }) as unknown as ISubShape;
    const vertices = [
        [-1, -1, z],
        [1, -1, z],
        [1, 1, z],
        [-1, 1, z],
    ].map(
        (_, index) =>
            Object.assign(new MockShape({ id: `${id}-vertex-${index}`, shapeType: ShapeTypes.vertex }), {
                index,
                parent: shape,
            }) as unknown as ISubShape,
    );
    const positions = new Float32Array([-1, -1, z, 1, -1, z, 1, 1, z, -1, 1, z]);
    const meshReads = { vertexs: 0 };
    const vertexs = {
        position: positions,
        range: vertices.map((vertex, index) => ({ start: index, count: 1, shape: vertex })),
        size: 3,
    };
    Object.defineProperty(shape, "mesh", {
        value: {
            faces: {
                position: positions,
                normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
                uv: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
                index: new Uint32Array([0, 1, 2, 0, 2, 3]),
                range: [{ start: 0, count: 6, shape: face }],
                groups: [],
            },
            edges: {
                position: new Float32Array([-1, -1, z, 1, -1, z]),
                range: [{ start: 0, count: 2, shape: edge }],
                lineType: "solid",
            },
            get vertexs() {
                meshReads.vertexs++;
                return vertexs;
            },
        },
    });
    const node = new EditableShapeNode({ document, name: id, shape });
    const visual = new GingerVisualObject(node, () => {});
    return { node, visual, shape, face, edge, vertices, meshReads };
}

function fixture() {
    const document = new TestDocument();
    const near = panel(document, "near", 10);
    const far = panel(document, "far", 0);
    const visuals = [near.visual, far.visual];
    new SceneAdapter(document, new GingerIdMap()).build(visuals);
    let revision = 1;
    const mapper = new PickMapper(() => visuals);
    const readVisuals = rs.fn(() => visuals);
    const picker = new GingerCpuPicker(readVisuals, () => revision, mapper);
    const camera = new GingerCameraController(
        () => {},
        () => undefined,
    );
    camera.lookAt(new XYZ(0, 0, 40), XYZ.zero, new XYZ(0, 1, 0));
    camera.setAspect(1);
    camera.setViewportHeight(200);
    const projection: CpuPickProjection = {
        project: (point) => camera.worldToScreen(point, 200, 200),
        depth: (point) => point.sub(camera.cameraPosition).dot(camera.direction()),
        worldPerPixel: (distance) => (2 * distance * Math.tan(Math.PI / 8)) / 200,
    };
    const centerRay = () => camera.rayAt(100, 100, 200, 200);
    return {
        near,
        far,
        visuals,
        picker,
        readVisuals,
        camera,
        projection,
        centerRay,
        invalidate: () => revision++,
    };
}

function meshPickerFixture(shape: MockShape) {
    const document = new TestDocument();
    const node = new EditableShapeNode({ document, name: shape.id, shape });
    const visual = new GingerVisualObject(node, () => {});
    const visuals = [visual];
    new SceneAdapter(document, new GingerIdMap()).build(visuals);
    const picker = new GingerCpuPicker(
        () => visuals,
        () => 1,
        new PickMapper(() => visuals),
    );
    const camera = new GingerCameraController(
        () => {},
        () => undefined,
    );
    camera.lookAt(new XYZ(0, 0, 40), XYZ.zero, new XYZ(0, 1, 0));
    camera.setAspect(1);
    camera.setViewportHeight(200);
    const projection: CpuPickProjection = {
        project: (point) => camera.worldToScreen(point, 200, 200),
        depth: (point) => point.sub(camera.cameraPosition).dot(camera.direction()),
        worldPerPixel: (distance) => (2 * distance * Math.tan(Math.PI / 8)) / 200,
    };
    return { visual, picker, camera, projection };
}

function twoEdgeFixture() {
    const shape = new MockShape({ id: "two-edges" });
    const offPointer = Object.assign(new MockShape({ id: "off-pointer", shapeType: ShapeTypes.edge }), {
        index: 0,
        parent: shape,
    }) as unknown as ISubShape;
    const underPointer = Object.assign(new MockShape({ id: "under-pointer", shapeType: ShapeTypes.edge }), {
        index: 1,
        parent: shape,
    }) as unknown as ISubShape;
    Object.defineProperty(shape, "mesh", {
        value: {
            faces: undefined,
            edges: {
                position: new Float32Array([
                    // Both on z = 10: about 4.3 px off the cursor at (100, 100).
                    0.4, 0, 10, 0.6, 0, 10,
                    // Passing exactly through the cursor.
                    0, 0, 10, 0.2, 0, 10,
                ]),
                range: [
                    { start: 0, count: 2, shape: offPointer },
                    { start: 2, count: 2, shape: underPointer },
                ],
                lineType: "solid",
            },
            vertexs: undefined,
        },
    });
    return { offPointer, underPointer, ...meshPickerFixture(shape) };
}

function depthEdgeFixture() {
    const shape = new MockShape({ id: "depth-edges" });
    const near = Object.assign(new MockShape({ id: "near-edge", shapeType: ShapeTypes.edge }), {
        index: 0,
        parent: shape,
    }) as unknown as ISubShape;
    const behind = Object.assign(new MockShape({ id: "behind-edge", shapeType: ShapeTypes.edge }), {
        index: 1,
        parent: shape,
    }) as unknown as ISubShape;
    Object.defineProperty(shape, "mesh", {
        value: {
            faces: undefined,
            edges: {
                position: new Float32Array([
                    // Nearer the camera (z = 20), about 4.3 px off the cursor.
                    0.4, 0, 20, 0.6, 0, 20,
                    // Farther (z = 10), passing exactly through the cursor.
                    0, 0, 10, 0.2, 0, 10,
                ]),
                range: [
                    { start: 0, count: 2, shape: near },
                    { start: 2, count: 2, shape: behind },
                ],
                lineType: "solid",
            },
            vertexs: undefined,
        },
    });
    return { near, behind, ...meshPickerFixture(shape) };
}

function mixedFaceEdgeFixture() {
    const shape = new MockShape({ id: "face-and-edges" });
    const face = Object.assign(new MockShape({ id: "face", shapeType: ShapeTypes.face }), {
        index: 0,
        parent: shape,
    }) as unknown as ISubShape;
    // Farther than the face, passing exactly through the cursor.
    const behindEdge = Object.assign(new MockShape({ id: "behind-edge", shapeType: ShapeTypes.edge }), {
        index: 0,
        parent: shape,
    }) as unknown as ISubShape;
    // On the face's plane, 2 px off the cursor: a face|edge pick must still take this edge.
    const onFaceEdge = Object.assign(new MockShape({ id: "on-face-edge", shapeType: ShapeTypes.edge }), {
        index: 1,
        parent: shape,
    }) as unknown as ISubShape;
    Object.defineProperty(shape, "mesh", {
        value: {
            faces: {
                position: new Float32Array([-1, -1, 10, 1, -1, 10, 0, 1, 10]),
                normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
                uv: new Float32Array([0, 0, 1, 0, 0.5, 1]),
                index: new Uint32Array([0, 1, 2]),
                range: [{ start: 0, count: 3, shape: face }],
                groups: [],
            },
            edges: {
                position: new Float32Array([0, 0, 0, 0.2, 0, 0, 0.373, 0, 10, 0.5, 0, 10]),
                range: [
                    { start: 0, count: 2, shape: behindEdge },
                    { start: 2, count: 2, shape: onFaceEdge },
                ],
                lineType: "solid",
            },
            vertexs: undefined,
        },
    });
    return { face, behindEdge, onFaceEdge, ...meshPickerFixture(shape) };
}

function faceWithOutsideEdgeFixture() {
    const shape = new MockShape({ id: "face-and-edge" });
    const face = Object.assign(new MockShape({ id: "face", shapeType: ShapeTypes.face }), {
        index: 0,
        parent: shape,
    }) as unknown as ISubShape;
    const edge = Object.assign(new MockShape({ id: "outside-edge", shapeType: ShapeTypes.edge }), {
        index: 0,
        parent: shape,
    }) as unknown as ISubShape;
    Object.defineProperty(shape, "mesh", {
        value: {
            faces: {
                position: new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]),
                normal: new Float32Array(12),
                uv: new Float32Array(8),
                index: new Uint32Array([0, 1, 2, 0, 2, 3]),
                range: [{ start: 0, count: 6, shape: face }],
                groups: [],
            },
            edges: {
                // A sketch's standalone line beside a closed profile: outside the face box.
                position: new Float32Array([0, 5, 0, 0, 6, 0]),
                range: [{ start: 0, count: 2, shape: edge }],
                lineType: "solid",
            },
            vertexs: undefined,
        },
    });
    return { edge, ...meshPickerFixture(shape) };
}

function rectAround(x: number, y: number, radius = 10) {
    return { minX: x - radius, minY: y - radius, maxX: x + radius, maxY: y + radius };
}

describe("GingerCpuPicker", () => {
    test("does not reread the visual array until the pick revision changes", () => {
        const { picker, readVisuals, projection, centerRay, invalidate } = fixture();
        picker.prepare();
        expect(readVisuals).toHaveBeenCalledTimes(1);

        picker.pickVisuals(centerRay(), 100, 100, projection);
        picker.rectVisuals(rectAround(100, 100), projection);
        expect(readVisuals).toHaveBeenCalledTimes(1);

        invalidate();
        picker.rectVisuals(rectAround(100, 100), projection);
        expect(readVisuals).toHaveBeenCalledTimes(2);
    });

    test("reuses transformed mesh positions until the pick revision changes", () => {
        const { picker, centerRay, projection, invalidate } = fixture();
        const ofPoints = rs.spyOn(Matrix4.prototype, "ofPoints");
        try {
            picker.prepare();
            ofPoints.mockClear();
            picker.pick(centerRay(), 100, 100, ShapeTypes.shape, projection);
            const firstPickCalls = ofPoints.mock.calls.length;
            expect(firstPickCalls).toBeGreaterThan(0);

            picker.pick(centerRay(), 100, 100, ShapeTypes.shape, projection);
            expect(ofPoints.mock.calls.length).toBe(firstPickCalls);

            invalidate();
            picker.pick(centerRay(), 100, 100, ShapeTypes.shape, projection);
            expect(ofPoints.mock.calls.length).toBeGreaterThan(firstPickCalls);
        } finally {
            ofPoints.mockRestore();
        }
    });

    test("uses prefiltered BVH entities without another broad-phase query", () => {
        const { far, picker, centerRay, projection } = fixture();
        const ray = rs.spyOn(EntityBvh.prototype, "ray");
        try {
            picker.prepare();
            ray.mockClear();
            const hits = picker.pick(centerRay(), 100, 100, ShapeTypes.shape, projection, {
                candidateEntities: [far.visual.entities[0]],
            });
            expect(hits.map((hit) => hit.owner.node)).toEqual([far.node]);
            expect(ray).not.toHaveBeenCalled();
        } finally {
            ray.mockRestore();
        }
    });

    test("returns each visual once when several of its entities are hit", () => {
        const { near, far, picker, centerRay, projection } = fixture();
        // A component/assembly visual owns one entity per member; two of them can sit on the ray.
        near.visual.entities.push(new GingerVisualEntity(near.node, Matrix4.identity(), near.visual));

        const visuals = picker.pickVisuals(centerRay(), 100, 100, projection);

        expect(visuals.map((visual) => visual.node)).toEqual([near.node, far.node]);
    });

    test("returns whole and face hits near-to-far without duplicate triangle results", () => {
        const { near, far, picker, centerRay, projection } = fixture();
        const whole = picker.pick(centerRay(), 100, 100, ShapeTypes.shape, projection);
        expect(whole.map((hit) => hit.owner.node)).toEqual([near.node]);

        const faces = picker.pick(centerRay(), 100, 100, ShapeTypes.face, projection);
        expect(faces.map((hit) => hit.shape)).toEqual([near.face, far.face]);
        expect(faces.map((hit) => hit.point?.z)).toEqual([10, 0]);
    });

    test("uses entity candidates only as a CPU narrow-phase filter", () => {
        const { far, picker, centerRay, projection } = fixture();
        const farId = far.visual.metadata?.entityId;
        if (!farId) throw new Error("fixture entity ID is missing");
        const hits = picker.pick(centerRay(), 100, 100, ShapeTypes.shape, projection, {
            candidateEntityIds: new Set([farId]),
        });
        expect(hits.map((hit) => hit.owner.node)).toEqual([far.node]);
        expect(
            picker.pick(centerRay(), 100, 100, ShapeTypes.shape, projection, {
                candidateEntityIds: new Set(),
            }),
        ).toEqual([]);
    });

    test("keeps a locked visual pickable, as Three's raycast does", () => {
        const { near, far, picker, centerRay, projection } = fixture();
        near.visual.locked = true;

        expect(picker.pickVisuals(centerRay(), 100, 100, projection)).toEqual([near.visual, far.visual]);
        expect(
            picker.pick(centerRay(), 100, 100, ShapeTypes.face, projection).map((hit) => hit.shape),
        ).toEqual([near.face, far.face]);
        expect(picker.rect(rectAround(100, 100), ShapeTypes.shape, projection)).toHaveLength(2);
    });

    test("continues through rejected shapes and nodes", () => {
        const { near, far, picker, centerRay, projection } = fixture();
        const faces = picker.pick(centerRay(), 100, 100, ShapeTypes.face, projection, {
            shapeFilter: { allow: (shape) => shape !== near.face },
        });
        expect(faces.map((hit) => hit.shape)).toEqual([far.face]);

        const whole = picker.pick(centerRay(), 100, 100, ShapeTypes.shape, projection, {
            shapeFilter: { allow: (shape) => shape !== near.shape },
        });
        expect(whole.map((hit) => hit.shape)).toEqual([far.shape]);

        const visuals = picker.pickVisuals(centerRay(), 100, 100, projection, {
            allow: (node: VisualNode) => node !== near.node,
        });
        expect(visuals).toEqual([far.visual]);
    });

    test("includeHiddenVisuals only ignores visual visibility", () => {
        const { near, far, picker, centerRay, projection } = fixture();
        near.visual.visible = false;
        expect(
            picker.pick(centerRay(), 100, 100, ShapeTypes.face, projection).map((hit) => hit.shape),
        ).toEqual([far.face]);
        expect(
            picker
                .pick(centerRay(), 100, 100, ShapeTypes.face, projection, { includeHiddenVisuals: true })
                .map((hit) => hit.shape),
        ).toEqual([near.face, far.face]);

        near.node.visible = false;
        expect(
            picker
                .pick(centerRay(), 100, 100, ShapeTypes.face, projection, { includeHiddenVisuals: true })
                .map((hit) => hit.shape),
        ).toEqual([far.face]);
    });

    test("an edge|wire pick answers a standalone edge with the edge itself", () => {
        const { near, far, picker, camera, projection } = fixture();
        const edgePoint = camera.worldToScreen(new XYZ(0, -1, 10), 200, 200);

        const edges = picker.pick(
            camera.rayAt(edgePoint.x, edgePoint.y, 200, 200),
            edgePoint.x,
            edgePoint.y,
            (ShapeTypes.edge | ShapeTypes.wire) as ShapeType,
            projection,
        );

        // Neither edge belongs to a wire, so the wire container falls through to the edges.
        expect(edges.map((hit) => hit.shape)).toEqual([near.edge, far.edge]);
        expect(edges.map((hit) => hit.indexes)).toEqual([[0], [0]]);
    });

    test("an edge|wire pick still answers with the wire when the edge has one", () => {
        const { near, far, picker, camera, projection } = fixture();
        const wire = Object.assign(new MockShape({ id: "wire", shapeType: ShapeTypes.wire }), {
            findSubShapes: (type: ShapeType) => (type === ShapeTypes.edge ? [near.edge] : []),
        });
        near.edge.findAncestor = (type: ShapeType) => (type === ShapeTypes.wire ? [wire] : []);
        const edgePoint = camera.worldToScreen(new XYZ(0, -1, 10), 200, 200);

        const edges = picker.pick(
            camera.rayAt(edgePoint.x, edgePoint.y, 200, 200),
            edgePoint.x,
            edgePoint.y,
            (ShapeTypes.edge | ShapeTypes.wire) as ShapeType,
            projection,
        );

        // The near edge carries a wire, which the pick takes instead; the far edge has none.
        expect(edges.map((hit) => hit.shape)).toEqual([wire, far.edge]);
        expect(edges.map((hit) => hit.indexes)).toEqual([[0], [0]]);
    });

    test("a face|solid pick answers a face outside any solid with the face itself", () => {
        const { near, far, picker, centerRay, projection } = fixture();

        const faces = picker.pick(
            centerRay(),
            100,
            100,
            (ShapeTypes.face | ShapeTypes.solid) as ShapeType,
            projection,
        );

        expect(faces.map((hit) => hit.shape)).toEqual([near.face, far.face]);
    });

    test("covers edges outside the face in the entity box and pick candidates", () => {
        const { visual, edge, picker, camera, projection } = faceWithOutsideEdgeFixture();
        const bounds = visual.worldBoundingBox();
        expect(bounds?.min.y).toBeCloseTo(-1);
        expect(bounds?.max.y).toBeCloseTo(6);

        const edgePoint = camera.worldToScreen(new XYZ(0, 5.5, 0), 200, 200);
        const edges = picker.pick(
            camera.rayAt(edgePoint.x, edgePoint.y, 200, 200),
            edgePoint.x,
            edgePoint.y,
            ShapeTypes.edge,
            projection,
        );
        expect(edges.map((hit) => hit.shape)).toEqual([edge]);
    });

    test("ranks a coplanar edge under the pointer above one within snap distance", () => {
        const { offPointer, underPointer, picker, camera, projection } = twoEdgeFixture();
        const edges = picker.pick(camera.rayAt(100, 100, 200, 200), 100, 100, ShapeTypes.edge, projection);

        expect(edges.map((hit) => hit.shape)).toEqual([underPointer, offPointer]);
    });

    test("keeps a nearer edge ahead of a farther edge under the pointer", () => {
        const { near, behind, picker, camera, projection } = depthEdgeFixture();
        const edges = picker.pick(camera.rayAt(100, 100, 200, 200), 100, 100, ShapeTypes.edge, projection);

        expect(edges.map((hit) => hit.shape)).toEqual([near, behind]);
    });

    test("does not let a face shadow an edge on the face in a face|edge pick", () => {
        const { face, behindEdge, onFaceEdge, picker, camera, projection } = mixedFaceEdgeFixture();
        const hits = picker.pick(
            camera.rayAt(100, 100, 200, 200),
            100,
            100,
            (ShapeTypes.face | ShapeTypes.edge) as ShapeType,
            projection,
        );

        expect(hits.map((hit) => hit.shape)).toEqual([onFaceEdge, face, behindEdge]);
    });

    test("picks exact vertex positions and display edge points", () => {
        const { near, far, picker, camera, projection } = fixture();
        const corner = camera.worldToScreen(new XYZ(-1, -1, 10), 200, 200);
        const vertices = picker.pick(
            camera.rayAt(corner.x, corner.y, 200, 200),
            corner.x,
            corner.y,
            ShapeTypes.vertex,
            projection,
        );
        expect(vertices[0].shape).toBe(near.vertices[0]);
        expect(vertices[0].point?.isEqualTo({ x: -1, y: -1, z: 10 })).toBe(true);
        expect(vertices[0].indexes).toEqual([0]);
        expect(vertices[1].shape).toBe(far.vertices[0]);

        const edgePoint = camera.worldToScreen(new XYZ(0, -1, 10), 200, 200);
        const edges = picker.pick(
            camera.rayAt(edgePoint.x, edgePoint.y, 200, 200),
            edgePoint.x,
            edgePoint.y,
            ShapeTypes.edge,
            projection,
        );
        expect(edges.map((hit) => hit.shape)).toEqual([near.edge, far.edge]);
        expect(edges[0].point?.isEqualTo({ x: 0, y: -1, z: 10 })).toBe(true);
    });

    test("selects whole shapes, sub-shape centers and vertices in a rectangle", () => {
        const { near, far, picker, camera, projection } = fixture();
        const center = rectAround(100, 100);
        expect(picker.rect(center, ShapeTypes.shape, projection).map((hit) => hit.shape)).toEqual([
            near.shape,
            far.shape,
        ]);
        expect(picker.rect(center, ShapeTypes.face, projection).map((hit) => hit.shape)).toEqual([
            near.face,
            far.face,
        ]);
        expect(
            picker
                .rect(center, ShapeTypes.shape, projection, {
                    shapeFilter: { allow: (shape) => shape !== near.shape },
                })
                .map((hit) => hit.shape),
        ).toEqual([far.shape]);

        const corner = camera.worldToScreen(new XYZ(-1, -1, 10), 200, 200);
        // With the fov aligned to Three's 50°, the far panel's corner projects about 1.8 px away
        // from the near panel's corner; with a 1 px half-width, only the near corner may be hit.
        const vertices = picker.rect(rectAround(corner.x, corner.y, 1), ShapeTypes.vertex, projection);
        expect(vertices.map((hit) => hit.shape)).toEqual([near.vertices[0]]);
    });

    test("does not build point meshes for face rectangle queries", () => {
        const { near, far, picker, projection } = fixture();
        near.meshReads.vertexs = 0;
        far.meshReads.vertexs = 0;
        expect(picker.rect(rectAround(100, 100), ShapeTypes.face, projection)).toHaveLength(2);
        expect(near.meshReads.vertexs).toBe(0);
        expect(far.meshReads.vertexs).toBe(0);
    });

    test("refits the broad phase after an incremental transform", () => {
        const { near, far, picker, centerRay, projection, invalidate } = fixture();
        near.node.transform = Matrix4.fromTranslation(100, 0, 0);
        invalidate();
        expect(
            picker.pick(centerRay(), 100, 100, ShapeTypes.face, projection).map((hit) => hit.shape),
        ).toEqual([far.face]);
    });

    test("rectangle selection drops hits cut away by a section plane", () => {
        const { near, far, picker, projection } = fixture();
        const plane = new Plane({ origin: new XYZ(0, 0, 5), normal: new XYZ(0, 0, 1), xvec: XYZ.unitX });
        const all = picker.rect(rectAround(100, 100), ShapeTypes.face, projection);
        expect(all.map((hit) => hit.shape)).toEqual([near.face, far.face]);

        const visible = picker.rect(rectAround(100, 100), ShapeTypes.face, projection, {
            clipPlanes: [plane],
        });
        expect(visible.map((hit) => hit.shape)).toEqual([near.face]);
    });
});

describe("GingerCpuPicker point-only entity", () => {
    function vertexOnly() {
        const document = new TestDocument();
        const shape = new MockShape({ id: "point", shapeType: ShapeTypes.vertex });
        const vertex = Object.assign(new MockShape({ id: "point-vertex", shapeType: ShapeTypes.vertex }), {
            index: 0,
            parent: shape,
        }) as unknown as ISubShape;
        Object.defineProperty(shape, "mesh", {
            value: {
                faces: undefined,
                edges: undefined,
                vertexs: {
                    position: new Float32Array([5, 5, 0]),
                    range: [{ start: 0, count: 1, shape: vertex }],
                    size: 3,
                },
            },
        });
        const node = new EditableShapeNode({ document, name: "point", shape });
        const visual = new GingerVisualObject(node, () => {});
        const entity = new GingerVisualEntity(node, Matrix4.identity(), visual);
        entity.metadata = {
            entityId: "point",
            geometryKey: "",
            faceSources: [],
            edgeSources: [],
            faceRangeOffset: 0,
            edgeRangeOffset: 0,
        };
        visual.entities = [entity];
        const picker = new GingerCpuPicker(
            () => [visual],
            () => 1,
            new PickMapper(() => [visual]),
        );
        // Flat projection: world x/y are screen x/y, so the point sits at the click position.
        const projection: CpuPickProjection = {
            project: (point) => new XY(point.x, point.y),
            depth: () => 1,
            worldPerPixel: () => 1,
        };
        const ray = new Ray({
            point: new XYZ({ x: 5, y: 5, z: 10 }),
            direction: new XYZ({ x: 0, y: 0, z: -1 }),
        });
        return { node, visual, vertex, picker, projection, ray };
    }

    test("has a world bounding box made of its vertices", () => {
        const { visual } = vertexOnly();
        const bounds = visual.worldBoundingBox();
        expect(bounds).toBeDefined();
        expect([bounds?.min.x, bounds?.min.y, bounds?.min.z]).toEqual([5, 5, 0]);
        expect([bounds?.max.x, bounds?.max.y, bounds?.max.z]).toEqual([5, 5, 0]);
    });

    test("answers a whole pick with its shape", () => {
        const { node, picker, projection, ray } = vertexOnly();
        const hits = picker.pick(ray, 5, 5, ShapeTypes.shape, projection);
        expect(hits).toHaveLength(1);
        expect(hits[0].shape).toBe(node.shape.value);
    });

    test("is returned by visual picking and rectangle selection", () => {
        const { node, visual, picker, projection, ray } = vertexOnly();
        expect(picker.pickVisuals(ray, 5, 5, projection)).toEqual([visual]);
        const rect = { minX: 4, minY: 4, maxX: 6, maxY: 6 };
        expect(picker.rect(rect, ShapeTypes.shape, projection).map((hit) => hit.shape)).toEqual([
            node.shape.value,
        ]);
        expect(picker.rectVisuals(rect, projection)).toEqual([visual]);
    });

    test("rectangle-selecting its vertex returns the vertex sub-shape", () => {
        const { vertex, picker, projection } = vertexOnly();
        const hits = picker.rect({ minX: 4, minY: 4, maxX: 6, maxY: 6 }, ShapeTypes.vertex, projection);
        expect(hits.map((hit) => hit.shape)).toEqual([vertex]);
        expect(hits[0].indexes).toEqual([0]);
    });
});
