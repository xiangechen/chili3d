// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    type EdgeMeshData,
    type FaceMeshData,
    type IEdge,
    type IFace,
    type IShape,
    XYZ,
} from "@chili3d/core";
import type { ShapeFactory } from "../src/factory";
import { createBox, createTestFactory } from "./helpers";
import "./setup";

let factory: ShapeFactory;

beforeEach(() => {
    factory = createTestFactory();
});

function faceMesh(shape: IShape): FaceMeshData {
    const faces = shape.mesh.faces;
    if (!faces) throw new Error("the shape has no face mesh");
    return faces;
}

function edgeMesh(shape: IShape): EdgeMeshData {
    const edges = shape.mesh.edges;
    if (!edges) throw new Error("the shape has no edge mesh");
    return edges;
}

/** The wrapper's kernel handle, which a deferred sub-shape leaves unresolved. */
function kernelHandle(shape: IShape): unknown {
    return (shape as unknown as { _shape: unknown })._shape;
}

/** A range's sub-face / sub-edge as the richer interfaces it implements. */
function asFace(shape: IShape): IFace {
    return shape as unknown as IFace;
}

function asEdge(shape: IShape): IEdge {
    return shape as unknown as IEdge;
}

function isDisposed(shape: IShape): boolean {
    return (shape as unknown as { isDisposed: boolean }).isDisposed;
}

function vertexAt(position: Float32Array, index: number): XYZ {
    return new XYZ({ x: position[index * 3], y: position[index * 3 + 1], z: position[index * 3 + 2] });
}

/// Sum of the range's triangles: a range's `start`/`count` are vertex indices into `position`.
function triangleArea(mesh: FaceMeshData, start: number, count: number): number {
    let area = 0;
    for (let corner = start; corner < start + count; corner += 3) {
        const a = vertexAt(mesh.position, mesh.index[corner]);
        const b = vertexAt(mesh.position, mesh.index[corner + 1]);
        const c = vertexAt(mesh.position, mesh.index[corner + 2]);
        area += b.sub(a).cross(c.sub(a)).length() / 2;
    }
    return area;
}

/// Sum of the range's segments: two vertices each, so `count` is even.
function segmentLength(mesh: EdgeMeshData, start: number, count: number): number {
    let length = 0;
    for (let vertex = start; vertex < start + count; vertex += 2) {
        length += vertexAt(mesh.position, vertex + 1).distanceTo(vertexAt(mesh.position, vertex));
    }
    return length;
}

// A mesh range keeps its sub-shape as parent + index and resolves the kernel handle on first use
// (`OccDeferredShapeOptions`). These tests pin the two things that makes safe: the resolved
// sub-shape is the one the range's own geometry belongs to, and nothing resolves eagerly.

describe("mesh ranges — deferred sub-shapes", () => {
    test("each face range resolves to the face its triangles belong to", () => {
        const box = createBox(factory, 10, 20, 30);
        const mesh = faceMesh(box);
        expect(mesh.range.length).toBe(6);
        // Every face's own area equals the triangles carrying its index: a misaligned resolution
        // would pair a 300 mm² range with a face of another size.
        for (const range of mesh.range) {
            const area = triangleArea(mesh, range.start, range.count);
            expect(asFace(range.shape).area()).toBeCloseTo(area, 4);
        }
        const sorted = mesh.range
            .map((range) => asFace(range.shape).area())
            .sort((left, right) => left - right);
        for (const [position, area] of [200, 200, 300, 300, 600, 600].entries()) {
            expect(sorted[position]).toBeCloseTo(area, 4);
        }
    });

    test("each edge range resolves to the edge its segments run along", () => {
        const box = createBox(factory, 10, 20, 30);
        const mesh = edgeMesh(box);
        expect(mesh.range.length).toBe(12);
        for (const range of mesh.range) {
            const edge = asEdge(range.shape);
            const start = vertexAt(mesh.position, range.start);
            const end = vertexAt(mesh.position, range.start + 1);
            // The edge's own curve runs through this range's first segment...
            expect(edge.containsPoint(start.add(end).multiply(0.5), true, 1e-3)).toBe(true);
            // ...and its length is exactly what the range's straight segments add up to.
            expect(edge.length()).toBeCloseTo(segmentLength(mesh, range.start, range.count), 4);
        }
    });

    test("a range sub-shape holds no kernel handle until it is read", () => {
        const box = createBox(factory, 10, 20, 30);
        const range = faceMesh(box).range[0];
        expect(kernelHandle(range.shape)).toBeUndefined();
        // Reading geometry resolves it; before that the wrapper costs nothing beyond parent + index.
        expect(asFace(range.shape).area()).toBeGreaterThan(0);
        expect(kernelHandle(range.shape)).toBeDefined();
    });

    test("disposing a meshed shape disposes its never-resolved ranges", () => {
        const box = createBox(factory, 10, 20, 30);
        const ranges = [...faceMesh(box).range, ...edgeMesh(box).range];
        box.dispose();
        // Disposal must not materialize a handle just to free it, and every range still reports
        // that the cleanup ran.
        for (const range of ranges) {
            expect(kernelHandle(range.shape)).toBeNull();
            expect(isDisposed(range.shape)).toBe(true);
        }
    });
});
