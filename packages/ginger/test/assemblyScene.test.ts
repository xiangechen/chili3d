// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    AssemblyInstance,
    AssemblyNode,
    AssemblyPart,
    type IShape,
    type IShapeConverter,
    type ISubShape,
    Matrix4,
    Result,
    ShapeTypes,
} from "@chili3d/core";
import { createMockApplication, MockShape, TestDocument } from "@chili3d/core/test-utils";
import { GingerIdMap } from "../src/idMap";
import { PickMapper } from "../src/pickMapper";
import { SceneAdapter } from "../src/sceneAdapter";
import type { GingerPatchResult } from "../src/types";
import { GingerVisualObject } from "../src/visualObject";

function fixture() {
    const face = new MockShape({ id: "resolved-face", shapeType: ShapeTypes.face });
    const shape = new MockShape({ id: "resolved-part" });
    shape.findSubShapes = rs.fn(() => [face]);
    const application = createMockApplication({
        shapeProvider: {
            converter: {
                convertFromBrep: rs.fn(() => Result.ok(shape as IShape)),
            } as unknown as IShapeConverter,
        },
    });
    const document = new TestDocument({ application });
    const node = new AssemblyNode({
        document,
        name: "assembly",
        parts: [new AssemblyPart({ id: "part", brep: "brep", bounds: [0, 0, 0, 1, 1, 0] })],
        instances: [
            new AssemblyInstance({ id: "first", partId: "part" }),
            new AssemblyInstance({
                id: "second",
                partId: "part",
                transform: Matrix4.fromTranslation(2, 0, 0),
            }),
        ],
    });
    node.setMesh("part", {
        faces: {
            position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
            normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
            uv: new Float32Array(6),
            index: new Uint32Array([0, 1, 2]),
            range: [
                {
                    start: 0,
                    count: 3,
                    shape: { id: "part_f0", index: 0, shapeType: ShapeTypes.face } as unknown as ISubShape,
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
                    shape: { id: "part_e0", index: 0, shapeType: ShapeTypes.edge } as unknown as ISubShape,
                },
            ],
            lineType: "solid",
        },
        vertexs: undefined,
    });
    const visual = new GingerVisualObject(node, () => {});
    const ids = new GingerIdMap();
    const adapter = new SceneAdapter(document, ids);
    return { document, node, visual, ids, adapter, face };
}

describe("Assembly SceneAdapter", () => {
    test("shares resident geometry and keeps stable IDs through eviction and restore", () => {
        const { node, visual, ids, adapter } = fixture();
        const initial = adapter.build([visual]);
        expect(initial.meshes).toHaveLength(1);
        expect(initial.lineMeshes).toHaveLength(1);
        expect(initial.instances).toHaveLength(2);
        expect(initial.lineInstances).toHaveLength(2);
        expect(initial.instances[0].entityId).not.toBe(initial.instances[1].entityId);
        expect(initial.meshes[0].faceOfTriangle).toEqual([ids.assemblyFace(node, "part", 0)]);
        expect(initial.lineMeshes[0].edgeOfSegment).toEqual([ids.assemblyEdge(node, "part", 0)]);
        // The renderer fills the real slots back in; the two instances each take one surface/line slot.
        for (const [index, entity] of visual.entities.entries()) {
            entity.instanceIndex = index;
            entity.surfaceInstanceIndexes = [index];
            entity.lineInstanceIndex = index + 2;
            entity.lineInstanceIndexes = [index + 2];
        }
        const mesh = node.meshFor("part");
        if (!mesh) throw new Error("Test requires a resident mesh");

        node.evictMesh("part");
        // After the CPU mesh is evicted, the part bounding box must still support transforms/picking/framing.
        const bounds = visual.entities[0].worldBoundingBox();
        if (!bounds) throw new Error("Evicting the mesh must fall back to the part bounding box");
        expect([bounds.min.x, bounds.min.y, bounds.min.z]).toEqual([0, 0, 0]);
        const moved = visual.entities[1].worldBoundingBox();
        if (!moved) throw new Error("The second instance must also fall back");
        expect(moved.min.x).toBeCloseTo(2);
        const removed = adapter.buildPatch([visual], [], true);
        expect(removed?.patch.operations.map((operation) => operation.kind)).toEqual([
            "remove",
            "remove",
            "remove",
            "remove",
        ]);
        if (!removed) throw new Error("Missing residency removal patch");
        adapter.commitPatch(
            removed,
            {
                reclaimedGeometryKeys: [initial.meshes[0].key, initial.lineMeshes[0].key],
                operations: [],
            } as unknown as GingerPatchResult,
            [],
        );
        node.setMesh("part", mesh);
        const restored = adapter.buildPatch([visual], [], true);
        expect(restored?.patch.meshes[0].key).toBe(initial.meshes[0].key);
        expect(restored?.patch.operations.map((operation) => operation.entityId)).toEqual([
            initial.instances[0].entityId,
            initial.instances[1].entityId,
            initial.lineInstances[0].entityId,
            initial.lineInstances[1].entityId,
        ]);
    });

    test("materializes a picked part and returns its real face", () => {
        const { node, visual, adapter, face } = fixture();
        const scene = adapter.build([visual]);
        const mapper = new PickMapper(() => [visual]);
        const result = mapper.map(
            {
                instanceIndex: 0,
                entityId: scene.instances[0].entityId,
                sourceFaceId: scene.meshes[0].faceOfTriangle[0],
                pixel: [1, 1],
            },
            ShapeTypes.face,
        );
        expect(result).toHaveLength(1);
        expect(result[0].shape).toBe(face);
        expect(node.materializedPartCount()).toBe(1);
    });
});
