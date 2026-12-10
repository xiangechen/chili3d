// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { AsyncController, type ISnap, Plane, Ray, XYZ } from "@chili3d/core";
import { createHandlerMockView, createPointerEvent, TestDocument } from "@chili3d/core/test-utils";
import { rs } from "@rstest/core";
import { SketchPointSnapEventHandler } from "../../src/sketch/commands/sketchPointSnapEventHandler";
import { SketchEditor } from "../../src/sketch/editor/sketchEditor";
import type { SketchSolver } from "../../src/sketch/solver";

/**
 * A solver with nothing in it: `snapPosition` still offers the origin, so a probe at the
 * origin snaps and one far from it does not.
 */
const emptySolver = {
    entities: () => [],
    externalEntitiesData: () => [],
    isDerived: () => false,
} as unknown as SketchSolver;

function editorStub(): SketchEditor {
    return {
        node: { plane: Plane.XY },
        solver: emptySolver,
        screenTolerance: () => 10,
    } as unknown as SketchEditor;
}

function viewLookingAt(x: number, y: number) {
    return createHandlerMockView({
        rayAt: () => new Ray({ point: new XYZ({ x, y, z: 500 }), direction: XYZ.unitNZ }),
    });
}

describe("SketchPointSnapEventHandler", () => {
    test("drops the guide objects a previous core snap drew when a sketch snap takes over", async () => {
        const document = new TestDocument();
        const controller = new AsyncController();
        const handler = new SketchPointSnapEventHandler(document, controller, {});
        const removeDynamicObject = rs.fn(() => {});
        const noSnap: ISnap = {
            snap: () => undefined,
            removeDynamicObject,
            clear: () => {},
        };
        handler.snaps.length = 0;
        handler.snaps.push(noSnap);

        const getActive = rs.spyOn(SketchEditor, "getActive").mockReturnValue(editorStub());
        try {
            // away from the origin: no sketch snap, the core snap runs and clears the guides
            await handler.pointerMove(viewLookingAt(1000, 1000), createPointerEvent());
            expect(removeDynamicObject).toHaveBeenCalledTimes(1);

            removeDynamicObject.mockClear();
            // at the origin: the sketch snap wins and no core snap runs
            await handler.pointerMove(viewLookingAt(0, 0), createPointerEvent());
            expect(handler.snaped?.point?.isEqualTo(XYZ.zero)).toBe(true);
            expect(removeDynamicObject).toHaveBeenCalledTimes(1);
        } finally {
            getActive.mockRestore();
            handler.dispose();
        }
    });
});
