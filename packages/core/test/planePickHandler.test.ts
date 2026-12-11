// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    AsyncController,
    DATUM_COLORS,
    DATUM_HIGHLIGHT_COLORS,
    type DatumPlaneSpec,
    type IView,
    PlanePickHandler,
    Ray,
    type VisualShapeData,
    XYZ,
} from "../src";
import { createHandlerMockView, createPointerEvent, TestDocument } from "../test-utils";

class TestPlanePickHandler extends PlanePickHandler<string> {
    protected createDatumResult(datum: DatumPlaneSpec): string {
        return datum.name;
    }

    protected createFaceResult(_face: VisualShapeData, _view: IView): string | undefined {
        return "face";
    }
}

function setup() {
    const document = new TestDocument();
    let nextMeshId = 1;
    const colorCalls: { id: number; color: number }[] = [];
    document.visual.context.displayMesh = () => nextMeshId++;
    document.visual.context.setMeshColor = (id, color) => colorCalls.push({ id, color });

    const handler = new TestPlanePickHandler(document, new AsyncController());
    // The datum quads are displayed in DATUMS order; XY is the first.
    const xyMeshId = 1;
    return { document, handler, colorCalls, xyMeshId };
}

describe("PlanePickHandler", () => {
    test("a stale face hover does not take the datum highlight back", async () => {
        const { document, handler, colorCalls, xyMeshId } = setup();
        let resolveFace!: (detected: VisualShapeData[]) => void;
        const view = createHandlerMockView({
            document,
            rayAt: (x) =>
                new Ray({
                    point: new XYZ({ x: x === 100 ? 100 : 300, y: 100, z: 500 }),
                    direction: XYZ.unitNZ,
                }),
            detectShapes: () =>
                new Promise<VisualShapeData[]>((resolve) => {
                    resolveFace = resolve;
                }),
        });

        // The face pick for the empty spot is in the air when the pointer reaches the datum.
        const earlier = handler.pointerMove(view, createPointerEvent({ offsetX: 300, offsetY: 100 }));
        const later = handler.pointerMove(view, createPointerEvent({ offsetX: 100, offsetY: 100 }));
        resolveFace([]);
        await Promise.all([earlier, later]);
        expect(colorCalls.filter((call) => call.id === xyMeshId).at(-1)?.color).toBe(
            DATUM_HIGHLIGHT_COLORS.XY,
        );

        expect(colorCalls.filter((call) => call.id === xyMeshId).at(-1)?.color).toBe(
            DATUM_HIGHLIGHT_COLORS.XY,
        );
        expect(colorCalls.filter((call) => call.id === xyMeshId).at(-1)?.color).not.toBe(DATUM_COLORS.XY);
        handler.dispose();
    });
});
