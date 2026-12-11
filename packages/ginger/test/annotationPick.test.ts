// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type IVisualObject, Ray, XY, XYZ } from "@chili3d/core";
import { type AnnotationPickTarget, pickAnnotation, rectAnnotations } from "../src/annotationPick";

function project(point: XYZ) {
    return new XY(point.x, point.y);
}

function target(segments: number[], triangles: number[] = []): AnnotationPickTarget {
    return { visual: { visible: true } as IVisualObject, segments, triangles };
}

describe("annotation picking", () => {
    test("a segment is picked within the screen tolerance", () => {
        const line = target([0, 0, 0, 10, 0, 0]);
        const ray = new Ray({ point: new XYZ(5, 2, 10), direction: new XYZ(0, 0, -1) });

        expect(pickAnnotation([line], ray, 5, 2, project)?.visual).toBe(line.visual);
        // Beyond 8 px there is no hit.
        expect(pickAnnotation([line], ray, 5, 8, project)).toBeUndefined();
    });

    test("a triangle is picked by an exact ray intersection", () => {
        const triangle = target([], [0, 0, 0, 10, 0, 0, 0, 10, 0]);
        const inside = new Ray({ point: new XYZ(2, 2, 10), direction: new XYZ(0, 0, -1) });
        const outside = new Ray({ point: new XYZ(9, 9, 10), direction: new XYZ(0, 0, -1) });

        expect(pickAnnotation([triangle], inside, 0, 0, project)?.visual).toBe(triangle.visual);
        expect(pickAnnotation([triangle], outside, 0, 0, project)).toBeUndefined();
    });

    test("the nearest annotation wins", () => {
        const near = target([0, 0, 5, 10, 0, 5]);
        const far = target([0, 0, 0, 10, 0, 0]);
        const ray = new Ray({ point: new XYZ(5, 0, 10), direction: new XYZ(0, 0, -1) });

        expect(pickAnnotation([far, near], ray, 5, 0, project)?.visual).toBe(near.visual);
    });

    test("uses the nearest point on a long segment instead of its midpoint for depth ordering", () => {
        const far = target([0, 0, 0, 10, 0, 0]);
        const near = target([5, 0, 8, 5, 0, 100]);
        const ray = new Ray({ point: new XYZ(5, 0, 10), direction: new XYZ(0, 0, -1) });

        expect(pickAnnotation([far, near], ray, 5, 0, project)?.visual).toBe(near.visual);
    });

    test("uses the nearer endpoint when a segment projects to a point", () => {
        const farStart = target([0, 0, 100, 0, 0, 1]);
        const middle = target([0, 0, 10, 0, 0, 10]);
        const ray = new Ray({ point: XYZ.zero, direction: new XYZ(0, 0, 1) });

        expect(pickAnnotation([middle, farStart], ray, 0, 0, project)?.visual).toBe(farStart.visual);
    });

    test("rectangle selection uses the projected bounds", () => {
        const line = target([0, 0, 0, 10, 0, 0]);
        expect(rectAnnotations([line], { minX: 4, minY: -1, maxX: 6, maxY: 1 }, project)).toHaveLength(1);
        expect(rectAnnotations([line], { minX: 20, minY: -1, maxX: 30, maxY: 1 }, project)).toHaveLength(0);
    });
});

/// A pinhole camera at the origin looking down +Z. Points on both sides of the eye project to the same
/// screen position when their x/y are small, which is exactly the degenerate case a behind-camera pick
/// must reject.
function perspective() {
    return {
        project: (point: XYZ) =>
            new XY({ x: 100 + (point.x / point.z) * 100, y: 100 + (point.y / point.z) * 100 }),
        depth: (point: XYZ) => point.z,
    };
}

const FORWARD_RAY = new Ray({ point: XYZ.zero, direction: new XYZ(0, 0, 1) });

describe("annotation picking behind the camera", () => {
    test("a segment behind the eye is not picked even though it projects onto the cursor", () => {
        const behind = target([-1, -1, -20, 1, 1, -20]);
        const { project: project3d, depth } = perspective();

        // Without the depth guard the midpoint's ray distance clamps to 0 and this hit wins.
        expect(pickAnnotation([behind], FORWARD_RAY, 100, 100, project3d, depth)).toBeUndefined();

        const front = target([-1, -1, 20, 1, 1, 20]);
        expect(pickAnnotation([front], FORWARD_RAY, 100, 100, project3d, depth)?.visual).toBe(front.visual);
        expect(pickAnnotation([behind, front], FORWARD_RAY, 100, 100, project3d, depth)?.visual).toBe(
            front.visual,
        );
    });

    test("rectangle selection ignores geometry behind the eye", () => {
        const behind = target([-1, -1, -20, 1, 1, -20]);
        const front = target([-1, -1, 20, 1, 1, 20]);
        const rect = { minX: 95, minY: 95, maxX: 105, maxY: 105 };
        const { project: project3d, depth } = perspective();

        expect(rectAnnotations([behind], rect, project3d, depth)).toHaveLength(0);
        expect(rectAnnotations([front], rect, project3d, depth)).toHaveLength(1);
    });
});
