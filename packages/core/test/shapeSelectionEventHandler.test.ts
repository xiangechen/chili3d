// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { rs } from "@rstest/core";
import type { INodeFilter, INodeVisual, ISelection, IShapeFilter, ShapeType, VisualShapeData } from "../src";
import { AsyncController, Matrix4, ShapeTypes, SubshapeSelectionHandler, VisualStates } from "../src";
import {
    createMockHighlighter,
    createMockSelection,
    createMockVisual,
    createPointerEvent,
    MockShape,
    TestDocument,
} from "../test-utils";

function createMockNodeVisual(overrides?: Partial<INodeVisual>): INodeVisual {
    return {
        locked: false,
        visible: true,
        transform: Matrix4.identity(),
        worldTransform: () => Matrix4.identity(),
        boundingBox: () => undefined,
        worldBoundingBox: () => undefined,
        dispose: () => {},
        get node() {
            return {} as any;
        },
        ...overrides,
    };
}

function createVisualShapeData(overrides?: Partial<VisualShapeData>): VisualShapeData {
    return {
        shape: new MockShape(),
        owner: createMockNodeVisual(),
        transform: Matrix4.identity(),
        indexes: [0],
        ...overrides,
    };
}

interface SetupOptions {
    multiMode?: boolean;
    controller?: AsyncController;
    shapeType?: ShapeType;
    shapeFilter?: IShapeFilter;
    nodeFilter?: INodeFilter;
}

function setupSubshapeSelectionHandler(options: SetupOptions = {}) {
    const document = new TestDocument();

    const { highlighter, addCalls, removeCalls } = createMockHighlighter();
    const visual = createMockVisual({
        document,
        highlighter,
    });
    const context = visual.context;
    document.visual = visual;

    const selection: ISelection = createMockSelection();
    document.selection = selection;

    const handler = new SubshapeSelectionHandler(
        document,
        options.shapeType ?? ShapeTypes.face,
        options.multiMode ?? false,
        options.controller,
        options.shapeFilter,
        options.nodeFilter,
    );

    const view = {
        document,
        detectShapes: () => [] as VisualShapeData[],
        detectShapesRect: () => [] as VisualShapeData[],
        update: () => {},
    } as any;

    return { handler, document, view, highlighter, addCalls, removeCalls, selection, context };
}

describe("SubshapeSelectionHandler", () => {
    describe("constructor", () => {
        test("should initialize with defaults", async () => {
            const { handler } = setupSubshapeSelectionHandler();
            expect(handler.isEnabled).toBe(true);
            expect(handler.highlightState).toBe(VisualStates.edgeHighlight);
        });

        test("should initialize with custom shapeType", async () => {
            const { handler } = setupSubshapeSelectionHandler({ shapeType: ShapeTypes.edge });
            expect(handler.shapeType).toBe(ShapeTypes.edge);
        });

        test("should store shapeFilter and nodeFilter", async () => {
            const shapeFilter: IShapeFilter = { allow: () => true };
            const nodeFilter: INodeFilter = { allow: () => true };

            const { handler } = setupSubshapeSelectionHandler({ shapeFilter, nodeFilter });

            expect(handler.shapefilter).toBe(shapeFilter);
            expect(handler.nodeFilter).toBe(nodeFilter);
        });

        test("should register cancellation callback on controller", async () => {
            let cancelCount = 0;
            const controller = new AsyncController();
            controller.onCancelled(() => cancelCount++);

            setupSubshapeSelectionHandler({ controller });
            controller.cancel();
            expect(cancelCount).toBe(1);
        });

        test("should clear selection on controller cancel", async () => {
            const controller = new AsyncController();
            const { selection } = setupSubshapeSelectionHandler({ controller });

            let cleared = false;
            selection.clearSelection = () => {
                cleared = true;
            };

            controller.cancel();
            expect(cleared).toBe(true);
        });
    });

    describe("selectedState", () => {
        test("should default to edgeSelected", async () => {
            const { handler } = setupSubshapeSelectionHandler();
            expect(handler.selectedState).toBe(VisualStates.edgeSelected);
        });
    });

    describe("select", () => {
        test("should return 0 when no highlights", async () => {
            const { handler, view } = setupSubshapeSelectionHandler();

            const event = createPointerEvent();
            const count = (handler as any).select(view, event);

            expect(count).toBe(0);
        });

        test("should set selected shapes when highlights exist", async () => {
            const { handler, view, selection } = setupSubshapeSelectionHandler();

            const shapeData1 = createVisualShapeData();
            const shapeData2 = createVisualShapeData();

            (handler as any)._highlights = [shapeData1, shapeData2];

            let selectedShapes: VisualShapeData[] | undefined;
            let selectedState: number | undefined;
            let toggleArg: boolean | undefined;

            selection.setSelectedShapes = (shapes, state, toggle) => {
                selectedShapes = shapes;
                selectedState = state;
                toggleArg = toggle;
                return shapes.length;
            };

            const event = createPointerEvent();
            const count = (handler as any).select(view, event);

            expect(count).toBe(2);
            expect(selectedShapes).toEqual([shapeData1, shapeData2]);
            expect(selectedState).toBe(VisualStates.edgeSelected);
            expect(toggleArg).toBe(false); // multiMode is false
        });

        test("should pass multiMode as toggle flag", async () => {
            const { handler, view, selection } = setupSubshapeSelectionHandler({ multiMode: true });

            const shapeData = createVisualShapeData();
            (handler as any)._highlights = [shapeData];

            let toggleArg: boolean | undefined;
            selection.setSelectedShapes = (_shapes, _state, toggle) => {
                toggleArg = toggle;
                return 1;
            };

            const event = createPointerEvent();
            (handler as any).select(view, event);

            expect(toggleArg).toBe(true);
        });
    });

    describe("highlightDetecteds", () => {
        test("should add highlight state for each detected shape", async () => {
            const { handler, view, addCalls } = setupSubshapeSelectionHandler();

            const shapeData1 = createVisualShapeData({ indexes: [0, 1] });
            const shapeData2 = createVisualShapeData({ indexes: [2] });

            (handler as any).highlightDetecteds(view, [shapeData1, shapeData2]);

            expect(addCalls).toHaveLength(2);

            expect(addCalls[0].shape).toBe(shapeData1.owner);
            expect(addCalls[0].state).toBe(VisualStates.edgeHighlight);
            expect(addCalls[0].type).toBe(shapeData1.shape.shapeType);
            expect(addCalls[0].indexes).toEqual([0, 1]);

            expect(addCalls[1].shape).toBe(shapeData2.owner);
            expect(addCalls[1].indexes).toEqual([2]);

            // Should store highlights
            expect((handler as any)._highlights).toEqual([shapeData1, shapeData2]);
        });

        test("should clean previous highlights before adding new ones", async () => {
            const { handler, view, addCalls, removeCalls } = setupSubshapeSelectionHandler();

            const oldShape = createVisualShapeData();
            (handler as any)._highlights = [oldShape];

            const newShape = createVisualShapeData();
            (handler as any).highlightDetecteds(view, [newShape]);

            // Old highlight should be removed
            expect(removeCalls).toHaveLength(1);
            expect(removeCalls[0].shape).toBe(oldShape.owner);

            // New highlight should be added
            expect(addCalls).toHaveLength(1);
            expect(addCalls[0].shape).toBe(newShape.owner);
        });

        test("should call view.update() after highlighting", async () => {
            const { handler, view } = setupSubshapeSelectionHandler();

            let updateCalled = false;
            view.update = () => {
                updateCalled = true;
            };

            (handler as any).highlightDetecteds(view, [createVisualShapeData()]);
            expect(updateCalled).toBe(true);
        });
    });

    describe("cleanHighlights", () => {
        test("should remove highlight state from all highlighted shapes", async () => {
            const { handler, removeCalls } = setupSubshapeSelectionHandler();

            const shapeData1 = createVisualShapeData({ indexes: [0] });
            const shapeData2 = createVisualShapeData({ indexes: [1, 2] });

            (handler as any)._highlights = [shapeData1, shapeData2];
            (handler as any).cleanHighlights();

            expect(removeCalls).toHaveLength(2);
            expect(removeCalls[0].shape).toBe(shapeData1.owner);
            expect(removeCalls[1].shape).toBe(shapeData2.owner);
            expect(removeCalls[0].indexes).toEqual([0]);
            expect(removeCalls[1].indexes).toEqual([1, 2]);

            // Should clear highlights
            expect((handler as any)._highlights).toBeUndefined();
        });

        test("should be a no-op when no highlights", async () => {
            const { handler, removeCalls } = setupSubshapeSelectionHandler();
            (handler as any)._highlights = undefined;

            (handler as any).cleanHighlights();
            expect(removeCalls).toHaveLength(0);
        });
    });

    describe("pointerMove", () => {
        test("should highlight shapes under mouse", async () => {
            const { handler, view, addCalls } = setupSubshapeSelectionHandler();

            const shapeData = createVisualShapeData({ indexes: [0] });
            view.detectShapes = async () => [shapeData];

            const event = createPointerEvent({ buttons: 0, offsetX: 100, offsetY: 200 });
            await handler.pointerMove(view, event);

            expect(addCalls).toHaveLength(1);
            expect(addCalls[0].shape).toBe(shapeData.owner);
            expect(addCalls[0].indexes).toEqual([0]);
        });

        test("should reset lock detected", async () => {
            const { handler, view } = setupSubshapeSelectionHandler();

            // Set internal lock state
            (handler as any)._lockDetected = new MockShape();

            const event = createPointerEvent({ buttons: 0 });
            await handler.pointerMove(view, event);

            expect((handler as any)._lockDetected).toBeUndefined();
        });

        test("should skip when middle mouse button pressed", async () => {
            const { handler, view, addCalls } = setupSubshapeSelectionHandler();

            view.detectShapes = async () => [createVisualShapeData()];

            const event = createPointerEvent({ buttons: 4 }); // MOUSE_MIDDLE = 4
            await handler.pointerMove(view, event);

            expect(addCalls).toHaveLength(0);
        });

        test("should use shape type in detection", async () => {
            const { handler, view } = setupSubshapeSelectionHandler({ shapeType: ShapeTypes.edge });

            let detectedType: number | undefined;
            view.detectShapes = async (type: number) => {
                detectedType = type;
                return [];
            };

            await handler.pointerMove(view, createPointerEvent());
            expect(detectedType).toBe(ShapeTypes.edge);
        });

        test("should pass filters to point detection", async () => {
            const shapeFilter: IShapeFilter = { allow: () => true };
            const nodeFilter: INodeFilter = { allow: () => true };

            const { handler, view } = setupSubshapeSelectionHandler({ shapeFilter, nodeFilter });

            let passedShapeFilter: IShapeFilter | undefined;
            let passedNodeFilter: INodeFilter | undefined;
            view.detectShapes = async (
                _type: number,
                _x: number,
                _y: number,
                sf?: IShapeFilter,
                nf?: INodeFilter,
            ) => {
                passedShapeFilter = sf;
                passedNodeFilter = nf;
                return [];
            };

            await handler.pointerMove(view, createPointerEvent());
            expect(passedShapeFilter).toBe(shapeFilter);
            expect(passedNodeFilter).toBe(nodeFilter);
        });

        test("should highlight the first shape sortDetected moves to the front", async () => {
            const { handler, view, addCalls } = setupSubshapeSelectionHandler();
            const first = createVisualShapeData({ indexes: [1] });
            const second = createVisualShapeData({ indexes: [2] });
            view.detectShapes = async () => [first, second];
            handler.sortDetected = (detected: VisualShapeData[]) => [...detected].reverse();

            await handler.pointerMove(view, createPointerEvent());

            expect(addCalls).toHaveLength(1);
            expect(addCalls[0].indexes).toEqual([2]);
        });
    });

    describe("highlightNext (Tab cycling)", () => {
        test("should cycle through detected shapes on Tab", async () => {
            const { handler, view, addCalls } = setupSubshapeSelectionHandler();

            const shape1 = createVisualShapeData();
            const shape2 = createVisualShapeData();
            const shape3 = createVisualShapeData();

            // Set detected shapes at mouse position
            (handler as any)._detectAtMouse = [shape1, shape2, shape3];

            // First highlightNext: start at index 1
            addCalls.length = 0;
            (handler as any).highlightNext(view);
            expect(addCalls).toHaveLength(1);
            expect(addCalls[0].shape).toBe(shape2.owner);

            // Second: index 2
            addCalls.length = 0;
            (handler as any).highlightNext(view);
            expect(addCalls[0].shape).toBe(shape3.owner);

            // Third: wrap to index 0
            addCalls.length = 0;
            (handler as any).highlightNext(view);
            expect(addCalls[0].shape).toBe(shape1.owner);
        });

        test("should not cycle when only one detected shape", async () => {
            const { handler, view, addCalls } = setupSubshapeSelectionHandler();

            (handler as any)._detectAtMouse = [createVisualShapeData()];

            addCalls.length = 0;
            (handler as any).highlightNext(view);
            expect(addCalls).toHaveLength(0);
        });
    });

    describe("pointerDown", () => {
        test("should set mouse state on primary left button", async () => {
            const { handler, view } = setupSubshapeSelectionHandler();

            const event = createPointerEvent({ offsetX: 30, offsetY: 60 });
            await handler.pointerDown(view, event);

            expect((handler as any).mouse.isDown).toBe(true);
            expect((handler as any).mouse.x).toBe(30);
            expect((handler as any).mouse.y).toBe(60);
        });

        test("should create selection rect in multiMode", async () => {
            const { handler, view } = setupSubshapeSelectionHandler({ multiMode: true });

            const event = createPointerEvent({ clientX: 200, clientY: 300 });
            await handler.pointerDown(view, event);

            expect((handler as any).rect).not.toBeNull();
            expect((handler as any).rect.clientX).toBe(200);
            expect((handler as any).rect.clientY).toBe(300);
        });
    });

    test("drops stale hover results and selects the latest completed pick", async () => {
        const { handler, view, selection, addCalls } = setupSubshapeSelectionHandler();
        const first = createVisualShapeData({ indexes: [1] });
        const latest = createVisualShapeData({ indexes: [2] });
        let resolveFirst!: (shapes: VisualShapeData[]) => void;
        view.detectShapes = rs
            .fn()
            .mockImplementationOnce(
                () => new Promise<VisualShapeData[]>((resolve) => (resolveFirst = resolve)),
            )
            .mockResolvedValue([latest]);

        const earlier = handler.pointerMove(view, createPointerEvent({ offsetX: 10, offsetY: 10 }));
        const latestTask = handler.pointerMove(view, createPointerEvent({ offsetX: 20, offsetY: 20 }));
        resolveFirst([first]);
        await Promise.all([earlier, latestTask]);

        expect(addCalls).toHaveLength(1);
        expect(addCalls[0].indexes).toEqual([2]);
        const selected = rs.spyOn(selection, "setSelectedShapes");
        await handler.pointerDown(view, createPointerEvent({ offsetX: 20, offsetY: 20 }));
        await handler.pointerUp(view, createPointerEvent({ offsetX: 20, offsetY: 20 }));
        expect(selected).toHaveBeenCalledWith([latest], VisualStates.edgeSelected, false);
    });

    test("coalesces pending moves into the active pick and the latest position", async () => {
        const { handler, view, addCalls } = setupSubshapeSelectionHandler();
        const first = createVisualShapeData({ indexes: [1] });
        const latest = createVisualShapeData({ indexes: [2] });
        let resolveFirst!: (shapes: VisualShapeData[]) => void;
        const detect = rs
            .fn()
            .mockImplementationOnce(
                () => new Promise<VisualShapeData[]>((resolve) => (resolveFirst = resolve)),
            )
            .mockResolvedValue([latest]);
        view.detectShapes = detect;

        const firstTask = handler.pointerMove(view, createPointerEvent({ offsetX: 10, offsetY: 10 }));
        const secondTask = handler.pointerMove(view, createPointerEvent({ offsetX: 20, offsetY: 20 }));
        const latestTask = handler.pointerMove(view, createPointerEvent({ offsetX: 30, offsetY: 30 }));

        expect(detect).toHaveBeenCalledTimes(1);
        resolveFirst([first]);
        await Promise.all([firstTask, secondTask, latestTask]);
        expect(detect).toHaveBeenCalledTimes(2);
        expect(detect.mock.calls[1][1]).toBe(30);
        expect(addCalls).toHaveLength(1);
        expect(addCalls[0].indexes).toEqual([2]);
    });

    test("drops a queued hover after pointerOut instead of applying it with a newer revision", async () => {
        const { handler, view, addCalls } = setupSubshapeSelectionHandler();
        let resolveFirst!: (shapes: VisualShapeData[]) => void;
        view.detectShapes = rs
            .fn()
            .mockImplementationOnce(
                () => new Promise<VisualShapeData[]>((resolve) => (resolveFirst = resolve)),
            )
            .mockResolvedValue([createVisualShapeData()]);
        const seen: unknown[] = [];
        handler.onDetect = (detected) => seen.push(detected);

        const active = handler.pointerMove(view, createPointerEvent({ offsetX: 10, offsetY: 10 }));
        const queued = handler.pointerMove(view, createPointerEvent({ offsetX: 20, offsetY: 20 }));
        handler.pointerOut(view, createPointerEvent({ isPrimary: true, pointerId: 1 }));
        resolveFirst([createVisualShapeData()]);
        await Promise.all([active, queued]);

        expect(view.detectShapes).toHaveBeenCalledTimes(1);
        expect(addCalls).toHaveLength(0);
        expect(seen).toEqual([undefined]);
    });

    test("repicks the release point after pointerDown clears a queued hover", async () => {
        const { handler, view, selection } = setupSubshapeSelectionHandler();
        const first = createVisualShapeData({ indexes: [1] });
        const second = createVisualShapeData({ indexes: [2] });
        const latest = createVisualShapeData({ indexes: [3] });
        let resolveSecond!: (shapes: VisualShapeData[]) => void;
        const detect = rs
            .fn()
            .mockResolvedValueOnce([first])
            .mockImplementationOnce(
                () => new Promise<VisualShapeData[]>((resolve) => (resolveSecond = resolve)),
            )
            .mockResolvedValue([latest]);
        view.detectShapes = detect;
        const selected = rs.spyOn(selection, "setSelectedShapes");

        await handler.pointerMove(view, createPointerEvent({ offsetX: 10, offsetY: 10 }));
        const secondTask = handler.pointerMove(view, createPointerEvent({ offsetX: 20, offsetY: 20 }));
        const queuedTask = handler.pointerMove(view, createPointerEvent({ offsetX: 30, offsetY: 30 }));
        await handler.pointerDown(view, createPointerEvent({ offsetX: 30, offsetY: 30 }));
        const release = handler.pointerUp(view, createPointerEvent({ offsetX: 30, offsetY: 30 }));
        resolveSecond([second]);
        await Promise.all([secondTask, queuedTask, release]);

        expect(detect).toHaveBeenCalledTimes(3);
        expect(detect.mock.calls[2][1]).toBe(30);
        expect(selected).toHaveBeenLastCalledWith([latest], VisualStates.edgeSelected, false);
    });

    describe("pointerUp", () => {
        test("commits the shape under the release when a move lands while the release's pick is pending", async () => {
            const { handler, view, selection } = setupSubshapeSelectionHandler();
            const release = createVisualShapeData({ indexes: [1] });
            const moved = createVisualShapeData({ indexes: [2] });
            let resolveRelease!: (shapes: VisualShapeData[]) => void;
            view.detectShapes = rs
                .fn()
                .mockImplementationOnce(
                    () => new Promise<VisualShapeData[]>((resolve) => (resolveRelease = resolve)),
                )
                .mockImplementationOnce(() => Promise.resolve([moved]))
                .mockImplementation(() => Promise.resolve([release]));
            const selected = rs
                .spyOn(selection, "setSelectedShapes")
                .mockImplementation((shapes) => shapes.length);

            await handler.pointerDown(view, createPointerEvent({ pointerId: 1, offsetX: 10, offsetY: 10 }));
            const up = handler.pointerUp(
                view,
                createPointerEvent({ pointerId: 1, offsetX: 10, offsetY: 10 }),
            );
            // a pointer move arrives while the release's own pick is still in the air
            const moveTask = handler.pointerMove(
                view,
                createPointerEvent({ pointerId: 1, offsetX: 20, offsetY: 20 }),
            );
            resolveRelease([release]);
            await Promise.all([up, moveTask]);

            expect(selected).toHaveBeenLastCalledWith([release], VisualStates.edgeSelected, false);
        });

        test("keeps a newer press alive when an older release's pick lands", async () => {
            const { handler, view, selection } = setupSubshapeSelectionHandler({ multiMode: true });
            const released = createVisualShapeData({ indexes: [1] });
            const pressed = createVisualShapeData({ indexes: [2] });
            let resolveRelease!: (shapes: VisualShapeData[]) => void;
            view.detectShapes = rs
                .fn()
                .mockImplementationOnce(
                    () => new Promise<VisualShapeData[]>((resolve) => (resolveRelease = resolve)),
                )
                .mockImplementation(() => Promise.resolve([pressed]));
            const selected = rs
                .spyOn(selection, "setSelectedShapes")
                .mockImplementation((shapes) => shapes.length);

            await handler.pointerDown(view, createPointerEvent({ pointerId: 1, offsetX: 10, offsetY: 10 }));
            const release = handler.pointerUp(
                view,
                createPointerEvent({ pointerId: 1, offsetX: 10, offsetY: 10 }),
            );
            // a second press starts before the first release's own pick resolves
            await handler.pointerDown(view, createPointerEvent({ pointerId: 1, offsetX: 30, offsetY: 30 }));
            resolveRelease([released]);
            await release;

            // the release belongs to a gesture a newer press has already replaced: it must
            // neither select nor tear down that newer press
            expect(selected).not.toHaveBeenCalled();
            expect((handler as any).mouse.isDown).toBe(true);
            expect((handler as any).rect).not.toBeUndefined();

            await handler.pointerUp(view, createPointerEvent({ pointerId: 1, offsetX: 30, offsetY: 30 }));
            expect(selected).toHaveBeenCalledTimes(1);
            expect(selected).toHaveBeenLastCalledWith([pressed], VisualStates.edgeSelected, true);
        });

        test("a newer release supersedes an older release still waiting on its pick", async () => {
            const { handler, view, selection } = setupSubshapeSelectionHandler({ multiMode: true });
            const released = createVisualShapeData({ indexes: [1] });
            const pressed = createVisualShapeData({ indexes: [2] });
            let resolveRelease!: (shapes: VisualShapeData[]) => void;
            view.detectShapes = rs
                .fn()
                .mockImplementationOnce(
                    () => new Promise<VisualShapeData[]>((resolve) => (resolveRelease = resolve)),
                )
                .mockImplementation(() => Promise.resolve([pressed]));
            const selected = rs
                .spyOn(selection, "setSelectedShapes")
                .mockImplementation((shapes) => shapes.length);

            await handler.pointerDown(view, createPointerEvent({ pointerId: 1, offsetX: 10, offsetY: 10 }));
            const release = handler.pointerUp(
                view,
                createPointerEvent({ pointerId: 1, offsetX: 10, offsetY: 10 }),
            );
            await handler.pointerDown(view, createPointerEvent({ pointerId: 1, offsetX: 30, offsetY: 30 }));
            const newerRelease = handler.pointerUp(
                view,
                createPointerEvent({ pointerId: 1, offsetX: 30, offsetY: 30 }),
            );

            // the earlier release's pick lands later; it must not commit a second time
            resolveRelease([released]);
            await Promise.all([release, newerRelease]);
            expect(selected).toHaveBeenCalledTimes(1);
            expect(selected).toHaveBeenLastCalledWith([pressed], VisualStates.edgeSelected, true);
        });

        test("does not commit a release whose gesture was cancelled while its pick was pending", async () => {
            const { handler, view, selection } = setupSubshapeSelectionHandler();
            let resolveRelease!: (shapes: VisualShapeData[]) => void;
            view.detectShapes = () => new Promise<VisualShapeData[]>((resolve) => (resolveRelease = resolve));
            const update = rs.fn();
            view.update = update;
            const selected = rs.spyOn(selection, "setSelectedShapes");

            await handler.pointerDown(view, createPointerEvent({ pointerId: 1, offsetX: 10, offsetY: 10 }));
            const up = handler.pointerUp(
                view,
                createPointerEvent({ pointerId: 1, offsetX: 10, offsetY: 10 }),
            );
            handler.pointerOut!(view, createPointerEvent({ isPrimary: true, pointerId: 1 }));
            resolveRelease([]);
            await up;

            expect(selected).not.toHaveBeenCalled();
            expect(update).not.toHaveBeenCalled();
        });

        test("should complete selection on primary button release", async () => {
            const { handler, view, selection } = setupSubshapeSelectionHandler();

            const shapeData = createVisualShapeData();
            view.detectShapes = async () => [shapeData];

            let selectedShapes: VisualShapeData[] = [];
            selection.setSelectedShapes = (shapes) => {
                selectedShapes = shapes;
                return shapes.length;
            };

            // Simulate full click-move-release cycle
            await handler.pointerDown(view, createPointerEvent({ pointerId: 1 }));
            await handler.pointerMove(view, createPointerEvent({ pointerId: 1, buttons: 1 }));
            await handler.pointerUp(view, createPointerEvent({ pointerId: 1 }));

            expect(selectedShapes).toHaveLength(1);
            expect((handler as any).mouse.isDown).toBe(false);
        });

        test("should remove rect on pointer up", async () => {
            const { handler, view } = setupSubshapeSelectionHandler({ multiMode: true });

            await handler.pointerDown(view, createPointerEvent({ clientX: 100, clientY: 100 }));
            expect((handler as any).rect).not.toBeNull();

            await handler.pointerUp(view, createPointerEvent({ pointerId: 1 }));
            expect((handler as any).rect).toBeUndefined();
        });

        test("should call controller.success when selection made in non-multi mode", async () => {
            const controller = new AsyncController();
            let successCalled = false;
            controller.onCompleted(() => {
                successCalled = true;
            });

            const { handler, view, selection } = setupSubshapeSelectionHandler({ controller });

            const shapeData = createVisualShapeData();
            view.detectShapes = async () => [shapeData];
            selection.setSelectedShapes = () => 1; // Return >0 to trigger success

            await handler.pointerDown(view, createPointerEvent({ pointerId: 1 }));
            await handler.pointerMove(view, createPointerEvent({ pointerId: 1, buttons: 1 }));
            await handler.pointerUp(view, createPointerEvent({ pointerId: 1 }));

            expect(successCalled).toBe(true);
        });

        test("reports the aimed shape through onDetect as the pointer moves", async () => {
            const { handler, view } = setupSubshapeSelectionHandler();
            const first = createVisualShapeData();
            const second = createVisualShapeData();
            const seen: (VisualShapeData | undefined)[] = [];
            handler.onDetect = (detected) => seen.push(detected);

            view.detectShapes = async () => [first];
            await handler.pointerMove(view, createPointerEvent({ pointerId: 1 }));
            view.detectShapes = async () => [second];
            await handler.pointerMove(view, createPointerEvent({ pointerId: 2 }));
            view.detectShapes = async () => [];
            await handler.pointerMove(view, createPointerEvent({ pointerId: 3 }));

            expect(seen).toEqual([first, second, undefined]);
        });

        test("reports nothing when the pointer leaves the viewport", async () => {
            const { handler, view } = setupSubshapeSelectionHandler();
            const seen: (VisualShapeData | undefined)[] = [];
            view.detectShapes = async () => [createVisualShapeData()];
            handler.onDetect = (detected) => seen.push(detected);

            await handler.pointerMove(view, createPointerEvent({ pointerId: 1 }));
            await handler.pointerOut(view, createPointerEvent({ pointerId: 1 }));

            expect(seen).toHaveLength(2);
            expect(seen[1]).toBeUndefined();
        });

        test("a pick that does not finish on click stays open until the confirm bar settles it", async () => {
            const controller = new AsyncController();
            let successCalled = false;
            controller.onCompleted(() => {
                successCalled = true;
            });

            const { handler, view, selection } = setupSubshapeSelectionHandler({ controller });
            handler.finishOnClick = false;
            view.detectShapes = async () => [createVisualShapeData()];
            selection.setSelectedShapes = () => 1;

            await handler.pointerDown(view, createPointerEvent({ pointerId: 1 }));
            await handler.pointerMove(view, createPointerEvent({ pointerId: 1, buttons: 1 }));
            await handler.pointerUp(view, createPointerEvent({ pointerId: 1 }));

            expect(successCalled).toBe(false);

            // What the bar's confirm (and Enter) does: settle the controller the pick holds.
            controller.success();
            expect(successCalled).toBe(true);
        });

        test("should call controller.success in multi mode when canFinish returns true", async () => {
            const controller = new AsyncController();
            let successCalled = false;
            controller.onCompleted(() => {
                successCalled = true;
            });

            const { handler, view, selection } = setupSubshapeSelectionHandler({
                multiMode: true,
                controller,
            });
            handler.canFinish = () => true;

            const shapeData = createVisualShapeData();
            view.detectShapes = async () => [shapeData];
            selection.setSelectedShapes = () => 1;

            await handler.pointerDown(view, createPointerEvent({ pointerId: 1 }));
            await handler.pointerMove(view, createPointerEvent({ pointerId: 1, buttons: 1 }));
            await handler.pointerUp(view, createPointerEvent({ pointerId: 1 }));

            expect(successCalled).toBe(true);
        });

        test("should not complete in multi mode when canFinish returns false", async () => {
            const controller = new AsyncController();
            let successCalled = false;
            controller.onCompleted(() => {
                successCalled = true;
            });

            const { handler, view, selection } = setupSubshapeSelectionHandler({
                multiMode: true,
                controller,
            });
            handler.canFinish = () => false;

            const shapeData = createVisualShapeData();
            view.detectShapes = async () => [shapeData];
            selection.setSelectedShapes = () => 1;

            await handler.pointerDown(view, createPointerEvent({ pointerId: 1 }));
            await handler.pointerMove(view, createPointerEvent({ pointerId: 1, buttons: 1 }));
            await handler.pointerUp(view, createPointerEvent({ pointerId: 1 }));

            expect(successCalled).toBe(false);
        });

        test("should pass the current selection to canFinish", async () => {
            const controller = new AsyncController();
            const { handler, view, selection } = setupSubshapeSelectionHandler({
                multiMode: true,
                controller,
            });

            const selected = [createVisualShapeData()];
            selection.getSelectedShapes = () => selected;

            let received: VisualShapeData[] | undefined;
            handler.canFinish = (shapes) => {
                received = shapes;
                return false;
            };

            const shapeData = createVisualShapeData();
            view.detectShapes = async () => [shapeData];
            selection.setSelectedShapes = () => 1;

            await handler.pointerDown(view, createPointerEvent({ pointerId: 1 }));
            await handler.pointerMove(view, createPointerEvent({ pointerId: 1, buttons: 1 }));
            await handler.pointerUp(view, createPointerEvent({ pointerId: 1 }));

            expect(received).toBe(selected);
        });
    });

    describe("pointerOut", () => {
        test("should clean highlights and reset mouse state on primary pointer out", async () => {
            const { handler, view, removeCalls } = setupSubshapeSelectionHandler();

            const shapeData = createVisualShapeData();
            (handler as any)._highlights = [shapeData];
            (handler as any).mouse.isDown = true;

            handler.pointerOut!(view, createPointerEvent({ isPrimary: true, pointerId: 1 }));

            expect((handler as any).mouse.isDown).toBe(false);
            expect(removeCalls).toHaveLength(1);
        });
    });

    describe("keyDown", () => {
        test("should cancel on Escape via controller", async () => {
            const controller = new AsyncController();
            let cancelled = false;
            controller.onCancelled(() => {
                cancelled = true;
            });

            const { handler, view } = setupSubshapeSelectionHandler({ controller });

            handler.keyDown(view, { key: "Escape", preventDefault: () => {} } as KeyboardEvent);
            expect(cancelled).toBe(true);
        });

        test("should clear selection on Escape without controller", async () => {
            const { handler, view, selection } = setupSubshapeSelectionHandler();

            let cleared = false;
            selection.clearSelection = () => {
                cleared = true;
            };

            handler.keyDown(view, { key: "Escape", preventDefault: () => {} } as KeyboardEvent);
            expect(cleared).toBe(true);
        });

        test("should cycle highlight on Tab", async () => {
            const { handler, view, addCalls } = setupSubshapeSelectionHandler();

            const shape1 = createVisualShapeData();
            const shape2 = createVisualShapeData();
            (handler as any)._detectAtMouse = [shape1, shape2];

            addCalls.length = 0;
            handler.keyDown(view, { key: "Tab", preventDefault: () => {} } as KeyboardEvent);

            expect(addCalls).toHaveLength(1);
            expect(addCalls[0].shape).toBe(shape2.owner);
        });

        test("should complete on Enter and call controller.success", async () => {
            const controller = new AsyncController();
            let completed = false;
            controller.onCompleted(() => {
                completed = true;
            });

            const { handler, view } = setupSubshapeSelectionHandler({ controller });

            handler.keyDown(view, {
                key: "Enter",
                preventDefault: () => {},
                stopImmediatePropagation: () => {},
            } as KeyboardEvent);

            expect(completed).toBe(true);
        });
    });

    describe("dispose", () => {
        test("should only dispose once", async () => {
            const { handler } = setupSubshapeSelectionHandler();
            const disposeInternalSpy = rs.spyOn(handler as any, "disposeInternal");

            handler.dispose();
            handler.dispose(); // second call should be a no-op

            expect(disposeInternalSpy).toHaveBeenCalledTimes(1);
        });
    });

    describe("integration: rectangle selection", () => {
        test("should use rect detection when mouse is dragged", async () => {
            const { handler, view, addCalls } = setupSubshapeSelectionHandler({ multiMode: true });

            const shapeData = createVisualShapeData();
            const detectRect = rs.fn(async () => [shapeData]);
            view.detectShapesRect = detectRect;

            // pointerDown at (100, 100)
            await handler.pointerDown(
                view,
                createPointerEvent({ pointerId: 1, offsetX: 100, offsetY: 100, clientX: 150, clientY: 150 }),
            );

            // pointerMove far away — should trigger rect detection (>3px threshold)
            await handler.pointerMove(
                view,
                createPointerEvent({
                    pointerId: 1,
                    offsetX: 200,
                    offsetY: 200,
                    clientX: 250,
                    clientY: 250,
                    buttons: 1,
                }),
            );

            expect(detectRect).not.toHaveBeenCalled();
            expect(addCalls).toHaveLength(0);
            expect((handler as any).rect.element.style.display).toBe("block");

            await handler.pointerUp(
                view,
                createPointerEvent({
                    pointerId: 1,
                    offsetX: 200,
                    offsetY: 200,
                    clientX: 250,
                    clientY: 250,
                    buttons: 0,
                }),
            );

            expect(detectRect).toHaveBeenCalledTimes(1);
            expect(addCalls).toHaveLength(1);
            expect(addCalls[0].shape).toBe(shapeData.owner);
        });

        test("previews the latest rectangle after a debounce without waiting for release", async () => {
            rs.useFakeTimers();
            const { handler, view, addCalls } = setupSubshapeSelectionHandler({ multiMode: true });
            const shapeData = createVisualShapeData();
            const detectRect = rs.fn(async () => [shapeData]);
            view.detectShapesRect = detectRect;
            const event = (x: number, y: number, buttons = 1) =>
                createPointerEvent({ pointerId: 1, offsetX: x, offsetY: y, clientX: x, clientY: y, buttons });
            try {
                await handler.pointerDown(view, event(100, 100, 0));
                await handler.pointerMove(view, event(200, 200));
                await handler.pointerMove(view, event(220, 210));
                expect(detectRect).not.toHaveBeenCalled();

                await rs.advanceTimersByTimeAsync(99);
                expect(detectRect).not.toHaveBeenCalled();
                await rs.advanceTimersByTimeAsync(1);

                expect(detectRect).toHaveBeenCalledTimes(1);
                expect(detectRect.mock.calls[0].slice(3, 5)).toEqual([220, 210]);
                expect(addCalls).toHaveLength(1);
                expect((handler as any).rect.element.style.display).toBe("block");

                await handler.pointerUp(view, event(220, 210, 0));
                expect(detectRect).toHaveBeenCalledTimes(1);
            } finally {
                handler.dispose();
                rs.useRealTimers();
            }
        });
    });

    describe("integration: complete subshape selection flow", () => {
        test("should select a subshape (face) from click to release", async () => {
            const { handler, view, selection } = setupSubshapeSelectionHandler({
                shapeType: ShapeTypes.face,
            });

            const shapeData = createVisualShapeData({ indexes: [0] });
            view.detectShapes = async () => [shapeData];

            let selectedShapes: VisualShapeData[] = [];
            let passedState: number | undefined;
            selection.setSelectedShapes = (shapes, state) => {
                selectedShapes = shapes;
                passedState = state;
                return shapes.length;
            };

            // Full interaction
            await handler.pointerDown(view, createPointerEvent({ pointerId: 1, offsetX: 50, offsetY: 50 }));
            await handler.pointerMove(
                view,
                createPointerEvent({ pointerId: 1, offsetX: 50, offsetY: 50, buttons: 1 }),
            );
            await handler.pointerUp(view, createPointerEvent({ pointerId: 1 }));

            expect(selectedShapes).toHaveLength(1);
            expect(selectedShapes[0]).toBe(shapeData);
            expect(passedState).toBe(VisualStates.edgeSelected);
        });
    });
});
