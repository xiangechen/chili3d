// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    AsyncController,
    type IFace,
    type IView,
    Matrix4,
    Plane,
    PropertyUtils,
    Ray,
    ShapeTypes,
    type VisualShapeData,
    XYZ,
} from "@chili3d/core";
import {
    createHandlerMockView,
    createMockApplication,
    createMockView,
    createMockVisualWithDocument,
    setupShapeFactoryMock,
    TestDocument,
} from "@chili3d/core/test-utils";
import { rs } from "@rstest/core";
import { ParametricBodyNode } from "../../src/parametricBodyNode";
import { PlaneNode } from "../../src/plane/planeNode";
import { PlanePickHandler, type PlanePickResult } from "../../src/sketch/commands/planePickHandler";
import { CreateSketch, EnterSketch } from "../../src/sketch/commands/sketchCommands";
import { SketchPlaneOffsetHandler } from "../../src/sketch/commands/sketchPlaneOffsetStep";
import { SketchEditor } from "../../src/sketch/editor/sketchEditor";
import { sketchPlaneOfFace } from "../../src/sketch/planeRef";
import { SketchNode } from "../../src/sketch/sketchNode";

function faceWithNormal(point: XYZ, normal: XYZ): IFace {
    return { normal: () => [point, normal] } as unknown as IFace;
}

/**
 * The offset step meshes its arrow through the shape factory, which only the wasm
 * package installs; a shape that reports a mesh and disposes is all it needs.
 */
function stubArrowGeometry() {
    const shape = () => {
        const value = { mesh: { faces: { position: new Float32Array(), range: [] } }, dispose: () => {} };
        return { isOk: true, value };
    };
    setupShapeFactoryMock({ cylinder: shape, cone: shape });
}

describe("sketchPlaneOfFace", () => {
    test("anchors the origin at the world origin projected onto the face", () => {
        const plane = sketchPlaneOfFace(faceWithNormal(new XYZ({ x: 1, y: 2, z: 5 }), XYZ.unitZ));

        expect(plane.origin.isEqualTo(new XYZ({ x: 0, y: 0, z: 5 }))).toBe(true);
        expect(plane.normal.isEqualTo(XYZ.unitZ)).toBe(true);
        // horizontal face: up = world Y, X = Y × Z = X
        expect(plane.xvec.isEqualTo(XYZ.unitX)).toBe(true);
        expect(plane.yvec.isEqualTo(XYZ.unitY)).toBe(true);
    });

    test("keeps world Z as the up axis on a vertical face", () => {
        const plane = sketchPlaneOfFace(faceWithNormal(XYZ.zero, XYZ.unitX));

        expect(plane.normal.isEqualTo(XYZ.unitX)).toBe(true);
        expect(plane.yvec.isEqualTo(XYZ.unitZ)).toBe(true);
        expect(plane.xvec.isEqualTo(XYZ.unitY)).toBe(true);
    });

    test("keeps world Z as up when the face tilts within the XY plane", () => {
        // normal (1, 1, 0) still leaves world Z in-plane, so up stays Z
        const plane = sketchPlaneOfFace(faceWithNormal(XYZ.zero, new XYZ({ x: 1, y: 1, z: 0 })));

        expect(plane.yvec.isEqualTo(XYZ.unitZ)).toBe(true);
        expect(plane.xvec.isPerpendicularTo(plane.yvec)).toBe(true);
        expect(plane.xvec.isPerpendicularTo(plane.normal)).toBe(true);
    });

    test("projects world Z onto the plane when it is not fully in-plane", () => {
        const plane = sketchPlaneOfFace(faceWithNormal(XYZ.zero, new XYZ({ x: 1, y: 1, z: 1 })));

        expect(plane.yvec.isPerpendicularTo(plane.normal)).toBe(true);
        expect(plane.yvec.z).toBeGreaterThan(0);
        expect(plane.xvec.isPerpendicularTo(plane.yvec)).toBe(true);
        expect(plane.xvec.isPerpendicularTo(plane.normal)).toBe(true);
    });

    test("matches the ZX datum plane orientation on a +Y face", () => {
        const plane = sketchPlaneOfFace(faceWithNormal(XYZ.zero, XYZ.unitY));

        expect(plane.xvec.isEqualTo(Plane.ZX.xvec)).toBe(true);
        expect(plane.yvec.isEqualTo(Plane.ZX.yvec)).toBe(true);
    });

    test("projects the world origin onto a tilted face", () => {
        // face on x + y = 2; the world origin projects onto (1, 1, 0)
        const plane = sketchPlaneOfFace(
            faceWithNormal(new XYZ({ x: 1, y: 1, z: 0 }), new XYZ({ x: 1, y: 1, z: 0 })),
        );

        expect(plane.origin.isEqualTo(new XYZ({ x: 1, y: 1, z: 0 }))).toBe(true);
    });
});

describe("PlanePickHandler", () => {
    function event(x: number, y: number): PointerEvent {
        return {
            offsetX: x,
            offsetY: y,
            button: 0,
            buttons: 0,
            isPrimary: true,
            pointerId: 1,
            preventDefault: () => {},
        } as unknown as PointerEvent;
    }

    function setup(rayAt: IView["rayAt"], detectShapes?: IView["detectShapes"], allowCurved = false) {
        const document = new TestDocument();
        document.visual = createMockVisualWithDocument(document) as any;
        const controller = new AsyncController();
        let completed = false;
        controller.onCompleted(() => (completed = true));
        const handler = new PlanePickHandler(document, controller, allowCurved);
        const view = createMockView({ document, rayAt, ...(detectShapes ? { detectShapes } : {}) });
        return { controller, handler, view, isCompleted: () => completed };
    }

    async function click(handler: PlanePickHandler, view: IView) {
        handler.pointerMove(view, event(10, 10));
        handler.pointerDown(view, event(10, 10));
        await handler.pointerUp(view, event(10, 10));
    }

    const hitXY = () =>
        new Ray({ point: new XYZ({ x: 50, y: 50, z: 10 }), direction: new XYZ({ x: 0, y: 0, z: -1 }) });

    test("a stale face hover does not take the datum highlight back", async () => {
        let resolveFace!: (shapes: VisualShapeData[]) => void;
        const detectShapes = () =>
            new Promise<VisualShapeData[]>((resolve) => {
                resolveFace = resolve;
            });
        const { handler, view } = setup(
            (mx) =>
                new Ray({
                    point: new XYZ({ x: mx === 100 ? 100 : 300, y: 100, z: 500 }),
                    direction: XYZ.unitNZ,
                }),
            detectShapes,
        );

        // The face pick for the empty spot is in the air when the pointer reaches the datum.
        const earlier = handler.pointerMove(view, event(300, 100));
        await handler.pointerMove(view, event(100, 100));
        expect((handler as any).hoveredDatum).toBe(0);

        resolveFace([]);
        await earlier;

        expect((handler as any).hoveredDatum).toBe(0);
        handler.dispose();
    });

    test("clicking a datum quad resolves with the datum plane", async () => {
        const { handler, view, isCompleted } = setup(hitXY);

        await click(handler, view);

        expect(handler.result).toEqual({
            kind: "datum",
            plane: Plane.XY,
            name: "XY",
            point: new XYZ(50, 50, 0),
        });
        expect(isCompleted()).toBe(true);
    });

    test("clicking a user-created plane's quad resolves with its node", async () => {
        setupShapeFactoryMock({
            rect: () => ({ isOk: true, value: { isEqual: () => false, dispose: () => {} } }),
        });
        const document = new TestDocument();
        document.visual = createMockVisualWithDocument(document) as any;
        const node = new PlaneNode({
            document,
            definition: { kind: "offset", source: { kind: "datum", name: "XY" }, distance: 30 },
        });
        document.modelManager.addNode(node);
        const controller = new AsyncController();
        const handler = new PlanePickHandler(document, controller);
        const view = createMockView({
            document,
            rayAt: () =>
                new Ray({
                    point: new XYZ({ x: 10, y: 10, z: 100 }),
                    direction: new XYZ({ x: 0, y: 0, z: -1 }),
                }),
        });

        await click(handler, view);

        expect(handler.result?.kind).toBe("planeNode");
        const picked = handler.result as Extract<PlanePickResult, { kind: "planeNode" }>;
        expect(picked.nodeId).toBe(node.id);
        // The clicked point travels with the pick, so the offset preview lands there.
        expect(picked.point?.isEqualTo(new XYZ(10, 10, 30))).toBe(true);
        expect(controller.result?.status).toBe("success");
    });

    test("the ZX quad sits in the positive quadrant and resolves to the Z-up plane", async () => {
        // ray hits +X+Z (the quad's display quadrant) on the Y = 0 plane
        const hitZX = () =>
            new Ray({
                point: new XYZ({ x: 100, y: 100, z: 100 }),
                direction: new XYZ({ x: 0, y: -1, z: 0 }),
            });
        const { handler, view, isCompleted } = setup(hitZX);

        await click(handler, view);

        expect(handler.result).toEqual({
            kind: "datum",
            plane: Plane.ZX,
            name: "ZX",
            point: new XYZ(100, 0, 100),
        });
        expect(isCompleted()).toBe(true);
    });

    test.each([
        {
            name: "in the gap between the axes and the quad",
            rayAt: () =>
                new Ray({ point: new XYZ({ x: 5, y: 5, z: 10 }), direction: new XYZ({ x: 0, y: 0, z: -1 }) }),
        },
        {
            name: "parallel to all datum planes",
            rayAt: () =>
                new Ray({
                    point: new XYZ({ x: 50, y: 50, z: 10 }),
                    direction: new XYZ({ x: 1, y: 0, z: 0 }),
                }),
        },
    ])("clicking $name selects nothing", async ({ rayAt }) => {
        const { handler, view, isCompleted } = setup(rayAt);

        await click(handler, view);

        expect(handler.result).toBeUndefined();
        expect(isCompleted()).toBe(false);
    });

    /** A planar face the ray would hit first, i.e. one sitting in front of the quads. */
    function faceBehindQuads(): VisualShapeData {
        // the Z = 0 plane: both test rays below run down −Z onto it
        const world = {
            shapeType: ShapeTypes.face,
            normal: () => [XYZ.zero, XYZ.unitZ],
            surface: () => ({ isPlanar: () => true }),
            dispose: rs.fn(),
        } as unknown as IFace;
        return {
            shape: {
                shapeType: ShapeTypes.face,
                transformedMul: () => world,
                dispose: rs.fn(),
            } as unknown as IFace,
            owner: {} as any,
            transform: Matrix4.identity(),
            indexes: [0],
        };
    }

    function curvedFaceBehindQuads(): VisualShapeData {
        const world = {
            shapeType: ShapeTypes.face,
            normal: () => [XYZ.zero, XYZ.unitZ],
            surface: () => ({ isPlanar: () => false }),
            dispose: rs.fn(),
        } as unknown as IFace;
        return {
            shape: {
                shapeType: ShapeTypes.face,
                transformedMul: () => world,
                surface: world.surface,
                dispose: rs.fn(),
            } as unknown as IFace,
            owner: {} as any,
            transform: Matrix4.identity(),
            indexes: [0],
            point: new XYZ(5, 5, 2),
        };
    }

    test("a hovered datum quad wins over the planar face behind it", async () => {
        // the quads draw on top, so the pointer over one is aiming at it
        const { handler, view, isCompleted } = setup(hitXY, async () => [faceBehindQuads()]);

        await click(handler, view);

        expect(handler.result).toEqual({
            kind: "datum",
            plane: Plane.XY,
            name: "XY",
            point: new XYZ(50, 50, 0),
        });
        expect(isCompleted()).toBe(true);
    });

    test("a planar face is still picked when the pointer is off the quads", async () => {
        const data = faceBehindQuads();
        const missDatum = () =>
            new Ray({ point: new XYZ({ x: 5, y: 5, z: 10 }), direction: new XYZ({ x: 0, y: 0, z: -1 }) });
        const { handler, view, isCompleted } = setup(missDatum, async () => [data]);

        await click(handler, view);

        // the face pick carries where the pointer met the face: the preview centres on it
        expect(handler.result).toEqual({ kind: "face", data, point: new XYZ({ x: 5, y: 5, z: 0 }) });
        expect(isCompleted()).toBe(true);
    });

    test("curved faces remain excluded from plane picks", () => {
        const data = curvedFaceBehindQuads();
        const { handler } = setup(hitXY);

        expect(handler.shapefilter).toBeDefined();
        expect(handler.shapefilter?.allow(data.shape, data.transform)).toBe(false);
    });

    test("split's curved-face opt-in picks the face at its detected point", async () => {
        const data = curvedFaceBehindQuads();
        const missDatum = () =>
            new Ray({ point: new XYZ({ x: 5, y: 5, z: 10 }), direction: new XYZ({ x: 0, y: 0, z: -1 }) });
        const { handler, view, isCompleted } = setup(missDatum, async () => [data], true);

        await click(handler, view);

        expect(handler.result).toEqual({ kind: "face", data, point: new XYZ(5, 5, 2) });
        expect(isCompleted()).toBe(true);
    });

    test("dispose removes the three datum meshes", () => {
        const removeMesh = rs.fn((_id: number) => {});
        let nextId = 0;
        const document = new TestDocument();
        document.visual = createMockVisualWithDocument(document, {
            context: { displayMesh: () => nextId++, removeMesh },
        }) as any;
        const handler = new PlanePickHandler(document, new AsyncController());

        handler.dispose();

        expect(removeMesh.mock.calls.length).toBe(3);
    });
});

describe("EnterSketch", () => {
    function setup(selected: () => SketchNode[], picked?: () => SketchNode[]) {
        const app = createMockApplication();
        const clearSelection = rs.fn();
        const pickNode = rs.fn(async () => picked?.() ?? []);
        const document = new TestDocument({
            application: app,
            selection: { getSelectedNodes: selected, clearSelection } as any,
            picker: { pickNode } as any,
        });
        (app as any).activeView = { document };
        const enter = rs.spyOn(SketchEditor, "enter").mockImplementation(() => ({}) as any);
        const sketch = new SketchNode({ document, plane: Plane.XY });
        return { app, enter, pickNode, clearSelection, sketch };
    }

    test("enters the selected sketch without prompting", async () => {
        const { app, enter, pickNode, sketch } = setup(() => [sketch]);
        try {
            await new EnterSketch().execute(app);

            expect(enter).toHaveBeenCalledWith(sketch);
            expect(pickNode).not.toHaveBeenCalled();
        } finally {
            enter.mockRestore();
        }
    });

    test("prompts a sketch pick when nothing is selected", async () => {
        const { app, enter, pickNode, clearSelection, sketch } = setup(
            () => [],
            () => [sketch],
        );
        try {
            await new EnterSketch().execute(app);

            expect(enter).toHaveBeenCalledWith(sketch);
            expect(pickNode).toHaveBeenCalledTimes(1);
            const [prompt, , options] = pickNode.mock.calls[0] as any[];
            expect(prompt).toBe("prompt.select.sketch");
            expect(options.nodeFilter.allow(sketch)).toBe(true);
            expect(options.nodeFilter.allow({})).toBe(false);
            expect(clearSelection).toHaveBeenCalled();
        } finally {
            enter.mockRestore();
        }
    });

    test("does nothing when the pick is cancelled", async () => {
        const { app, enter } = setup(() => []);
        try {
            await new EnterSketch().execute(app);

            expect(enter).not.toHaveBeenCalled();
        } finally {
            enter.mockRestore();
        }
    });
});

describe("CreateSketch", () => {
    function setup(
        rollbackIndex: number | undefined,
        picked?: PlanePickResult,
        options?: { dragOffset?: boolean; planeOffset?: number; holdOffsetPick?: boolean },
    ) {
        const app = createMockApplication();
        const clearSelection = rs.fn();
        // a planar world face with no boundary edges: the pick resolves a plane and
        // a face ref but no external refs, leaving refPositions as the only data
        const worldFace = {
            normal: () => [XYZ.zero, XYZ.unitZ],
            dispose: rs.fn(),
        } as unknown as IFace;
        const pickedFace = {
            transformedMul: () => worldFace,
            findSubShapes: () => [],
        } as unknown as IFace;
        const data: VisualShapeData = {
            shape: pickedFace,
            owner: {} as any,
            transform: Matrix4.identity(),
            indexes: [0],
        };
        // only the offset preview reads the click point; these tests confirm straight away
        const facePick: PlanePickResult = { kind: "face", data, point: XYZ.zero };
        const document = new TestDocument({
            application: app,
            selection: { clearSelection } as any,
            picker: { pickAsync: undefined } as any,
        });
        let body!: ParametricBodyNode;
        document.visual = createMockVisualWithDocument(document, {
            context: { getNode: () => body },
        }) as any;
        body = new ParametricBodyNode({
            document,
            features: [
                { id: "e0", type: "extrude", sketchId: "missing-sketch", depth: 10 },
                { id: "e1", type: "extrude", sketchId: "missing-sketch", depth: 10 },
            ],
        });
        if (rollbackIndex !== undefined) {
            // the fillet/chamfer reselect pick previews the body at this position —
            // a sketch created on it must anchor there, not at the full feature count
            Object.defineProperty(body, "rollbackIndex", { value: rollbackIndex });
        }
        // The offset step drives the live view (camera tracking, arrow sizing), so the
        // active view has to be a real IView mock rather than a bare document holder.
        const view = createHandlerMockView({ document });
        (app as any).activeView = view;
        stubArrowGeometry();
        let command!: CreateSketch;
        // The plane pick, and — only when the run asks for one — the offset step's drag
        // session. The offset confirms with no drag at all, so the view it commits against
        // has to be supplied the way a real pointer release would.
        let offsetHandler: SketchPlaneOffsetHandler | undefined;
        let signalSessionOpen: () => void = () => {};
        const sessionOpen = new Promise<void>((resolve) => {
            signalSessionOpen = resolve;
        });
        const pickAsync = rs.fn(async (handler: unknown, _prompt: unknown, controller: AsyncController) => {
            if (handler instanceof PlanePickHandler) {
                handler.result = picked ?? facePick;
                // The options are written here, where the panel writes them — during the
                // pick. A run restores the option cache on the way in, so anything set
                // before `execute` comes back as the previous run's value. Stating both
                // outright is also what keeps one test's ticks out of the next.
                command.specifyPlaneOffset = options?.dragOffset ?? false;
                command.planeOffset = options?.planeOffset ?? 0;
            } else {
                expect(handler).toBeInstanceOf(SketchPlaneOffsetHandler);
                offsetHandler = handler as SketchPlaneOffsetHandler;
                offsetHandler.commitView = view;
                if (options?.holdOffsetPick) {
                    // A real picker holds its promise until the controller completes, so the
                    // session stays up here too: only the command can end it, which is what
                    // that test is about.
                    signalSessionOpen();
                    await new Promise<void>((resolve) => controller.onCompleted(() => resolve()));
                    return;
                }
            }
            controller.success();
        });
        document.picker = { pickAsync } as any;
        const enter = rs.spyOn(SketchEditor, "enter").mockImplementation(() => ({}) as any);
        command = new CreateSketch();
        return { app, body, enter, pickAsync, sessionOpen, offsetHandler: () => offsetHandler, command };
    }

    test.each([
        { name: "the live rollback position on a rollback preview", rollbackIndex: 1, expected: 1 },
        { name: "the full feature count outside a rollback preview", rollbackIndex: undefined, expected: 2 },
    ])("a face pick anchors refPositions to $name", async ({ rollbackIndex, expected }) => {
        const { app, body, enter, command } = setup(rollbackIndex);
        try {
            await command.execute(app);

            expect(enter).toHaveBeenCalledTimes(1);
            const node = enter.mock.calls[0][0] as SketchNode;
            expect(body.features.length).toBe(2);
            expect(node.data.refPositions).toEqual({ [body.id]: expected });
        } finally {
            enter.mockRestore();
        }
    });

    test("a datum pick carries the frame its quad was drawn in to the offset preview", async () => {
        const { app, enter, offsetHandler, command } = setup(
            undefined,
            { kind: "datum", plane: Plane.ZX, name: "ZX" },
            { dragOffset: true },
        );
        try {
            await command.execute(app);

            // the preview stands where the picker showed the quad (+X+Z), while the sketch
            // itself still draws in the datum's own Z-up frame (−X)
            const quad = (offsetHandler() as any).buildPreview().meshes[0];
            expect(quad.position[0]).toBeGreaterThan(0);
            const node = enter.mock.calls[0][0] as SketchNode;
            expect(node.plane.xvec).toEqual(Plane.ZX.xvec);
        } finally {
            enter.mockRestore();
        }
    });

    test("a run without the drag creates the sketch in one pick, at no offset", async () => {
        const { app, enter, pickAsync, offsetHandler, command } = setup(undefined);
        try {
            await command.execute(app);

            expect(pickAsync).toHaveBeenCalledTimes(1);
            expect(offsetHandler()).toBeUndefined();
            expect(enter).toHaveBeenCalledTimes(1);
            expect((enter.mock.calls[0][0] as SketchNode).planeOffset).toBe(0);
        } finally {
            enter.mockRestore();
        }
    });

    test("the panel's offset lands the sketch without a drag", async () => {
        // The offset is written where the panel writes it — during the pick. A run restores
        // the option cache on the way in, so a value set before `execute` is overwritten.
        const { app, enter, offsetHandler, command } = setup(undefined, undefined, {
            dragOffset: true,
            planeOffset: 5,
        });
        try {
            await command.execute(app);

            const node = enter.mock.calls[0][0] as SketchNode;
            expect(offsetHandler()).toBeInstanceOf(SketchPlaneOffsetHandler);
            expect(node.planeOffset).toBe(5);
            expect(node.plane.origin.z).toBe(5);
        } finally {
            enter.mockRestore();
        }
    });

    test("an offset is not applied while the option leaves it unspecified", async () => {
        // The row is hidden then, so a value in it is a leftover the user cannot see or
        // clear: the sketch has to land on the plane they picked, not on that number.
        const { app, enter, offsetHandler, command } = setup(undefined, undefined, { planeOffset: 5 });
        try {
            await command.execute(app);

            expect(offsetHandler()).toBeUndefined();
            const node = enter.mock.calls[0][0] as SketchNode;
            expect(node.planeOffset).toBe(0);
            expect(node.plane.origin.z).toBe(0);
        } finally {
            enter.mockRestore();
        }
    });

    test("unticking the option with the drag still up settles the sketch where it was picked", async () => {
        // Nothing else ends the session here: the pick mock holds it open the way the real
        // picker does, so the untick has to be what settles it — at zero, on the picked plane.
        const { app, enter, command, sessionOpen } = setup(undefined, undefined, {
            dragOffset: true,
            planeOffset: 5,
            holdOffsetPick: true,
        });
        try {
            const running = command.execute(app);
            await sessionOpen;
            expect(command.planeOffset).toBe(5);

            command.specifyPlaneOffset = false;
            await running;

            // the handle is off the live value before the session closes, not just ignored after
            expect(command.planeOffset).toBe(0);
            const node = enter.mock.calls[0][0] as SketchNode;
            expect(node.planeOffset).toBe(0);
            expect(node.plane.origin.z).toBe(0);
        } finally {
            enter.mockRestore();
        }
    });

    test("keeps an expression typed into the offset row, not the number it resolves to", async () => {
        const { app, enter, command, sessionOpen } = setup(undefined, undefined, {
            dragOffset: true,
            holdOffsetPick: true,
        });
        try {
            const running = command.execute(app);
            await sessionOpen;

            command.planeOffset = "2*3";

            // the drag echoes the resolved number back; it must not land on the row
            expect(command.planeOffset).toBe("2*3");

            // settle the held pick so the run finishes
            command.specifyPlaneOffset = false;
            await running;
        } finally {
            enter.mockRestore();
        }
    });

    test("the offset row hides itself while no offset is specified", () => {
        const command = new CreateSketch();
        const declared = PropertyUtils.getProperties(command).find((x) => x.name === "planeOffset");
        expect(declared?.dependencies).toEqual([{ property: "specifyPlaneOffset", value: true }]);

        // The panel re-evaluates a dependent row on a change to the property the dependency
        // NAMES, so that property has to be one that emits one.
        const seen: unknown[] = [];
        command.onPropertyChanged((property: string) => seen.push(property));
        command.specifyPlaneOffset = true;
        expect(seen).toContain("specifyPlaneOffset");
    });
});
