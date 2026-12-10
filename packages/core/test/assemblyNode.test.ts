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
    Serializer,
    type ShapeMeshRange,
    ShapeTypes,
} from "../src";
import { createMockApplication, MockShape, TestDocument } from "../test-utils";

function fixture() {
    const face = new MockShape({ id: "face", shapeType: ShapeTypes.face });
    const shape = new MockShape({ id: "part-shape" });
    shape.findSubShapes = rs.fn(() => [face]);
    const converter = {
        convertFromBrep: rs.fn(() => Result.ok(shape as IShape)),
    };
    const application = createMockApplication({
        shapeProvider: { converter: converter as unknown as IShapeConverter },
    });
    const document = new TestDocument({ application });
    const part = new AssemblyPart({ id: "part", brep: "BREP", bounds: [0, 0, 0, 10, 20, 30] });
    const node = new AssemblyNode({
        document,
        name: "assembly",
        parts: [part],
        instances: [
            new AssemblyInstance({ id: "a", partId: "part" }),
            new AssemblyInstance({ id: "b", partId: "part", transform: Matrix4.fromTranslation(20, 0, 0) }),
        ],
    });
    return { node, part, shape, face, converter, document };
}

describe("AssemblyNode", () => {
    test("serializes compact parts and instances without display meshes", () => {
        const { node, document } = fixture();
        node.setMesh("part", { faces: undefined, edges: undefined, vertexs: undefined });
        const serialized = Serializer.serializeObject(node);
        expect(serialized["parts"]).toHaveLength(1);
        expect(serialized["instances"]).toHaveLength(2);
        expect(serialized["meshes"]).toBeUndefined();
        const restored = Serializer.deserializeObject(document, serialized) as AssemblyNode;
        expect(restored.parts[0].brep).toBe("BREP");
        expect(restored.instances[1].transform.toArray().slice(12, 15)).toEqual([20, 0, 0]);
        expect(restored.meshFor("part")).toBeUndefined();
        expect(restored.boundingBox()?.max).toEqual({ x: 30, y: 20, z: 30 });
    });

    test("materializes only the picked part and resolves its real subshape", () => {
        const { node, shape, face, converter } = fixture();
        expect(node.materializedPartCount()).toBe(0);
        const range = {
            start: 0,
            count: 3,
            shape: { id: "part_f0", index: 0, shapeType: ShapeTypes.face },
        } as ShapeMeshRange;
        const resolved = node.resolveRange("part", range);
        expect(converter.convertFromBrep).toHaveBeenCalledTimes(1);
        expect(shape.findSubShapes).toHaveBeenCalledWith(ShapeTypes.face);
        expect(resolved).toBe(face);
        expect((resolved as ISubShape).parent).toBe(shape);
        expect(range.shape).toBe(face);
        expect(node.materializePart("part").unchecked()).toBe(shape);
        expect(converter.convertFromBrep).toHaveBeenCalledTimes(1);
    });

    test("evicts display data without materializing or destroying the brep", () => {
        const { node, converter } = fixture();
        node.setMesh("part", { faces: undefined, edges: undefined, vertexs: undefined });
        expect(node.evictMesh("part")).toBe(true);
        expect(node.residentPartIds()).toEqual([]);
        expect(node.materializedPartCount()).toBe(0);
        expect(converter.convertFromBrep).not.toHaveBeenCalled();
        expect(node.part("part")?.brep).toBe("BREP");
    });
});
