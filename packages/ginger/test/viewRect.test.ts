// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { BoundingBox, Plane, type ShapeType, ShapeTypes, XYZ } from "@chili3d/core";
import type { CpuPickFilters, CpuPickProjection } from "../src/cpuPicker";
import type { ScreenRect } from "../src/entityBvh";
import { GingerView } from "../src/view";
import type { GingerVisualObject } from "../src/visualObject";

interface ViewInternals {
    generation: number;
    cameraVersion: number;
    _mode: string;
    sectionNodes: { visible: boolean; parentVisible: boolean; plane: Plane }[];
    context: { visuals: () => never[] };
    cameraController: {
        cameraPosition: XYZ;
        cameraTarget: XYZ;
        direction: () => XYZ;
        worldPerPixel: (distance: number) => number;
    };
    cpuPicker: {
        rect: (
            rect: ScreenRect,
            shapeType: ShapeType,
            projection: CpuPickProjection,
            filters?: CpuPickFilters,
        ) => unknown[];
        rectVisuals: (
            rect: ScreenRect,
            projection: CpuPickProjection,
            nodeFilter?: unknown,
        ) => GingerVisualObject[];
    };
}

/// Builds a view with only the state the rectangle pick paths read, so the real methods under test run
/// without constructing the renderer/DOM stack.
function viewStub(options: {
    planes?: Plane[];
    rect?: ViewInternals["cpuPicker"]["rect"];
    rectVisuals?: ViewInternals["cpuPicker"]["rectVisuals"];
}): GingerView {
    const view = Object.create(GingerView.prototype) as GingerView;
    const internals = view as unknown as ViewInternals;
    internals.generation = 0;
    internals.cameraVersion = 0;
    internals._mode = "solidAndWireframe";
    internals.sectionNodes = (options.planes ?? []).map((plane) => ({
        visible: true,
        parentVisible: true,
        plane,
    }));
    internals.context = { visuals: () => [] };
    internals.cameraController = {
        cameraPosition: new XYZ(0, 0, 100),
        cameraTarget: XYZ.zero,
        direction: () => new XYZ(0, 0, -1),
        worldPerPixel: () => 1,
    };
    internals.cpuPicker = {
        rect: options.rect ?? (() => []),
        rectVisuals: options.rectVisuals ?? (() => []),
    };
    return view;
}

function visual(minX: number, maxX: number): GingerVisualObject {
    return {
        worldBoundingBox: () => new BoundingBox({ x: minX, y: 0, z: 0 }, { x: maxX, y: 1, z: 1 }),
    } as unknown as GingerVisualObject;
}

describe("GingerView rectangle picking with section planes", () => {
    test("detectShapesRect passes the active clip planes to the CPU picker", async () => {
        const filters: CpuPickFilters[] = [];
        const view = viewStub({
            planes: [Plane.YZ],
            rect: (_rect, _shapeType, _projection, value = {}) => {
                filters.push(value);
                return [];
            },
        });

        await view.detectShapesRect(ShapeTypes.face, 0, 0, 10, 10);

        expect(filters).toHaveLength(1);
        expect(filters[0].clipPlanes).toEqual([Plane.YZ]);
    });

    test("detectVisualRect drops a visual whose bounds lie entirely behind the section plane", async () => {
        const cutAway = visual(-5, -1);
        const kept = visual(1, 5);
        const view = viewStub({
            planes: [Plane.YZ],
            rectVisuals: () => [cutAway, kept],
        });

        const result = await view.detectVisualRect(0, 0, 10, 10);

        expect(result).toEqual([kept]);
    });

    test("detectVisualRect keeps every visual when no section plane is active", async () => {
        const cutAway = visual(-5, -1);
        const kept = visual(1, 5);
        const view = viewStub({ rectVisuals: () => [cutAway, kept] });

        const result = await view.detectVisualRect(0, 0, 10, 10);

        expect(result).toEqual([cutAway, kept]);
    });
});
