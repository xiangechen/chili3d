// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    BoundingBox,
    type CameraTransitionOptions,
    Config,
    type HtmlTextOptions,
    type IDocument,
    type IHtmlText,
    type INode,
    type INodeFilter,
    type IShapeFilter,
    type IView,
    type IViewGizmo,
    isReferenceGeometryNode,
    Logger,
    type NodeRecord,
    Observable,
    type Plane,
    type PropertyChangedHandler,
    PubSub,
    type Ray,
    SectionPlaneNode,
    type ShapeType,
    ShapeTypeUtils,
    sectionPlaneNodes,
    type ToImageOptions,
    ViewGizmo,
    type ViewMode,
    type VisualShapeData,
    type XY,
    XYZ,
    type XYZLike,
} from "@chili3d/core";
import type { WebModel } from "../lib/ginger_web";
import { pickAnnotation } from "./annotationPick";
import { GingerCameraController, type GingerCameraProbe } from "./cameraController";
import { GingerCpuPicker } from "./cpuPicker";
import type { ScreenRect } from "./entityBvh";
import { PickMapper } from "./pickMapper";
import { sectionPlaneTuples } from "./sectionEdges";
import type { GingerSharedContext, SelectionRenderResult } from "./sharedContext";
import style from "./view.module.css";
import type { GingerVisualContext } from "./visualContext";
import type { GingerVisualEntity } from "./visualObject";

// GPU candidates need an ID patch and a record readback. Small scenes keep the existing cache path;
// in large scenes a bounded CPU ray is cheaper than those two synchronous round trips. The size is
// `GingerVisualContext.shapeCount`, i.e. node count: an assembly asks for GPU candidates, whose
// instance-based query already handles one node with many members.
const GPU_CANDIDATE_SCENE_SIZE = 1024;
const GPU_CANDIDATE_RAY_SIZE = 4096;

interface PointPickCandidates {
    entityIds?: ReadonlySet<string>;
    entities?: readonly GingerVisualEntity[];
    /// Pick revision the CPU entity list was read at: the entity objects themselves are not filtered
    /// again by the picker, so a list from a superseded revision (a removed node's entity) is dropped.
    revision?: number;
}

export class GingerView extends Observable implements IView {
    readonly cameraController: GingerCameraController;
    private readonly gizmo: IViewGizmo;
    private readonly pickMapper: PickMapper;
    private readonly cpuPicker: GingerCpuPicker;
    private readonly labels = new Set<GingerHtmlText>();
    private resizeObserver?: ResizeObserver;
    private canvas?: HTMLCanvasElement;
    renderer?: WebModel;
    viewId?: number;
    private generation = 0;
    /// Camera-pose version: the screen bounding box cache for rectangle picking invalidates by it (the viewport size is counted separately in the signature).
    private cameraVersion = 0;
    private needsUpdate = false;
    private selectionUpdate = false;
    private lastFullSignature?: string;
    private lastHighlightRevision = -1;
    private lastTransientRevision = -1;
    private frameRequested = false;
    /// Timestamp of the previous frame, used by the camera flight animation to advance by frame interval.
    private lastFrameTime?: number;
    private closed = false;
    private capturePixelRatio?: number;
    private _dom?: HTMLElement;
    private _workplane: Plane;
    private _name: string;
    /// Section-plane nodes in the document; the view only reads them and generates planes in node order, without writing state back into the shared model.
    private sectionNodes: SectionPlaneNode[] = [];
    private readonly sectionNodeListeners = new Map<SectionPlaneNode, (property: string) => void>();

    constructor(
        readonly document: IDocument,
        name: string,
        workplane: Plane,
        private readonly context: GingerVisualContext,
        private readonly shared: GingerSharedContext,
    ) {
        super();
        this._name = name;
        this._workplane = workplane;
        this.pickMapper = new PickMapper(() => context.visuals());
        this.cpuPicker = new GingerCpuPicker(
            () => context.visuals(),
            () => context.pickRevision,
            this.pickMapper,
            () => context.annotationTargets(),
        );
        this.cameraController = new GingerCameraController(
            () => {
                // Triggered by scene lookAt, the app layer's fitContent, and user orbiting alike.
                this.cameraVersion++;
                this.syncCamera();
                // Motion frames are drawn at 1× samples; the shared context restores 4× once the
                // pose has been still for a moment, which also redraws the settled image.
                this.shared.noteCameraMotion();
            },
            (options) => this.fitBounds(options),
            this.cameraProbe(),
            // Timed flights advance only from this view's render loop, and a caller may install one
            // (the sketch editor does) without calling `update()` itself.
            () => this.update(),
        );
        // `this` also satisfies ViewGizmoView: cameraController is ready, and update() schedules a redraw.
        this.gizmo = new ViewGizmo(this);
        this.shared.register(this);
        this.document.application.views.push(this);
        this.document.modelManager.addNodeObserver(this.syncSectionNodes);
        this.syncSectionNodes();
    }

    override onPropertyChanged(handler: PropertyChangedHandler<any, any>): void {
        super.onPropertyChanged(handler);
    }

    override removePropertyChanged(handler: PropertyChangedHandler<any, any>): void {
        super.removePropertyChanged(handler);
    }

    get name(): string {
        return this._name;
    }

    set name(value: string) {
        const previous = this._name;
        this._name = value;
        this.emitPropertyChanged("name", previous);
    }

    get mode(): ViewMode {
        // The engine's instance flags are document-wide (one scene/renderer per document), so this is not
        // a per-view setting; reading the shared value keeps `mode` honest instead of reporting a value
        // the other views do not render. Three can keep it per view because each camera carries its own
        // layers; Ginger would need per-view instance flags in the engine to do the same.
        return this.context.viewMode;
    }

    set mode(value: ViewMode) {
        const previous = this.context.viewMode;
        if (!this.context.setViewMode(value)) return;
        // Every view of this document now renders `value`; announce it on all of them so their mode
        // menus follow, and redraw each (the shared `setFacesVisible` only schedules a frame when the
        // face visibility itself changed).
        for (const view of this.document.application.views) {
            if (view === this || view.document !== this.document) continue;
            if (!(view instanceof GingerView)) continue;
            view.emitPropertyChanged("mode", previous);
            view.update();
        }
        this.emitPropertyChanged("mode", previous);
        this.update();
    }

    get isClosed(): boolean {
        return this.closed;
    }

    get width(): number {
        return this._dom?.clientWidth ?? 1;
    }

    get height(): number {
        return this._dom?.clientHeight ?? 1;
    }

    get dom(): HTMLElement | undefined {
        return this._dom;
    }

    get canvasElement(): HTMLCanvasElement | undefined {
        return this.canvas;
    }

    assignRenderer(renderer: WebModel | undefined, viewId: number | undefined): void {
        const released = this.renderer !== undefined && renderer === undefined;
        this.renderer = renderer;
        this.viewId = viewId;
        // After the renderer is released, the canvas still holds the last presented frame: when the last object is
        // deleted, the viewport keeps showing geometry that no longer exists, and because an empty scene creates no
        // renderer, no redraw can clear it.
        if (released) this.resetCanvas();
    }

    /// Swaps in a new canvas of the same size, discarding the frames already presented by the old canvas.
    ///
    /// WebGPU's swap chain does not clear on `device.destroy()`, nor does resizing (measured; the browser keeps
    /// compositing the last presented frame). Only swapping in a canvas element that has never presented a frame
    /// can return the viewport to blank.
    private resetCanvas(): void {
        const previous = this.canvas;
        if (!previous) return;
        const fresh = this.newCanvas();
        fresh.width = previous.width;
        fresh.height = previous.height;
        if (previous.isConnected) previous.replaceWith(fresh);
        else previous.remove();
        this.canvas = fresh;
    }

    /// The canvas's style is configured only once at creation; `resize` changes only the pixel dimensions, not the CSS.
    private newCanvas(): HTMLCanvasElement {
        const canvas = document.createElement("canvas");
        canvas.style.cssText = "display:block;width:100%;height:100%;touch-action:none;";
        return canvas;
    }

    get workplane(): Plane {
        return this._workplane;
    }

    set workplane(value: Plane) {
        const previous = this._workplane;
        this._workplane = value;
        this.emitPropertyChanged("workplane", previous);
    }

    get sectionPlanes(): readonly Plane[] {
        // The engine accepts at most 3 planes; returns them in node order and filters invisible nodes, consistent with Three.
        return this.sectionNodes
            .filter((node) => node.visible && node.parentVisible)
            .map((node) => node.plane)
            .slice(0, 3);
    }

    /// World-plane JSON sent to the engine before rendering. The shared renderer holds device-level state, so every
    /// view re-applies its own plane list before drawing, avoiding cross-contamination.
    sectionPlaneJson(): string {
        return JSON.stringify(sectionPlaneTuples(this.sectionPlanes));
    }

    /// Section-state statistics. `sectionPixels` comes from the engine stats; the current engine only publishes that
    /// value on creation/full validation and doesn't refresh it after `redrawView`, so it may lag behind the current frame.
    sectionStats(): {
        planes: number;
        capping: boolean;
        cappingSupported: boolean;
        edgeSegments: number;
        edgeRebuildMs: number;
        edgeBuilds: number;
        edgeChecksum: number;
        sectionPixels: number;
        frameSegments: number;
        frameTriangles: number;
    } {
        const edges = this.context.sectionEdgeStats();
        const frames = this.context.sectionFrameStats();
        let capping = false;
        let cappingSupported = false;
        let sectionPixels = 0;
        if (this.renderer) {
            try {
                const state = JSON.parse(this.renderer.sectionState());
                capping = state.capping === true;
                cappingSupported = state.cappingSupported === true;
                const stats = JSON.parse(this.renderer.statsJson());
                if (typeof stats.sectionPixels === "number") sectionPixels = stats.sectionPixels;
            } catch {
                // Keep the default values when the read fails during a device recovery or release window.
            }
        }
        return {
            planes: this.sectionPlanes.length,
            capping,
            cappingSupported,
            edgeSegments: edges.segments,
            edgeRebuildMs: edges.rebuildMs,
            edgeBuilds: edges.builds,
            edgeChecksum: edges.checksum,
            sectionPixels,
            frameSegments: frames.segments,
            frameTriangles: frames.triangles,
        };
    }

    private readonly syncSectionNodes = (records?: NodeRecord[]) => {
        if (records !== undefined && !records.some(sectionPlaneAffected)) return;
        const nodes = sectionPlaneNodes(this.document);
        const unchanged =
            nodes.length === this.sectionNodes.length &&
            nodes.every((node, index) => node === this.sectionNodes[index]);
        for (const [node, listener] of this.sectionNodeListeners) {
            if (nodes.includes(node)) continue;
            node.removePropertyChanged(listener);
            this.sectionNodeListeners.delete(node);
        }
        for (const node of nodes) {
            if (this.sectionNodeListeners.has(node)) continue;
            const listener = (property: string) => {
                if (property === "plane" || property === "visible" || property === "parentVisible") {
                    this.update();
                }
            };
            node.onPropertyChanged(listener);
            this.sectionNodeListeners.set(node, listener);
        }
        this.sectionNodes = nodes;
        // When the set is unchanged there's no need to redraw section frames and intersection lines; `update()` also does
        // per-frame section-edge rebuilds, so calling it for every node during batch creation would make the cost grow
        // with scene size.
        if (unchanged) return;
        this.update();
    };

    setDom(element: HTMLElement): void {
        this._dom = element;
        if (!this.canvas) this.canvas = this.newCanvas();
        // Don't empty the element: before setDom, Viewport has already rendered the view controls into it (acts, view
        // mode, perspective/orthographic/section/zoom buttons), and replaceChildren would delete them all. Only detach
        // and attach our own canvas, leaving the other controls in place.
        this.canvas.remove();
        element.appendChild(this.canvas);
        this.gizmo.setDom(element);
        this.resizeObserver?.disconnect();
        this.resizeObserver = new ResizeObserver(() => this.resize(this.width, this.height));
        this.resizeObserver.observe(element);
        this.resize(this.width, this.height);
        this.gizmo.update();
        this.shared.attach(this);
    }

    update(forceFull = false): void {
        // Section edges are rebuilt only when planes/geometry change; dedup here by signature so normal frames don't re-intersect.
        this.context.updateSectionEdges(this.sectionPlanes);
        // The section plane's reference frame and name label (Three's `ThreeSectionPlaneObject`) also go through the transient layer.
        this.context.updateSectionFrames(this.sectionNodes);
        const kind = forceFull ? "full" : this.updateKind();
        if (kind !== "none") {
            this.selectionUpdate = kind === "selection";
            this.needsUpdate = true;
        }
        this.generation++;
        if (!this.needsUpdate || this.frameRequested || this.closed || !this.canvas) return;
        this.frameRequested = true;
        requestAnimationFrame(() => {
            this.frameRequested = false;
            const now = Date.now();
            const delta = this.lastFrameTime === undefined ? 0 : now - this.lastFrameTime;
            this.lastFrameTime = now;
            // Camera flight animation (view switch/Fit): if still moving, schedule another frame and advance the image by frame interval.
            if (this.cameraController.tick(delta)) this.update();
            if (!this.needsUpdate || this.closed) return;
            this.needsUpdate = false;
            // The orientation gizmo follows the camera pose and updates in the same frame as the viewport redraw.
            this.gizmo.update();
            const render = this.selectionUpdate ? this.enqueueSelectionRender() : this.enqueueRender();
            void render.catch((error) => {
                Logger.error("Ginger render failed", error);
                // A transient failure (a lost device, a rebuild that raced the frame) must not leave the
                // frame dropped until some unrelated edit schedules the next one. Retry once; a
                // persistent failure stops here instead of spinning the render loop.
                if (this.closed || this.renderRetried) return;
                this.renderRetried = true;
                this.update(true);
            });
        });
    }

    private updateKind(): "full" | "selection" | "none" {
        if (
            this.cameraController.isTransitioning ||
            this.context.hasPendingDisplayChanges ||
            this.lastFullSignature !== this.fullSignature()
        )
            return "full";
        if (this.lastTransientRevision !== this.context.transientRevision) return "selection";
        return this.lastHighlightRevision === this.shared.highlightRevision ? "none" : "selection";
    }

    private fullSignature(): string {
        return [
            this.context.sceneRevision,
            this.context.pickRevision,
            this.context.hasPendingDisplayChanges,
            this.shared.displaySettingsSignature,
            this.cameraVersion,
            this.width,
            this.height,
            this.sectionPlaneJson(),
        ].join("|");
    }

    /// Whether the last failed render has already had its automatic retry.
    private renderRetried = false;

    whenReady(): Promise<void> {
        return this.enqueueRender();
    }

    validateScene(): Promise<string> {
        return this.shared.validate(this);
    }

    recoverDevice(): Promise<string> {
        return this.shared.recover(this);
    }

    up(): XYZ {
        return this.cameraController.cameraUp;
    }

    direction(): XYZ {
        return this.cameraController.direction();
    }

    rayAt(mx: number, my: number): Ray {
        return this.cameraController.rayAt(mx, my, this.width, this.height);
    }

    screenToWorld(mx: number, my: number): XYZ {
        const ray = this.rayAt(mx, my);
        const distance = this.cameraController.cameraPosition.distanceTo(this.cameraController.cameraTarget);
        return ray.point.add(ray.direction.multiply(distance));
    }

    worldToScreen(point: XYZ): XY {
        return this.cameraController.worldToScreen(point, this.width, this.height);
    }

    isBoundsVisible(bounds: BoundingBox): boolean {
        const corners = [
            [bounds.min.x, bounds.min.y, bounds.min.z],
            [bounds.min.x, bounds.min.y, bounds.max.z],
            [bounds.min.x, bounds.max.y, bounds.min.z],
            [bounds.min.x, bounds.max.y, bounds.max.z],
            [bounds.max.x, bounds.min.y, bounds.min.z],
            [bounds.max.x, bounds.min.y, bounds.max.z],
            [bounds.max.x, bounds.max.y, bounds.min.z],
            [bounds.max.x, bounds.max.y, bounds.max.z],
        ].map(([x, y, z]) => new XYZ({ x, y, z }));
        const direction = this.direction();
        const eye = this.cameraController.cameraPosition;
        if (corners.every((point) => point.sub(eye).dot(direction) <= 0)) return false;
        const projected = corners.map((point) => this.worldToScreen(point));
        return !(
            projected.every((point) => point.x < 0) ||
            projected.every((point) => point.x > this.width) ||
            projected.every((point) => point.y < 0) ||
            projected.every((point) => point.y > this.height)
        );
    }

    assemblyStats() {
        return this.context.assemblyStats();
    }

    meshStats() {
        return this.context.meshStats();
    }

    preparePicking(): void {
        this.cpuPicker.prepare();
    }

    /// Geometry counts of the annotations most recently uploaded to the transient layer (world-space segments/triangles).
    /// Annotations go through the transient layer and don't enter `statsJson`'s document-scene statistics, so they are
    /// exposed separately here for regression assertions.
    annotationStats() {
        return this.context.annotationStats();
    }

    /// Count of per-segment edge-color overlay lines (drawn by the transient layer when a sketch colors by constraint state).
    edgeOverlayStats() {
        return this.context.edgeOverlayStats();
    }

    /// Shows only the given nodes' visuals; consistent with Three's camera layer-building semantics (cumulative, picking unaffected).
    isolate(nodes: INode[]): void {
        this.context.isolate(nodes);
    }

    unisolate(): void {
        this.context.unisolate();
    }

    /// Physical pixels per CSS pixel for this canvas. Image capture pins the ratio to 1 (Three renders
    /// to a render target at pixelRatio 1 too), so transient sizes keyed on it match the target.
    pixelRatio(): number {
        return this.capturePixelRatio ?? globalThis.devicePixelRatio ?? 1;
    }

    resize(width: number, height: number): void {
        if (!this.canvas) return;
        const ratio = this.pixelRatio();
        const pixelWidth = Math.max(1, Math.round(width * ratio));
        const pixelHeight = Math.max(1, Math.round(height * ratio));
        // ResizeObserver reports the same size again. A repeated resize must not increment generation: detectShapes/rect
        // compare the generation before and after an await, and when it is bumped by an unrelated resize they're
        // misjudged as stale and return an empty result (this is what caused the intermittent empty hits in the M2c
        // orthographic view).
        const changed = this.canvas.width !== pixelWidth || this.canvas.height !== pixelHeight;
        this.canvas.width = pixelWidth;
        this.canvas.height = pixelHeight;
        this.cameraController.setAspect(width / Math.max(height, 1));
        this.cameraController.setViewportHeight(height);
        if (changed) this.update();
    }

    async toImage(options?: ToImageOptions): Promise<string> {
        await this.whenReady();
        const restore =
            options?.width !== undefined && options.height !== undefined
                ? this.beginImageCapture(options.width, options.height)
                : undefined;
        try {
            await this.whenReady();
            return this.captureImage(options);
        } finally {
            restore?.();
            if (restore) await this.whenReady();
        }
    }

    beginImageCapture(width: number, height: number): () => void {
        const previous = { width: this.width, height: this.height, ratio: this.capturePixelRatio };
        this.capturePixelRatio = 1;
        this.resize(width, height);
        return () => {
            this.capturePixelRatio = previous.ratio;
            this.resize(previous.width, previous.height);
        };
    }

    private captureImage(options?: ToImageOptions): string {
        if (!this.canvas) throw new Error("Ginger canvas is not initialized");
        const maxSize = options?.maxSize ?? Number.POSITIVE_INFINITY;
        if (Math.max(this.canvas.width, this.canvas.height) <= maxSize) {
            return this.canvas.toDataURL(options?.mimeType, options?.quality);
        }
        const scale = maxSize / Math.max(this.canvas.width, this.canvas.height);
        const output = document.createElement("canvas");
        output.width = Math.max(1, Math.round(this.canvas.width * scale));
        output.height = Math.max(1, Math.round(this.canvas.height * scale));
        const context = output.getContext("2d");
        if (!context) return this.canvas.toDataURL(options?.mimeType, options?.quality);
        context.drawImage(this.canvas, 0, 0, output.width, output.height);
        return output.toDataURL(options?.mimeType, options?.quality);
    }

    /// Synchronous query for camera gestures: on middle-button press the object under the mouse (when nothing is
    /// selected) must serve as the rotation center, and it can't wait a frame. Picking uses the CPU picker with the same
    /// geometry as `detectShapes`, just without waiting for rendering.
    private cameraProbe(): GingerCameraProbe {
        const center = (bounds: BoundingBox) =>
            new XYZ({
                x: (bounds.min.x + bounds.max.x) / 2,
                y: (bounds.min.y + bounds.max.y) / 2,
                z: (bounds.min.z + bounds.max.z) / 2,
            });
        return {
            visualCenter: (x, y) => {
                const visual = this.cpuPicker
                    .pickVisuals(this.rayAt(x, y), x, y, this.pickProjection())
                    .at(0);
                const bounds = visual?.worldBoundingBox();
                return bounds ? center(bounds) : undefined;
            },
            selectionCenter: () => {
                let bounds: BoundingBox | undefined;
                for (const node of this.document.selection.getSelectedNodes()) {
                    const box = this.context.getVisual(node)?.worldBoundingBox();
                    if (!box) continue;
                    bounds = bounds ? BoundingBox.combine(bounds, box) : box;
                }
                return bounds ? center(bounds) : undefined;
            },
        };
    }

    private async pointCandidates(
        x: number,
        y: number,
        includeHiddenVisuals?: boolean,
        shapeType?: ShapeType,
    ): Promise<PointPickCandidates> {
        if (
            includeHiddenVisuals ||
            !this.renderer ||
            this.viewId === undefined ||
            (shapeType !== undefined &&
                (!ShapeTypeUtils.isWhole(shapeType) || ShapeTypeUtils.hasVertex(shapeType)))
        ) {
            return {};
        }
        if (this.context.shapeCount > GPU_CANDIDATE_SCENE_SIZE) {
            // The CPU ray is the same broad phase the picker runs anyway, so it does not need the
            // GPU-candidate preconditions: an on-top or isolated visual (which the GPU query cannot
            // filter correctly) still gets a bounded candidate list here.
            const revision = this.context.pickRevision;
            const entities = this.cpuPicker.rayCandidates(
                this.rayAt(x, y),
                Config.instance.SnapDistance,
                (distance) => this.worldPerPixel(distance),
            );
            if (entities.length <= GPU_CANDIDATE_RAY_SIZE) return { entities, revision };
        }
        return this.context.supportsGpuPickCandidates() ? this.gpuCandidates(x, y) : {};
    }

    private async gpuCandidates(x: number, y: number): Promise<PointPickCandidates> {
        const canvas = this.canvas;
        if (!canvas) return {};
        const scaleX = canvas.width / Math.max(this.width, 1);
        const scaleY = canvas.height / Math.max(this.height, 1);
        const px = Math.floor(x * scaleX);
        const py = Math.floor(y * scaleY);
        if (px < 0 || py < 0 || px >= canvas.width || py >= canvas.height) return {};
        const radius = Math.ceil(Config.instance.SnapDistance * Math.max(scaleX, scaleY));
        try {
            const entityIds = await this.shared.pickCandidates(this, px, py, radius);
            return entityIds?.size ? { entityIds } : {};
        } catch (error) {
            Logger.debug("Ginger pick candidate query failed; falling back to CPU picking", error);
            return {};
        }
    }

    async detectVisual(x: number, y: number, nodeFilter?: INodeFilter) {
        const generation = await this.readyGeneration();
        if (generation !== this.generation) return [];
        const ray = this.rayAt(x, y);
        const projection = this.pickProjection();
        const visuals = this.cpuPicker.pickVisuals(ray, x, y, projection, nodeFilter, {
            includeLines: this.mode !== "solid",
            includeFaces: this.mode !== "wireframe",
            // Parts cut away by section planes are not pickable (Three's `unclippedIntersections`).
            clipPlanes: this.sectionPlanes,
        });
        const frame = pickAnnotation(
            this.context.sectionFrameTargets(),
            ray,
            x,
            y,
            projection.project,
            projection.depth,
        )?.visual;
        const node = frame ? this.context.getNode(frame) : undefined;
        if (!frame || !node || (nodeFilter && !nodeFilter.allow(node))) return visuals;
        return [frame, ...visuals];
    }

    async detectVisualRect(x1: number, y1: number, x2: number, y2: number, nodeFilter?: INodeFilter) {
        const generation = await this.readyGeneration();
        if (generation !== this.generation) return [];
        const visuals = this.cpuPicker.rectVisuals(
            this.screenRect(x1, y1, x2, y2),
            this.pickProjection(),
            nodeFilter,
        );
        if (this.sectionPlanes.length === 0) return visuals;
        // Same rule as Three's `isBoundingBoxClipped`: cut-away parts are not selectable by a rubber band
        // either.
        return visuals.filter((visual) => {
            const bounds = visual.worldBoundingBox();
            return !bounds || !this.isBoundsClipped(bounds);
        });
    }

    async detectShapes(
        shapeType: ShapeType,
        x: number,
        y: number,
        shapeFilter?: IShapeFilter,
        nodeFilter?: INodeFilter,
        includeHiddenVisuals?: boolean,
    ): Promise<VisualShapeData[]> {
        const generation = await this.readyGeneration();
        if (generation !== this.generation) return [];
        const candidates: PointPickCandidates =
            shapeFilter || nodeFilter
                ? {}
                : await this.pointCandidates(x, y, includeHiddenVisuals, shapeType);
        if (generation !== this.generation) return [];
        // An entity list read before a pick-revision bump may name a removed node's entity; the picker
        // trusts the list instead of filtering it again.
        const entities =
            candidates.revision !== undefined && candidates.revision !== this.context.pickRevision
                ? undefined
                : candidates.entities;
        return this.cpuPicker.pick(this.rayAt(x, y), x, y, shapeType, this.pickProjection(), {
            shapeFilter,
            nodeFilter,
            includeHiddenVisuals,
            // Consistent with Three's raycaster layers: solid picks only surfaces, wireframe picks only edges.
            includeLines: this.mode !== "solid",
            includeFaces: this.mode !== "wireframe",
            clipPlanes: this.sectionPlanes,
            candidateEntityIds: candidates.entityIds,
            candidateEntities: entities,
        });
    }

    async detectShapesRect(
        shapeType: ShapeType,
        x1: number,
        y1: number,
        x2: number,
        y2: number,
        shapeFilter?: IShapeFilter,
        nodeFilter?: INodeFilter,
    ): Promise<VisualShapeData[]> {
        const generation = await this.readyGeneration();
        if (generation !== this.generation) return [];
        return this.cpuPicker.rect(this.screenRect(x1, y1, x2, y2), shapeType, this.pickProjection(), {
            shapeFilter,
            nodeFilter,
            includeLines: this.mode !== "solid",
            includeFaces: this.mode !== "wireframe",
            // Same as point picking: hits behind an active section plane are cut away and not selectable.
            clipPlanes: this.sectionPlanes,
        });
    }

    /// A bounds is clipped when every corner lies on the cut-away side of one section plane.
    private isBoundsClipped(bounds: BoundingBox): boolean {
        if (!BoundingBox.isValid(bounds)) return false;
        return this.sectionPlanes.some((plane) => {
            for (let corner = 0; corner < 8; corner++) {
                const point = new XYZ({
                    x: corner & 1 ? bounds.max.x : bounds.min.x,
                    y: corner & 2 ? bounds.max.y : bounds.min.y,
                    z: corner & 4 ? bounds.max.z : bounds.min.z,
                });
                if (point.sub(plane.origin).dot(plane.normal) >= 0) return false;
            }
            return true;
        });
    }

    htmlText(text: string, point: XYZLike, options?: HtmlTextOptions): IHtmlText {
        const label = new GingerHtmlText(this, text, new XYZ(point), options, () =>
            this.labels.delete(label),
        );
        this.labels.add(label);
        this._dom?.appendChild(label.element);
        label.layout();
        return label;
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.generation++;
        this.resizeObserver?.disconnect();
        this.document.modelManager.removeNodeObserver(this.syncSectionNodes);
        for (const [node, listener] of this.sectionNodeListeners) {
            node.removePropertyChanged(listener);
        }
        this.sectionNodeListeners.clear();
        this.sectionNodes = [];
        this.gizmo.dispose();
        this.shared.close(this);
        this.labels.forEach((label) => label.dispose());
        this.labels.clear();
        // Remove only our own canvas; the view controls are removed together with the viewport element by LayoutViewport.
        this.canvas?.remove();
        this.document.application.views.remove(this);
        const other = this.document.application.views.find((view) => view.document === this.document);
        if (!other) {
            void this.document.close().catch((error) => Logger.error("Failed to close document", error));
        } else if (this.document.application.activeView === this) {
            this.document.application.activeView = other;
        }
        this.dispose();
        PubSub.default.pub("viewClosed", this);
    }

    protected override disposeInternal(): void {
        this.close();
        super.disposeInternal();
    }

    /// Unprepared picks can arrive together on the first frame or while assembly geometry is hydrating. If each
    /// queued its own full redraw, the shared mutex queue would back up with the event rate. Requests in the same
    /// generation share one task; `update()` increments generation, so a later change naturally schedules a new frame.
    private pendingRender?: { generation: number; promise: Promise<void> };

    /// Generation of the newest queued full render. A queued frame older than this has been
    /// superseded — during a camera gesture that happens to every frame but the last — and the
    /// shared context drops it instead of drawing a camera the user has already moved past.
    private lastEnqueuedRender = -1;

    private enqueueRender(): Promise<void> {
        const pending = this.pendingRender;
        if (pending && pending.generation === this.generation) return pending.promise;
        const highlightRevision = this.shared.highlightRevision;
        const generation = this.generation;
        this.lastEnqueuedRender = generation;
        const task = this.shared.enqueue(this, () => generation === this.lastEnqueuedRender);
        const promise: Promise<void> = task.then(
            (drawn) => {
                // A dropped frame drew nothing; the newer frame owns the caches it would have set.
                if (drawn) {
                    this.lastFullSignature = this.fullSignature();
                    this.lastHighlightRevision = highlightRevision;
                    this.lastTransientRevision = this.shared.flushedTransientRevision;
                }
                // Any successful render clears the retry latch, including one a pick started: otherwise a
                // later failure begun from `update()` would be denied its single retry.
                this.renderRetried = false;
                this.settleRender(promise);
            },
            (error) => {
                // The frame loop owns the single retry, so a failed frame must stay rejected here.
                this.settleRender(promise);
                throw error;
            },
        );
        this.pendingRender = { generation, promise };
        return promise;
    }

    private settleRender(promise: Promise<void>): void {
        if (this.pendingRender?.promise === promise) this.pendingRender = undefined;
    }

    private pendingSelectionRender?: { generation: number; promise: Promise<SelectionRenderResult> };

    private enqueueSelectionRender(): Promise<SelectionRenderResult> {
        const pending = this.pendingSelectionRender;
        if (pending && pending.generation === this.generation) return pending.promise;
        const highlightRevision = this.shared.highlightRevision;
        const promise = this.shared.enqueueSelection(this);
        this.pendingSelectionRender = { generation: this.generation, promise };
        void promise.then(
            (result) => {
                if (result === "full") this.lastFullSignature = this.fullSignature();
                if (result !== "closed") {
                    this.lastHighlightRevision = highlightRevision;
                    this.lastTransientRevision = this.shared.flushedTransientRevision;
                }
                this.renderRetried = false;
                if (this.pendingSelectionRender?.promise === promise) this.pendingSelectionRender = undefined;
            },
            () => {
                if (this.pendingSelectionRender?.promise === promise) this.pendingSelectionRender = undefined;
            },
        );
        return promise;
    }

    layoutLabels(): void {
        this.labels.forEach((label) => label.layout());
    }

    worldPerPixel(
        distance = this.cameraController.cameraPosition.distanceTo(this.cameraController.cameraTarget),
    ): number {
        return this.cameraController.worldPerPixel(distance);
    }

    readonly syncCamera = () => {
        if (!this.renderer || this.viewId === undefined) return;
        const camera = this.cameraController;
        const eye = new Float32Array(camera.cameraPosition.toArray());
        const target = new Float32Array(camera.cameraTarget.toArray());
        const up = new Float32Array(camera.cameraUp.toArray());
        if (camera.cameraType === "orthographic") {
            this.renderer.setViewOrthographicCamera(
                this.viewId,
                eye,
                target,
                up,
                camera.orthographicWorldHeight,
                camera.near,
            );
        } else {
            this.renderer.setViewCamera(this.viewId, eye, target, up, camera.fovDegrees, camera.near);
        }
    };

    /// Picking waits only until its CPU geometry is prepared and doesn't require a renderer to exist.
    ///
    /// Ginger's picking is the CPU picker intersecting the same geometry, independent of the GPU renderer; after the
    /// last object is deleted the renderer is released (the engine doesn't accept an empty scene), so if picking still
    /// required `view.renderer` as a precondition, the viewport would be permanently unclickable in an empty document
    /// or when a rebuild fails. The generation check is retained: a stale result must not overwrite the new selection state.
    private async readyGeneration(): Promise<number> {
        const generation = this.generation;
        // An empty document with only a preview has nothing to pick; don't block snapping and clicks on a frame render.
        if (this.context.visuals().length === 0 || this.cpuPicker.isReady) return generation;
        // The first render expands ordinary nodes and hydrates assembly meshes. Once that CPU geometry is
        // prepared, later picks need no GPU frame; a failed readiness render still must not reject the pick.
        await this.whenReady().catch((error) => Logger.error("Ginger picking readiness wait failed", error));
        return generation;
    }

    private pickProjection() {
        return {
            project: (point: XYZ) => this.worldToScreen(point),
            depth: (point: XYZ) => point.sub(this.cameraController.cameraPosition).dot(this.direction()),
            // Projections without a frustum fall back to camera-versioned screen bounds.
            version: `${this.cameraVersion}:${this.width}x${this.height}`,
            frustum: (rect: ScreenRect) => this.cameraController.rectFrustum(rect, this.width, this.height),
            worldPerPixel: (distance: number) => this.worldPerPixel(distance),
        };
    }

    private screenRect(x1: number, y1: number, x2: number, y2: number): ScreenRect {
        return {
            minX: Math.min(x1, x2),
            minY: Math.min(y1, y2),
            maxX: Math.max(x1, x2),
            maxY: Math.max(y1, y2),
        };
    }

    private fitBounds(options?: CameraTransitionOptions): { center: XYZ; radius: number } | undefined {
        // A caller's explicit nodes (an empty list names none), or — in "auto" scope only —
        // the nodes the document's editing session is editing (the body or sketch), come
        // before the selection. "all"/"selection" ask for exactly what they say.
        const explicit = options?.nodes !== undefined && options.nodes.length > 0 ? options.nodes : undefined;
        const targets =
            explicit ??
            (options?.scope === undefined || options.scope === "auto"
                ? this.document.editingNodes
                : undefined);
        const selected = this.document.selection.getSelectedNodes();
        const useSelection =
            options?.scope === "selection" || (options?.scope !== "all" && selected.length > 0);
        const fallback =
            useSelection && selected.length
                ? selected
                : // Reference geometry (a datum plane's display square) is not model content:
                  // framing it would fit a helper square instead of the part (Three does the same).
                  this.context
                      .visuals()
                      .map((visual) => visual.node)
                      .filter((node) => !isReferenceGeometryNode(node));
        // A named target whose visual is not registered adds no box; frame what is on
        // screen — the selection, else the whole scene — as the three backend does.
        let boxes = targets !== undefined && targets.length > 0 ? this.worldBoxes(targets) : [];
        if (boxes.length === 0) boxes = this.worldBoxes(fallback);
        if (!boxes.length) return undefined;
        const min = { x: Infinity, y: Infinity, z: Infinity };
        const max = { x: -Infinity, y: -Infinity, z: -Infinity };
        for (const box of boxes) this.expandBounds(min, max, box);
        const bounds = { min, max };
        return {
            center: BoundingBox.center(bounds),
            radius: Math.sqrt((max.x - min.x) ** 2 + (max.y - min.y) ** 2 + (max.z - min.z) ** 2) / 2,
        };
    }

    private worldBoxes(nodes: readonly INode[]): BoundingBox[] {
        return nodes
            .map((node) => this.context.getVisual(node)?.worldBoundingBox())
            .filter((box) => box !== undefined);
    }

    private expandBounds(min: XYZLike, max: XYZLike, box: BoundingBox): void {
        for (const axis of ["x", "y", "z"] as const) {
            min[axis] = Math.min(min[axis], box.min[axis]);
            max[axis] = Math.max(max[axis], box.max[axis]);
        }
    }
}

class GingerHtmlText implements IHtmlText {
    readonly element: HTMLDivElement;
    private readonly textElement: HTMLSpanElement;
    private point: XYZ;

    constructor(
        private readonly view: GingerView,
        text: string,
        point: XYZ,
        private readonly options?: HtmlTextOptions,
        private readonly onDisposed: () => void = () => {},
    ) {
        this.point = point;
        this.element = document.createElement("div");
        // `center` is the label's anchor within its own box, as in Three's CSS2DObject: (0.5, 0.5) centres
        // it on the point, (0.5, 0) puts the point on its bottom edge, and so on.
        const center = options?.center ?? { x: 0.5, y: 0.5 };
        // Rounded so 1.4 turns into -140% rather than -140.00000000000003%.
        const offset = (value: number) => Number((-value * 100).toFixed(4));
        this.element.style.cssText = `position:absolute;pointer-events:none;transform:translate(${offset(center.x)}%,${offset(center.y)}%);`;
        this.element.className = options?.className || style.htmlText;
        this.textElement = document.createElement("span");
        this.textElement.textContent = text;
        this.element.appendChild(this.textElement);
        this.addDeleteButton();
        this.addInteractiveHandlers();
        options?.onCreated?.(this.element);
    }

    update(text: string, point: XYZLike): void {
        this.point = new XYZ(point);
        this.textElement.textContent = text;
        this.layout();
        this.view.update();
    }

    layout(): void {
        const point = this.view.worldToScreen(this.point);
        this.element.style.left = `${point.x}px`;
        this.element.style.top = `${point.y}px`;
    }

    dispose(): void {
        this.options?.onDispose?.();
        this.onDisposed();
        this.element.remove();
    }

    private addDeleteButton(): void {
        if (this.options?.hideDelete) return;
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "×";
        button.style.cssText = "pointer-events:auto;margin-left:4px;";
        button.addEventListener("click", () => this.dispose());
        this.element.appendChild(button);
    }

    private addInteractiveHandlers(): void {
        if (!this.options?.interactive) return;
        this.element.style.pointerEvents = "auto";
        this.element.addEventListener("pointerdown", (event) => event.stopPropagation());
        this.element.addEventListener("pointerup", (event) => event.stopPropagation());
        if (this.options.onClick) this.element.addEventListener("click", this.options.onClick);
        if (this.options.onDoubleClick) this.element.addEventListener("dblclick", this.options.onDoubleClick);
        if (this.options.onMouseEnter) this.element.addEventListener("mouseenter", this.options.onMouseEnter);
        if (this.options.onMouseLeave) this.element.addEventListener("mouseleave", this.options.onMouseLeave);
    }
}

/// Whether this node change could affect the section-plane set: the section plane itself, or a container that might bring
/// section planes in and out of the document as a whole. Adding/removing ordinary leaf entities doesn't change the set,
/// so the full-document scan can be skipped.
function sectionPlaneAffected(record: NodeRecord): boolean {
    if (record.node instanceof SectionPlaneNode) return true;
    return (record.node as { firstChild?: unknown }).firstChild !== undefined;
}
