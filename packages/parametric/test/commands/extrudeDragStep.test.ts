// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    AsyncController,
    type INode,
    type IView,
    type IVisualObject,
    Matrix4,
    type MeshOption,
    Plane,
    PubSub,
    Ray,
    SELECTED_FACE_STATE,
    type ShapeMeshData,
    ShapeTypes,
    VisualStates,
    XY,
    XYZ,
} from "@chili3d/core";
import {
    createHandlerMockView,
    createMockHighlighter,
    createMockSelection,
    createMockVisualWithDocument,
    createPointerEvent,
    setupShapeFactoryMock,
    TestDocument,
} from "@chili3d/core/test-utils";
import { rs } from "@rstest/core";
import {
    type ExtrudeDragData,
    ExtrudeDragHandler,
    ExtrudeDragStep,
} from "../../src/commands/extrudeDragStep";
import { ParametricBodyNode } from "../../src/parametricBodyNode";
import { SketchNode } from "../../src/sketch/sketchNode";

const fakeMesh = (): ShapeMeshData => ({ position: new Float32Array(), range: [] });

/**
 * The arrow is meshed through `arrowMeshes`, which runs on the shape factory — absent
 * outside the wasm package. A shape that reports a mesh and disposes is all it needs.
 */
function stubArrowGeometry() {
    const shape = () => {
        const value = { mesh: { faces: fakeMesh() }, dispose: () => {} };
        return { isOk: true, value };
    };
    setupShapeFactoryMock({ cylinder: shape, cone: shape });
}

function faceData(node: unknown, indexes = [0], point?: XYZ, owner?: unknown) {
    return { shape: { shapeType: ShapeTypes.face }, owner: owner ?? { node }, indexes, point } as any;
}

describe("ExtrudeDragHandler", () => {
    let doc: TestDocument;
    let sketch: SketchNode;
    let other: SketchNode;
    let controller: AsyncController;

    const newSketch = (doc: TestDocument, plane: Plane) =>
        new SketchNode({ document: doc, plane, data: { entities: [], constraints: [] } });

    beforeEach(() => {
        doc = new TestDocument();
        doc.visual = createMockVisualWithDocument(doc);
        sketch = newSketch(doc, Plane.XY);
        other = newSketch(doc, new Plane({ origin: XYZ.zero, normal: XYZ.unitX, xvec: XYZ.unitY }));
        controller = new AsyncController();
        stubArrowGeometry();
    });

    afterEach(() => {
        controller.dispose();
    });

    function dragData(faces: any[] = []): ExtrudeDragData {
        return {
            node: sketch,
            faces,
            origin: XYZ.zero,
            normal: XYZ.unitZ,
            anchor: new XYZ({ x: 1, y: 1, z: 0 }),
            buildPreview: rs.fn((_state: any) => ({ meshes: [fakeMesh()] })),
        };
    }

    function dragView(): IView {
        // The ray through screen x projects to z = mx - 113 on the Z axis.
        return createHandlerMockView({
            document: doc,
            rayAt: (mx: number) =>
                new Ray({ point: new XYZ({ x: 0, y: 0, z: mx - 113 }), direction: XYZ.unitX }),
        });
    }

    test("shows the confirm control from the start and confirms a non-zero drag", async () => {
        const data = dragData();
        const pub = rs.spyOn(PubSub.default, "pub").mockImplementation(() => {});
        const handler = new ExtrudeDragHandler(doc, controller, data);
        const view = dragView();

        // The confirm/cancel buttons show as soon as the step starts.
        const confirmControl = pub.mock.calls.find((x) => x[0] === "showConfirmControl")?.[1] as any;
        expect(confirmControl).toBeDefined();
        expect(controller.result).toBeUndefined();

        await handler.pointerDown(view, createPointerEvent({ offsetX: 100, offsetY: 200 }));
        // crossing the drag threshold grabs the current projection: no jump
        await handler.pointerMove(view, createPointerEvent({ offsetX: 113, offsetY: 200 }));
        expect(handler.state.dist).toBeCloseTo(0);
        await handler.pointerMove(view, createPointerEvent({ offsetX: 120, offsetY: 200 }));
        await handler.pointerUp(view, createPointerEvent({ offsetX: 120, offsetY: 200 }));

        // The release does not commit; confirming (the button) does.
        expect(controller.result).toBeUndefined();
        expect(handler.state.dist).toBeCloseTo(7);
        confirmControl.success();
        expect(controller.result?.status).toBe("success");
        expect(data.buildPreview).toHaveBeenCalled();
        pub.mockRestore();
    });

    test("overlays are drawn translucent and on top of the preview", async () => {
        const pub = rs.spyOn(PubSub.default, "pub").mockImplementation(() => {});
        const overlay = fakeMesh();
        const data = dragData();
        // At zero distance the handler would skip the preview; a measured condition still
        // draws one, which is the path the overlay rides on.
        data.requiresDepth = () => false;
        data.buildPreview = rs.fn(() => ({ meshes: [], overlays: [overlay] }));
        const display = rs.fn(() => 5);
        (doc.visual.context as any).displayMesh = display;

        const handler = new ExtrudeDragHandler(doc, controller, data);

        expect(display).toHaveBeenCalledWith([overlay], { meshOpacity: 0.45, onTop: true });
        pub.mockRestore();
        handler.dispose();
    });

    test("draws the drag arrow unlit so section rendering keeps it whole", async () => {
        const pub = rs.spyOn(PubSub.default, "pub").mockImplementation(() => {});
        const display = rs.fn((_datas: ShapeMeshData[], _options?: MeshOption) => 5);
        (doc.visual.context as any).displayMesh = display;
        const handler = new ExtrudeDragHandler(doc, controller, dragData());

        const arrowCalls = display.mock.calls.filter((call) => call[1]?.unlit === true);
        expect(arrowCalls.length).toBeGreaterThan(0);
        for (const call of arrowCalls) expect(call[1]?.onTop).toBe(true);
        handler.dispose();
        pub.mockRestore();
    });

    test("confirming at zero depth is a no-op", async () => {
        const pub = rs.spyOn(PubSub.default, "pub").mockImplementation(() => {});
        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        const confirmControl = pub.mock.calls.find((x) => x[0] === "showConfirmControl")?.[1] as any;

        confirmControl.success();
        expect(controller.result).toBeUndefined(); // zero depth: confirm does nothing
        pub.mockRestore();
        handler.dispose();
    });

    test("a condition that measures its own reach confirms at zero depth", async () => {
        const view = createHandlerMockView({ document: doc });
        doc.application.activeView = view;
        const pub = rs.spyOn(PubSub.default, "pub").mockImplementation(() => {});
        const data = dragData();
        data.requiresDepth = () => false;
        const handler = new ExtrudeDragHandler(doc, controller, data);
        const confirmControl = pub.mock.calls.find((x) => x[0] === "showConfirmControl")?.[1] as any;

        // Through-all: the arrows are the affordance, not the measurement.
        expect(handler.state.dist).toBe(0);
        expect(data.buildPreview).toHaveBeenCalled();

        confirmControl.success();
        expect(controller.result?.status).toBe("success");
        expect(handler.commitView).toBe(view);
        pub.mockRestore();
        handler.dispose();
    });

    test("confirming a non-zero depth without dragging commits against the active view", async () => {
        const view = createHandlerMockView({ document: doc });
        doc.application.activeView = view;
        const pub = rs.spyOn(PubSub.default, "pub").mockImplementation(() => {});
        const data = dragData();
        data.depth = 7;
        const handler = new ExtrudeDragHandler(doc, controller, data);
        const confirmControl = pub.mock.calls.find((x) => x[0] === "showConfirmControl")?.[1] as any;

        confirmControl.success();
        expect(controller.result?.status).toBe("success");
        // The button has no pointer event; the step falls back to the active view so it
        // can return a result instead of silently cancelling.
        expect(handler.commitView).toBe(view);
        pub.mockRestore();
        handler.dispose();
    });

    test("the arrow starts at the command's depth so it matches the depth input", async () => {
        const data = dragData();
        data.depth = 7;
        const handler = new ExtrudeDragHandler(doc, controller, data);
        expect(handler.state.dist).toBe(7);
        handler.dispose();
    });

    test("the step reports its plane at the drag anchor, not the profile origin", async () => {
        doc.application.activeView = dragView();
        const pub = rs.spyOn(PubSub.default, "pub").mockImplementation(() => {});
        const data = dragData([faceData(sketch)]);
        doc.picker.pickAsync = rs.fn(async (handler: any) => {
            // Mid-gesture the anchor moved to the face the user shift-clicked.
            handler.state.anchor = new XYZ({ x: 9, y: -4, z: 0 });
            handler.finishEarly();
        }) as any;
        try {
            // data.origin is XYZ.zero while the anchor moved — the reported plane tells
            // which one the commit's push-pull reading measures from (the anchor).
            const step = new ExtrudeDragStep("prompt.dragToExtrude", () => data);
            const result = await step.execute(doc, controller);

            expect(result?.plane?.origin.x).toBeCloseTo(9);
            expect(result?.plane?.origin.y).toBeCloseTo(-4);
            expect(result?.plane?.normal.z).toBe(1);
        } finally {
            pub.mockRestore();
        }
    });

    test("a skipped drag's placeholder plane sits at the anchor too", async () => {
        doc.application.activeView = dragView();
        const data = dragData([faceData(sketch)]);
        const step = new ExtrudeDragStep(
            "prompt.dragToExtrude",
            () => data,
            () => true,
        );

        const result = await step.execute(doc, controller);

        // data.anchor is (1, 1, 0); data.origin is XYZ.zero.
        expect(result?.plane?.origin.x).toBeCloseTo(1);
        expect(result?.plane?.origin.y).toBeCloseTo(1);
    });

    test("the arrow base includes the start offset", async () => {
        const data = dragData();
        data.depth = 5;
        data.startOffset = 3;
        const handler = new ExtrudeDragHandler(doc, controller, data);
        const { start } = (handler as any).arrowSegment();
        expect(start.z).toBeCloseTo(8); // anchor.z(0) + dist(5) + startOffset(3)
        handler.dispose();
    });

    test("a press-release without moving does not commit", async () => {
        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        const view = dragView();

        await handler.pointerDown(view, createPointerEvent({ offsetX: 100, offsetY: 200 }));
        await handler.pointerUp(view, createPointerEvent({ offsetX: 100, offsetY: 200 }));

        expect(controller.result).toBeUndefined();
    });

    // The arrow shaft spans screen (401,300)-(401,220); a ray through (x,y) projects to z = 300-y.
    function twoClickView(): IView {
        return createHandlerMockView({
            document: doc,
            worldToScreen: (p: XYZ) => new XY({ x: p.x + 400, y: 300 - p.z }),
            rayAt: (_mx: number, my: number) =>
                new Ray({ point: new XYZ({ x: 0, y: 0, z: 300 - my }), direction: XYZ.unitX }),
        });
    }

    async function clickArrow(handler: ExtrudeDragHandler, view: IView, offsetY = 260) {
        await handler.pointerDown(view, createPointerEvent({ offsetX: 401, offsetY }));
        await handler.pointerUp(view, createPointerEvent({ offsetX: 401, offsetY }));
    }

    test("clicking the arrow starts click-move mode and the second click enters the confirm state", async () => {
        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        const view = twoClickView();

        await handler.pointerMove(view, createPointerEvent({ offsetX: 401, offsetY: 260 }));
        await clickArrow(handler, view);
        expect(controller.result).toBeUndefined(); // the first click only arms the gesture

        await handler.pointerMove(view, createPointerEvent({ offsetX: 401, offsetY: 240 }));
        expect(handler.state.dist).toBeCloseTo(20); // (300-240) - (300-260), no jump on entry

        await clickArrow(handler, view, 240);
        expect(controller.result).toBeUndefined(); // awaiting confirmation
        expect(handler.state.dist).toBeCloseTo(20);
    });

    test("Escape leaves click-move mode before cancelling", async () => {
        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        const view = twoClickView();
        const escapeKey = { key: "Escape", preventDefault: () => {}, stopImmediatePropagation: () => {} };

        await handler.pointerMove(view, createPointerEvent({ offsetX: 401, offsetY: 260 }));
        await clickArrow(handler, view);
        await handler.pointerMove(view, createPointerEvent({ offsetX: 401, offsetY: 240 }));
        expect(handler.state.dist).toBeCloseTo(20);

        handler.keyDown(view, escapeKey as KeyboardEvent);
        expect(controller.result).toBeUndefined();
        expect(handler.state.dist).toBe(0);
        // back to idle: moving hovers instead of changing the depth
        await handler.pointerMove(view, createPointerEvent({ offsetX: 401, offsetY: 100 }));
        expect(handler.state.dist).toBe(0);

        handler.keyDown(view, escapeKey as KeyboardEvent);
        expect(controller.result?.status).toBe("cancel");
    });

    test("a second click at zero depth only leaves click-move mode", async () => {
        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        const view = twoClickView();

        await handler.pointerMove(view, createPointerEvent({ offsetX: 401, offsetY: 260 }));
        await clickArrow(handler, view);
        await clickArrow(handler, view);

        expect(controller.result).toBeUndefined();
        // back to idle: hovering the arrow toggles its highlight again
        await handler.pointerMove(view, createPointerEvent({ offsetX: 500, offsetY: 260 }));
        expect((handler as any).arrowHovered).toBe(false);
        await handler.pointerMove(view, createPointerEvent({ offsetX: 401, offsetY: 260 }));
        expect((handler as any).arrowHovered).toBe(true);
    });

    test("clicking another sketch's profile face switches the extrude target", async () => {
        const setSelectedShapes = rs.fn((_shapes: any, _state: any, _toggle: any) => 0);
        doc.selection = { ...createMockSelection(), setSelectedShapes } as any;
        const face = faceData(other, [3], new XYZ({ x: 0, y: 2, z: 2 }));
        const view = createHandlerMockView({ document: doc, detectShapes: async () => [face] });

        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        await handler.pointerDown(view, createPointerEvent());
        await handler.pointerUp(view, createPointerEvent());

        expect(controller.result).toBeUndefined();
        expect(handler.state.node).toBe(other);
        expect(handler.state.faces).toEqual([face]);
        expect(handler.state.normal.isEqualTo(XYZ.unitX)).toBe(true);
        expect(handler.state.anchor.isEqualTo(new XYZ({ x: 0, y: 2, z: 2 }))).toBe(true);
        expect(handler.state.dist).toBe(0);
        expect(setSelectedShapes).toHaveBeenCalledWith([face], SELECTED_FACE_STATE, false);
    });

    test("clicking a planar face of a parametric body switches the extrude target", async () => {
        const setSelectedShapes = rs.fn((_shapes: any, _state: any, _toggle: any) => 0);
        doc.selection = { ...createMockSelection(), setSelectedShapes } as any;
        const body = new ParametricBodyNode({ document: doc, features: [] });
        const worldFace = {
            shapeType: ShapeTypes.face,
            normal: () => [new XYZ({ x: 0, y: 5, z: 0 }), XYZ.unitY],
            dispose: () => {},
        };
        const face = {
            shape: {
                shapeType: ShapeTypes.face,
                surface: () => ({ isPlanar: () => true }),
                transformedMul: () => worldFace,
            },
            owner: { node: body },
            transform: Matrix4.identity(),
            indexes: [1],
            point: new XYZ({ x: 1, y: 5, z: 2 }),
        } as any;
        const view = createHandlerMockView({ document: doc, detectShapes: async () => [face] });

        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        await handler.pointerDown(view, createPointerEvent());
        await handler.pointerUp(view, createPointerEvent());

        expect(handler.state.node).toBe(body);
        expect(handler.state.faces).toEqual([face]);
        expect(handler.state.normal.isEqualTo(XYZ.unitY)).toBe(true);
        expect(handler.state.origin.isEqualTo(new XYZ({ x: 0, y: 5, z: 0 }))).toBe(true);
        expect(handler.state.anchor.isEqualTo(new XYZ({ x: 1, y: 5, z: 2 }))).toBe(true);
        expect(setSelectedShapes).toHaveBeenCalledWith([face], SELECTED_FACE_STATE, false);
    });

    test("clicking a non-planar face of a parametric body does nothing", async () => {
        const body = new ParametricBodyNode({ document: doc, features: [] });
        const curved = faceData(body, [0]);
        curved.shape.surface = () => ({ isPlanar: () => false });
        const view = createHandlerMockView({ document: doc, detectShapes: async () => [curved] });

        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        await handler.pointerDown(view, createPointerEvent());
        await handler.pointerUp(view, createPointerEvent());

        expect(handler.state.node).toBe(sketch);
        expect(handler.state.faces).toEqual([]);
    });

    test("prefers the sketch profile over a coplanar solid face", async () => {
        doc.selection = createMockSelection();
        const body = new ParametricBodyNode({ document: doc, features: [] });
        const bodyFace = {
            shape: {
                shapeType: ShapeTypes.face,
                surface: () => ({ isPlanar: () => true }),
                transformedMul: () => ({
                    normal: () => [new XYZ({ x: 0, y: 5, z: 0 }), XYZ.unitY],
                    dispose: () => {},
                }),
            },
            owner: { node: body },
            transform: Matrix4.identity(),
            indexes: [1],
            point: new XYZ({ x: 1, y: 5, z: 2 }),
        } as any;
        const sketchFace = faceData(sketch, [2], new XYZ({ x: 1, y: 5, z: 2 }));
        // Coplanar picks report the same depth, so the raycast order between them is
        // arbitrary — the sketch has to win either way.
        const view = createHandlerMockView({
            document: doc,
            detectShapes: async () => [bodyFace, sketchFace],
        });

        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        await handler.pointerDown(view, createPointerEvent());
        await handler.pointerUp(view, createPointerEvent());

        expect(handler.state.node).toBe(sketch);
        expect(handler.state.faces).toEqual([sketchFace]);
        expect(handler.state.normal.isEqualTo(XYZ.unitZ)).toBe(true);
    });

    test("shift-click toggles faces of the current sketch and keeps at least one", async () => {
        doc.selection = createMockSelection();
        const anchorA = new XYZ({ x: 1, y: 0, z: 0 });
        const anchorB = new XYZ({ x: 2, y: 0, z: 0 });
        const faceA = faceData(sketch, [0], anchorA);
        const faceB = faceData(sketch, [1], anchorB);
        // Re-detection on the remove click yields a new object with a slightly different point,
        // but the same owner visual (as in the real viewport).
        const faceBReclicked = faceData(sketch, [1], new XYZ({ x: 2.3, y: 0.2, z: 0 }), faceB.owner);
        const handler = new ExtrudeDragHandler(doc, controller, dragData([faceA]));
        handler.state.anchor = anchorA;
        const viewB = createHandlerMockView({ document: doc, detectShapes: async () => [faceB] });
        const viewB2 = createHandlerMockView({ document: doc, detectShapes: async () => [faceBReclicked] });
        const viewA = createHandlerMockView({ document: doc, detectShapes: async () => [faceA] });
        const down = createPointerEvent({ shiftKey: true });
        const up = createPointerEvent({ shiftKey: true });

        await handler.pointerDown(viewB, down);
        await handler.pointerUp(viewB, up);
        expect(handler.state.faces).toEqual([faceA, faceB]);
        // adding a profile moves the arrow to the clicked face
        expect(handler.state.anchor).toBe(anchorB);

        await handler.pointerDown(viewB2, down);
        await handler.pointerUp(viewB2, up);
        expect(handler.state.faces).toEqual([faceA]);
        // removing the profile the arrow is on restores the previous position
        expect(handler.state.anchor).toBe(anchorA);

        await handler.pointerDown(viewA, down);
        await handler.pointerUp(viewA, up);
        expect(handler.state.faces).toEqual([faceA]);
    });

    test("shift-removing a profile the arrow is not on keeps the anchor", async () => {
        doc.selection = createMockSelection();
        const anchorA = new XYZ({ x: 1, y: 0, z: 0 });
        const anchorB = new XYZ({ x: 2, y: 0, z: 0 });
        const faceA = faceData(sketch, [0], anchorA);
        const faceB = faceData(sketch, [1], anchorB);
        const handler = new ExtrudeDragHandler(doc, controller, dragData([faceA, faceB]));
        handler.state.anchor = anchorA;
        const viewB = createHandlerMockView({ document: doc, detectShapes: async () => [faceB] });
        const down = createPointerEvent({ shiftKey: true });
        const up = createPointerEvent({ shiftKey: true });

        await handler.pointerDown(viewB, down);
        await handler.pointerUp(viewB, up);
        expect(handler.state.faces).toEqual([faceA]);
        expect(handler.state.anchor).toBe(anchorA);
    });

    test("hides the node a boolean preview replaces, and restores it on teardown", async () => {
        const target = new ParametricBodyNode({ document: doc, features: [] });
        const setVisible = rs.spyOn(doc.visual.context, "setVisible");
        const data = dragData();
        data.buildPreview = rs.fn((_state: any) => ({ meshes: [fakeMesh()], hide: [target] }));
        const handler = new ExtrudeDragHandler(doc, controller, data);

        handler.setValue(5);
        expect(setVisible).toHaveBeenCalledWith(target, false);

        handler.dispose();
        expect(setVisible).toHaveBeenLastCalledWith(target, true);
    });

    test("a replaced node goes back to what its own flags say, not blindly to visible", async () => {
        const target = new ParametricBodyNode({ document: doc, features: [] });
        target.visible = false;
        const setVisible = rs.spyOn(doc.visual.context, "setVisible");
        const data = dragData();
        data.buildPreview = rs.fn((_state: any) => ({ meshes: [fakeMesh()], hide: [target] }));
        const handler = new ExtrudeDragHandler(doc, controller, data);

        handler.setValue(5);
        handler.dispose();

        expect(setVisible).toHaveBeenLastCalledWith(target, false);
    });

    test("drops the preview restores the node it had hidden", async () => {
        const target = new ParametricBodyNode({ document: doc, features: [] });
        const setVisible = rs.spyOn(doc.visual.context, "setVisible");
        const data = dragData();
        data.buildPreview = rs.fn((_state: any) => ({ meshes: [fakeMesh()], hide: [target] }));
        const handler = new ExtrudeDragHandler(doc, controller, data);

        handler.setValue(5);
        expect(setVisible).toHaveBeenCalledWith(target, false);

        // Back to zero depth: no preview, so nothing stands in for the body any more.
        handler.setValue(0);
        expect(setVisible).toHaveBeenLastCalledWith(target, true);
    });

    test("ghosts the extruded sketch so its opaque profile faces do not swallow the highlight", async () => {
        const { highlighter, addCalls, removeCalls } = createMockHighlighter();
        const sketchVisual = { id: "sketch-visual" } as unknown as IVisualObject;
        doc.visual = createMockVisualWithDocument(doc, {
            highlighter,
            context: { getVisual: () => sketchVisual },
        });
        const setSelectedNodes = rs.fn((_nodes: INode[], _toggle: boolean) => 0);
        doc.selection = { ...createMockSelection(), setSelectedNodes } as any;

        const handler = new ExtrudeDragHandler(doc, controller, dragData([faceData(sketch)]));

        expect(addCalls).toEqual([
            { shape: sketchVisual, state: VisualStates.faceTransparent, type: ShapeTypes.shape, indexes: [] },
        ]);
        // The sketch's own node selection would hold the same whole-visual state slot.
        expect(setSelectedNodes).toHaveBeenCalledWith([], false);

        handler.dispose();
        expect(removeCalls).toEqual([
            { shape: sketchVisual, state: VisualStates.faceTransparent, type: ShapeTypes.shape, indexes: [] },
        ]);
    });

    test("moves the ghost when another sketch becomes the extrude source", async () => {
        const { highlighter, addCalls, removeCalls } = createMockHighlighter();
        const visualOf = (node: unknown) => ({ node }) as unknown as IVisualObject;
        doc.visual = createMockVisualWithDocument(doc, {
            highlighter,
            context: { getVisual: (node: INode) => visualOf(node) },
        });
        doc.selection = createMockSelection();
        const otherFace = faceData(other, [0], new XYZ({ x: 1, y: 0, z: 0 }));
        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        const view = createHandlerMockView({ document: doc, detectShapes: async () => [otherFace] });

        await handler.pointerDown(view, createPointerEvent());
        await handler.pointerUp(view, createPointerEvent());

        expect(handler.state.node).toBe(other);
        expect(addCalls.map((x) => x.shape)).toEqual([visualOf(sketch), visualOf(other)]);
        expect(removeCalls.map((x) => x.shape)).toEqual([visualOf(sketch)]);
    });

    test("does not ghost the body a face is press-pulled from", async () => {
        const { highlighter, addCalls } = createMockHighlighter();
        doc.visual = createMockVisualWithDocument(doc, {
            highlighter,
            context: { getVisual: () => ({}) as unknown as IVisualObject },
        });
        const body = new ParametricBodyNode({ document: doc, features: [] });
        const data = dragData([faceData(body)]);
        // Press-pull: the command hands over the body the face belongs to.
        data.node = body;

        new ExtrudeDragHandler(doc, controller, data);

        expect(addCalls).toEqual([]);
    });

    test("hovering a sketch profile face highlights it", async () => {
        const { highlighter, addCalls, removeCalls } = createMockHighlighter();
        doc.visual = createMockVisualWithDocument(doc, { highlighter });
        const face = faceData(sketch, [2]);
        const handler = new ExtrudeDragHandler(doc, controller, dragData());

        const over = createHandlerMockView({ document: doc, detectShapes: async () => [face] });
        await handler.pointerMove(over, createPointerEvent());
        expect(addCalls).toEqual([
            { shape: face.owner, state: VisualStates.faceHighlight, type: ShapeTypes.face, indexes: [2] },
        ]);

        const away = createHandlerMockView({ document: doc, detectShapes: async () => [] });
        await handler.pointerMove(away, createPointerEvent());
        expect(removeCalls).toEqual([
            { shape: face.owner, state: VisualStates.faceHighlight, type: ShapeTypes.face, indexes: [2] },
        ]);
    });

    test("numeric input enters the confirm state with the exact value and rejects non-numbers", async () => {
        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        const view = dragView();
        const pub = rs.spyOn(PubSub.default, "pub").mockImplementation(() => {});
        try {
            handler.keyDown(view, { key: "2" } as KeyboardEvent);
            const callback = pub.mock.calls.find((x) => x[0] === "showInput")?.[2] as (text: string) => any;
            expect(callback).toBeDefined();

            const error = callback("abc");
            expect(error.isOk).toBe(false);
            expect(controller.result).toBeUndefined();

            const ok = callback("25");
            expect(ok.isOk).toBe(true);
            expect(controller.result).toBeUndefined(); // awaiting confirmation
            expect(handler.state.dist).toBe(25);
        } finally {
            pub.mockRestore();
        }
    });

    test("hovering the arrow toggles its highlight", async () => {
        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        const view = createHandlerMockView({
            document: doc,
            worldToScreen: (p: XYZ) => new XY({ x: p.x + 400, y: 300 - p.z }),
        });

        await handler.pointerMove(view, createPointerEvent({ offsetX: 405, offsetY: 280 }));
        expect((handler as any).arrowHovered).toBe(true);
        // the mock view maps 1 world unit to 1 px, so 80 px needs 80 world units
        expect((handler as any).arrowLength).toBeCloseTo(80);

        await handler.pointerMove(view, createPointerEvent({ offsetX: 500, offsetY: 280 }));
        expect((handler as any).arrowHovered).toBe(false);
    });

    test("camera changes rescale the arrow after zoom", async () => {
        const data = dragData();
        const handler = new ExtrudeDragHandler(doc, controller, data);

        let cameraChanged: (() => void) | undefined;
        let pxPerUnit = 1;
        const view = createHandlerMockView({
            document: doc,
            cameraController: {
                onPropertyChanged: (callback: () => void) => {
                    cameraChanged = callback;
                },
                removePropertyChanged: () => {},
            } as any,
            worldToScreen: (p: XYZ) => new XY({ x: p.x * pxPerUnit + 400, y: p.y * pxPerUnit + 300 }),
        });

        await handler.pointerMove(view, createPointerEvent());
        expect((handler as any).arrowLength).toBeCloseTo(80);

        pxPerUnit = 0.5; // zoomed out: one world unit now covers half a pixel
        cameraChanged!();
        expect((handler as any).arrowLength).toBeCloseTo(160);
    });

    test("Escape cancels the step", async () => {
        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        handler.keyDown(dragView(), { key: "Escape" } as KeyboardEvent);
        expect(controller.result?.status).toBe("cancel");
    });

    test("finishEarly commits at zero depth against the active view", async () => {
        const view = createHandlerMockView({ document: doc });
        doc.application.activeView = view;
        const handler = new ExtrudeDragHandler(doc, controller, dragData());

        // The plain confirm refuses a zero depth ("confirming at zero depth is a no-op"
        // above); the early finish is what an end-condition switch uses, and the depth
        // genuinely no longer matters there.
        handler.finishEarly();

        expect(controller.result?.status).toBe("success");
        expect(handler.commitView).toBe(view);
        handler.dispose();
    });

    test("finishEarly keeps the view a completed drag recorded", async () => {
        const view = dragView();
        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        await handler.pointerDown(view, createPointerEvent({ offsetX: 100, offsetY: 200 }));
        await handler.pointerMove(view, createPointerEvent({ offsetX: 113, offsetY: 200 }));
        await handler.pointerMove(view, createPointerEvent({ offsetX: 120, offsetY: 200 }));
        await handler.pointerUp(view, createPointerEvent({ offsetX: 120, offsetY: 200 }));

        handler.finishEarly();

        expect(controller.result?.status).toBe("success");
        expect(handler.state.dist).toBeCloseTo(7);
        expect(handler.commitView).toBe(view);
        handler.dispose();
    });

    test("cleanup runs every side effect exactly once even when a clearInput subscriber re-enters dispose", async () => {
        const removeCameraListener = rs.fn();
        const view = createHandlerMockView({
            document: doc,
            cameraController: {
                onPropertyChanged: () => {},
                removePropertyChanged: removeCameraListener,
            } as any,
        });
        doc.application.activeView = view;
        const data = dragData();
        const onDone = rs.fn();
        data.onDone = onDone;
        const handler = new ExtrudeDragHandler(doc, controller, data);

        const events: string[] = [];
        let reentered = false;
        const onClearInput = () => {
            events.push("clearInput");
            if (reentered) return;
            reentered = true;
            // A subscriber settling the controller (or disposing the handler) re-enters
            // cleanup synchronously; the flag is already up, so it must be a no-op.
            handler.dispose();
        };
        const onClearConfirm = () => events.push("clearConfirmControl");
        PubSub.default.sub("clearInput", onClearInput);
        PubSub.default.sub("clearConfirmControl", onClearConfirm);
        try {
            handler.dispose();

            expect(reentered).toBe(true);
            expect(events).toEqual(["clearInput", "clearConfirmControl"]);
            expect(removeCameraListener).toHaveBeenCalledTimes(1);
            expect(onDone).toHaveBeenCalledTimes(1);
        } finally {
            PubSub.default.remove("clearInput", onClearInput);
            PubSub.default.remove("clearConfirmControl", onClearConfirm);
        }
    });

    test("dispose drops the hover highlight, unhooks the camera, and clears the input", async () => {
        const removeCameraListener = rs.fn();
        const { highlighter, addCalls, removeCalls } = createMockHighlighter();
        doc.visual = createMockVisualWithDocument(doc, { highlighter });
        const face = faceData(sketch, [2]);
        const view = createHandlerMockView({
            document: doc,
            cameraController: {
                onPropertyChanged: () => {},
                removePropertyChanged: removeCameraListener,
            } as any,
            detectShapes: async () => [face],
        });
        doc.application.activeView = view;
        const handler = new ExtrudeDragHandler(doc, controller, dragData());
        const events: string[] = [];
        const onClearInput = () => events.push("clearInput");
        PubSub.default.sub("clearInput", onClearInput);
        try {
            await handler.pointerMove(view, createPointerEvent());
            expect(addCalls).toEqual([
                { shape: face.owner, state: VisualStates.faceHighlight, type: ShapeTypes.face, indexes: [2] },
            ]);

            handler.dispose();

            expect(removeCalls).toEqual([
                { shape: face.owner, state: VisualStates.faceHighlight, type: ShapeTypes.face, indexes: [2] },
            ]);
            expect(removeCameraListener).toHaveBeenCalledTimes(1);
            expect(events).toEqual(["clearInput"]);
        } finally {
            PubSub.default.remove("clearInput", onClearInput);
        }
    });
});

describe("ExtrudeDragStep", () => {
    test("returns the dragged point with the final face set", async () => {
        const doc = new TestDocument();
        doc.visual = createMockVisualWithDocument(doc);
        stubArrowGeometry();
        const sketch = new SketchNode({
            document: doc,
            plane: Plane.XY,
            data: { entities: [], constraints: [] },
        });
        const face = faceData(sketch, [0]);

        let captured: ExtrudeDragHandler | undefined;
        doc.picker = {
            pickAsync: rs.fn((handler: ExtrudeDragHandler, _prompt: any, controller: AsyncController) => {
                captured = handler;
                return new Promise<void>((resolve) => {
                    controller.onCompleted(() => resolve());
                    controller.onCancelled(() => resolve());
                    controller.onFailed(() => resolve());
                });
            }),
        } as any;

        const step = new ExtrudeDragStep("prompt.dragToExtrude", () => ({
            node: sketch,
            faces: [face],
            origin: XYZ.zero,
            normal: XYZ.unitZ,
            anchor: XYZ.zero,
            buildPreview: () => ({ meshes: [fakeMesh()] }),
            meshArrow: () => [fakeMesh()],
        }));

        const controller = new AsyncController();
        const promise = step.execute(doc, controller);
        const view = createHandlerMockView({
            document: doc,
            rayAt: (mx: number) =>
                new Ray({ point: new XYZ({ x: 0, y: 0, z: mx - 113 }), direction: XYZ.unitX }),
        });
        captured!.pointerDown(view, createPointerEvent({ offsetX: 100, offsetY: 200 }));
        captured!.pointerMove(view, createPointerEvent({ offsetX: 113, offsetY: 200 }));
        captured!.pointerMove(view, createPointerEvent({ offsetX: 120, offsetY: 200 }));
        captured!.pointerUp(view, createPointerEvent({ offsetX: 120, offsetY: 200 }));
        // The drag now enters the confirm state; confirm to finish the step.
        controller.success();

        const result = await promise;
        expect(result).toBeDefined();
        expect(result!.point!.z).toBeCloseTo(7);
        expect(result!.distance).toBeCloseTo(7);
        expect(result!.nodes![0]).toBe(sketch);
        expect(result!.shapes).toEqual([face]);
        expect(result!.plane!.normal.isEqualTo(XYZ.unitZ)).toBe(true);
    });

    test("returns undefined when cancelled", async () => {
        const doc = new TestDocument();
        doc.visual = createMockVisualWithDocument(doc);
        stubArrowGeometry();
        const sketch = new SketchNode({
            document: doc,
            plane: Plane.XY,
            data: { entities: [], constraints: [] },
        });

        let captured: ExtrudeDragHandler | undefined;
        doc.picker = {
            pickAsync: rs.fn((handler: ExtrudeDragHandler, _prompt: any, controller: AsyncController) => {
                captured = handler;
                return new Promise<void>((resolve) => {
                    controller.onCompleted(() => resolve());
                    controller.onCancelled(() => resolve());
                    controller.onFailed(() => resolve());
                });
            }),
        } as any;

        const step = new ExtrudeDragStep("prompt.dragToExtrude", () => ({
            node: sketch,
            faces: [],
            origin: XYZ.zero,
            normal: XYZ.unitZ,
            anchor: XYZ.zero,
            buildPreview: () => ({ meshes: [] }),
        }));

        const controller = new AsyncController();
        const promise = step.execute(doc, controller);
        captured!.keyDown(createHandlerMockView({ document: doc }), { key: "Escape" } as KeyboardEvent);

        expect(await promise).toBeUndefined();
    });

    test("skips the drag with a zero-depth placeholder when shouldSkip holds", async () => {
        const doc = new TestDocument();
        doc.visual = createMockVisualWithDocument(doc);
        const view = createHandlerMockView({ document: doc });
        doc.application.activeView = view;
        const sketch = new SketchNode({
            document: doc,
            plane: Plane.XY,
            data: { entities: [], constraints: [] },
        });
        const face = faceData(sketch, [0]);
        const pickAsync = rs.fn();
        doc.picker = { pickAsync } as any;

        // The predicate is read at execution time: it flips after construction.
        let skip = false;
        const step = new ExtrudeDragStep(
            "prompt.dragToExtrude",
            () => ({
                node: sketch,
                faces: [face],
                origin: XYZ.zero,
                normal: XYZ.unitZ,
                anchor: XYZ.zero,
                buildPreview: () => ({ meshes: [] }),
            }),
            () => skip,
        );
        skip = true;

        const controller = new AsyncController();
        const result = await step.execute(doc, controller);

        expect(controller.result?.status).toBe("success");
        expect(pickAsync).not.toHaveBeenCalled();
        expect(result?.type).toBe("input");
        expect(result?.view).toBe(view);
        expect(result?.distance).toBe(0);
        expect(result?.point!.isEqualTo(XYZ.zero)).toBe(true);
        expect(result?.plane!.normal.isEqualTo(XYZ.unitZ)).toBe(true);
        expect(result?.shapes).toEqual([face]);
        expect(result?.nodes![0]).toBe(sketch);
    });

    test("runs the drag when shouldSkip does not hold", async () => {
        const doc = new TestDocument();
        doc.visual = createMockVisualWithDocument(doc);
        stubArrowGeometry();
        const sketch = new SketchNode({
            document: doc,
            plane: Plane.XY,
            data: { entities: [], constraints: [] },
        });

        let captured: ExtrudeDragHandler | undefined;
        const pickAsync = rs.fn((handler: ExtrudeDragHandler, _prompt: any, controller: AsyncController) => {
            captured = handler;
            return new Promise<void>((resolve) => {
                controller.onCompleted(() => resolve());
                controller.onCancelled(() => resolve());
                controller.onFailed(() => resolve());
            });
        });
        doc.picker = { pickAsync } as any;

        const step = new ExtrudeDragStep(
            "prompt.dragToExtrude",
            () => ({
                node: sketch,
                faces: [],
                origin: XYZ.zero,
                normal: XYZ.unitZ,
                anchor: XYZ.zero,
                buildPreview: () => ({ meshes: [] }),
            }),
            () => false,
        );

        const controller = new AsyncController();
        const promise = step.execute(doc, controller);
        expect(pickAsync).toHaveBeenCalledTimes(1);
        captured!.keyDown(createHandlerMockView({ document: doc }), { key: "Escape" } as KeyboardEvent);

        expect(await promise).toBeUndefined();
    });
});
