// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type BoundingBox, MeshDataUtils, XYZ } from "@chili3d/core";
import { TestDocument } from "@chili3d/core/test-utils";
import type { WebModel } from "../lib/ginger_web";
import type { GingerHighlighter } from "../src/highlighter";
import { GingerSharedContext } from "../src/sharedContext";
import { TRANSIENT_OVERLAY_LAYER } from "../src/transientRenderer";
import type { GingerView } from "../src/view";
import { GingerVisualContext } from "../src/visualContext";

// The full-rebuild fallback below really calls `init()`; the wasm build is not part of the unit test.
rs.mock("../lib/ginger_web", () => ({
    // `sharedContext` imports the wasm initializer as the default export (`import init, ...`).
    default: async () => ({}),
    createCadBinaryModelRendererWithTextures: async () => undefined,
    createStreamingModelRenderer: async () => undefined,
}));

// What `GingerVisualContext.prepareMeshes` hands back: a mock returning a bare promise let the frame
// wait on `undefined` and would have hidden a change to that contract.
function preparation() {
    return { first: Promise.resolve(), done: Promise.resolve() };
}

function modelMock() {
    let nextId = 1;
    const model = {
        addView: rs.fn(() => nextId++),
        removeView: rs.fn((_id: number) => {}),
        prepareView: rs.fn((_id: number, _width: number, _height: number) => {}),
        redrawView: rs.fn(async (_id: number) => {}),
        redrawSelectionView: rs.fn(async (_id: number) => true),
        applyCadPatch: rs.fn((_json: string, _redraw?: boolean) => JSON.stringify({ operations: [] })),
        replaceCadBinarySceneWithTextures: rs.fn(
            (
                _bytes: Uint8Array,
                _texturesJson: string,
                _textureBytes: Uint8Array,
                _chunkBytes: number,
                _budgetMiB: number,
            ) => {},
        ),
        cadEntityInstances: rs.fn(() => "{}"),
        validateScene: rs.fn(async () => "validated"),
        pickCandidates: rs.fn(async (_viewId: number, _x: number, _y: number, _radius: number) => "null"),
        recoverDevice: rs.fn(async () => "recovered"),
        statsJson: rs.fn(() => "{}"),
        setSection: rs.fn((_planes: string, _capping: boolean) =>
            JSON.stringify({ active: 0, capping: false, cappingSupported: false }),
        ),
        setDisplayMode: rs.fn((_enabled: boolean) => {}),
        setMsaa: rs.fn((_samples: number) => {}),
        setRenderScale: rs.fn((_scale: number) => {}),
        setEdgeCullPixels: rs.fn((_pixels: number) => {}),
        setEdgeColor: rs.fn((_red: number, _green: number, _blue: number) => {}),
        setTransientScene: rs.fn(
            (
                _layer: number,
                _json: string,
                _v: Float32Array,
                _i: Uint32Array,
                _s: Float32Array,
                _p: Float32Array,
            ) => "ok",
        ),
        setBackgroundTransparent: rs.fn((_enabled: boolean) => {}),
        setEdgeWidth: rs.fn((_width: number) => {}),
        free: rs.fn(() => {}),
    };
    return { model: model as unknown as WebModel, calls: model };
}

/// A minimal but real scene document: one instance is enough for the fallback to reach the
/// whole-group replacement instead of taking the "empty scene" branch.
function sceneMock() {
    return {
        materials: [],
        meshes: [],
        lineMeshes: [],
        instances: [{ mesh: "1", entityId: "2", transform: [], materialId: 0, flags: 0 }],
        lineInstances: [],
    };
}

async function flushMicrotasks(): Promise<void> {
    for (let index = 0; index < 8; index++) await Promise.resolve();
}

function viewMock(width: number) {
    const view = {
        isClosed: false,
        canvasElement: { width, height: 100 } as HTMLCanvasElement,
        renderer: undefined as WebModel | undefined,
        viewId: undefined as number | undefined,
        cameraController: { fovDegrees: 45, cameraType: "perspective", cameraPosition: new XYZ(0, 0, 2000) },
        direction: rs.fn(() => new XYZ(0, 0, -1)),
        up: rs.fn(() => new XYZ(0, 1, 0)),
        sectionPlaneJson: rs.fn(() => "[]"),
        worldPerPixel: rs.fn(() => 1),
        pixelRatio: rs.fn(() => 2),
        syncCamera: rs.fn(() => {}),
        preparePicking: rs.fn(() => {}),
        layoutLabels: rs.fn(() => {}),
        update: rs.fn(() => {}),
        assignRenderer(renderer: WebModel | undefined, id: number | undefined) {
            this.renderer = renderer;
            this.viewId = id;
        },
    };
    return view as unknown as GingerView;
}

describe("GingerSharedContext", () => {
    test("reads pick candidates with the requesting view's camera and section", async () => {
        const { model, calls } = modelMock();
        calls.pickCandidates.mockResolvedValue(JSON.stringify({ entityIds: ["2"] }));
        const shared = new GingerSharedContext({} as GingerVisualContext, {} as GingerHighlighter);
        const view = viewMock(100);
        view.assignRenderer(model, 0);
        Object.assign(shared as unknown as object, { renderer: model });

        const result = await shared.pickCandidates(view, 12, 34, 6);

        expect([...(result ?? [])]).toEqual(["2"]);
        expect(calls.prepareView).toHaveBeenCalledWith(0, 100, 100);
        expect(calls.pickCandidates).toHaveBeenCalledWith(0, 12, 34, 6);
        expect(view.syncCamera).toHaveBeenCalledOnce();
        expect(calls.setSection).toHaveBeenCalledOnce();
    });

    test("draws motion frames at a reduced render scale and restores full resolution once the camera settles", async () => {
        rs.useFakeTimers();
        try {
            const { model, calls } = modelMock();
            const context = {
                sceneRevision: 1,
                prepareMeshes: rs.fn(preparation),
                updateAssembly: rs.fn(async () => {}),
                flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
                usesNativeAssemblyStreaming: rs.fn(() => false),
                deactivateAssemblyStream: rs.fn(() => {}),
                syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
            } as unknown as GingerVisualContext;
            const shared = new GingerSharedContext(context, {
                apply: rs.fn(() => true),
                invalidateApplied: rs.fn(() => {}),
            } as unknown as GingerHighlighter);
            const view = viewMock(100);
            Object.assign(shared as unknown as object, {
                renderer: model,
                primary: view,
                renderedRevision: 1,
            });
            shared.register(view);
            shared.attach(view);

            await shared.enqueue(view);
            // Display-pass MSAA is fixed at 1×; motion quality comes from the render scale.
            expect(calls.setMsaa).toHaveBeenLastCalledWith(1);
            expect(calls.setRenderScale).toHaveBeenLastCalledWith(1);
            expect(calls.setEdgeCullPixels).toHaveBeenLastCalledWith(1);

            shared.noteCameraMotion();
            await shared.enqueue(view);
            expect(calls.setRenderScale).toHaveBeenLastCalledWith(0.6);
            expect(view.update).not.toHaveBeenCalled();

            await rs.advanceTimersByTimeAsync(200);
            expect(view.update).toHaveBeenCalledOnce();

            await shared.enqueue(view);
            expect(calls.setRenderScale).toHaveBeenLastCalledWith(1);
            expect(calls.setRenderScale).toHaveBeenCalledTimes(3);
        } finally {
            rs.useRealTimers();
        }
    });

    test("coalesces several motion frames into one settle redraw", async () => {
        rs.useFakeTimers();
        try {
            const { model, calls } = modelMock();
            const context = {
                sceneRevision: 1,
                prepareMeshes: rs.fn(preparation),
                updateAssembly: rs.fn(async () => {}),
                flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
                usesNativeAssemblyStreaming: rs.fn(() => false),
                deactivateAssemblyStream: rs.fn(() => {}),
                syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
            } as unknown as GingerVisualContext;
            const shared = new GingerSharedContext(context, {
                apply: rs.fn(() => true),
                invalidateApplied: rs.fn(() => {}),
            } as unknown as GingerHighlighter);
            const view = viewMock(100);
            Object.assign(shared as unknown as object, {
                renderer: model,
                primary: view,
                renderedRevision: 1,
            });
            shared.register(view);
            shared.attach(view);

            await shared.enqueue(view);
            shared.noteCameraMotion();
            await shared.enqueue(view);
            shared.noteCameraMotion();
            await shared.enqueue(view);
            expect(calls.setRenderScale).toHaveBeenLastCalledWith(0.6);
            expect(view.update).not.toHaveBeenCalled();

            // Only the last pose's timer survives; it schedules one full-resolution redraw.
            await rs.advanceTimersByTimeAsync(200);
            expect(view.update).toHaveBeenCalledOnce();
        } finally {
            rs.useRealTimers();
        }
    });

    test("drops a queued frame that a newer one has superseded", async () => {
        const { model, calls } = modelMock();
        const context = {
            sceneRevision: 1,
            prepareMeshes: rs.fn(preparation),
            updateAssembly: rs.fn(async () => {}),
            flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
            usesNativeAssemblyStreaming: rs.fn(() => false),
            deactivateAssemblyStream: rs.fn(() => {}),
            syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
        } as unknown as GingerVisualContext;
        const shared = new GingerSharedContext(context, {
            apply: rs.fn(() => true),
            invalidateApplied: rs.fn(() => {}),
        } as unknown as GingerHighlighter);
        const view = viewMock(100);
        Object.assign(shared as unknown as object, { renderer: model, primary: view, renderedRevision: 1 });
        shared.register(view);
        shared.attach(view);

        await expect(shared.enqueue(view, () => false)).resolves.toBe(false);
        expect(calls.redrawView).not.toHaveBeenCalled();
        expect(context.updateAssembly).not.toHaveBeenCalled();

        await expect(shared.enqueue(view, () => true)).resolves.toBe(true);
        expect(calls.redrawView).toHaveBeenCalledOnce();
        expect(context.updateAssembly).toHaveBeenCalledOnce();
    });

    test("shares one WebModel and releases it with the last view", async () => {
        const { model, calls } = modelMock();
        const context = {
            sceneRevision: 1,
            prepareMeshes: rs.fn(preparation),
            updateAssembly: rs.fn(async () => {}),
            flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
            usesNativeAssemblyStreaming: rs.fn(() => false),
            deactivateAssemblyStream: rs.fn(() => {}),
            syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
        } as unknown as GingerVisualContext;
        const highlighter = {
            apply: rs.fn((_renderer: WebModel) => {}),
            invalidateApplied: rs.fn(() => {}),
        } as unknown as GingerHighlighter;
        const shared = new GingerSharedContext(context, highlighter);
        const primary = viewMock(100);
        const secondary = viewMock(200);
        Object.assign(shared as unknown as object, { renderer: model, primary, renderedRevision: 1 });
        shared.register(primary);
        shared.register(secondary);
        shared.attach(primary);
        shared.attach(secondary);
        shared.attach(secondary);

        await shared.enqueue(primary);
        await shared.enqueue(secondary);

        expect(primary.renderer).toBe(model);
        expect(secondary.renderer).toBe(model);
        expect(primary.viewId).toBe(0);
        expect(secondary.viewId).toBe(1);
        expect(calls.addView).toHaveBeenCalledTimes(1);
        expect(calls.prepareView.mock.calls.map((call) => call.slice(0, 3))).toEqual([
            [0, 100, 100],
            [1, 200, 100],
        ]);
        expect(calls.redrawView.mock.calls).toEqual([[0], [1]]);
        expect(primary.preparePicking).toHaveBeenCalledTimes(1);
        expect(secondary.preparePicking).toHaveBeenCalledTimes(1);

        let finishValidation!: (value: string) => void;
        calls.validateScene.mockImplementationOnce(
            () =>
                new Promise<string>((resolve) => {
                    finishValidation = resolve;
                }),
        );
        const validation = shared.validate(primary);
        const queuedDraw = shared.enqueue(secondary);
        await Promise.resolve();
        await Promise.resolve();
        expect(calls.validateScene).toHaveBeenCalledTimes(1);
        expect(calls.redrawView).toHaveBeenCalledTimes(2);
        finishValidation("validated");
        await expect(validation).resolves.toBe("validated");
        await queuedDraw;
        expect(calls.redrawView).toHaveBeenCalledTimes(3);

        shared.close(primary);
        expect(calls.free).not.toHaveBeenCalled();
        shared.close(secondary);
        expect(calls.removeView).toHaveBeenCalledWith(1);
        // The release is deferred until after renderTask so it cannot race the draw in progress.
        await Promise.resolve();
        expect(calls.free).toHaveBeenCalledTimes(1);
    });

    test("draws selection independently and falls back to a full frame when the base is stale", async () => {
        const { model, calls } = modelMock();
        const updateAssembly = rs.fn(async (_view: { isBoundsVisible(bounds: BoundingBox): boolean }) => {});
        const context = {
            sceneRevision: 1,
            pickRevision: 1,
            transientRevision: 1,
            hasPendingDisplayChanges: false,
            updateAssembly,
            flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
            usesNativeAssemblyStreaming: rs.fn(() => false),
            deactivateAssemblyStream: rs.fn(() => {}),
            syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
        } as unknown as GingerVisualContext;
        const apply = rs.fn((_renderer: WebModel) => true);
        const highlighter = { apply } as unknown as GingerHighlighter;
        const shared = new GingerSharedContext(context, highlighter);
        const view = viewMock(100);
        Object.assign(shared as unknown as object, { renderer: model, primary: view, renderedRevision: 1 });
        shared.register(view);
        shared.attach(view);
        await shared.enqueue(view);
        calls.redrawView.mockClear();
        updateAssembly.mockClear();
        apply.mockClear();

        await expect(shared.enqueueSelection(view)).resolves.toBe("overlay");

        // The highlighter's cache keys on the scene and pick revisions, so both must be forwarded.
        expect(apply).toHaveBeenCalledWith(model, 1, 1);
        expect(calls.redrawSelectionView).toHaveBeenCalledWith(0);
        expect(calls.setSection).toHaveBeenCalledWith("[]", true);
        expect(calls.redrawView).not.toHaveBeenCalled();
        expect(context.updateAssembly).not.toHaveBeenCalled();

        apply.mockReturnValue(false);
        await expect(shared.enqueueSelection(view)).resolves.toBe("unchanged");
        expect(calls.redrawSelectionView).toHaveBeenCalledTimes(1);
        expect(calls.redrawView).not.toHaveBeenCalled();
        expect(context.updateAssembly).not.toHaveBeenCalled();
        apply.mockReturnValue(true);

        calls.redrawSelectionView.mockResolvedValue(false);
        await expect(shared.enqueueSelection(view)).resolves.toBe("full");

        expect(calls.redrawView).toHaveBeenCalledWith(0);
        expect(context.updateAssembly).toHaveBeenCalledTimes(1);
        expect(highlighter.apply).toHaveBeenCalledTimes(4);

        Object.assign(context, { transientRevision: 1 });
        calls.redrawSelectionView.mockResolvedValue(true);
        apply.mockImplementationOnce(() => {
            Object.assign(context, { transientRevision: 2 });
            return true;
        });
        await expect(shared.enqueueSelection(view)).resolves.toBe("overlay");
        expect(calls.redrawSelectionView).toHaveBeenCalledTimes(3);
        expect(calls.redrawSelectionView).toHaveBeenLastCalledWith(0);
        expect(context.flushTransient).toHaveBeenCalledTimes(3);

        Object.assign(context, { transientRevision: 3 });
        await expect(shared.enqueueSelection(view)).resolves.toBe("overlay");
        expect(calls.redrawSelectionView).toHaveBeenCalledTimes(4);
        expect(context.flushTransient).toHaveBeenCalledTimes(4);

        const other = viewMock(100);
        shared.register(other);
        shared.attach(other);
        await shared.enqueue(other);
        await expect(shared.enqueueSelection(view)).resolves.toBe("full");
        expect(calls.redrawView).toHaveBeenLastCalledWith(0);
        shared.close(other);
        shared.close(view);
    });

    test("prepares copied meshes before expanding a structural patch", async () => {
        const { model, calls } = modelMock();
        const patch = {
            meshes: [],
            lineMeshes: [{ key: "3", segments: [], lineWidth: 2 }],
            operations: [],
        };
        const candidate = { patch, entities: new Map() };
        const order: string[] = [];
        // Held open until the patch path is inspected: a fire-and-forget `prepareMeshes()` would let
        // the patch run first and fail the buildPatch assertion below.
        let prepareStarted!: () => void;
        const started = new Promise<void>((resolve) => {
            prepareStarted = resolve;
        });
        let releasePrepare!: () => void;
        const context = {
            sceneRevision: 2,
            buildTransientPatch: rs.fn(() => undefined),
            buildPatch: rs.fn(() => {
                order.push("patch");
                return { candidate, changed: [] };
            }),
            commitPatch: rs.fn(() => {}),
            buildScene: rs.fn(() => {
                throw new Error("An incremental patch must not rebuild the whole document");
            }),
            prepareMeshes: rs.fn(() => {
                const prepared = new Promise<void>((resolve) => {
                    order.push("prepare");
                    prepareStarted();
                    releasePrepare = resolve;
                });
                return { first: prepared, done: prepared };
            }),
            updateAssembly: rs.fn(async () => {}),
            flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
            usesNativeAssemblyStreaming: rs.fn(() => false),
            deactivateAssemblyStream: rs.fn(() => {}),
            syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
        } as unknown as GingerVisualContext;
        const highlighter = {
            apply: rs.fn((_renderer: WebModel) => {}),
            invalidateApplied: rs.fn(() => {}),
        } as unknown as GingerHighlighter;
        const shared = new GingerSharedContext(context, highlighter);
        const primary = viewMock(100);
        Object.assign(shared as unknown as object, { renderer: model, primary, renderedRevision: 1 });
        shared.register(primary);

        const pendingRender = shared.enqueue(primary);
        await started;
        expect(context.buildPatch).not.toHaveBeenCalled();
        expect(order).toEqual(["prepare"]);
        releasePrepare();
        await pendingRender;

        const encodedPatch = JSON.parse(calls.applyCadPatch.mock.calls[0][0]) as typeof patch;
        expect(encodedPatch.lineMeshes[0].lineWidth).toBe(4);
        expect(patch.lineMeshes[0].lineWidth).toBe(2);
        expect(calls.applyCadPatch.mock.calls[0][1]).toBe(false);
        expect(context.commitPatch).toHaveBeenCalledWith(candidate, { operations: [] }, []);
        expect(context.buildScene).not.toHaveBeenCalled();
        expect(context.prepareMeshes).toHaveBeenCalledOnce();
        expect(order).toEqual(["prepare", "patch"]);
        expect(calls.redrawView).toHaveBeenCalledWith(0);
    });

    test("draws a progressive frame on the first Worker results instead of the whole wave", async () => {
        const { model, calls } = modelMock();
        const patch = {
            meshes: [],
            lineMeshes: [{ key: "3", segments: [], lineWidth: 2 }],
            operations: [],
        };
        const candidate = { patch, entities: new Map() };
        let releaseFirst!: () => void;
        const first = new Promise<void>((resolve) => {
            releaseFirst = resolve;
        });
        // The wave never ends in this test: a frame that waited for it would hang.
        const done = new Promise<void>(() => {});
        const context = {
            sceneRevision: 2,
            progressiveMesh: true,
            buildTransientPatch: rs.fn(() => undefined),
            buildPatch: rs.fn(() => ({ candidate, changed: [] })),
            commitPatch: rs.fn(() => {}),
            buildScene: rs.fn(() => {
                throw new Error("An incremental patch must not rebuild the whole document");
            }),
            prepareMeshes: rs.fn(() => ({ first, done })),
            updateAssembly: rs.fn(async () => {}),
            flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
            usesNativeAssemblyStreaming: rs.fn(() => false),
            deactivateAssemblyStream: rs.fn(() => {}),
            syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
        } as unknown as GingerVisualContext;
        const highlighter = {
            apply: rs.fn((_renderer: WebModel) => {}),
            invalidateApplied: rs.fn(() => {}),
        } as unknown as GingerHighlighter;
        const shared = new GingerSharedContext(context, highlighter);
        const primary = viewMock(100);
        Object.assign(shared as unknown as object, { renderer: model, primary, renderedRevision: 1 });
        shared.register(primary);

        const pendingRender = shared.enqueue(primary);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calls.applyCadPatch).not.toHaveBeenCalled();

        releaseFirst();
        await pendingRender;

        expect(calls.applyCadPatch).toHaveBeenCalledOnce();
        expect(context.buildScene).not.toHaveBeenCalled();
        expect(calls.redrawView).toHaveBeenCalledWith(0);
    });

    test("flushes temporary visuals through the engine transient layer", async () => {
        const { model, calls } = modelMock();
        const context = {
            sceneRevision: 1,
            buildPatch: rs.fn(() => {
                throw new Error("Transient visuals must not go through the structural patch");
            }),
            buildScene: rs.fn(() => {
                throw new Error("Transient visuals must not rebuild the whole group");
            }),
            prepareMeshes: rs.fn(preparation),
            updateAssembly: rs.fn(async () => {}),
            flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
            usesNativeAssemblyStreaming: rs.fn(() => false),
            deactivateAssemblyStream: rs.fn(() => {}),
            syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
        } as unknown as GingerVisualContext;
        const highlighter = {
            apply: rs.fn((_renderer: WebModel) => {}),
            invalidateApplied: rs.fn(() => {}),
        } as unknown as GingerHighlighter;
        const shared = new GingerSharedContext(context, highlighter);
        const primary = viewMock(100);
        Object.assign(shared as unknown as object, { renderer: model, primary, renderedRevision: 1 });
        shared.register(primary);

        await shared.enqueue(primary);

        // The second argument is the camera used to orient annotation text (perspective eye + view
        // direction + up); the third is the view's canvas ratio, which turns the CSS-pixel marker
        // sizes into physical pixels.
        const flushCall = (context.flushTransient as unknown as { mock: { calls: unknown[][] } }).mock
            .calls[0];
        expect(flushCall[0]).toBe(model);
        expect(flushCall[1]).toMatchObject({
            eye: expect.anything(),
            forward: expect.anything(),
            up: expect.anything(),
        });
        expect(flushCall[2]).toBe(2);
        expect(flushCall).toHaveLength(3);
        expect(calls.applyCadPatch).not.toHaveBeenCalled();
        expect(context.buildPatch).not.toHaveBeenCalled();
        expect(context.buildScene).not.toHaveBeenCalled();
        expect(calls.redrawView).toHaveBeenCalledWith(0);
    });

    test("scales transient point markers by the view's pixel ratio", async () => {
        const { model, calls } = modelMock();
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        // A VertexMeshData size means CSS pixels (Three's PointsMaterial); the engine draws physical
        // pixels, so the view's 2× ratio must reach it or the marker looks half-sized.
        context.displayMesh([MeshDataUtils.createVertexMesh(XYZ.zero, 5, 0xff0000)]);
        const highlighter = {
            apply: rs.fn((_renderer: WebModel) => {}),
            invalidateApplied: rs.fn(() => {}),
        } as unknown as GingerHighlighter;
        const shared = new GingerSharedContext(context, highlighter);
        const primary = viewMock(100);
        Object.assign(shared as unknown as object, {
            renderer: model,
            primary,
            renderedRevision: context.sceneRevision,
        });
        shared.register(primary);

        await shared.enqueue(primary);

        // Both engine transient layers are published: the marker defaults to on-top and goes to the
        // overlay layer.
        expect(calls.setTransientScene).toHaveBeenCalledTimes(2);
        expect(calls.setTransientScene.mock.calls[1][0]).toBe(TRANSIENT_OVERLAY_LAYER);
        expect(Array.from(calls.setTransientScene.mock.calls[1][5])).toEqual([0, 0, 0, 10]);
        context.dispose();
    });

    test("falls back to a full rebuild when a patch is rejected", async () => {
        const { model, calls } = modelMock();
        const candidate = { patch: { meshes: [], lineMeshes: [], operations: [] }, entities: new Map() };
        const context = {
            sceneRevision: 2,
            buildPatch: rs.fn(() => ({ candidate, changed: [] })),
            commitPatch: rs.fn(() => {}),
            buildScene: rs.fn(() => sceneMock()),
            applyInstanceMapping: rs.fn(() => {}),
            prepareMeshes: rs.fn(preparation),
            updateAssembly: rs.fn(async () => {}),
            flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
            usesNativeAssemblyStreaming: rs.fn(() => false),
            deactivateAssemblyStream: rs.fn(() => {}),
            syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
        } as unknown as GingerVisualContext;
        const highlighter = {
            apply: rs.fn((_renderer: WebModel) => {}),
            invalidateApplied: rs.fn(() => {}),
        } as unknown as GingerHighlighter;
        const shared = new GingerSharedContext(context, highlighter);
        const primary = viewMock(100);
        Object.assign(shared as unknown as object, { renderer: model, primary, renderedRevision: 1 });
        shared.register(primary);
        calls.applyCadPatch.mockImplementationOnce(() => {
            throw new Error("Insufficient capacity");
        });

        await shared.enqueue(primary);

        // The rejected patch falls through to the whole-group replacement, which does execute.
        expect(context.commitPatch).not.toHaveBeenCalled();
        expect(context.buildPatch).toHaveBeenCalledTimes(1);
        expect(context.buildScene).toHaveBeenCalledTimes(1);
        expect(calls.replaceCadBinarySceneWithTextures).toHaveBeenCalledTimes(1);
        const [bytes] = calls.replaceCadBinarySceneWithTextures.mock.calls[0];
        expect(Array.from(bytes.slice(0, 4))).toEqual([71, 67, 65, 68]);
        expect(context.applyInstanceMapping).toHaveBeenCalledTimes(1);
        expect(calls.redrawView).toHaveBeenCalledWith(0);
    });

    test("rebuilds CSS-pixel edges when image capture changes the pixel ratio", async () => {
        const { model, calls } = modelMock();
        const context = {
            sceneRevision: 1,
            pixelRatio: 2,
            buildPatch: rs.fn(() => {
                throw new Error("A pixel-ratio change must not use the old physical-width patch path");
            }),
            buildScene: rs.fn(() => ({
                ...sceneMock(),
                lineMeshes: [
                    {
                        key: "3",
                        segments: [0, 0, 0, 1, 0, 0],
                        edgeOfSegment: ["4"],
                        lineWidth: 1,
                    },
                ],
            })),
            applyInstanceMapping: rs.fn(() => {}),
            prepareMeshes: rs.fn(preparation),
            updateAssembly: rs.fn(async () => {}),
            flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
            usesNativeAssemblyStreaming: rs.fn(() => false),
            deactivateAssemblyStream: rs.fn(() => {}),
            syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
        } as unknown as GingerVisualContext;
        const highlighter = {
            apply: rs.fn((_renderer: WebModel) => {}),
            invalidateApplied: rs.fn(() => {}),
        } as unknown as GingerHighlighter;
        const shared = new GingerSharedContext(context, highlighter);
        const primary = viewMock(100);
        (primary.pixelRatio as unknown as { mockReturnValue(value: number): void }).mockReturnValue(1);
        Object.assign(shared as unknown as object, {
            renderer: model,
            primary,
            renderedRevision: 1,
            renderedPixelRatio: 2,
        });
        shared.register(primary);

        await shared.enqueue(primary);

        expect(context.pixelRatio).toBe(1);
        expect(context.buildPatch).not.toHaveBeenCalled();
        expect(context.buildScene).toHaveBeenCalledTimes(1);
        const [bytes] = calls.replaceCadBinarySceneWithTextures.mock.calls[0];
        expect(new DataView(bytes.buffer).getUint32(32 + 16, true)).toBe(10 << 8);
        expect(calls.setEdgeWidth).toHaveBeenCalledWith(1.3);
    });

    test("does not rebuild for a pixel-ratio change within the same quantization bucket", async () => {
        const { model, calls } = modelMock();
        const context = {
            sceneRevision: 1,
            pixelRatio: 2,
            buildPatch: rs.fn(() => {
                throw new Error("An unchanged quantized ratio must not rebuild or patch the scene");
            }),
            buildScene: rs.fn(() => {
                throw new Error("An unchanged quantized ratio must not rebuild the scene");
            }),
            prepareMeshes: rs.fn(preparation),
            updateAssembly: rs.fn(async () => {}),
            flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
            usesNativeAssemblyStreaming: rs.fn(() => false),
            deactivateAssemblyStream: rs.fn(() => {}),
            syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
        } as unknown as GingerVisualContext;
        const highlighter = {
            apply: rs.fn((_renderer: WebModel) => {}),
            invalidateApplied: rs.fn(() => {}),
        } as unknown as GingerHighlighter;
        const shared = new GingerSharedContext(context, highlighter);
        const primary = viewMock(100);
        (primary.pixelRatio as unknown as { mockReturnValue(value: number): void }).mockReturnValue(2.5);
        Object.assign(shared as unknown as object, {
            renderer: model,
            primary,
            renderedRevision: 1,
            renderedPixelRatio: 2,
        });
        shared.register(primary);

        await shared.enqueue(primary);

        expect(context.pixelRatio).toBe(2);
        expect(context.buildScene).not.toHaveBeenCalled();
        expect(calls.setEdgeWidth).not.toHaveBeenCalled();
        const flushCall = (context.flushTransient as unknown as { mock: { calls: unknown[][] } }).mock
            .calls[0];
        expect(flushCall[2]).toBe(2);
        expect(calls.redrawView).toHaveBeenCalledWith(0);
    });

    test("does not patch a renderer that still holds a streaming scene", async () => {
        const { model, calls } = modelMock();
        const context = {
            sceneRevision: 2,
            buildPatch: rs.fn(() => {
                throw new Error("Streaming renderers must not go through the incremental patch");
            }),
            commitPatch: rs.fn(() => {}),
            buildScene: rs.fn(() => sceneMock()),
            applyInstanceMapping: rs.fn(() => {}),
            prepareMeshes: rs.fn(preparation),
            updateAssembly: rs.fn(async () => {}),
            flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
            usesNativeAssemblyStreaming: rs.fn(() => false),
            deactivateAssemblyStream: rs.fn(() => {}),
            syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
        } as unknown as GingerVisualContext;
        const highlighter = {
            apply: rs.fn((_renderer: WebModel) => {}),
            invalidateApplied: rs.fn(() => {}),
        } as unknown as GingerHighlighter;
        const shared = new GingerSharedContext(context, highlighter);
        const primary = viewMock(100);
        Object.assign(shared as unknown as object, {
            renderer: model,
            primary,
            renderedRevision: 1,
            streamDirectory: {},
        });
        shared.register(primary);

        await shared.enqueue(primary);
        expect(context.buildPatch).not.toHaveBeenCalled();
        expect(calls.applyCadPatch).not.toHaveBeenCalled();
        expect(context.buildScene).toHaveBeenCalledTimes(1);
        // The streaming scene is replaced whole, not patched.
        expect(calls.replaceCadBinarySceneWithTextures).toHaveBeenCalledTimes(1);
        expect(calls.redrawView).toHaveBeenCalledWith(0);
    });

    test("re-sends section planes when they change and after recovery", async () => {
        const { model, calls } = modelMock();
        const context = {
            sceneRevision: 1,
            prepareMeshes: rs.fn(preparation),
            updateAssembly: rs.fn(async () => {}),
            flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
            touchTransient: rs.fn(() => {}),
            usesNativeAssemblyStreaming: rs.fn(() => false),
            deactivateAssemblyStream: rs.fn(() => {}),
            syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
        } as unknown as GingerVisualContext;
        const highlighter = {
            apply: rs.fn((_renderer: WebModel) => {}),
            invalidateApplied: rs.fn(() => {}),
        } as unknown as GingerHighlighter;
        const shared = new GingerSharedContext(context, highlighter);
        const view = viewMock(100);
        Object.assign(shared as unknown as object, { renderer: model, primary: view, renderedRevision: 1 });
        shared.register(view);
        const sectionJson = (
            view as unknown as { sectionPlaneJson: { mockReturnValue(value: string): void } }
        ).sectionPlaneJson;

        sectionJson.mockReturnValue("[[1,0,0,0]]");
        await shared.enqueue(view);
        expect(calls.setSection).toHaveBeenCalledWith("[[1,0,0,0]]", true);
        // Redrawing with the same signature must not resend device-level state.
        await shared.enqueue(view);
        expect(calls.setSection).toHaveBeenCalledTimes(1);

        sectionJson.mockReturnValue("[[1,0,0,1]]");
        await shared.enqueue(view);
        expect(calls.setSection).toHaveBeenCalledTimes(2);

        await shared.recover(view);
        sectionJson.mockReturnValue("[[1,0,0,1]]");
        await shared.enqueue(view);
        expect(calls.setSection).toHaveBeenCalledTimes(3);
        expect(calls.setSection.mock.calls[2]).toEqual(["[[1,0,0,1]]", true]);
    });

    test("re-uploads the transient layer after device recovery", async () => {
        const { model } = modelMock();
        const context = {
            sceneRevision: 1,
            prepareMeshes: rs.fn(preparation),
            updateAssembly: rs.fn(async () => {}),
            flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
            touchTransient: rs.fn(() => {}),
            usesNativeAssemblyStreaming: rs.fn(() => false),
            deactivateAssemblyStream: rs.fn(() => {}),
            syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
        } as unknown as GingerVisualContext;
        const highlighter = {
            apply: rs.fn((_renderer: WebModel) => {}),
            invalidateApplied: rs.fn(() => {}),
        } as unknown as GingerHighlighter;
        const shared = new GingerSharedContext(context, highlighter);
        const view = viewMock(100);
        Object.assign(shared as unknown as object, { renderer: model, primary: view, renderedRevision: 1 });
        shared.register(view);

        await expect(shared.recover(view)).resolves.toBe("recovered");

        // The device was rebuilt: the transient layer's content (axes, previews, annotations) is gone
        // unless the next frame re-uploads it, and the selection overlay must be re-sent for the same reason.
        expect(context.touchTransient).toHaveBeenCalledTimes(1);
        expect(highlighter.invalidateApplied).toHaveBeenCalledTimes(1);
    });

    test("survives the last view closing while device recovery is in flight", async () => {
        const { model, calls } = modelMock();
        let finishRecovery!: (value: string) => void;
        calls.recoverDevice.mockImplementationOnce(
            () =>
                new Promise<string>((resolve) => {
                    finishRecovery = resolve;
                }),
        );
        const context = {
            sceneRevision: 1,
            prepareMeshes: rs.fn(preparation),
            updateAssembly: rs.fn(async () => {}),
            flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
            touchTransient: rs.fn(() => {}),
            usesNativeAssemblyStreaming: rs.fn(() => false),
            deactivateAssemblyStream: rs.fn(() => {}),
            syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
        } as unknown as GingerVisualContext;
        const highlighter = {
            apply: rs.fn((_renderer: WebModel) => {}),
            invalidateApplied: rs.fn(() => {}),
        } as unknown as GingerHighlighter;
        const shared = new GingerSharedContext(context, highlighter);
        const view = viewMock(100);
        Object.assign(shared as unknown as object, { renderer: model, primary: view, renderedRevision: 1 });
        shared.register(view);

        const recovering = shared.recover(view);
        await flushMicrotasks();
        expect(calls.recoverDevice).toHaveBeenCalledTimes(1);
        // The window closes before the device comes back; `close()` releases the shared renderer.
        shared.close(view);
        finishRecovery("recovered");

        await expect(recovering).resolves.toBe("recovered");
        // It must not touch the released renderer afterwards (that was a TypeError before the re-check).
        expect(calls.setBackgroundTransparent).not.toHaveBeenCalled();
        expect(context.touchTransient).not.toHaveBeenCalled();
        await flushMicrotasks();
        expect(calls.free).toHaveBeenCalledTimes(1);
    });

    test("defers the renderer release until an in-flight draw finishes", async () => {
        const { model, calls } = modelMock();
        const context = {
            sceneRevision: 1,
            prepareMeshes: rs.fn(preparation),
            updateAssembly: rs.fn(async () => {}),
            flushTransient: rs.fn((_renderer: WebModel, _camera?: unknown) => {}),
            usesNativeAssemblyStreaming: rs.fn(() => false),
            deactivateAssemblyStream: rs.fn(() => {}),
            syncIncremental: rs.fn(async (_renderer: WebModel) => {}),
        } as unknown as GingerVisualContext;
        const highlighter = {
            apply: rs.fn((_renderer: WebModel) => {}),
            invalidateApplied: rs.fn(() => {}),
        } as unknown as GingerHighlighter;
        const shared = new GingerSharedContext(context, highlighter);
        const view = viewMock(100);
        Object.assign(shared as unknown as object, { renderer: model, primary: view, renderedRevision: 1 });
        shared.register(view);
        let finishDraw!: () => void;
        calls.redrawView.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    finishDraw = resolve;
                }),
        );

        const draw = shared.enqueue(view);
        await flushMicrotasks();
        expect(calls.redrawView).toHaveBeenCalledTimes(1);
        // Close while that draw is still awaiting the engine: the wasm object must stay alive.
        shared.close(view);
        expect(calls.free).not.toHaveBeenCalled();
        finishDraw();
        await draw;
        await flushMicrotasks();
        expect(calls.free).toHaveBeenCalledTimes(1);
    });

    test("forwards the renderer slot map to the visual context and drops the selection cache", () => {
        const mapping = { e: { surface: [3, 4], line: [7] } };
        const context = { applyInstanceMapping: rs.fn(() => {}) } as unknown as GingerVisualContext;
        const invalidateApplied = rs.fn(() => {});
        const renderer = { cadEntityInstances: rs.fn(() => JSON.stringify(mapping)) };
        const shared = new GingerSharedContext(context, {
            apply: rs.fn(),
            invalidateApplied,
        } as unknown as GingerHighlighter);
        Object.assign(shared as unknown as object, { renderer });
        (shared as unknown as { applyInstanceMapping(): void }).applyInstanceMapping();
        expect(context.applyInstanceMapping).toHaveBeenCalledWith(mapping);
        expect(invalidateApplied).toHaveBeenCalledOnce();
    });
});
