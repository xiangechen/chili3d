// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { Plane, XYZ } from "@chili3d/core";
import {
    type SectionMeshInput,
    sectionEdgePositions,
    sectionNormalOffset,
    sectionOffsetDirection,
    sectionPlaneTuples,
    triangleSectionSegment,
} from "../src/sectionEdges";

/// Plane z = offset, normal +Z, kept side z >= offset.
function planeZ(offset = 0): Plane {
    return new Plane({ origin: new XYZ(0, 0, offset), normal: XYZ.unitZ, xvec: XYZ.unitX });
}

/// A cube of edge length 2 centered on the origin, with 12 triangles.
function cubeMesh(): SectionMeshInput {
    const position = new Float32Array([
        -1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1, -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1,
    ]);
    const index = new Uint32Array([
        0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, 0, 4, 5, 0, 5, 1, 3, 2, 6, 3, 6, 7, 0, 3, 7, 0, 7, 4, 1, 5, 6, 1,
        6, 2,
    ]);
    return { position, index, toWorld: (point) => point };
}

function containsPoint(points: ArrayLike<number>, x: number, y: number, z: number): boolean {
    for (let index = 0; index < points.length; index += 3) {
        if (
            Math.abs(points[index] - x) <= 1e-6 &&
            Math.abs(points[index + 1] - y) <= 1e-6 &&
            Math.abs(points[index + 2] - z) <= 1e-6
        ) {
            return true;
        }
    }
    return false;
}

describe("triangleSectionSegment", () => {
    test("returns the interpolated intersection segment of a triangle crossing the plane", () => {
        const a = new XYZ(-1, 0, -1);
        const b = new XYZ(1, 0, -1);
        const c = new XYZ(0, 0, 1);
        const segment = triangleSectionSegment(a, b, c, planeZ());
        expect(segment).toBeDefined();
        const [start, end] = segment!;
        const points = [start.x, start.y, start.z, end.x, end.y, end.z];
        expect(containsPoint(points, -0.5, 0, 0)).toBe(true);
        expect(containsPoint(points, 0.5, 0, 0)).toBe(true);
        expect(Math.abs(start.z)).toBeCloseTo(0);
        expect(Math.abs(end.z)).toBeCloseTo(0);
    });

    test("returns undefined when the triangle is entirely on the kept side", () => {
        const segment = triangleSectionSegment(
            new XYZ(0, 0, 1),
            new XYZ(1, 0, 1),
            new XYZ(0, 1, 1),
            planeZ(),
        );
        expect(segment).toBeUndefined();
    });

    test("returns undefined when the triangle is entirely on the clipped side", () => {
        const segment = triangleSectionSegment(
            new XYZ(0, 0, -1),
            new XYZ(1, 0, -1),
            new XYZ(0, 1, -1),
            planeZ(),
        );
        expect(segment).toBeUndefined();
    });

    test("returns undefined for a coplanar triangle", () => {
        const segment = triangleSectionSegment(
            new XYZ(-1, 0, 0),
            new XYZ(1, 0, 0),
            new XYZ(0, 1, 0),
            planeZ(),
        );
        expect(segment).toBeUndefined();
    });

    test("returns undefined when it only touches at one vertex", () => {
        const segment = triangleSectionSegment(
            new XYZ(0, 0, 0),
            new XYZ(1, 0, 1),
            new XYZ(2, 0, 1),
            planeZ(),
        );
        expect(segment).toBeUndefined();
    });

    test("returns undefined for a degenerate triangle", () => {
        const point = new XYZ(0, 0, 1);
        expect(triangleSectionSegment(point, point, point, planeZ())).toBeUndefined();
    });
});

describe("sectionEdgePositions", () => {
    test("a mid-plane section of the cube yields 8 deduplicated intersection segments", () => {
        const positions = sectionEdgePositions([cubeMesh()], [planeZ()]);
        // 4 side faces × 2 triangles each = 8 segments, 6 f32 per segment.
        expect(positions.length).toBe(48);
        for (let index = 2; index < positions.length; index += 3) {
            expect(positions[index]).toBeCloseTo(0);
        }
    });

    test("two planes each generate intersection lines and are merged in the result", () => {
        const planeX = new Plane({ origin: XYZ.zero, normal: XYZ.unitX, xvec: XYZ.unitY });
        const positions = sectionEdgePositions([cubeMesh()], [planeZ(), planeX]);
        expect(positions.length).toBe(96);
        let zPlaneSegments = 0;
        let xPlaneSegments = 0;
        for (let index = 0; index < positions.length; index += 6) {
            if (Math.abs(positions[index + 2]) <= 1e-6 && Math.abs(positions[index + 5]) <= 1e-6) {
                zPlaneSegments++;
            }
            if (Math.abs(positions[index]) <= 1e-6 && Math.abs(positions[index + 3]) <= 1e-6) {
                xPlaneSegments++;
            }
        }
        expect(zPlaneSegments).toBe(8);
        expect(xPlaneSegments).toBe(8);
    });

    test("the normal offset shifts all intersection lines together", () => {
        const positions = sectionEdgePositions([cubeMesh()], [planeZ()], 0.1);
        expect(positions.length).toBe(48);
        for (let index = 2; index < positions.length; index += 3) {
            expect(positions[index]).toBeCloseTo(0.1);
        }
    });

    test("a per-plane offset function can nudge each plane to its own side", () => {
        const planeX = new Plane({ origin: XYZ.zero, normal: XYZ.unitX, xvec: XYZ.unitY });
        const positions = sectionEdgePositions([cubeMesh()], [planeZ(), planeX], (plane) =>
            plane.normal.isEqualTo(XYZ.unitZ) ? 0.1 : 0.2,
        );
        expect(positions.length).toBe(96);
        let zSegments = 0;
        let xSegments = 0;
        for (let index = 0; index < positions.length; index += 6) {
            if (Math.abs(positions[index + 2] - 0.1) <= 1e-6) zSegments++;
            if (Math.abs(positions[index] - 0.2) <= 1e-6) xSegments++;
        }
        expect([zSegments, xSegments]).toEqual([8, 8]);
    });

    test("intersects using world-transformed coordinates", () => {
        const translated: SectionMeshInput = {
            ...cubeMesh(),
            toWorld: (point) => new XYZ(point.x + 10, point.y, point.z),
        };
        const planeX = new Plane({
            origin: new XYZ(10, 0, 0),
            normal: XYZ.unitX,
            xvec: XYZ.unitY,
        });
        const positions = sectionEdgePositions([translated], [planeX]);
        expect(positions.length).toBe(48);
        for (let index = 0; index < positions.length; index += 3) {
            expect(positions[index]).toBeCloseTo(10);
        }
    });

    test("returns an empty array when the plane misses the mesh", () => {
        const positions = sectionEdgePositions([cubeMesh()], [planeZ(5)]);
        expect(positions.length).toBe(0);
    });
});

describe("section offset convention", () => {
    test("points the offset toward the camera's side of the plane", () => {
        const plane = planeZ(5);
        expect(sectionOffsetDirection(plane, new XYZ(0, 0, 10))).toBe(1);
        expect(sectionOffsetDirection(plane, new XYZ(0, 0, -10))).toBe(-1);
        // No camera (headless pick contexts): a stable positive sign.
        expect(sectionOffsetDirection(plane, undefined)).toBe(1);
    });

    test("matches Three's max(size*1e-6, 1e-4) magnitude", () => {
        expect(sectionNormalOffset(10, 1)).toBeCloseTo(1e-4, 12);
        expect(sectionNormalOffset(10, -1)).toBeCloseTo(-1e-4, 12);
        expect(sectionNormalOffset(1_000_000_000, 1)).toBeCloseTo(1000, 6);
    });
});

describe("sectionPlaneTuples", () => {
    test("converts core planes into world planes of dot(n,p)-d>=0", () => {
        const xPlane = new Plane({ origin: new XYZ(5, 0, 0), normal: XYZ.unitX, xvec: XYZ.unitY });
        expect(sectionPlaneTuples([xPlane])).toEqual([[1, 0, 0, 5]]);
        expect(sectionPlaneTuples([planeZ(3)])).toEqual([[0, 0, 1, 3]]);
    });
});
