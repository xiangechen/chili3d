// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    defaultFontService,
    EditableShapeNode,
    type ISubShape,
    type IView,
    Plane,
    SectionPlaneNode,
    ShapeTypes,
    XYZ,
} from "@chili3d/core";
import { MockShape, TestDocument } from "@chili3d/core/test-utils";
import type { GingerSharedContext, SelectionRenderResult } from "../src/sharedContext";
import { GingerView } from "../src/view";
import style from "../src/view.module.css";
import { GingerVisualContext } from "../src/visualContext";

async function flushMicrotasks(): Promise<void> {
    for (let index = 0; index < 8; index++) await Promise.resolve();
}

function createShared(context: GingerVisualContext) {
    const state = { displaySettingsSignature: "theme-a", highlightRevision: 0 };
    const calls = {
        register: rs.fn((_view: GingerView) => {}),
        attach: rs.fn((_view: GingerView) => {}),
        close: rs.fn((_view: GingerView) => {}),
        enqueue: rs.fn((_view: GingerView) => Promise.resolve()),
        enqueueSelection: rs.fn(
            (_view: GingerView): Promise<SelectionRenderResult> => Promise.resolve("overlay"),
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

function addSolid(context: GingerVisualContext, document: TestDocument) {
    const solid = new MockShape({ id: "solid" });
    const face = Object.assign(new MockShape({ id: "face", shapeType: ShapeTypes.face }), {
        index: 0,
        parent: solid,
    }) as unknown as ISubShape;
    Object.defineProperty(solid, "mesh", {
        value: {
            faces: {
                position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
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
    context.addNode([node]);
    return node;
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
