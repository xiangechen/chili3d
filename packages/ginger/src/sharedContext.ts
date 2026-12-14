// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { VisualConfig } from "@chili3d/core";
import init, {
    createCadBinaryModelRendererWithTextures,
    createStreamingModelRenderer,
    type WebModel,
} from "../lib/ginger_web";
import type { AnnotationCamera } from "./annotations";
import type { AssemblyStreamDirectory, AssemblyStreamStatus } from "./assemblyStreaming";
import { cadPatchBinary, encodeCadBinary, renderPixelRatio } from "./gcad";
import type { GingerHighlighter } from "./highlighter";
import type { GingerDocument, GingerInstance } from "./types";
import type { GingerView } from "./view";
import type { GingerVisualContext } from "./visualContext";
import { HIDDEN_FLAG } from "./visualObject";

const CHUNK_BYTES = 1024 * 1024;
const STREAM_CHUNK_BYTES = 128 * 1024 * 1024;
const GEOMETRY_BUDGET_MIB = 2048;
const ASSEMBLY_DIRECTORY_CHUNK_BYTES = 1024;
/// Uniform edge width in CSS pixels for transient line decorations that carry no per-line width
/// (world axes, section frames, previews, cut edges). It is a fixed module constant, not configurable
/// through a URL: document edges take their width from each edge mesh's `lineWidth`.
const UNIFORM_EDGE_WIDTH_CSS_PX = 1.3;
let wasmInitialization: Promise<unknown> | undefined;

/// Edge line width (physical pixels): sent as CSS width × devicePixelRatio, so it doesn't get thinner on HiDPI.
/// 1.3 CSS pixels is consistent with SolidCraft's `EDGE_WIDTH`: below 1.5 px, whether with coverage-based
/// anti-aliasing or multisampling, a single-column coverage oscillates between 0.5 and 1, looking "thick here, thin there".
function edgeWidthPx(pixelRatio = globalThis.devicePixelRatio ?? 1): number {
    return Math.min(8, Math.max(1, UNIFORM_EDGE_WIDTH_CSS_PX * renderPixelRatio(pixelRatio)));
}

function displayModeEnabled(): boolean {
    return true;
}

/// How long the camera must be still before the settled full-quality frame is drawn.
const MOTION_IDLE_MS = 160;
/// Render-target scale while the camera moves. It only shrinks the fragment work (the present
/// pass upscales), so camera pixels, line widths and picking coordinates stay in surface space.
/// Measured on 50k boxes at 919×738: 15% at mid range, ~8% close up; the far pose is edge-quad
/// bound rather than fill bound and gains nothing. The settled frame always returns to 1×.
const MOTION_RENDER_SCALE = 0.6;
/// Instances whose projected bounding sphere is under this many screen pixels no longer emit edge
/// records. Faces still draw and stay pickable, so this only removes the minimum-footprint edge
/// quads that overlap every pixel once the scene is far away. Measured on 50k boxes at 16000: the
/// far pose drops 13.3 → 8.6 ms (919×738) with edge records halved.
const EDGE_CULL_PIXELS = 1;

/// Three's edge material uses `VisualConfig.defaultEdgeColor` (which switches with the theme); the shader output is in
/// display space, so pass the sRGB components directly without linearizing.
function edgeColorDisplay(): [number, number, number] {
    const value = VisualConfig.defaultEdgeColor;
    return [((value >> 16) & 0xff) / 255, ((value >> 8) & 0xff) / 255, (value & 0xff) / 255];
}

export type SelectionRenderResult = "overlay" | "full" | "unchanged" | "closed";

export class GingerSharedContext {
    private readonly views = new Set<GingerView>();
    private primary?: GingerView;
    private renderer?: WebModel;
    private streamDirectory?: AssemblyStreamDirectory;
    private renderedRevision = 0;
    private renderedTransientRevision = 0;
    private renderedPickRevision = 0;
    private renderedBaseView?: GingerView;
    private renderedPixelRatio?: number;
    private renderTask: Promise<void> = Promise.resolve();
    /// Section state is shared at the device level; the sent signature is recorded and re-applied only on change or renderer swap.
    private sectionRenderer?: WebModel;
    private sectionSignature = "";
    /// Sent signature for display shading and edge color; re-applied after the theme changes.
    private displayRenderer?: WebModel;
    private displaySignature = "";
    /// True from the first camera pose change until MOTION_IDLE_MS after the last one. Only the
    /// display quality (render scale) follows it; every other setting stays on the static path.
    private cameraMoving = false;
    private motionTimer: ReturnType<typeof setTimeout> | undefined;
    /// Render scale the last drawn frame actually used. The settle redraw is only scheduled when
    /// that frame was not already full quality.
    private lastRenderScale = 1;

    constructor(
        private readonly context: GingerVisualContext,
        private readonly highlighter: GingerHighlighter,
    ) {}

    register(view: GingerView): void {
        this.views.add(view);
    }

    attach(view: GingerView): void {
        if (this.renderer && view.canvasElement && view.renderer !== this.renderer) {
            this.attachView(view);
        }
    }

    get highlightRevision(): number {
        return this.highlighter.revision;
    }

    get displaySettingsSignature(): string {
        return this.currentDisplaySettingsSignature();
    }

    get flushedTransientRevision(): number {
        return this.renderedTransientRevision;
    }

    private currentDisplaySettingsSignature(): string {
        const [red, green, blue] = edgeColorDisplay();
        return `${displayModeEnabled()}|${this.displayMsaaSamples()}|${this.displayRenderScale()}|${red},${green},${blue}`;
    }

    /// Display-pass sample count, fixed at 1× by decision: on 50k boxes (100k instances, 600k
    /// feature edges) a far pose measured ~495 ms per frame at 4× against ~44 ms at 1×, because
    /// every edge is a screen-space quad with a minimum pixel footprint and 4× samples multiply
    /// the fragments those quads pile onto the same pixels. Edges keep their analytic coverage
    /// anti-aliasing at 1×. Motion quality comes from the render scale instead of the sample count.
    private displayMsaaSamples(): number {
        return 1;
    }

    /// Render-target scale for the display pass. Moving frames trade resolution for fill rate;
    /// the still image is always drawn at 1×. Camera pixels, line widths and picking coordinates
    /// stay in surface space, so only the fragment cost shrinks.
    private displayRenderScale(): number {
        return this.cameraMoving ? MOTION_RENDER_SCALE : 1;
    }

    /// Called for every camera pose change (orbit/pan/zoom, and each frame of a timed flight).
    /// The redraw itself is already scheduled by the caller; this only flips the display quality
    /// and arms the settle timer.
    noteCameraMotion(): void {
        if (this.renderer === undefined) return;
        this.cameraMoving = true;
        if (this.motionTimer !== undefined) clearTimeout(this.motionTimer);
        this.motionTimer = setTimeout(() => this.settleCameraMotion(), MOTION_IDLE_MS);
    }

    /// The last camera frame may have been drawn at a lower scale or sample count. Draw one more
    /// for the still image — but only when that actually changes quality, otherwise a redraw would
    /// just add another slow frame after every gesture.
    private settleCameraMotion(): void {
        this.motionTimer = undefined;
        if (!this.cameraMoving) return;
        this.cameraMoving = false;
        if (this.displayMsaaSamples() === 1 && this.lastRenderScale === 1) return;
        for (const view of this.views) view.update();
    }

    /// Queues one full redraw of `view`; resolves whether it drew.
    ///
    /// `isCurrent` is evaluated when the task reaches the front of the queue, not when it is
    /// queued: a camera gesture queues a frame per wheel notch, and draws are serialized, so
    /// without it every stale frame would be drawn ahead of the one the user is looking at. A
    /// frame superseded while waiting drops itself and returns false; the newer frame carries the
    /// same accumulated scene state, so nothing is lost.
    enqueue(view: GingerView, isCurrent?: () => boolean): Promise<boolean> {
        return this.exclusive(async () => {
            if (isCurrent !== undefined && !isCurrent()) return false;
            await this.render(view);
            return true;
        });
    }

    enqueueSelection(view: GingerView): Promise<SelectionRenderResult> {
        return this.exclusive(() => this.renderSelection(view));
    }

    validate(view: GingerView): Promise<string> {
        return this.exclusive(async () => {
            if (view.isClosed || !this.renderer)
                throw new Error("Shared view is not bound to a WebModel yet");
            return this.renderer.validateScene();
        });
    }

    pickCandidates(
        view: GingerView,
        x: number,
        y: number,
        radius: number,
    ): Promise<ReadonlySet<string> | undefined> {
        return this.exclusive(async () => {
            const renderer = this.renderer;
            const viewId = view.viewId;
            const canvas = view.canvasElement;
            if (view.isClosed || !renderer || viewId === undefined || !canvas) return undefined;
            await renderer.prepareView(viewId, canvas.width, canvas.height);
            if (this.renderer !== renderer || view.isClosed || view.viewId !== viewId) return undefined;
            this.applyDisplaySettings();
            view.syncCamera();
            this.applySection(view);
            const result = JSON.parse(await renderer.pickCandidates(viewId, x, y, radius));
            return result ? new Set<string>(result.entityIds) : undefined;
        });
    }

    recover(view: GingerView): Promise<string> {
        return this.exclusive(async () => {
            const renderer = this.renderer;
            if (view.isClosed || !renderer) throw new Error("Shared view is not bound to a WebModel yet");
            const recovered = await renderer.recoverDevice();
            // The last view may have closed while the recovery was pending: `close()` released the shared
            // renderer, so touching it now would throw. The recovered string is still a valid answer.
            if (this.renderer !== renderer) return recovered;
            // Device recovery creates a new renderer, so the transparent background, line width, and display shading must be re-sent.
            renderer.setBackgroundTransparent(true);
            renderer.setEdgeWidth(edgeWidthPx(view.pixelRatio()));
            this.highlighter.invalidateApplied();
            this.displayRenderer = undefined;
            this.applyDisplaySettings();
            // After device recovery, force a re-send of each view's section planes, rather than relying on the engine's internal recovery.
            this.invalidateSection();
            // The transient layer's content is held on the device too. Its staleness check keys on the
            // WebModel object (which survives recovery) plus the dirty flag, so without this the axes,
            // previews, annotations and section frames would disappear for good.
            this.context.touchTransient();
            const stats = JSON.parse(renderer.statsJson());
            if (stats.streaming) await this.context.syncAssemblyStream(stats.streaming);
            return recovered;
        });
    }

    /// Makes the next draw re-send the section planes (called after device recovery or a renderer swap).
    private invalidateSection(): void {
        this.sectionRenderer = undefined;
        this.sectionSignature = "";
    }

    /// Sends the view's section planes to the shared renderer. The renderer holds device-level state, so every view
    /// re-applies its own list before drawing, avoiding cross-contamination between multiple views.
    private applySection(view: GingerView): void {
        const renderer = this.renderer;
        if (!renderer) return;
        const signature = view.sectionPlaneJson();
        if (this.sectionRenderer === renderer && this.sectionSignature === signature) return;
        // Capping is on by default; when the device lacks a stencil, the engine automatically degrades to clipping only.
        renderer.setSection(signature, true);
        this.sectionRenderer = renderer;
        this.sectionSignature = signature;
    }

    /// Sends the studio display shading and edge color to the shared renderer.
    /// Must be called before camera sync, or this frame still draws with the old uniforms.
    private applyDisplaySettings(): void {
        const renderer = this.renderer;
        if (!renderer) return;
        const [red, green, blue] = edgeColorDisplay();
        const useDisplayMode = displayModeEnabled();
        const samples = this.displayMsaaSamples();
        const signature = this.currentDisplaySettingsSignature();
        if (this.displayRenderer === renderer && this.displaySignature === signature) return;
        renderer.setDisplayMode(useDisplayMode);
        renderer.setMsaa(samples);
        renderer.setEdgeCullPixels(EDGE_CULL_PIXELS);
        renderer.setRenderScale(this.displayRenderScale());
        renderer.setEdgeColor(red, green, blue);
        this.displayRenderer = renderer;
        this.displaySignature = signature;
    }

    private exclusive<T>(task: () => Promise<T>): Promise<T> {
        const result = this.renderTask.then(task, task);
        this.renderTask = result.then(
            () => undefined,
            () => undefined,
        );
        return result;
    }

    close(view: GingerView): void {
        this.views.delete(view);
        if (this.renderer && view.viewId !== undefined && view.viewId > 0) {
            this.renderer.removeView(view.viewId);
        }
        view.assignRenderer(undefined, undefined);
        if (this.views.size === 0) {
            // A pending settle must not wake a document it no longer has a renderer for.
            if (this.motionTimer !== undefined) clearTimeout(this.motionTimer);
            this.motionTimer = undefined;
            this.cameraMoving = false;
            // Wait for the in-progress render to finish before freeing, to avoid calling an already-freed wasm object during an await.
            const renderer = this.renderer;
            this.renderer = undefined;
            this.streamDirectory = undefined;
            this.primary = undefined;
            this.context.deactivateAssemblyStream();
            this.renderedRevision = 0;
            this.renderedBaseView = undefined;
            this.renderedPixelRatio = undefined;
            void this.renderTask.then(() => renderer?.free());
        }
    }

    dispose(): void {
        for (const view of [...this.views]) view.close();
    }

    private async renderSelection(view: GingerView): Promise<SelectionRenderResult> {
        const renderer = this.renderer;
        const viewId = view.viewId;
        if (view.isClosed || !view.canvasElement || !renderer || viewId === undefined) return "closed";
        if (view.renderer !== renderer) {
            await this.render(view);
            return "full";
        }
        if (this.renderedBaseView !== view || !this.selectionBaseCurrent()) {
            await this.render(view);
            return "full";
        }
        const selectionChanged = this.highlighter.apply(
            renderer,
            this.context.sceneRevision,
            this.context.pickRevision,
        );
        const transientChanged = this.renderedTransientRevision !== this.context.transientRevision;
        if (transientChanged) {
            this.context.flushTransient(
                renderer,
                annotationCamera(view),
                renderPixelRatio(view.pixelRatio()),
            );
        }
        if (!selectionChanged && !transientChanged) return "unchanged";
        this.applyDisplaySettings();
        view.syncCamera();
        this.applySection(view);
        const drawn = await renderer.redrawSelectionView(viewId);
        if (!drawn) {
            await this.render(view);
            return "full";
        }
        if (transientChanged) this.renderedTransientRevision = this.context.transientRevision;
        view.layoutLabels();
        return "overlay";
    }

    private selectionBaseCurrent(): boolean {
        return (
            this.renderedRevision === this.context.sceneRevision &&
            this.renderedPickRevision === this.context.pickRevision &&
            this.displaySignature === this.currentDisplaySettingsSignature() &&
            !this.context.hasPendingDisplayChanges
        );
    }

    private async render(view: GingerView): Promise<void> {
        if (view.isClosed || !view.canvasElement) return;
        const pixelRatio = renderPixelRatio(view.pixelRatio());
        this.context.pixelRatio = pixelRatio;
        const pixelRatioChanged =
            this.renderedPixelRatio !== undefined && this.renderedPixelRatio !== pixelRatio;
        if (pixelRatioChanged) this.renderer?.setEdgeWidth(edgeWidthPx(pixelRatio));
        await this.context.updateAssembly(view);
        // The view may be closed during streaming/assembly sync; we can't return early when there's no renderer yet,
        // or rebuildRenderer would never have a caller.
        if (view.isClosed) return;
        // The transient layer always has content (the world-origin coordinate frame), so an empty document needs a
        // renderer from the start (the scene carries one hidden anchor instance).
        if (!this.renderer && this.context.needsRenderer()) {
            await this.rebuildRenderer(view);
        }
        const ratioNeedsRebuild =
            this.renderedPixelRatio !== undefined && this.renderedPixelRatio !== pixelRatio;
        if (!this.renderer || this.renderedRevision !== this.context.sceneRevision || ratioNeedsRebuild) {
            await this.rebuildRenderer(view, pixelRatioChanged);
        }
        if (!this.renderer || view.isClosed || !view.canvasElement) return;
        if (view.renderer !== this.renderer) this.attachView(view);
        const viewId = view.viewId;
        if (viewId === undefined) throw new Error("Shared view is not bound to a WebModel yet");
        await this.renderer.prepareView(viewId, view.canvasElement.width, view.canvasElement.height);
        if (!this.renderer || view.isClosed) return;
        await this.context.syncIncremental(this.renderer);
        if (!this.renderer || view.isClosed) return;
        this.applyDisplaySettings();
        this.lastRenderScale = this.displayRenderScale();
        view.syncCamera();
        this.highlighter.apply(this.renderer, this.context.sceneRevision, this.context.pickRevision);
        // Transient visuals go through the engine's transient layer: previews/snaps/translucent source geometry don't enter the scene record stream.
        this.context.flushTransient(this.renderer, annotationCamera(view), pixelRatio);
        this.renderedTransientRevision = this.context.transientRevision;
        await this.pumpAssemblyStream(viewId);
        if (!this.renderer || view.isClosed) return;
        view.preparePicking();
        this.renderedPickRevision = this.context.pickRevision;
        this.applySection(view);
        await this.renderer.redrawView(viewId);
        this.renderedBaseView = view;
        view.layoutLabels();
    }

    private async rebuildRenderer(primary: GingerView, forceFull = false): Promise<void> {
        const revision = this.context.sceneRevision;
        if (this.context.usesNativeAssemblyStreaming()) {
            await this.rebuildNativeAssembly(primary, revision);
            return;
        }
        // The current renderer may still be a streaming scene; the streaming pool doesn't accept local patches, so we
        // must go through a whole-group replacement first. A failed patch also falls back to whole-group, avoiding
        // retrying the same error every frame.
        const wasStreaming = this.streamDirectory !== undefined;
        this.streamDirectory = undefined;
        this.context.deactivateAssemblyStream();
        // Patch expansion also reads each node's display mesh. Prepare all new OCC shapes together
        // before choosing the patch path, otherwise each copied node falls back to a synchronous mesh.
        // A progressive frame waits only for the first Worker results: the rest are patched in as
        // they land, instead of holding the picture until every shape is meshed.
        const preparation = this.context.prepareMeshes();
        await (this.context.progressiveMesh ? preparation.first : preparation.done);
        if (primary.isClosed || !primary.canvasElement) return;
        if (this.renderer && !wasStreaming && !forceFull) {
            const incremental = this.context.buildPatch();
            if (incremental) {
                try {
                    // The vertices travel in the engine's binary buffer: the JSON keeps the keys,
                    // indices and face ids, and a mesh batch large enough to matter no longer pays
                    // an object per vertex.
                    const encoded = cadPatchBinary(
                        incremental.candidate.patch,
                        renderPixelRatio(primary.pixelRatio()),
                    );
                    const result = JSON.parse(
                        this.renderer.applyCadPatch(encoded.json, false, undefined, encoded.vertices),
                    );
                    this.context.commitPatch(incremental.candidate, result, incremental.changed);
                    this.renderedRevision = revision;
                    this.renderedPixelRatio = renderPixelRatio(primary.pixelRatio());
                    return;
                } catch (error) {
                    console.warn("Ginger incremental patch failed; falling back to a full rebuild", error);
                }
            }
        }
        const rebuildStarted = performance.now();
        const scene = this.context.buildScene();
        wasmInitialization ??= init();
        await wasmInitialization;
        if (primary.isClosed || !primary.canvasElement) return;
        if (scene.instances.length + scene.lineInstances.length === 0) {
            this.renderer?.free();
            this.renderer = undefined;
            this.primary = undefined;
            this.invalidateSection();
            for (const view of this.views) view.assignRenderer(undefined, undefined);
            this.renderedRevision = revision;
            this.renderedPixelRatio = renderPixelRatio(primary.pixelRatio());
            return;
        }
        const bytes = encodeCadBinary(scene, renderPixelRatio(primary.pixelRatio()));
        // Texture payload (empty when no material uses a texture): whole-group replacement must carry it along, or after
        // swapping textures the old atlas remains on the GPU.
        const texturesJson = scene.textures?.json ?? "";
        const textureBytes = scene.textures?.bytes ?? new Uint8Array(0);
        if (this.renderer) {
            this.renderer.replaceCadBinarySceneWithTextures(
                bytes,
                texturesJson,
                textureBytes,
                CHUNK_BYTES,
                GEOMETRY_BUDGET_MIB,
            );
        } else {
            if (!primary.canvasElement) return;
            this.primary = primary;
            this.renderer = await createCadBinaryModelRendererWithTextures(
                primary.canvasElement,
                bytes,
                texturesJson,
                textureBytes,
                CHUNK_BYTES,
                STREAM_CHUNK_BYTES,
                this.viewLayout(),
                // Building the renderer can validate the whole GPU expansion against a CPU reference
                // stream. That pass rebuilds every record/stream on the CPU and fails the build on a
                // single pixel's colour difference, which an interactive viewport cannot afford; with
                // the lightweight checks (record counts, ID bounds, pixel tallies) a scene with real
                // content avoids it, and the per-pixel reference stays in the engine's native tests
                // and in scenarios that ask for it explicitly. An empty document still builds a
                // renderer for the transient origin axes, but its scene holds only the hidden anchor:
                // that frame is legitimately empty, and the lightweight check refuses an image with no
                // visible pixels, while the full one compares two empty images and passes.
                hasVisibleInstance(scene) ? "lightweight" : "full",
                "expanded",
                0,
                GEOMETRY_BUDGET_MIB,
                primary.cameraController.fovDegrees,
            );
            // Transparent background: clear alpha is set to 0 and the canvas uses premultiplied alpha, revealing the app viewport's background.
            this.renderer.setBackgroundTransparent(true);
            this.renderer.setEdgeWidth(edgeWidthPx(renderPixelRatio(primary.pixelRatio())));
            if (this.views.size === 0) {
                this.renderer.free();
                this.renderer = undefined;
                this.primary = undefined;
                return;
            }
        }
        this.applyInstanceMapping();
        this.renderedRevision = revision;
        this.renderedPixelRatio = renderPixelRatio(primary.pixelRatio());
        for (const view of this.views) this.attachView(view);
        // The progressive mesh path spaces its redraws by the last one's cost, and a bulk arrival
        // is drawn by this rebuild rather than a patch. Optional so a context double without the
        // timing hook still renders.
        this.context.noteRedrawMs?.(performance.now() - rebuildStarted);
    }

    /// Back-fills entity indices using the real slots returned by the renderer; document array order does not equal render slots.
    private applyInstanceMapping(): void {
        if (!this.renderer) return;
        const mapping = JSON.parse(this.renderer.cadEntityInstances()) as Record<
            string,
            { surface: number[]; line: number[] }
        >;
        this.context.applyInstanceMapping(mapping);
        // A re-send of the same scene (pixel-ratio change) can renumber the slots without moving any
        // revision, so the cached selection must be rebuilt against the new mapping.
        this.highlighter.invalidateApplied();
    }

    private async rebuildNativeAssembly(primary: GingerView, revision: number): Promise<void> {
        wasmInitialization ??= init();
        await wasmInitialization;
        try {
            // With no assembly instances there is nothing to stream: an empty document carries only a hidden anchor instance
            // for the origin coordinate frame, so we can't export one directory now and a second one after the assembly is
            // created (that would give a real assembly two directories, and the undo-reuse assertion would fail with it).
            if (!this.context.hasAssemblyInstances()) {
                // The image disappears with the renderer; when the empty assembly is restored, the directory
                // cache still holds the old stream, so the undo reuses it instead of rebuilding.
                this.clearRenderer();
                this.renderedRevision = revision;
                this.renderedPixelRatio = renderPixelRatio(primary.pixelRatio());
                return;
            }
            // When the same assembly's directory hits IndexedDB, reuse it directly and skip full meshing and spatial binning.
            let directory = await this.context.reuseAssemblyStreamDirectory(
                ASSEMBLY_DIRECTORY_CHUNK_BYTES,
                GEOMETRY_BUDGET_MIB,
            );
            if (!directory) {
                if (this.context.usesIncrementalAssemblyWriter()) {
                    // Incremental writing doesn't fully mesh first, nor does it build a whole GingerDocument.
                    directory = await this.context.createAssemblyStreamDirectory(
                        undefined,
                        ASSEMBLY_DIRECTORY_CHUNK_BYTES,
                        GEOMETRY_BUDGET_MIB,
                        () => primary.isClosed,
                    );
                } else {
                    await this.context.prepareAssemblyStream();
                    const scene = this.context.buildScene();
                    if (primary.isClosed || !primary.canvasElement) return;
                    if (scene.instances.length + scene.lineInstances.length === 0) {
                        this.clearRenderer();
                        this.renderedRevision = revision;
                        this.renderedPixelRatio = renderPixelRatio(primary.pixelRatio());
                        return;
                    }
                    directory = await this.context.createAssemblyStreamDirectory(
                        scene,
                        ASSEMBLY_DIRECTORY_CHUNK_BYTES,
                        GEOMETRY_BUDGET_MIB,
                    );
                }
            }
            if (!primary.canvasElement) return;
            const budgetMiB = this.context.assemblyBudgetBytes / 1048576;
            if (this.renderer) {
                this.renderer.replaceStreamingScene(directory.manifest, 0, directory.firstChunk, budgetMiB);
            } else {
                this.primary = primary;
                this.renderer = await createStreamingModelRenderer(
                    primary.canvasElement,
                    directory.manifest,
                    0,
                    directory.firstChunk,
                    this.streamingViewLayout(),
                    STREAM_CHUNK_BYTES,
                    budgetMiB,
                    primary.cameraController.fovDegrees,
                );
                this.renderer.setBackgroundTransparent(true);
                this.renderer.setEdgeWidth(edgeWidthPx(renderPixelRatio(primary.pixelRatio())));
            }
            if (this.views.size === 0) {
                this.clearRenderer();
                return;
            }
            this.streamDirectory = directory;
            await this.context.activateAssemblyStream(directory);
            this.applyInstanceMapping();
            this.renderedRevision = revision;
            this.renderedPixelRatio = renderPixelRatio(primary.pixelRatio());
            for (const view of this.views) this.attachView(view);
        } catch (error) {
            await this.context.restoreAssemblyStream();
            throw error;
        }
    }

    private async pumpAssemblyStream(viewId: number): Promise<void> {
        const directory = this.streamDirectory;
        const renderer = this.renderer;
        if (!directory || !renderer) return;
        let remaining = directory.totalChunks * 2 + 1;
        while (remaining-- > 0) {
            const status = JSON.parse(renderer.nextStreamingChunk(viewId)) as AssemblyStreamStatus;
            await this.context.syncAssemblyStream(status);
            if (status.nextChunk === null) return;
            const chunkId = status.nextChunk;
            try {
                const bytes = await directory.readChunk(chunkId);
                const loaded = JSON.parse(await renderer.loadStreamingChunk(chunkId, bytes)) as
                    | AssemblyStreamStatus
                    | { outcome: string; status: AssemblyStreamStatus };
                // A capacity defer returns as a success result wrapped in {outcome, scope, kind, status}.
                await this.context.syncAssemblyStream("status" in loaded ? loaded.status : loaded);
            } catch (error) {
                const deferred = JSON.parse(
                    await renderer.deferStreamingChunk(
                        chunkId,
                        `Failed to load Assembly chunk ${chunkId}: ${String(error)}`,
                    ),
                );
                await this.context.syncAssemblyStream(deferred.status ?? deferred);
            }
        }
        throw new Error("Assembly streaming residency scheduling did not converge");
    }

    private clearRenderer(): void {
        this.renderer?.free();
        this.renderer = undefined;
        this.streamDirectory = undefined;
        this.primary = undefined;
        this.displayRenderer = undefined;
        this.renderedPixelRatio = undefined;
        this.invalidateSection();
        this.context.deactivateAssemblyStream();
        for (const view of this.views) view.assignRenderer(undefined, undefined);
    }

    private attachView(view: GingerView): void {
        if (!this.renderer || !view.canvasElement) return;
        if (view.renderer === this.renderer && view.viewId !== undefined) return;
        if (view === this.primary) {
            view.assignRenderer(this.renderer, 0);
            return;
        }
        const id = this.renderer.addView(view.canvasElement);
        view.assignRenderer(this.renderer, id);
    }

    private viewLayout(): Float32Array {
        return new Float32Array([Math.PI / 4, 0.5, 3, 0, 0, 0, 0, 2048, 0, 4096, 1024, 256, 2]);
    }

    private streamingViewLayout(): Float32Array {
        const view = this.viewLayout();
        return new Float32Array([...view.subarray(0, 8), view[9], view[10], view[11]]);
    }
}

/// Whether anything in the scene will be drawn. An empty document still carries one hidden anchor
/// instance, because the transient origin axes need a renderer to draw on.
function hasVisibleInstance(scene: GingerDocument): boolean {
    const visible = (instance: GingerInstance) => (instance.flags & HIDDEN_FLAG) === 0;
    return scene.instances.some(visible) || scene.lineInstances.some(visible);
}

/// The camera quantities needed for annotation text orientation: a perspective camera uses the eye point, while an orthographic one has the same direction everywhere.
function annotationCamera(view: GingerView): AnnotationCamera {
    const controller = view.cameraController;
    return {
        eye: controller.cameraType === "perspective" ? controller.cameraPosition : undefined,
        forward: view.direction(),
        up: view.up(),
    };
}
