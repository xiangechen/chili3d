// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    Config,
    defaultFontService,
    EditableShapeNode,
    type INode,
    type ISubShape,
    type IView,
    Logger,
    Plane,
    SectionPlaneNode,
    ShapeTypes,
    type VisualShapeData,
    XYZ,
} from "@chili3d/core";
import { MockShape, TestDocument } from "@chili3d/core/test-utils";
import type { WebModel } from "../lib/ginger_web";
import type { GingerCpuPicker } from "../src/cpuPicker";
import type { GingerSharedContext, SelectionRenderResult } from "../src/sharedContext";
import { GingerView } from "../src/view";
import style from "../src/view.module.css";
import { GingerVisualContext } from "../src/visualContext";
import type { GingerVisualObject } from "../src/visualObject";

async function flushMicrotasks(): Promise<void> {
    for (let index = 0; index < 8; index++) await Promise.resolve();
}

function createShared(context: GingerVisualContext) {
    const state = { displaySettingsSignature: "theme-a", highlightRevision: 0 };
    const calls = {
        register: rs.fn((_view: GingerView) => {}),
        attach: rs.fn((_view: GingerView) => {}),
        close: rs.fn((_view: GingerView) => {}),
        noteCameraMotion: rs.fn(() => {}),
        enqueue: rs.fn((_view: GingerView, _isCurrent?: () => boolean) => Promise.resolve(true)),
        enqueueSelection: rs.fn(
            (_view: GingerView): Promise<SelectionRenderResult> => Promise.resolve("overlay"),
        ),
        pickCandidates: rs.fn(
            async (
                _view: GingerView,
                _x: number,
                _y: number,
                _radius: number,
            ): Promise<ReadonlySet<string> | undefined> => undefined,
        ),
    };
    const shared = {
        ...calls,
        get displaySettingsSignature() {
            return state.displaySettingsSignature;
        },
        get highlightRevision() {
            return state.highlightRevision;
        },
        get flushedTransientRevision() {
            return context.transientRevision;
        },
    } as unknown as GingerSharedContext;
    return { shared, calls, state };
}

/// A real `GingerView` stack: a real document, visual context and view, with only the shared
/// device-level context faked (there is no WebGPU device in a unit test).
function createScene() {
    const document = new TestDocument();
    const views = document.application.views as unknown as IView[] & {
        remove?: (view: IView) => void;
    };
    if (typeof views.remove !== "function") {
        views.remove = (view: IView) => {
            const index = views.indexOf(view);
            if (index >= 0) views.splice(index, 1);
        };
    }
    const context = new GingerVisualContext(document);
    const { shared, calls, state } = createShared(context);
    return {
        document,
        context,
        calls,
        state,
        createView: (name = "view") => new GingerView(document, name, Plane.XY, context, shared),
    };
}

function addSolid(context: GingerVisualContext, document: TestDocument, size = 1, referenceGeometry = false) {
    const solid = new MockShape({ id: "solid" });
    const face = Object.assign(new MockShape({ id: "face", shapeType: ShapeTypes.face }), {
        index: 0,
        parent: solid,
    }) as unknown as ISubShape;
    Object.defineProperty(solid, "mesh", {
        value: {
            faces: {
                position: new Float32Array([0, 0, 0, size, 0, 0, 0, size, 0]),
                normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
                uv: new Float32Array([0, 0, 1, 0, 0, 1]),
                index: new Uint32Array([0, 1, 2]),
                range: [{ start: 0, count: 3, shape: face }],
                groups: [],
            },
            edges: undefined,
            vertexs: undefined,
        },
    });
    const node = new EditableShapeNode({ document, name: "solid", shape: solid });
    if (referenceGeometry) Object.defineProperty(node, "isReferenceGeometry", { value: true });
    context.addNode([node]);
    return node;
}

function addPoint(context: GingerVisualContext, document: TestDocument) {
    const shape = new MockShape({ id: "point", shapeType: ShapeTypes.vertex });
    const vertex = Object.assign(new MockShape({ id: "point-vertex", shapeType: ShapeTypes.vertex }), {
        index: 0,
        parent: shape,
    }) as unknown as ISubShape;
    Object.defineProperty(shape, "mesh", {
        value: {
            faces: undefined,
            edges: undefined,
            vertexs: {
                position: new Float32Array([5, 5, 0]),
                range: [{ start: 0, count: 1, shape: vertex }],
                size: 3,
            },
        },
    });
    const node = new EditableShapeNode({ document, name: "point", shape });
    context.addNode([node]);
    return node;
}

function candidateScene(pixelRatio = 1) {
    const scene = createScene();
    const node = addSolid(scene.context, scene.document);
    const view = scene.createView();
    rs.stubGlobal("devicePixelRatio", pixelRatio);
    rs.stubGlobal("requestAnimationFrame", (_callback: FrameRequestCallback) => 1);
    const host = document.createElement("div");
    Object.defineProperty(host, "clientWidth", { value: 200 });
    Object.defineProperty(host, "clientHeight", { value: 100 });
    view.setDom(host);
    view.assignRenderer({} as WebModel, 0);
    view.preparePicking();
    const picker = (view as unknown as { cpuPicker: GingerCpuPicker }).cpuPicker;
    const pick = rs.spyOn(picker, "pick").mockReturnValue([]);
    return {
        ...scene,
        node,
        view,
        pick,
        dispose() {
            pick.mockRestore();
            view.close();
            scene.context.dispose();
            rs.unstubAllGlobals();
        },
    };
}

describe("GingerView", () => {
    test("constructs, mounts its canvas, renders on update and releases on close", async () => {
        const scene = createScene();
        const view = scene.createView();
        const frames: FrameRequestCallback[] = [];
        rs.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
            frames.push(callback);
            return frames.length;
        });
        try {
            const host = document.createElement("div");
            view.setDom(host);
            expect(view.canvasElement?.parentElement).toBe(host);

            // `setDom`'s resize may already have scheduled a frame; run it so `frameRequested` is
            // clear and the frame accounting below starts from zero.
            for (const callback of frames.splice(0)) callback(0);
            await flushMicrotasks();
            scene.calls.enqueue.mockClear();
            frames.length = 0;
            scene.context.touchTransient();
            view.update();
            expect(frames).toHaveLength(1);
            frames.shift()!(0);
            await flushMicrotasks();
            expect(scene.calls.enqueueSelection).toHaveBeenCalledTimes(1);
            expect(scene.calls.enqueueSelection.mock.calls[0][0]).toBe(view);
            expect(scene.calls.enqueue).not.toHaveBeenCalled();
        } finally {
            rs.unstubAllGlobals();
        }

        expect(view.isClosed).toBe(false);
        view.close();
        expect(view.isClosed).toBe(true);
        expect(scene.calls.close).toHaveBeenCalledWith(view);
        expect(view.canvasElement?.isConnected).toBe(false);
        scene.context.dispose();
    });

    test("routes selection and transient changes independently and display changes to a full frame", async () => {
        const scene = createScene();
        const view = scene.createView();
        addSolid(scene.context, scene.document);
        const frames: FrameRequestCallback[] = [];
        rs.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
            frames.push(callback);
            return frames.length;
        });
        try {
            const host = document.createElement("div");
            Object.defineProperty(host, "clientWidth", { value: 200 });
            Object.defineProperty(host, "clientHeight", { value: 200 });
            view.setDom(host);
            for (const callback of frames.splice(0)) callback(0);
            await flushMicrotasks();
            scene.calls.enqueue.mockClear();

            view.update();
            expect(frames).toHaveLength(0);
            expect(scene.calls.enqueueSelection).not.toHaveBeenCalled();
            expect(scene.calls.enqueue).not.toHaveBeenCalled();

            scene.state.highlightRevision++;
            view.update();
            frames.shift()!(0);
            await flushMicrotasks();
            expect(scene.calls.enqueueSelection).toHaveBeenCalledTimes(1);
            expect(scene.calls.enqueue).not.toHaveBeenCalled();

            scene.state.highlightRevision++;
            view.update();
            frames.shift()!(0);
            await flushMicrotasks();
            expect(scene.calls.enqueueSelection).toHaveBeenCalledTimes(2);
            expect(scene.calls.enqueue).not.toHaveBeenCalled();

            scene.state.displaySettingsSignature = "theme-b";
            view.update();
            frames.shift()!(0);
            await flushMicrotasks();
            expect(scene.calls.enqueue).toHaveBeenCalledTimes(1);

            scene.calls.enqueue.mockImplementationOnce(async () => {
                (scene.context as unknown as { flagChanges: Set<unknown> }).flagChanges.clear();
                return true;
            });
            scene.context.setFacesVisible(false);
            expect(scene.context.hasPendingDisplayChanges).toBe(true);
            view.update();
            frames.shift()!(0);
            await flushMicrotasks();
            expect(scene.calls.enqueue).toHaveBeenCalledTimes(2);

            scene.context.touchTransient();
            view.update();
            frames.shift()!(0);
            await flushMicrotasks();
            expect(scene.calls.enqueue).toHaveBeenCalledTimes(2);
            expect(scene.calls.enqueueSelection).toHaveBeenCalledTimes(3);

            scene.state.highlightRevision++;
            scene.calls.enqueueSelection.mockImplementationOnce(async () => {
                scene.context.touchTransient();
                return "full";
            });
            view.update();
            frames.shift()!(0);
            await flushMicrotasks();
            const internals = view as unknown as { lastFullSignature: string; fullSignature(): string };
            expect(internals.lastFullSignature).toBe(internals.fullSignature());
        } finally {
            rs.unstubAllGlobals();
            view.close();
            scene.context.dispose();
        }
    });

    test("starts a fit animation from an otherwise unchanged settled frame", async () => {
        const scene = createScene();
        const view = scene.createView();
        addSolid(scene.context, scene.document);
        scene.document.selection.getSelectedNodes = () => [];
        const frames: FrameRequestCallback[] = [];
        rs.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
            frames.push(callback);
            return frames.length;
        });
        try {
            const host = document.createElement("div");
            view.setDom(host);
            for (const callback of frames.splice(0)) callback(0);
            await flushMicrotasks();
            scene.calls.enqueue.mockClear();

            view.cameraController.fitContent({ duration: 400 });
            view.update();
            expect(frames).toHaveLength(1);

            frames.shift()?.(0);
            await flushMicrotasks();
            expect(scene.calls.enqueue).toHaveBeenCalledTimes(1);
            expect(frames).toHaveLength(1);
        } finally {
            rs.unstubAllGlobals();
            view.close();
            scene.context.dispose();
        }
    });

    test("fitContent frames the document's editing nodes before the selection", () => {
        const scene = createScene();
        const selected = addSolid(scene.context, scene.document);
        const edited = addSolid(scene.context, scene.document, 100);
        scene.document.selection.getSelectedNodes = () => [selected];
        scene.document.editingNodes = [edited];
        const view = scene.createView();
        try {
            view.cameraController.fitContent({ duration: 0, aspect: 1 });

            // The 100-size edited body, not the selected 1-size one.
            const radius = Math.sqrt(2 * 100 * 100) / 2;
            const expectedDistance = radius / Math.sin((25 * Math.PI) / 180);
            expect(
                view.cameraController.cameraPosition.distanceTo(view.cameraController.cameraTarget),
            ).toBeCloseTo(expectedDistance);
        } finally {
            view.close();
            scene.context.dispose();
        }
    });

    test("fitContent names explicit nodes over the document's editing nodes", () => {
        const scene = createScene();
        const edited = addSolid(scene.context, scene.document, 1);
        const named = addSolid(scene.context, scene.document, 100);
        scene.document.selection.getSelectedNodes = () => [];
        scene.document.editingNodes = [edited];
        const view = scene.createView();
        try {
            view.cameraController.fitContent({ duration: 0, aspect: 1, nodes: [named] });

            const radius = Math.sqrt(2 * 100 * 100) / 2;
            const expectedDistance = radius / Math.sin((25 * Math.PI) / 180);
            expect(
                view.cameraController.cameraPosition.distanceTo(view.cameraController.cameraTarget),
            ).toBeCloseTo(expectedDistance);
        } finally {
            view.close();
            scene.context.dispose();
        }
    });

    test("fitContent treats an empty nodes list as unspecified", () => {
        const scene = createScene();
        const edited = addSolid(scene.context, scene.document, 1);
        addSolid(scene.context, scene.document, 1000); // on screen, but not the target
        scene.document.selection.getSelectedNodes = () => [];
        scene.document.editingNodes = [edited];
        const view = scene.createView();
        try {
            view.cameraController.fitContent({ duration: 0, aspect: 1, nodes: [] });

            // The session's 1-size body, not the 1000-size body the scene fallback would take.
            const radius = Math.sqrt(2) / 2;
            const expectedDistance = radius / Math.sin((25 * Math.PI) / 180);
            expect(
                view.cameraController.cameraPosition.distanceTo(view.cameraController.cameraTarget),
            ).toBeCloseTo(expectedDistance);
        } finally {
            view.close();
            scene.context.dispose();
        }
    });

    test("fitContent ignores reference geometry when framing the scene", () => {
        const scene = createScene();
        addSolid(scene.context, scene.document, 1);
        addSolid(scene.context, scene.document, 1000, true);
        scene.document.selection.getSelectedNodes = () => [];
        const view = scene.createView();
        try {
            view.cameraController.fitContent({ duration: 0, aspect: 1 });

            const radius = Math.sqrt(2) / 2;
            const expectedDistance = radius / Math.sin((25 * Math.PI) / 180);
            expect(
                view.cameraController.cameraPosition.distanceTo(view.cameraController.cameraTarget),
            ).toBeCloseTo(expectedDistance);
        } finally {
            view.close();
            scene.context.dispose();
        }
    });

    test("fitContent frames the empty stand-in when only reference geometry is visible", () => {
        const scene = createScene();
        addSolid(scene.context, scene.document, 1000, true);
        scene.document.selection.getSelectedNodes = () => [];
        const view = scene.createView();
        try {
            view.cameraController.fitContent({ duration: 0, aspect: 1 });

            const expectedDistance = 800 / Math.sin((25 * Math.PI) / 180);
            expect(
                view.cameraController.cameraPosition.distanceTo(view.cameraController.cameraTarget),
            ).toBeCloseTo(expectedDistance);
        } finally {
            view.close();
            scene.context.dispose();
        }
    });

    test("fitContent falls back to the scene when the target has no visual", () => {
        const scene = createScene();
        addSolid(scene.context, scene.document, 100);
        scene.document.selection.getSelectedNodes = () => [];
        scene.document.editingNodes = [{ id: "ghost" } as unknown as INode];
        const view = scene.createView();
        try {
            view.cameraController.fitContent({ duration: 0, aspect: 1 });

            const radius = Math.sqrt(2 * 100 * 100) / 2;
            const expectedDistance = radius / Math.sin((25 * Math.PI) / 180);
            expect(
                view.cameraController.cameraPosition.distanceTo(view.cameraController.cameraTarget),
            ).toBeCloseTo(expectedDistance);
        } finally {
            view.close();
            scene.context.dispose();
        }
    });

    test("picks a section frame as its node for viewport double-click activation", async () => {
        const ensureLoaded = rs.spyOn(defaultFontService, "ensureLoaded").mockImplementation(() => {});
        const scene = createScene();
        const node = new SectionPlaneNode({ document: scene.document, name: "Section", plane: Plane.XY });
        scene.document.modelManager.addNode(node);
        const view = scene.createView();
        try {
            const host = document.createElement("div");
            Object.defineProperty(host, "clientWidth", { value: 200 });
            Object.defineProperty(host, "clientHeight", { value: 200 });
            view.setDom(host);
            view.cameraController.lookAt(new XYZ(0, 0, 1000), XYZ.zero, XYZ.unitY);
            const point = view.worldToScreen(new XYZ(50, 0, 0));

            const detected = await view.detectVisual(point.x, point.y);

            expect(detected).toHaveLength(1);
            expect(scene.context.getNode(detected[0])).toBe(node);
            expect(scene.context.getVisual(node)).toBe(detected[0]);
        } finally {
            ensureLoaded.mockRestore();
            view.close();
            scene.context.dispose();
        }
    });

    test("htmlText anchors the label using HtmlTextOptions.center", () => {
        const scene = createScene();
        const view = scene.createView();
        const host = document.createElement("div");
        view.setDom(host);

        view.htmlText("default", XYZ.zero, { hideDelete: true });
        expect(host.querySelector(`.${style.htmlText}`)).not.toBeNull();

        view.htmlText("centered", XYZ.zero, { hideDelete: true, className: "centered" });
        view.htmlText("above", XYZ.zero, {
            hideDelete: true,
            className: "above",
            center: { x: 0.5, y: 0 },
        });
        view.htmlText("badge", XYZ.zero, {
            hideDelete: true,
            className: "badge",
            center: { x: 0.5, y: 1.4 },
        });

        const centered = host.querySelector(".centered") as HTMLElement | null;
        const above = host.querySelector(".above") as HTMLElement | null;
        const badge = host.querySelector(".badge") as HTMLElement | null;
        expect(centered).not.toBeNull();
        expect(above).not.toBeNull();
        expect(badge).not.toBeNull();
        // Same convention as Three's CSS2DObject.center.
        expect(centered!.style.transform).toBe("translate(-50%,-50%)");
        expect(above!.style.transform).toBe("translate(-50%,0%)");
        expect(badge!.style.transform).toBe("translate(-50%,-140%)");

        view.close();
        scene.context.dispose();
    });

    test("picking still runs when the frame render fails", async () => {
        const scene = createScene();
        addSolid(scene.context, scene.document);
        const view = scene.createView();
        scene.calls.enqueue.mockImplementation(async () => {
            throw new Error("Device lost");
        });

        // The CPU picker is renderer-independent; a failed frame must not reject the pick. This ray
        // misses the triangle at the origin, so an empty result proves the pick completed.
        await expect(view.detectShapes(ShapeTypes.face, 0, 0)).resolves.toEqual([]);
        expect(scene.calls.enqueue).toHaveBeenCalledTimes(1);

        view.close();
        scene.context.dispose();
    });

    test("prepared CPU geometry picks without a GPU frame and waits again after geometry changes", async () => {
        const scene = createScene();
        addSolid(scene.context, scene.document);
        const view = scene.createView();
        view.preparePicking();
        scene.calls.enqueue.mockClear();

        await expect(view.detectShapes(ShapeTypes.face, 0, 0)).resolves.toEqual([]);
        await expect(view.detectShapes(ShapeTypes.face, 0, 0)).resolves.toEqual([]);
        expect(scene.calls.enqueue).not.toHaveBeenCalled();

        addSolid(scene.context, scene.document);
        await expect(view.detectShapes(ShapeTypes.face, 0, 0)).resolves.toEqual([]);
        expect(scene.calls.enqueue).toHaveBeenCalledTimes(1);

        view.close();
        scene.context.dispose();
    });

    test("a queued frame reports itself superseded once a newer frame is queued", async () => {
        const scene = createScene();
        const view = scene.createView();
        const frames: FrameRequestCallback[] = [];
        rs.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
            frames.push(callback);
            return frames.length;
        });
        const queued: { isCurrent?: () => boolean; resolve: (drawn: boolean) => void }[] = [];
        scene.calls.enqueue.mockImplementation(
            (_view: GingerView, isCurrent?: () => boolean) =>
                new Promise<boolean>((resolve) => queued.push({ isCurrent, resolve })),
        );
        try {
            const host = document.createElement("div");
            view.setDom(host);
            for (const callback of frames.splice(0)) callback(0);
            await flushMicrotasks();
            queued.length = 0;

            view.update(true);
            frames.shift()!(0);
            await flushMicrotasks();
            view.update(true);
            frames.shift()!(0);
            await flushMicrotasks();

            expect(queued).toHaveLength(2);
            // The first frame would draw a camera/scene state the second one already replaced.
            expect(queued[0].isCurrent?.()).toBe(false);
            expect(queued[1].isCurrent?.()).toBe(true);
            queued[0].resolve(false);
            queued[1].resolve(true);
            await flushMicrotasks();
        } finally {
            rs.unstubAllGlobals();
        }
        view.close();
        scene.context.dispose();
    });

    test("retries a failed frame once instead of dropping it", async () => {
        const scene = createScene();
        const view = scene.createView();
        let attempts = 0;
        const frames: FrameRequestCallback[] = [];
        rs.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
            frames.push(callback);
            return frames.length;
        });
        try {
            const host = document.createElement("div");
            view.setDom(host);
            // Drain the frame `setDom`'s resize scheduled before the failing renderer is installed.
            for (const callback of frames.splice(0)) callback(0);
            await flushMicrotasks();
            frames.length = 0;
            scene.calls.enqueue.mockImplementation(async () => {
                if (++attempts === 1) throw new Error("Device lost");
                return true;
            });

            view.update(true);
            expect(frames).toHaveLength(1);
            frames.shift()!(0);
            await flushMicrotasks();
            expect(attempts).toBe(1);
            // The failed frame schedules its own retry; without that the frame is lost until some
            // unrelated edit happens to call update().
            expect(frames).toHaveLength(1);

            frames.shift()!(0);
            await flushMicrotasks();
            expect(attempts).toBe(2);

            // A failure that persists stops after the single retry rather than spinning.
            scene.calls.enqueue.mockImplementation(async () => {
                throw new Error("Device is still lost");
            });
            view.update(true);
            frames.shift()!(0);
            await flushMicrotasks();
            expect(frames).toHaveLength(1);
            frames.shift()!(0);
            await flushMicrotasks();
            expect(frames).toHaveLength(0);
        } finally {
            rs.unstubAllGlobals();
        }
        view.close();
        scene.context.dispose();
    });

    test("a successful pick render clears the retry latch so a later failure still retries", async () => {
        const scene = createScene();
        // A visual makes picking wait on a frame (`readyGeneration`), so the pick really renders.
        addSolid(scene.context, scene.document);
        const view = scene.createView();
        const frames: FrameRequestCallback[] = [];
        rs.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
            frames.push(callback);
            return frames.length;
        });
        try {
            const host = document.createElement("div");
            // A real layout size: `rayAt` divides by the viewport, and Happy-DOM reports 0 for a
            // detached element.
            Object.defineProperty(host, "clientWidth", { value: 200 });
            Object.defineProperty(host, "clientHeight", { value: 200 });
            view.setDom(host);
            for (const callback of frames.splice(0)) callback(0);
            await flushMicrotasks();
            frames.length = 0;

            let attempts = 0;
            scene.calls.enqueue.mockImplementation(async () => {
                if (++attempts === 1) throw new Error("Device lost");
                return true;
            });

            // The first update-initiated frame fails and schedules its single retry.
            view.update(true);
            frames.shift()!(0);
            await flushMicrotasks();
            expect(attempts).toBe(1);
            expect(frames).toHaveLength(1);

            // A pick renders successfully before that retry frame runs; it must clear the latch.
            await view.detectShapes(ShapeTypes.face, 0, 0);
            expect(attempts).toBe(2);

            // The pending retry frame now fails: without the pick's reset it would be denied its retry.
            scene.calls.enqueue.mockImplementation(async () => {
                attempts++;
                throw new Error("Device is still lost");
            });
            frames.shift()!(0);
            await flushMicrotasks();
            expect(attempts).toBe(3);
            expect(frames).toHaveLength(1);
        } finally {
            rs.unstubAllGlobals();
        }
        view.close();
        scene.context.dispose();
    });

    test("mode is document-wide because one document has one renderer, and every view reports it", () => {
        const scene = createScene();
        const first = scene.createView("first");
        const second = scene.createView("second");
        const firstEvents: string[] = [];
        first.onPropertyChanged((property) => firstEvents.push(String(property)));
        const firstUpdate = rs.spyOn(first, "update");

        expect(first.mode).toBe("solidAndWireframe");
        second.mode = "wireframe";

        // The engine's instance flags are device-wide, so claiming per-view modes would be a lie:
        // both views render wireframe and both report it.
        expect(scene.context.viewMode).toBe("wireframe");
        expect(first.mode).toBe("wireframe");
        expect(second.mode).toBe("wireframe");
        // The other view's menu is bound to its own "mode" event, so it must be notified.
        expect(firstEvents).toEqual(["mode"]);
        expect(firstUpdate).toHaveBeenCalled();

        first.close();
        second.close();
        scene.context.dispose();
    });

    test("pixelRatio follows the device scale, except while capturing an image", () => {
        const scene = createScene();
        const view = scene.createView();
        rs.stubGlobal("devicePixelRatio", 2);
        try {
            expect(view.pixelRatio()).toBe(2);
            // Offscreen capture renders at ratio 1 (Three does the same for render targets), so the
            // transient point sizes must use that ratio while the capture is in progress.
            const restore = view.beginImageCapture(400, 400);
            try {
                expect(view.pixelRatio()).toBe(1);
            } finally {
                restore();
            }
            expect(view.pixelRatio()).toBe(2);
        } finally {
            rs.unstubAllGlobals();
        }
        view.close();
        scene.context.dispose();
    });
});

describe("GingerView GPU pick candidates", () => {
    test("converts CSS coordinates with the canvas ratio instead of the line-width ratio", async () => {
        const scene = candidateScene(1.5);
        try {
            await scene.view.detectShapes(ShapeTypes.shape, 100, 50);

            expect(scene.calls.pickCandidates).toHaveBeenCalledWith(
                scene.view,
                150,
                75,
                Math.ceil(Config.instance.SnapDistance * 1.5),
            );
        } finally {
            scene.dispose();
        }
    });

    test("queries CPU ray candidates directly in a large scene", async () => {
        const scene = candidateScene();
        const picker = (scene.view as unknown as { cpuPicker: GingerCpuPicker }).cpuPicker;
        const rayCandidates = rs.spyOn(picker, "rayCandidates").mockReturnValue([]);
        Object.defineProperty(scene.context, "shapeCount", { value: 5000, configurable: true });
        try {
            await scene.view.detectShapes(ShapeTypes.shape, 10, 10);

            expect(rayCandidates).toHaveBeenCalledOnce();
            expect(scene.calls.pickCandidates).not.toHaveBeenCalled();
            expect(scene.pick.mock.calls[0][5]?.candidateEntities).toEqual([]);
            expect(scene.pick.mock.calls[0][5]?.candidateEntityIds).toBeUndefined();
        } finally {
            delete (scene.context as unknown as { shapeCount?: number }).shapeCount;
            rayCandidates.mockRestore();
            scene.dispose();
        }
    });

    test("queries CPU ray candidates even when the GPU query cannot be used", async () => {
        const scene = candidateScene();
        const picker = (scene.view as unknown as { cpuPicker: GingerCpuPicker }).cpuPicker;
        const rayCandidates = rs.spyOn(picker, "rayCandidates").mockReturnValue([]);
        Object.defineProperty(scene.context, "shapeCount", { value: 5000, configurable: true });
        scene.context.setNodeOnTop([scene.node], true);
        try {
            expect(scene.context.supportsGpuPickCandidates()).toBe(false);
            await scene.view.detectShapes(ShapeTypes.shape, 10, 10);

            expect(rayCandidates).toHaveBeenCalledOnce();
            expect(scene.calls.pickCandidates).not.toHaveBeenCalled();
            expect(scene.pick.mock.calls[0][5]?.candidateEntities).toEqual([]);
        } finally {
            delete (scene.context as unknown as { shapeCount?: number }).shapeCount;
            rayCandidates.mockRestore();
            scene.dispose();
        }
    });

    test("keeps GPU candidates when a large-scene ray exceeds the CPU budget", async () => {
        const scene = candidateScene();
        const picker = (scene.view as unknown as { cpuPicker: GingerCpuPicker }).cpuPicker;
        const rayCandidates = rs.spyOn(picker, "rayCandidates").mockReturnValue(new Array(4097));
        scene.calls.pickCandidates.mockResolvedValue(new Set(["solid"]));
        Object.defineProperty(scene.context, "shapeCount", { value: 5000, configurable: true });
        try {
            await scene.view.detectShapes(ShapeTypes.shape, 10, 10);

            expect(rayCandidates).toHaveBeenCalledOnce();
            expect(scene.calls.pickCandidates).toHaveBeenCalledOnce();
            expect(scene.pick.mock.calls[0][5]?.candidateEntityIds).toEqual(new Set(["solid"]));
        } finally {
            delete (scene.context as unknown as { shapeCount?: number }).shapeCount;
            rayCandidates.mockRestore();
            scene.dispose();
        }
    });

    test("drops CPU ray candidates read before a pick-revision bump", async () => {
        const scene = candidateScene();
        const picker = (scene.view as unknown as { cpuPicker: GingerCpuPicker }).cpuPicker;
        const context = scene.context;
        const revision = context.pickRevision;
        const rayCandidates = rs.spyOn(picker, "rayCandidates").mockImplementation(() => {
            // The scene moves between the ray read and the pick; the entity objects belong to the old
            // revision (a removed node's entity), so the picker must fall back to its own BVH ray.
            Object.defineProperty(context, "pickRevision", { value: revision + 1, configurable: true });
            return [];
        });
        Object.defineProperty(context, "shapeCount", { value: 5000, configurable: true });
        try {
            await scene.view.detectShapes(ShapeTypes.shape, 10, 10);

            expect(rayCandidates).toHaveBeenCalledOnce();
            expect(scene.pick.mock.calls[0][5]?.candidateEntities).toBeUndefined();
        } finally {
            delete (context as unknown as { shapeCount?: number }).shapeCount;
            delete (context as unknown as { pickRevision?: number }).pickRevision;
            rayCandidates.mockRestore();
            scene.dispose();
        }
    });

    test("bypasses candidates for shape and node filters", async () => {
        const scene = candidateScene();
        const shapeFilter = { allow: () => true };
        const nodeFilter = { allow: () => true };
        scene.calls.pickCandidates.mockResolvedValue(new Set(["solid"]));
        try {
            await scene.view.detectShapes(ShapeTypes.shape, 10, 10, shapeFilter, nodeFilter);

            expect(scene.calls.pickCandidates).not.toHaveBeenCalled();
            const filters = scene.pick.mock.calls[0][5];
            expect(filters?.candidateEntityIds).toBeUndefined();
            expect(filters?.shapeFilter).toBe(shapeFilter);
            expect(filters?.nodeFilter).toBe(nodeFilter);
        } finally {
            scene.dispose();
        }
    });

    test("falls back to CPU picking when the candidate set is empty", async () => {
        const scene = candidateScene();
        const hit = {} as VisualShapeData;
        scene.calls.pickCandidates.mockResolvedValue(new Set());
        scene.pick.mockReturnValue([hit]);
        try {
            await expect(scene.view.detectShapes(ShapeTypes.shape, 10, 10)).resolves.toEqual([hit]);
            expect(scene.pick.mock.calls[0][5]?.candidateEntityIds).toBeUndefined();
        } finally {
            scene.dispose();
        }
    });

    test("falls back to CPU picking when the candidate query fails", async () => {
        const scene = candidateScene();
        const hit = {} as VisualShapeData;
        const error = new Error("Device lost");
        const debug = rs.spyOn(Logger, "debug").mockImplementation(() => {});
        scene.calls.pickCandidates.mockRejectedValue(error);
        scene.pick.mockReturnValue([hit]);
        try {
            await expect(scene.view.detectShapes(ShapeTypes.shape, 10, 10)).resolves.toEqual([hit]);
            expect(scene.pick.mock.calls[0][5]?.candidateEntityIds).toBeUndefined();
            expect(debug).toHaveBeenCalledWith(
                "Ginger pick candidate query failed; falling back to CPU picking",
                error,
            );
        } finally {
            debug.mockRestore();
            scene.dispose();
        }
    });

    test("discards stale candidates after an update instead of returning them", async () => {
        const scene = candidateScene();
        const hit = {} as VisualShapeData;
        let resolveCandidates!: (value: ReadonlySet<string> | undefined) => void;
        scene.calls.pickCandidates.mockImplementationOnce(
            async (_view: GingerView, _x: number, _y: number, _radius: number) =>
                new Promise<ReadonlySet<string> | undefined>((resolve) => {
                    resolveCandidates = resolve;
                }),
        );
        scene.pick.mockReturnValue([hit]);
        try {
            const pending = scene.view.detectShapes(ShapeTypes.shape, 10, 10);
            await flushMicrotasks();
            expect(scene.calls.pickCandidates).toHaveBeenCalledOnce();

            scene.view.update();
            resolveCandidates(new Set(["stale"]));

            await expect(pending).resolves.toEqual([]);
            expect(scene.pick).not.toHaveBeenCalled();
        } finally {
            scene.dispose();
        }
    });

    test("bypasses candidates for hidden picking, sub-shape picking and out-of-bounds coordinates", async () => {
        const scene = candidateScene();
        try {
            await scene.view.detectShapes(ShapeTypes.shape, 10, 10, undefined, undefined, true);
            await scene.view.detectShapes(ShapeTypes.vertex, 10, 10);
            await scene.view.detectShapes(ShapeTypes.shape, -1, 10);
            await scene.view.detectShapes(ShapeTypes.shape, 200, 10);

            expect(scene.calls.pickCandidates).not.toHaveBeenCalled();
            expect(scene.pick).toHaveBeenCalledTimes(4);
            for (const call of scene.pick.mock.calls) {
                expect(call[5]?.candidateEntityIds).toBeUndefined();
            }
        } finally {
            scene.dispose();
        }
    });

    test.each(["isolated", "ghostFaces", "onTop"] as const)(
        "bypasses candidates when a visual is %s",
        async (flag) => {
            const scene = candidateScene();
            const visual = scene.context.getVisual(scene.node) as GingerVisualObject | undefined;
            expect(visual).toBeDefined();
            if (!visual) throw new Error("The solid visual was not created");
            visual[flag] = true;
            try {
                await scene.view.detectShapes(ShapeTypes.shape, 10, 10);

                expect(scene.calls.pickCandidates).not.toHaveBeenCalled();
                expect(scene.pick.mock.calls[0][5]?.candidateEntityIds).toBeUndefined();
            } finally {
                scene.dispose();
            }
        },
    );

    test("bypasses candidates when point-only visuals coexist with solids", async () => {
        const scene = candidateScene();
        const hit = {} as VisualShapeData;
        addPoint(scene.context, scene.document);
        scene.view.preparePicking();
        scene.pick.mockReturnValue([hit]);
        try {
            await expect(scene.view.detectShapes(ShapeTypes.shape, 10, 10)).resolves.toEqual([hit]);

            expect(scene.calls.pickCandidates).not.toHaveBeenCalled();
            expect(scene.pick.mock.calls[0][5]?.candidateEntityIds).toBeUndefined();
        } finally {
            scene.dispose();
        }
    });
});
