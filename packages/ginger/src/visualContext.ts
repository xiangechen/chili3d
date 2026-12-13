// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    Annotation,
    AssemblyNode,
    BoundingBox,
    type CollectionChangedArgs,
    ComponentNode,
    DeepObserver,
    defaultFontService,
    type EdgeMeshData,
    type IDocument,
    type INode,
    type IShapeFilter,
    type IShapeMeshData,
    type IView,
    type IVisualContext,
    type IVisualObject,
    isReferenceGeometryNode,
    type Matrix4,
    type MeshLike,
    MeshNode,
    type MeshOption,
    type NodeRecord,
    NodeUtils,
    type Plane,
    PubSub,
    SectionPlaneNode,
    type ShapeMeshData,
    ShapeNode,
    type VertexMeshData,
    type ViewMode,
    VisualConfig,
    VisualNode,
    type VisualState,
    VisualStates,
    XYZ,
} from "@chili3d/core";
import { OccShape } from "@chili3d/wasm";
import type { WebModel } from "../lib/ginger_web";
import type { AnnotationPickTarget } from "./annotationPick";
import { type AnnotationCamera, annotationDraws } from "./annotations";
import { AssemblyMeshLoader } from "./assemblyMeshLoader";
import { AssemblyResidencyManager, type AssemblyResidencyStats } from "./assemblyResidency";
import {
    type AssemblyDirectorySnapshot,
    type AssemblyFingerprintExtras,
    AssemblyStreamController,
    type AssemblyStreamDirectory,
    type AssemblyStreamStatus,
    type NativeAssemblyResidencyStats,
} from "./assemblyStreaming";
import { GingerHighlighter } from "./highlighter";
import { GingerIdMap } from "./idMap";
import { OccMeshLoader } from "./occMeshLoader";
import { edgeColorRuns, type GingerPatchCandidate, SceneAdapter } from "./sceneAdapter";
import {
    type SectionMeshInput,
    sectionEdgePositions,
    sectionNormalOffset,
    sectionOffsetDirection,
    sectionPlaneSignature,
} from "./sectionEdges";
import { type SectionFrameDraw, sectionFrameDraws } from "./sectionFrame";
import type { TransientGhostMesh, TransientLineOverlay } from "./transientRenderer";
import { GingerTransientRenderer } from "./transientRenderer";
import type { GingerDocument, GingerPatchResult } from "./types";
import { unsupported } from "./types";
import type { GingerRendererOptions } from "./visual";
import { GingerVisualObject, HIDDEN_FLAG } from "./visualObject";

/// Default assembly residency budget (256 MiB) used when the option is absent or invalid.
const ASSEMBLY_BUDGET_BYTES = 256 * 1024 * 1024;

/// Pending committed changes queued when an incremental directory build begins. The cleanup after
/// a successful build removes only entries in this snapshot whose current value still equals the
/// snapshot value; entries newly produced or changed again during the build are kept for `syncIncremental`.
interface PendingSceneChanges {
    transforms: ReadonlySet<GingerVisualObject>;
    flags: ReadonlySet<GingerVisualObject>;
    structural: ReadonlySet<GingerVisualObject>;
    removed: ReadonlySet<GingerVisualObject>;
    transientDirty: boolean;
}

export class GingerVisualContext implements IVisualContext {
    /// An `AssemblyNode`'s parts are meshed in a worker and drawn one geometry per part, shared by
    /// every instance of it — the same path that lets a STEP import place a definition many times.
    readonly supportsAssemblyNode = true;
    private readonly nodeMap = new Map<INode, GingerVisualObject>();
    private readonly visualMap = new Map<IVisualObject, INode>();
    /// Annotation nodes have no Shape and cannot enter the document record stream; they are
    /// registered separately and drawn by the transient layer.
    private readonly annotationMap = new Map<INode, Annotation>();
    private readonly annotationListeners = new Map<INode, (property: string) => void>();
    /// Visual object for an annotation: no entity, only identity for `detectVisual`/`getNode` and
    /// highlighting.
    private readonly annotationVisuals = new Map<INode, GingerVisualObject>();
    /// Hover/selection state of an annotation (the engine's instance selection cannot express
    /// annotations without geometry).
    private readonly annotationStates = new Map<INode, VisualState>();
    /// The annotation camera signature and geometry counts from the last transient-layer upload
    /// (`?` feeds the `annotationStats` report).
    private annotationSignature = "";
    private annotationStatsValue = { annotations: 0, segments: 0, triangles: 0 };
    /// Section plane reference frames/labels: reference geometry does not enter the document
    /// record stream and, like annotations, is drawn by the transient layer.
    private sectionFrameValues: SectionFrameDraw[] = [];
    private readonly sectionFrameVisuals = new Map<SectionPlaneNode, GingerVisualObject>();
    private sectionFrameSignature = "";
    /// Inputs of the frame build that do not require the scene bounding box (geometry revision, plane
    /// pose, name, visibility). Unchanged means the O(scene) bounds scan and per-glyph layout can be
    /// skipped; font arrival resets it because glyphs are not part of these inputs.
    private sectionFrameStateKey = "";
    private edgeOverlayStatsValue = { runs: 0, segments: 0 };
    /// The font is the only source of text; the transient layer must be re-uploaded once it has loaded.
    private listeningFont = false;
    private readonly nodeListeners = new Map<INode, (property: string) => void>();
    /// Transform listener for non-visual parent nodes (GroupNode); changes affect the subtree's
    /// world transform.
    private readonly ancestorListeners = new Map<INode, (property: string) => void>();
    private readonly transformChanges = new Set<GingerVisualObject>();
    private readonly flagChanges = new Set<GingerVisualObject>();
    /// The set of visuals currently shown in isolation; `undefined` means no isolation.
    private isolatedVisuals?: Set<GingerVisualObject>;
    private readonly structuralChanges = new Set<GingerVisualObject>();
    private readonly removedVisuals = new Set<GingerVisualObject>();
    private assemblyVisualCount = 0;
    private readonly adapter: SceneAdapter;
    private readonly occMeshes: OccMeshLoader;
    private readonly assembly: AssemblyResidencyManager;
    /// Duration of the last incremental redraw (patch build + apply), used by the residency manager
    /// to keep the picture refreshing at a small share of the clock.
    private lastPatchMs = 0;
    private patchStartedAt = 0;
    private readonly assemblyStreaming?: AssemblyStreamController;
    readonly transient = new GingerTransientRenderer();
    private revision = 1;
    private pickRevisionValue = 1;
    private gpuPickSupportCache?: {
        scene: number;
        pick: number;
        transient: number;
        value: boolean;
    };
    pixelRatio = 1;
    private includeEdges = true;
    /// Wireframe mode: hide surface instances, keep edge instances. Only instance flags are pushed;
    /// no scene rebuild is needed.
    private facesVisible = true;
    /// With `options.assemblyWriter === "incremental"`, build the v3 directory incrementally per part;
    /// by default the full GCAD batch export is still used.
    private readonly incrementalAssemblyWriter: boolean;
    /// Assembly residency budget in bytes, derived from `options.assemblyBudgetBytes`.
    readonly assemblyBudgetBytes: number;
    /// Material collection/property changes must go through a full rebuild; local patches carry
    /// only geometry and instances.
    private materialsDirty = false;
    /// transient (preview/snap/temporary highlight) changes are applied only in a full rebuild and
    /// cannot go through a geometry patch.
    private transientDirty = false;
    private transientRevisionValue = 1;
    /// The geometry version only increments with structure/transform/visibility changes; transient
    /// changes do not count, so unrelated temporary highlights do not repeatedly trigger section edge
    /// rebuilds.
    private geometryRevisionValue = 1;
    /// Section edges are a document-level result, kept as a single shared transient standalone line
    /// object reused by multiple views.
    private sectionEdgeMeshId?: number;
    private sectionEdgeSignature = "";
    private sectionEdgeSegments = 0;
    private sectionEdgeBuildMs = 0;
    private sectionEdgeBuilds = 0;
    /// Sum of all intersection coordinates, used to observe whether positions really change after
    /// a plane moves (the count may stay the same).
    private sectionEdgeChecksum = 0;
    /// Planes of the last request: the pre-frame pass skips shapes the Worker pool has not meshed yet,
    /// and the scene build recomputes the cut from these once their meshes exist.
    private sectionEdgePlanes: readonly Plane[] = [];

    constructor(
        readonly document: IDocument,
        options: GingerRendererOptions = {},
    ) {
        this.adapter = new SceneAdapter(document, new GingerIdMap());
        this.occMeshes = new OccMeshLoader(document, { workerPoolSize: options.assemblyWorkers });
        this.incrementalAssemblyWriter = options.assemblyWriter === "incremental";
        const budget = options.assemblyBudgetBytes ?? Number.NaN;
        // A non-finite value (e.g. `Infinity`) is as invalid as NaN/0: the residency manager would reject
        // it, so fall back to the default instead of failing to construct the context.
        this.assemblyBudgetBytes = Number.isFinite(budget) && budget > 0 ? budget : ASSEMBLY_BUDGET_BYTES;
        const loader = new AssemblyMeshLoader(document, { workerPoolSize: options.assemblyWorkers });
        this.assembly = new AssemblyResidencyManager(
            loader,
            this.assemblyBudgetBytes,
            (node) => {
                this.redrawNode([node]);
                // A part that arrived outside a frame has to ask for one: the residency manager
                // announces arrivals from a Worker callback, where nothing else would redraw.
                this.document.visual.update();
            },
            () => this.lastPatchMs,
            // The parts of an assembly arrive over several seconds; one window reports how many of
            // the ones on screen are meshed, so a still import says how much is left. A document
            // that is not the one on screen keeps loading too — switching away does not stop the
            // Workers — but its readings belong to a picture nobody is looking at, so they are not
            // sent: the status bar shows one document's work and must not be driven by another's.
            (done, total) => {
                if (this.document.application.activeView?.document !== this.document) return;
                PubSub.default.pub("assemblyMeshProgress", done, total);
            },
        );
        if (options.assemblyStreaming === "native") {
            this.assemblyStreaming = new AssemblyStreamController(
                document,
                loader,
                (node, part, line) => this.adapter.assemblyGeometryKey(node, part, line),
                () => this.pickRevisionValue++,
                {
                    directoryCacheEntries: options.assemblyDirectoryCacheEntries,
                    directoryCacheBytes: options.assemblyDirectoryCacheBytes,
                },
            );
        }
        // The status bar's reading belongs to the document on screen: when this one comes back to
        // it, the bar that was taken down has to be given the current numbers even if no part has
        // landed since — the manager only speaks when its reading changes.
        PubSub.default.sub("activeViewChanged", this.handleActiveViewChanged);
        document.modelManager.addNodeObserver(this.handleNodeChanged);
        document.modelManager.materials.onCollectionChanged(this.handleMaterialsChanged);
        for (const material of document.modelManager.materials) {
            DeepObserver.addDeepPropertyChangedHandler(material, this.handleMaterialPropertyChanged);
        }
        // Textures are rasterized asynchronously: materials missing an image at build time are first drawn
        // without texture, then rebuilt once the image arrives (the same pattern as re-uploading
        // annotations).
        this.adapter.textures.onDecoded(() => {
            this.markDirty();
            this.document.visual.update();
        });
    }

    get shapeCount(): number {
        return this.nodeMap.size;
    }

    get sceneRevision(): number {
        return this.revision;
    }

    get pickRevision(): number {
        return this.pickRevisionValue;
    }

    get transientRevision(): number {
        return this.transientRevisionValue;
    }

    get hasPendingDisplayChanges(): boolean {
        return this.flagChanges.size > 0;
    }

    /// The transient layer always has content: the world-origin axes go through the transient layer
    /// like transient visuals. An empty document therefore also needs a renderer (the scene carries
    /// a hidden anchor instance), so the axes appear on the first frame of a new document without
    /// waiting for the first preview or drawing.
    needsRenderer(): boolean {
        return true;
    }

    /// Section edge statistics: segment count, most recent CPU intersection time, cumulative rebuild
    /// count, and coordinate checksum.
    sectionEdgeStats(): {
        segments: number;
        rebuildMs: number;
        builds: number;
        checksum: number;
    } {
        return {
            segments: this.sectionEdgeSegments,
            rebuildMs: this.sectionEdgeBuildMs,
            builds: this.sectionEdgeBuilds,
            checksum: this.sectionEdgeChecksum,
        };
    }

    /// The pre-frame pass leaves shapes without a mesh out of the cut and keeps its signature
    /// unwritten (see `sectionEdgeInputs`); the scene build calls this once they have one, so the cut
    /// is complete in the same frame without running the synchronous mesher here.
    private rebuildPendingSectionEdges(): void {
        if (this.sectionEdgePlanes.length > 0) this.updateSectionEdges(this.sectionEdgePlanes);
    }

    /// Rebuild section edges for the current planes; return immediately when neither the planes nor the
    /// geometry changed, avoiding repeated intersection every frame.
    ///
    /// Section edges are the CPU intersection result of currently visible solid face meshes with each
    /// plane's triangles, rebuilt only when sectioning or the scene changes. `transient` is applied only
    /// in a full rebuild, so the scene is also marked dirty here.
    updateSectionEdges(planes: readonly Plane[]): void {
        this.sectionEdgePlanes = planes;
        // The offset sign follows the camera (the cut edges are pushed to its side of the plane), so a
        // camera that crosses the plane changes the result even when the plane and geometry do not.
        const camera = planes.length > 0 ? this.sectionCameraPosition() : undefined;
        const directions = planes.map((plane) => sectionOffsetDirection(plane, camera));
        const signature = `${sectionPlaneSignature(planes)}#${this.geometryRevisionValue}#${directions.join(
            ",",
        )}`;
        if (signature === this.sectionEdgeSignature) return;
        let changed = false;
        if (this.sectionEdgeMeshId !== undefined) {
            this.transient.removeMesh(this.sectionEdgeMeshId);
            this.sectionEdgeMeshId = undefined;
            changed = true;
        }
        const start = performance.now();
        const inputs = planes.length ? this.sectionEdgeInputs() : { meshes: [], pending: false };
        const meshes = inputs.meshes;
        const bounds = meshes.length > 0 ? this.sceneBounds() : undefined;
        const size = bounds !== undefined ? Math.max(BoundingBox.diagonal(bounds) * 4, 10) : 1000;
        const positions =
            meshes.length > 0
                ? sectionEdgePositions(meshes, planes, (_plane, index) =>
                      sectionNormalOffset(size, directions[index]),
                  )
                : new Float32Array(0);
        this.sectionEdgeBuildMs = performance.now() - start;
        this.sectionEdgeBuilds++;
        this.sectionEdgeSegments = positions.length / 6;
        let checksum = 0;
        for (let index = 0; index < positions.length; index++) checksum += positions[index];
        this.sectionEdgeChecksum = checksum;
        // When a plane is enabled but the visible solids' meshes have not yet been expanded by the
        // adapter, do not record the signature; let the next update try again instead of treating
        // 0 intersection lines as a stable result.
        const pendingExpansion = planes.length > 0 && meshes.length === 0 && this.hasVisibleVisuals();
        if (!pendingExpansion && positions.length > 0) {
            this.sectionEdgeMeshId = this.transient.displayLineSegments({
                position: positions,
                range: [],
                color: 0x263238,
                lineType: "solid",
            });
            changed = true;
        }
        // Even while waiting for solids to expand, removed old intersection lines must trigger one
        // scene rebuild to avoid leftovers.
        if (changed) this.markTransientDirty();
        // The signature is written after the full-rebuild mark; transient only increments the scene
        // version and does not change the geometry version, so the next update with the same
        // planes/geometry returns immediately without repeated intersection/rebuild. A shape the
        // Worker pool has not meshed yet keeps the signature unwritten too: the scene build that
        // fills it in recomputes the cut, and the partial positions drawn above are only a preview.
        if (!pendingExpansion && !inputs.pending) {
            this.sectionEdgeSignature = signature;
        }
    }

    /// Camera of the first view showing this document; undefined in headless/mock contexts. Used only for
    /// the side the section cut edges are nudged to, so any view's camera is an acceptable answer.
    private sectionCameraPosition(): XYZ | undefined {
        return this.documentView()?.cameraController.cameraPosition;
    }

    /// The first view presenting this document. The transient layer and picking are shared per document,
    /// so with several views the first one is the reference (matching `sharedContext`'s upload path).
    private documentView(): IView | undefined {
        for (const view of this.document.application?.views ?? []) {
            if (view.document === this.document) return view;
        }
        return undefined;
    }

    /// The camera the annotation text is drawn with. `annotationTargets` must use the same frame as
    /// `flushTransient`, or a note's clickable glyphs sit where the planar fallback would draw them.
    private annotationCamera(): AnnotationCamera | undefined {
        const view = this.documentView();
        if (view === undefined) return undefined;
        const controller = view.cameraController;
        return {
            eye: controller.cameraType === "perspective" ? controller.cameraPosition : undefined,
            forward: view.direction(),
            up: view.up(),
        };
    }

    /// Section plane reference frames and name labels: Three creates a visual object for each
    /// `SectionPlaneNode`, but Ginger's document record stream does not accept reference geometry, so
    /// the transient layer draws them instead. The frame size depends on the scene bounding box; the
    /// transient layer is re-uploaded when the signature (size + label triangle count) changes; the
    /// bounding box is not computed when there is no section plane.
    updateSectionFrames(nodes: readonly SectionPlaneNode[]): void {
        // No scene bounding box is needed when there is no section plane. `sceneBounds` traverses all
        // visuals and computes each world bounding box (including matrix transforms); when creating
        // nodes in bulk, this is called once per added node, and without this short-circuit creating
        // 8000 boxes degrades to O(N²) (measured 30 s, vs 3.8 s in Three).
        if (nodes.length === 0) {
            this.sectionFrameStateKey = "";
            this.syncSectionFrameVisuals(nodes);
            if (this.sectionFrameSignature === "") return;
            this.sectionFrameSignature = "";
            this.sectionFrameValues = [];
            this.markTransientDirty();
            return;
        }
        // `update()` runs on every camera event, so the cheap inputs are checked before the O(scene)
        // bounds scan and the per-glyph layout. The bounds depend only on the geometry revision (the
        // same contract `updateSectionEdges` relies on), and the font resets this key when it arrives.
        const stateKey = `${this.geometryRevisionValue}#${sectionPlaneSignature(
            nodes.map((node) => node.plane),
        )}#${nodes.map((node) => `${node.id}:${node.name}:${node.visible}:${node.parentVisible}`).join("|")}`;
        if (stateKey === this.sectionFrameStateKey) return;
        this.sectionFrameStateKey = stateKey;
        // The label needs the font even when the document has no annotations to request it.
        this.listenFont();
        const bounds = this.sceneBounds();
        const draws = sectionFrameDraws(nodes, bounds);
        this.syncSectionFrameVisuals(draws.map((draw) => draw.node));
        const signature = draws.map((draw) => draw.viewKey).join("|");
        if (signature === this.sectionFrameSignature) return;
        this.sectionFrameSignature = signature;
        this.sectionFrameValues = draws;
        this.markTransientDirty();
    }

    sectionFrameStats(): { frames: number; segments: number; triangles: number } {
        return {
            frames: this.sectionFrameValues.length,
            segments: this.sectionFrameValues.reduce((total, draw) => total + draw.segments.length / 6, 0),
            triangles: this.sectionFrameValues.reduce((total, draw) => total + draw.triangles.length / 9, 0),
        };
    }

    sectionFrameTargets(): AnnotationPickTarget[] {
        const targets: AnnotationPickTarget[] = [];
        for (const draw of this.sectionFrameValues) {
            const visual = this.sectionFrameVisuals.get(draw.node);
            if (visual) targets.push({ visual, segments: draw.segments, triangles: draw.triangles });
        }
        return targets;
    }

    private syncSectionFrameVisuals(nodes: readonly SectionPlaneNode[]): void {
        const live = new Set(nodes);
        for (const node of this.sectionFrameVisuals.keys()) {
            if (!live.has(node)) this.sectionFrameVisuals.delete(node);
        }
        for (const node of live) {
            if (!this.sectionFrameVisuals.has(node)) {
                this.sectionFrameVisuals.set(node, new GingerVisualObject(node, () => {}));
            }
        }
    }

    private sceneBounds(): BoundingBox | undefined {
        let bounds: BoundingBox | undefined;
        for (const visual of this.visuals()) {
            if (!visual.visible) continue;
            const box = visual.worldBoundingBox();
            if (!box) continue;
            bounds = bounds ? BoundingBox.combine(bounds, box) : box;
        }
        return bounds;
    }

    private hasVisibleVisuals(): boolean {
        for (const visual of this.visuals()) {
            if (visual.visible) return true;
        }
        return false;
    }

    /// Collect world triangles of visible solids; only face meshes are taken, since section edges come
    /// from solid surfaces.
    ///
    /// When the adapter has not yet expanded `entities` (the first sectioning frame), fall back to the
    /// node's own face mesh so ordinary solids' section edges are immediately visible; Assembly parts
    /// still need entity expansion before they have data.
    ///
    /// A shape the Worker pool has not meshed yet is left out and reported as `pending`: reading
    /// `node.mesh` here would run the synchronous mesher on the main thread, which is the work
    /// `prepareMeshes` exists to keep off it. The scene build recomputes the cut once the mesh is there.
    private sectionEdgeInputs(): { meshes: SectionMeshInput[]; pending: boolean } {
        const meshes: SectionMeshInput[] = [];
        let pending = false;
        for (const visual of this.visuals()) {
            if (!visual.visible) continue;
            if (visual.entities.length > 0) {
                for (const entity of visual.entities) {
                    this.pushSectionMesh(meshes, entity.mesh?.faces, entity.worldTransform());
                }
                continue;
            }
            if (visual.node instanceof ShapeNode) {
                const shape = visual.node.shape;
                if (shape.isOk && shape.value.hasMesh === false) {
                    pending = true;
                    continue;
                }
                this.pushSectionMesh(meshes, visual.node.mesh.faces, visual.worldTransform());
            }
        }
        return { meshes, pending };
    }

    private pushSectionMesh(
        meshes: SectionMeshInput[],
        faces: { position: Float32Array; index: Uint32Array } | undefined,
        transform: Matrix4,
    ): void {
        if (!faces || !faces.position.length || !faces.index.length) return;
        meshes.push({
            position: faces.position,
            index: faces.index,
            toWorld: (point) => transform.ofPoint(point),
        });
    }

    /// Build every shape's display mesh through the Worker pool before a patch/scene build reads it.
    /// The readers that run before the frame (`updateSectionEdges`, and the bounding-box queries behind
    /// `fit` and picking) no longer touch an unmeshed shape: they skip it, and the scene build completes
    /// the result once the mesh exists. The synchronous mesher stays a fallback for shapes the Worker
    /// path refuses — and for a batch too small for the pool to be worth a round trip, which the scene
    /// build meshes in the same frame.
    async prepareMeshes(): Promise<void> {
        const shapes = new Set<OccShape>();
        const add = (node: INode) => {
            if (!(node instanceof ShapeNode)) return;
            const shape = node.shape;
            if (shape.isOk && shape.value instanceof OccShape) shapes.add(shape.value);
        };
        for (const visual of this.nodeMap.values()) {
            add(visual.node);
            // A component's members have no visual of their own: the `ComponentNode` expands their
            // merged mesh, so their shapes are prepared through the definition (`array → group`).
            if (visual.node instanceof ComponentNode) {
                for (const member of visual.node.component.nodes) add(member);
            }
        }
        await this.occMeshes.prepare(shapes);
    }

    buildScene() {
        // Transient visuals are no longer merged into the document scene: they go through the engine's
        // transient layer (`flushTransient`).
        const scene = this.adapter.build(this.visuals(), this.includeEdges);
        if (scene.instances.length + scene.lineInstances.length === 0) {
            // The origin axes of the transient layer must always be drawn, and an empty document also
            // needs a hidden anchor for the engine to accept the scene.
            this.appendTransientAnchor(scene);
        }
        this.clearPendingSceneChanges();
        // Solids were just expanded in `adapter.build`: visuals with per-segment edge colors need the
        // transient overlay lines redrawn.
        this.markOverlayDirty();
        // The expansion filled in meshes the pre-frame section pass had to skip.
        this.rebuildPendingSectionEdges();
        return scene;
    }

    /// When any visual has per-segment edge colors (sketch constraint coloring), the transient layer
    /// needs its overlay lines re-uploaded. Only called after solids have expanded—a node just added
    /// has no mesh yet.
    private markOverlayDirty(): void {
        if (this.visuals().some((visual) => hasEdgeOverlay(visual) || visualHasPoints(visual))) {
            this.markTransientDirty();
        }
    }

    private appendTransientAnchor(scene: GingerDocument): void {
        const key = "9007199254740991";
        scene.materials.push({
            baseColor: [0, 0, 0, 0],
            metallic: 0,
            roughness: 1,
            emissive: [0, 0, 0],
            alphaMode: "opaque",
        });
        scene.meshes.push({
            key,
            vertices: [
                { position: [0, 0, 0], normal: [0, 0, 1], uv: [0, 0] },
                { position: [1, 0, 0], normal: [0, 0, 1], uv: [1, 0] },
                { position: [0, 1, 0], normal: [0, 0, 1], uv: [0, 1] },
            ],
            indices: [0, 1, 2],
            faceOfTriangle: ["9007199254740990"],
        });
        scene.instances.push({
            entityId: "9007199254740989",
            mesh: key,
            transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
            materialId: scene.materials.length - 1,
            flags: HIDDEN_FLAG,
        });
    }

    /// A cache hit on the directory did not re-encode the scene; the pending changes for this frame
    /// still must be cleared, otherwise the subsequent incremental path would apply the already fully
    /// committed changes again.
    private clearPendingSceneChanges(): void {
        this.materialsDirty = false;
        // transientDirty is not cleared: the transient layer content still has to be sent down to the
        // engine again, which `flushTransient` does on this same frame.
        this.transformChanges.clear();
        this.flagChanges.clear();
        this.structuralChanges.clear();
        this.removedVisuals.clear();
    }

    /// Hand transient visuals (previews, snap hints, semi-transparent original geometry), per-segment
    /// edge colors, and document annotations to the engine's transient layer. `pixelRatio` is the
    /// canvas's quantized physical-pixels-per-CSS-pixel ratio: marker sizes and line widths are scaled by it.
    flushTransient(renderer: WebModel, camera?: AnnotationCamera, pixelRatio = 1): void {
        const draws = annotationDraws(this.annotationMap.values(), camera, (node) =>
            this.annotationColor(node),
        );
        const signature = draws.map((draw) => draw.viewKey).join("|");
        // The world-origin axes are uploaded with the transient layer: after creating a new renderer
        // they must be sent once even without transient visuals, otherwise the axes would only appear
        // on the first preview/snap. Vertex markers are screen-space points, so camera zoom no longer
        // requires a re-upload, but their physical size does depend on the canvas ratio (moving between
        // displays, or entering/leaving a ratio-1 image capture), hence `transientPixelRatio`.
        const stale =
            this.transientDirty ||
            this.transientOwner !== renderer ||
            signature !== this.annotationSignature ||
            this.transientPixelRatio !== pixelRatio;
        if (!stale) return;
        const edges = this.edgeOverlays();
        const frames = this.sectionFrameValues;
        const payload = this.transient.buildPayload(
            this.ghostMeshes(),
            true,
            draws,
            edges,
            frames,
            this.documentPoints(),
            pixelRatio,
        );
        renderer.setTransientScene(
            payload.json,
            payload.vertices,
            payload.indices,
            payload.segments,
            payload.points,
        );
        this.transientDirty = false;
        this.transientOwner = renderer;
        this.transientPixelRatio = pixelRatio;
        this.annotationSignature = signature;
        this.annotationStatsValue = {
            annotations: draws.length,
            segments: draws.reduce((sum, draw) => sum + draw.segments.length / 6, 0),
            triangles: draws.reduce((sum, draw) => sum + draw.triangles.length / 9, 0),
        };
        this.edgeOverlayStatsValue = {
            runs: edges.length,
            segments: edges.reduce((sum, edge) => sum + edge.segments.length / 6, 0),
        };
    }

    /// Annotation geometry counts (world-space segments/triangles from the most recent transient-layer
    /// upload); used for regression assertions.
    annotationStats(): { annotations: number; segments: number; triangles: number } {
        return { ...this.annotationStatsValue };
    }

    /// Counts for the per-segment edge color overlay lines (segments come from the sketch's constraint
    /// coloring); used for regression assertions.
    edgeOverlayStats(): { runs: number; segments: number } {
        return { ...this.edgeOverlayStatsValue };
    }

    /// Renderer used for the last transient-layer upload (including the origin axes); must be
    /// re-uploaded after switching renderers or device recovery.
    private transientOwner?: WebModel;

    /// Canvas ratio of the last transient-layer upload: marker physical sizes key on it, so a ratio
    /// change forces a re-upload even when nothing else is dirty.
    private transientPixelRatio?: number;

    /// Per-segment edge colors: the sketch editing session colors each edge by constraint state
    /// (`SketchNode.edgeColors`), but the engine's line geometry has only one color and each entity can
    /// have only one line mesh. The document line mesh uses just one of the colors; the transient layer
    /// draws the co-located colored segments on top (at equal depth the later draw wins).
    /// Whether the transient collectors should draw this visual: view isolation hides its scene
    /// content, and anything it contributed to the transient layer anyway would keep floating over
    /// the other nodes (the edge overlay is now drawn on-top, like the sketch line it covers).
    private drawsTransient(visual: GingerVisualObject): boolean {
        return visual.visible && !visual.isolated;
    }

    private edgeOverlays(): TransientLineOverlay[] {
        if (!this.includeEdges) return [];
        const overlays: TransientLineOverlay[] = [];
        for (const visual of this.nodeMap.values()) {
            if (!this.drawsTransient(visual)) continue;
            for (const entity of visual.entities) {
                const edges = entity.mesh?.edges;
                if (!edges || !Array.isArray(edges.color)) continue;
                const runs = edgeColorRuns(edges);
                if (runs.length <= 1) continue;
                const world = entity.worldTransform();
                for (const run of runs) {
                    overlays.push({
                        segments: worldSegments(run.segments, world),
                        color: run.color || VisualConfig.defaultEdgeColor,
                        dashed: run.lineType === "dash",
                        width: edges.lineWidth ?? 1,
                        onTop: visual.onTop,
                    });
                }
            }
        }
        return overlays;
    }

    /// Standalone points in the document (shapes with only vertices and no faces/edges): Three draws
    /// them with `Points`; the engine draws them as screen-space point primitives sized in physical
    /// pixels, so no world-size conversion or zoom re-upload is needed.
    private documentPoints(): { position: Float32Array; size: number; color: number }[] {
        const points: { position: Float32Array; size: number; color: number }[] = [];
        for (const visual of this.nodeMap.values()) {
            if (!this.drawsTransient(visual)) continue;
            if (visual.entities.length === 0) {
                if (!(visual.node instanceof ShapeNode)) continue;
                const vertexs = pointOnlyVertices(visual.node.mesh);
                if (vertexs) points.push(worldPoints(vertexs, visual.worldTransform()));
                continue;
            }
            for (const entity of visual.entities) {
                const vertexs = pointOnlyVertices(entity.mesh);
                if (vertexs) points.push(worldPoints(vertexs, entity.worldTransform()));
            }
        }
        return points;
    }

    /// Semi-transparent original geometry: Three's `faceTransparent` preview swaps the original solid
    /// faces for a 10% material; here the same world-space face geometry is handed to the transient
    /// layer for a low-opacity overlay.
    private ghostMeshes(): TransientGhostMesh[] {
        const ghosts: TransientGhostMesh[] = [];
        for (const visual of this.nodeMap.values()) {
            if (!visual.ghostFaces || !this.drawsTransient(visual)) continue;
            for (const entity of visual.entities) {
                const faces = entity.mesh?.faces;
                if (!faces?.position.length || !faces.index.length) continue;
                ghosts.push({
                    position: faces.position,
                    normal: faces.normal,
                    uv: faces.uv,
                    index: faces.index,
                    transform: entity.worldTransform().toArray(),
                });
            }
        }
        return ghosts;
    }

    buildPatch(): { candidate: GingerPatchCandidate; changed: GingerVisualObject[] } | undefined {
        this.patchStartedAt = performance.now();
        // Materials are not in the patch: any material change must fall back to a full rebuild,
        // otherwise color/roughness updates are lost.
        // Transient visuals have moved to the engine's transient layer and no longer block structural
        // patches.
        if (this.materialsDirty) return undefined;
        const changed = [...this.structuralChanges];
        const removed = [...this.removedVisuals];
        if (changed.length === 0 && removed.length === 0) return undefined;
        if (this.visuals().length === 0 && this.transient.count === 0) return undefined;
        const candidate = this.adapter.buildPatch(changed, removed, this.includeEdges);
        return candidate ? { candidate, changed } : undefined;
    }

    commitPatch(
        candidate: GingerPatchCandidate,
        result: GingerPatchResult,
        changed: GingerVisualObject[],
    ): void {
        this.lastPatchMs = performance.now() - this.patchStartedAt;
        this.adapter.commitPatch(candidate, result, changed);
        for (const visual of changed) this.structuralChanges.delete(visual);
        this.removedVisuals.clear();
        // Solids have expanded with the new mesh: visuals with per-segment edge colors (sketch
        // constraint coloring) need their overlay lines redrawn.
        this.markOverlayDirty();
        // The patch filled in meshes the pre-frame section pass had to skip.
        this.rebuildPendingSectionEdges();
    }

    usesNativeAssemblyStreaming(): boolean {
        // Vertex markers are a highlight detail held in the transient layer, not scene content: a
        // hovered/snapped vertex must not drop the assembly into the non-streaming fallback.
        const highlighter = this.document.visual?.highlighter;
        const markers = highlighter instanceof GingerHighlighter ? highlighter.transientMarkerCount : 0;
        return (
            this.assemblyStreaming !== undefined &&
            this.transient.count - markers === 0 &&
            (this.nodeMap.size === 0 ||
                (this.assemblyVisualCount > 0 && this.assemblyVisualCount === this.nodeMap.size))
        );
    }

    usesIncrementalAssemblyWriter(): boolean {
        return this.incrementalAssemblyWriter;
    }

    /// The incremental directory does not build the whole scene first; the empty-assembly test
    /// instead looks directly at the total assembly instance count.
    hasAssemblyInstances(): boolean {
        return this.assemblyNodes().some((node) => node.instances.length > 0);
    }

    async updateAssembly(view: { isBoundsVisible(bounds: BoundingBox): boolean }): Promise<void> {
        const nodes = this.assemblyVisualCount === 0 ? [] : this.assemblyNodes();
        if (this.usesNativeAssemblyStreaming()) {
            this.assemblyStreaming?.updateVisibility(nodes, (bounds) => view.isBoundsVisible(bounds));
            // Streaming hydration may complete in this frame; refill when entity ranges are empty,
            // so the face/edge selection mapping is available.
            for (const visual of this.visuals()) this.adapter.refreshAssemblyEntityRanges(visual.entities);
            return;
        }
        this.assemblyStreaming?.deactivate();
        // Not awaited: the frame draws the parts that are already meshed and the rest arrive through
        // `changed` as the workers finish them, instead of the picture waiting for the whole assembly.
        this.assembly.schedule(nodes, (bounds) => view.isBoundsVisible(bounds));
    }

    async prepareAssemblyStream(): Promise<void> {
        if (!this.assemblyStreaming) throw new Error("Native Assembly streaming is not enabled");
        await this.assemblyStreaming.prepare(this.assemblyNodes());
    }

    /// On a directory-level cache hit, part meshes are not loaded and the scene is not rebuilt; reuse
    /// is disabled when materials are dirty (a full rebuild is what re-collects them), and the
    /// full-rebuild path generates a new directory. Transient visuals are not a reason to refuse:
    /// the layer is rebuilt from live state by every `flushTransient`, so a structural change that
    /// also marked it dirty (an undo removing and re-adding a node, for example) still reuses the
    /// directory it had before.
    async reuseAssemblyStreamDirectory(
        chunkBytes: number,
        geometryBudgetMiB: number,
    ): Promise<AssemblyStreamDirectory | undefined> {
        if (!this.assemblyStreaming || this.materialsDirty) return undefined;
        // The fingerprint and this snapshot must be taken in the same synchronous tick as the lookup
        // starts: a transform/visibility change made while the cache lookup is in flight is not part of
        // the reused directory, so it must survive the cleanup after the hit (a blanket clear would drop
        // it and the picture would stay at the pre-change pose until some unrelated edit).
        const nodes = this.assemblyNodes();
        const extras = this.fingerprintExtras();
        const pending = this.capturePendingSceneChanges();
        const snapshot = this.assemblyStreaming.snapshotDirectoryInputs(
            nodes,
            extras.includeEdges,
            extras.flagsByNode,
            extras.pixelRatio,
        );
        const directory = await this.assemblyStreaming.reuseDirectory(
            nodes,
            chunkBytes,
            geometryBudgetMiB,
            extras,
        );
        if (directory) {
            this.clearPendingAssemblyChanges(pending, snapshot);
            // A directory hit skips the build, so newly added visual objects have no entity mapping;
            // recreate the CPU pick entities, otherwise after reuse of the old directory upon delete/undo,
            // picking, rectangular selection, and bounding-box filtering would silently fail.
            this.adapter.refreshAssemblyEntities(this.visuals());
            this.pickRevisionValue++;
            // Defensive invalidation: the normal pending path never records an empty result, but
            // recreating entities on reuse changes the visible triangle set; actively increment the
            // geometry version and clear the signature, so if another path later writes an empty
            // signature it still rebuilds.
            this.geometryRevisionValue++;
            this.sectionEdgeSignature = "";
        }
        return directory;
    }

    createAssemblyStreamDirectory(
        scene: GingerDocument | undefined,
        chunkBytes: number,
        geometryBudgetMiB: number,
        cancelled?: () => boolean,
    ): Promise<AssemblyStreamDirectory> {
        if (!this.assemblyStreaming)
            return Promise.reject(new Error("Native Assembly streaming is not enabled"));
        if (this.incrementalAssemblyWriter) {
            // The snapshot and builder must be established within the same synchronous tick; all
            // subsequent awaits (Worker meshing, IndexedDB writes) then no longer read live transforms/flags,
            // avoiding writing different states in the first and second halves of the parts.
            const nodes = this.assemblyNodes();
            const pending = this.capturePendingSceneChanges();
            const snapshot = this.assemblyStreaming.snapshotDirectoryInputs(
                nodes,
                this.includeEdges,
                this.assemblyFlagsByNode(),
                this.pixelRatio,
            );
            const builder = this.adapter.prepareAssemblyParts(this.visuals(), this.includeEdges, snapshot);
            return this.assemblyStreaming
                .createDirectoryIncremental(
                    nodes,
                    chunkBytes,
                    geometryBudgetMiB,
                    builder,
                    snapshot,
                    cancelled,
                )
                .then(
                    (directory) => {
                        // Commit entities in one go after the directory succeeds; the resident geometry
                        // set switches to the keys in the manifest.
                        this.adapter.setResidentGeometryKeys(directory.manifestMeshKeys);
                        builder.commit();
                        this.clearPendingAssemblyChanges(pending, snapshot);
                        return directory;
                    },
                    (error) => {
                        // On failure, restore the adapter's pre-build cache, preserving the old directory's
                        // pick information.
                        builder.abort?.();
                        throw error;
                    },
                );
        }
        if (!scene) return Promise.reject(new Error("Batch Assembly directories require a complete scene"));
        return this.assemblyStreaming.createDirectory(
            scene,
            this.assemblyNodes(),
            chunkBytes,
            geometryBudgetMiB,
            this.fingerprintExtras(),
        );
    }

    private assemblyFlagsByNode(): Map<string, number> {
        const flags = new Map<string, number>();
        for (const visual of this.visuals()) {
            if (visual.node instanceof AssemblyNode) flags.set(visual.node.id, visual.flags);
        }
        return flags;
    }

    /// reuse and create use the same fingerprint extra inputs (includeEdges + per-visual flags + pixel ratio).
    private fingerprintExtras(): AssemblyFingerprintExtras {
        return {
            includeEdges: this.includeEdges,
            flagsByNode: this.assemblyFlagsByNode(),
            pixelRatio: this.pixelRatio,
        };
    }

    private capturePendingSceneChanges(): PendingSceneChanges {
        return {
            transforms: new Set(this.transformChanges),
            flags: new Set(this.flagChanges),
            structural: new Set(this.structuralChanges),
            removed: new Set(this.removedVisuals),
            transientDirty: this.transientDirty,
        };
    }

    /// Cleanup after a successful incremental directory build: only clear entries that were queued in
    /// the snapshot and whose current value still equals the snapshot value. Entries newly produced or
    /// changed again during the build are kept and handed to `syncIncremental` to apply to the
    /// activated scene.
    private clearPendingAssemblyChanges(
        pending: PendingSceneChanges,
        snapshot: AssemblyDirectorySnapshot,
    ): void {
        for (const visual of [...this.transformChanges]) {
            if (pending.transforms.has(visual) && this.transformMatchesSnapshot(visual, snapshot)) {
                this.transformChanges.delete(visual);
            }
        }
        for (const visual of [...this.flagChanges]) {
            if (pending.flags.has(visual) && this.flagMatchesSnapshot(visual, snapshot)) {
                this.flagChanges.delete(visual);
            }
        }
        for (const visual of [...this.structuralChanges]) {
            if (pending.structural.has(visual)) this.structuralChanges.delete(visual);
        }
        for (const visual of [...this.removedVisuals]) {
            if (pending.removed.has(visual)) this.removedVisuals.delete(visual);
        }
        // Materials: clear the dirty flag only if the material content did not change during the build;
        // a different fingerprint means the change happened during the build, so keep it.
        if (this.materialsDirty) {
            this.materialsDirty = !this.materialsMatchSnapshot(snapshot);
        }
        // transient is not part of the directory bytes: keep it whether it became dirty during the build
        // or was already dirty, to be handled by the next full rebuild.
        this.transientDirty = pending.transientDirty || this.transientDirty;
    }

    private transformMatchesSnapshot(
        visual: GingerVisualObject,
        snapshot: AssemblyDirectorySnapshot,
    ): boolean {
        const node = visual.node;
        if (!(node instanceof AssemblyNode)) return false;
        const world = snapshot.nodeWorldTransforms.get(node.id);
        if (!world) return false;
        if (!this.matrixMatchesSnapshot(world, node.worldTransform())) return false;
        for (const instance of node.instances) {
            const local = snapshot.instanceTransforms.get(`${node.id}:${instance.id}`);
            if (!local || !this.matrixMatchesSnapshot(local, instance.transform)) return false;
        }
        return true;
    }

    /// Element-wise strict equality. `Matrix4.equals` carries a 1e-6 tolerance; movements smaller than
    /// that tolerance during the build would be treated as "unchanged" and cleared from the pending-sync
    /// queue, making the picture inconsistent with the directory.
    private matrixMatchesSnapshot(expected: readonly number[], actual: Matrix4): boolean {
        const current = actual.toArray();
        if (current.length !== expected.length) return false;
        for (let index = 0; index < current.length; index++) {
            if (current[index] !== expected[index]) return false;
        }
        return true;
    }

    private flagMatchesSnapshot(visual: GingerVisualObject, snapshot: AssemblyDirectorySnapshot): boolean {
        return snapshot.flagsByNode.get(visual.node.id) === visual.flags;
    }

    private materialsMatchSnapshot(snapshot: AssemblyDirectorySnapshot): boolean {
        if (!this.assemblyStreaming) return false;
        return (
            JSON.stringify(snapshot.materials) ===
            JSON.stringify(this.assemblyStreaming.materialFingerprint())
        );
    }

    async activateAssemblyStream(directory: AssemblyStreamDirectory): Promise<void> {
        await this.assemblyStreaming?.activate(directory);
    }

    deactivateAssemblyStream(): void {
        this.assemblyStreaming?.deactivate();
    }

    async restoreAssemblyStream(): Promise<void> {
        await this.assemblyStreaming?.restore();
    }

    async syncAssemblyStream(status: AssemblyStreamStatus): Promise<void> {
        await this.assemblyStreaming?.sync(status);
    }

    assemblyStats(): AssemblyResidencyStats | NativeAssemblyResidencyStats {
        return this.assemblyStreaming?.stats() ?? this.assembly.stats();
    }

    private assemblyNodes(): AssemblyNode[] {
        return this.visuals()
            .map((visual) => visual.node)
            .filter((node) => node instanceof AssemblyNode);
    }

    /// Backfill entity indexes using the real slots returned by the renderer.
    ///
    /// When a document instance is split it produces multiple render slots, and the document array
    /// order cannot be used as the slot; this must be called after adding/replacing the scene,
    /// otherwise movement, highlighting, and edge selection would land on the wrong instance.
    applyInstanceMapping(mapping: Readonly<Record<string, { surface: number[]; line: number[] }>>): void {
        for (const visual of this.visuals()) {
            for (const entity of visual.entities) {
                const id = entity.metadata?.entityId;
                if (!id) continue;
                const slots = mapping[id];
                entity.surfaceInstanceIndexes = slots?.surface ?? [];
                entity.instanceIndex = slots?.surface[0];
                entity.lineInstanceIndexes = slots?.line ?? [];
                entity.lineInstanceIndex = slots?.line[0];
            }
        }
    }

    async syncIncremental(renderer: WebModel): Promise<void> {
        const transforms = [...this.transformChanges];
        const flags = [...this.flagChanges];
        this.transformChanges.clear();
        this.flagChanges.clear();
        const changes: object[] = [];
        for (const visual of transforms) this.appendTransformChanges(changes, visual);
        for (const visual of flags) this.appendFlagChanges(changes, visual);
        if (changes.length === 0) return;
        try {
            await renderer.updateInstances(JSON.stringify(changes));
        } catch (error) {
            for (const visual of transforms) this.transformChanges.add(visual);
            for (const visual of flags) this.flagChanges.add(visual);
            throw error;
        }
    }

    private appendTransformChanges(changes: object[], visual: GingerVisualObject): void {
        for (const entity of visual.entities) {
            const bounds = entity.worldBoundingBox();
            if (!bounds) continue;
            const transform = entity.worldTransform().toArray();
            const worldAabb = [
                bounds.min.x,
                bounds.min.y,
                bounds.min.z,
                bounds.max.x,
                bounds.max.y,
                bounds.max.z,
            ];
            for (const index of [...entity.surfaceInstanceIndexes, ...entity.lineInstanceIndexes]) {
                changes.push({ kind: "transform", index, transform, worldAabb });
            }
        }
    }

    private appendFlagChanges(changes: object[], visual: GingerVisualObject): void {
        // Surfaces and edges are pushed separately: whole-entity faceTransparent (ghost) and wireframe
        // mode only hide surface instances; edge instances stay visible and can still be picked.
        for (const entity of visual.entities) {
            for (const index of entity.surfaceInstanceIndexes) {
                changes.push({
                    kind: "flags",
                    index,
                    flags: visual.surfaceFlags | (this.facesVisible ? 0 : HIDDEN_FLAG),
                });
            }
            for (const index of entity.lineInstanceIndexes) {
                changes.push({ kind: "flags", index, flags: visual.flags });
            }
        }
    }

    touchTransient(): void {
        this.markTransientDirty();
    }

    /// The document's display mode. There is one scene/renderer per document and instance visibility
    /// flags are device-wide, so unlike Three (one camera with its own layers per view) the mode cannot
    /// differ between views of the same document; every view reports this value.
    private viewModeValue: ViewMode = "solidAndWireframe";

    get viewMode(): ViewMode {
        return this.viewModeValue;
    }

    /// Applies a document-wide view mode; returns false when it was already in effect.
    setViewMode(mode: ViewMode): boolean {
        if (this.viewModeValue === mode) return false;
        this.viewModeValue = mode;
        this.setEdgesVisible(mode !== "solid");
        this.setFacesVisible(mode !== "wireframe");
        return true;
    }

    setEdgesVisible(visible: boolean): void {
        if (this.includeEdges === visible) return;
        this.includeEdges = visible;
        this.markDirty();
        // Overlay lines for per-segment edge colors toggle together with edge display.
        this.markTransientDirty();
    }

    /// Wireframe mode: surface instances hidden, edge instances as usual (Three turns off the Solid
    /// layer and turns on the Wireframe layer). Only instance flags change; geometry is not rebuilt;
    /// the next full rebuild/patch continues to honor it via the adapter's `facesVisible`.
    setFacesVisible(visible: boolean): void {
        if (this.facesVisible === visible) return;
        this.facesVisible = visible;
        this.adapter.facesVisible = visible;
        for (const visual of this.visuals()) this.flagChanges.add(visual);
        this.document.visual.update();
    }

    addVisualObject(_object: IVisualObject): void {
        unsupported("Custom VisualObject");
    }

    removeVisualObject(object: IVisualObject): void {
        const node = this.visualMap.get(object);
        if (node) this.removeNode([node]);
    }

    boundingBoxIntersectFilter(bounds: BoundingBox, filter?: IShapeFilter): IVisualObject[] {
        return this.visuals().filter((visual) => {
            const box = visual.worldBoundingBox();
            if (!box || !this.intersects(bounds, box)) return false;
            return visual.entities.some((entity) => {
                if (!entity.shape.isOk) return false;
                return filter?.allow(entity.shape.value, entity.worldTransform()) !== false;
            });
        });
    }

    addNode(nodes: INode[]): void {
        let annotationsChanged = false;
        let visualsChanged = false;
        for (const node of nodes) {
            if (this.nodeMap.has(node)) continue;
            if (!(node instanceof VisualNode)) continue;
            // Reference geometry (section planes, etc.) does not enter the render scene and is handled
            // separately by the view and sectioning logic.
            if (isReferenceGeometryNode(node)) continue;
            // Annotations (dimensions/text/construction lines) have no Shape: register them with the
            // transient layer, not the document record stream.
            if (node instanceof Annotation) {
                this.addAnnotation(node);
                annotationsChanged = true;
                continue;
            }
            if (
                !(node instanceof ShapeNode) &&
                !(node instanceof ComponentNode) &&
                !(node instanceof AssemblyNode) &&
                !(node instanceof MeshNode)
            ) {
                unsupported(`Node type ${node.constructor.name}`);
            }
            const visual = new GingerVisualObject(node, () => {
                this.flagChanges.add(visual);
                // Visibility/on-top/ghost changes affect the semi-transparent original geometry in the
                // transient layer.
                this.markTransientDirty();
            });
            // Nodes added during isolation are hidden by default (in Three they are not on the
            // Isolation layer).
            if (this.isolatedVisuals !== undefined && !this.isolatedVisuals.has(visual)) {
                visual.isolated = true;
            }
            this.nodeMap.set(node, visual);
            this.visualMap.set(visual, node);
            if (node instanceof AssemblyNode) this.assemblyVisualCount++;
            const listener = (property: string) => this.handlePropertyChanged(node, property);
            this.nodeListeners.set(node, listener);
            (node as ShapeNode).onPropertyChanged(listener);
            this.structuralChanges.add(visual);
            this.watchAncestors(node);
            visualsChanged = true;
            // Component members are not in the document tree, so member annotations are not notified
            // separately; Three collects them via `ThreeComponentObject`; here they are registered with
            // the transient layer over the same scope.
            if (node instanceof ComponentNode) {
                for (const annotation of componentAnnotations(node)) {
                    if (this.annotationMap.has(annotation)) continue;
                    this.addAnnotation(annotation);
                    annotationsChanged = true;
                }
            }
        }
        // Annotations only affect the transient layer: incrementing the scene version would rebuild the
        // whole document scene for nothing.
        // The same applies to non-visual nodes (annotation folders); if it is neither a visual nor an
        // annotation, nothing needs to be done.
        if (annotationsChanged) this.refreshAnnotations();
        if (visualsChanged) this.markDirty();
    }

    removeNode(nodes: INode[]): void {
        let annotationsChanged = false;
        let visualsChanged = false;
        for (const node of nodes) {
            const annotation = this.annotationMap.get(node);
            if (annotation !== undefined) {
                this.removeAnnotation(annotation);
                annotationsChanged = true;
                continue;
            }
            const visual = this.nodeMap.get(node);
            if (!visual) continue;
            visualsChanged = true;
            this.nodeMap.delete(node);
            this.visualMap.delete(visual);
            if (node instanceof AssemblyNode) this.assemblyVisualCount--;
            this.structuralChanges.delete(visual);
            this.removedVisuals.add(visual);
            this.transformChanges.delete(visual);
            this.flagChanges.delete(visual);
            this.isolatedVisuals?.delete(visual);
            const listener = this.nodeListeners.get(node);
            if (listener) (node as ShapeNode).removePropertyChanged(listener);
            this.nodeListeners.delete(node);
            visual.dispose();
            if (node instanceof ComponentNode) {
                for (const annotation of componentAnnotations(node)) {
                    if (!this.annotationMap.has(annotation)) continue;
                    this.removeAnnotation(annotation);
                    annotationsChanged = true;
                }
            }
        }
        if (annotationsChanged) this.refreshAnnotations();
        if (visualsChanged) {
            this.markDirty();
            this.markTransientDirty();
        }
    }

    /// Register an annotation node: its world transform comes from the parent chain (it has no entity
    /// geometry), and property changes only re-upload the transient layer.
    /// Also attach a visual object without an entity so `detectVisual`/`getNode` and highlighting can
    /// work by node identity.
    private addAnnotation(node: Annotation): void {
        // A duplicate add record must not attach a second listener.
        if (this.annotationMap.has(node)) return;
        this.annotationMap.set(node, node);
        if (!this.annotationVisuals.has(node)) {
            this.annotationVisuals.set(node, new GingerVisualObject(node, () => {}));
        }
        const listener = (property: string) => this.handleAnnotationChanged(node, property);
        this.annotationListeners.set(node, listener);
        node.onPropertyChanged(listener);
        this.listenFont();
    }

    /// Text draws only once the default font has arrived. A document whose only text is a section
    /// plane's name has no annotation to trigger the load (Three's `ThreeSectionPlaneObject` does it
    /// itself), so the section frame path must request it too.
    private listenFont(): void {
        if (this.listeningFont) return;
        this.listeningFont = true;
        defaultFontService.ensureLoaded();
        defaultFontService.onLoaded(this.handleFontLoaded);
    }

    private removeAnnotation(node: Annotation): void {
        this.annotationMap.delete(node);
        this.annotationVisuals.delete(node);
        this.annotationStates.delete(node);
        const listener = this.annotationListeners.get(node);
        if (listener !== undefined) node.removePropertyChanged(listener);
        this.annotationListeners.delete(node);
    }

    /// Pick targets for annotations: the same world-space segments/triangles used for drawing (no
    /// camera-dependent text flip; hit testing is independent of orientation).
    annotationTargets(): AnnotationPickTarget[] {
        return annotationDraws(this.annotationMap.values(), this.annotationCamera()).map((draw) => ({
            visual: this.annotationVisuals.get(draw.node) ?? new GingerVisualObject(draw.node, () => {}),
            segments: draw.segments,
            triangles: draw.triangles,
        }));
    }

    /// Hover/selection state of annotations: the engine's selection set only covers entities with
    /// geometry; annotation colors are overridden by the transient layer.
    setAnnotationState(node: Annotation, state: VisualState): void {
        const previous = this.annotationStates.get(node);
        const next = state === VisualStates.normal ? undefined : state;
        if (previous === next) return;
        if (next === undefined) this.annotationStates.delete(node);
        else this.annotationStates.set(node, next);
        this.markTransientDirty();
    }

    /// Display color of an annotation: selection takes precedence over hover; otherwise the annotation's
    /// own color is kept.
    private annotationColor(node: Annotation): number | undefined {
        const state = this.annotationStates.get(node);
        if (state === undefined) return undefined;
        if ((state & (VisualStates.faceSelected | VisualStates.edgeSelected)) !== 0) {
            return VisualConfig.selectedEdgeColor;
        }
        if ((state & (VisualStates.faceHighlight | VisualStates.edgeHighlight)) !== 0) {
            return VisualConfig.highlightEdgeColor;
        }
        return undefined;
    }

    /// The camera-independent part of the annotation geometry changed: re-upload the transient layer
    /// so the next draw shows it.
    private refreshAnnotations(): void {
        this.markTransientDirty();
        this.document.visual.update();
    }

    private readonly handleAnnotationChanged = (node: INode, _property: string) => {
        if (!this.annotationMap.has(node)) return;
        this.refreshAnnotations();
    };

    /// Text cannot be drawn before the font arrives; re-upload once it has arrived so the text appears.
    private readonly handleFontLoaded = () => {
        // The label glyphs are not part of the frame's state key, so the key must be invalidated for
        // the next update to re-lay them out.
        this.sectionFrameStateKey = "";
        this.refreshAnnotations();
    };

    getVisual(node: INode): IVisualObject | undefined {
        const section = node instanceof SectionPlaneNode ? this.sectionFrameVisuals.get(node) : undefined;
        return this.nodeMap.get(node) ?? this.annotationVisuals.get(node) ?? section;
    }

    getNode(visual: IVisualObject): INode | undefined {
        const node = this.visualMap.get(visual);
        if (node !== undefined) return node;
        for (const [annotation, candidate] of this.annotationVisuals) {
            if (candidate === visual) return annotation;
        }
        for (const [section, candidate] of this.sectionFrameVisuals) {
            if (candidate === visual) return section;
        }
        return undefined;
    }

    redrawNode(nodes: INode[]): void {
        let visualsChanged = false;
        for (const node of nodes) {
            if (this.annotationMap.has(node)) {
                this.refreshAnnotations();
                continue;
            }
            const visual = this.nodeMap.get(node);
            if (!visual) continue;
            visual.shapeDirty = true;
            this.structuralChanges.add(visual);
            visualsChanged = true;
        }
        if (visualsChanged) this.markDirty();
    }

    setVisible(node: INode, visible: boolean): void {
        const visual = this.nodeMap.get(node);
        if (visual) visual.visible = visible;
    }

    /// Draw the node above other geometry (no depth occlusion). The sketch editing session uses this
    /// to show the sketch through solids; the flag is pushed to the renderer per instance and re-applied
    /// from `visual.flags` after a structure/scene rebuild.
    setNodeOnTop(nodes: INode[], onTop: boolean): void {
        let changed = false;
        for (const node of nodes) {
            const visual = this.nodeMap.get(node);
            if (!visual || visual.onTop === onTop) continue;
            visual.onTop = onTop;
            changed = true;
        }
        if (changed) this.document.visual.update();
    }

    /// View isolation (same semantics as Three's `camera.layers`): only the visuals of the given nodes
    /// are shown, the rest are hidden via instance flags; picking is unaffected—Three's raycaster
    /// enables all layers in normal mode, so isolated objects can still be clicked. Isolation
    /// accumulates; `unisolate` clears it all at once.
    isolate(nodes: INode[]): void {
        const visuals = nodes
            .map((node) => this.nodeMap.get(node))
            .filter((visual): visual is GingerVisualObject => visual !== undefined);
        // An empty list still starts isolation and therefore shows nothing — same as Three's
        // `isolate([])`, which restricts the camera to the (empty) isolation layer. Returning early here
        // would silently keep the whole scene visible.
        this.isolatedVisuals ??= new Set();
        for (const visual of visuals) this.isolatedVisuals.add(visual);
        this.applyIsolation();
    }

    unisolate(): void {
        if (this.isolatedVisuals === undefined) return;
        this.isolatedVisuals = undefined;
        this.applyIsolation();
    }

    private applyIsolation(): void {
        const isolated = this.isolatedVisuals;
        for (const visual of this.nodeMap.values()) {
            const hidden = isolated !== undefined && !isolated.has(visual);
            if (visual.isolated !== hidden) visual.isolated = hidden;
        }
        this.document.visual.update();
    }

    visuals(): GingerVisualObject[] {
        return [...this.nodeMap.values()];
    }

    supportsGpuPickCandidates(): boolean {
        const cache = this.gpuPickSupportCache;
        if (
            cache?.scene === this.revision &&
            cache.pick === this.pickRevisionValue &&
            cache.transient === this.transientRevisionValue
        ) {
            return cache.value;
        }
        let value = true;
        for (const visual of this.nodeMap.values()) {
            if (
                visual.isolated ||
                visual.ghostFaces ||
                visual.onTop ||
                (visual.visible && visualHasPoints(visual))
            ) {
                value = false;
                break;
            }
        }
        this.gpuPickSupportCache = {
            scene: this.revision,
            pick: this.pickRevisionValue,
            transient: this.transientRevisionValue,
            value,
        };
        return value;
    }

    displayMesh(datas: ShapeMeshData[], meshOption?: MeshOption): number {
        const id = this.transient.displayMesh(datas, meshOption);
        this.markTransientDirty();
        return id;
    }

    setMeshColor(id: number, color: number): void {
        this.transient.setMeshColor(id, color);
        this.markTransientDirty();
    }

    setMeshOpacity(id: number, opacity: number): void {
        this.transient.setMeshOpacity(id, opacity);
        this.markTransientDirty();
    }

    removeMesh(id: number): void {
        this.transient.removeMesh(id);
        this.markTransientDirty();
    }

    displayInstancedMesh(data: MeshLike, matrixs: Matrix4[], meshOption?: MeshOption): number {
        const id = this.transient.displayInstancedMesh(data, matrixs, meshOption);
        this.markTransientDirty();
        return id;
    }

    displayLineSegments(data: EdgeMeshData): number {
        const id = this.transient.displayLineSegments(data);
        this.markTransientDirty();
        return id;
    }

    setPosition(id: number, position: Float32Array): void {
        this.transient.setPosition(id, position);
        this.markTransientDirty();
    }

    setInstanceMatrix(id: number, matrixs: Matrix4[]): void {
        this.transient.setInstanceMatrix(id, matrixs);
        this.markTransientDirty();
    }

    dispose(): void {
        PubSub.default.remove("activeViewChanged", this.handleActiveViewChanged);
        this.document.modelManager.removeNodeObserver(this.handleNodeChanged);
        this.document.modelManager.materials.removeCollectionChanged(this.handleMaterialsChanged);
        for (const material of this.document.modelManager.materials) {
            DeepObserver.removeDeepPropertyChangedHandler(material, this.handleMaterialPropertyChanged);
        }
        for (const [node, listener] of this.nodeListeners) node.removePropertyChanged(listener);
        this.nodeListeners.clear();
        for (const [node, listener] of this.annotationListeners) node.removePropertyChanged(listener);
        this.annotationListeners.clear();
        this.annotationMap.clear();
        this.sectionFrameVisuals.clear();
        if (this.listeningFont) {
            this.listeningFont = false;
            defaultFontService.removeLoaded(this.handleFontLoaded);
        }
        for (const node of [...this.ancestorListeners.keys()]) this.unwatchAncestor(node);
        this.nodeMap.clear();
        this.visualMap.clear();
        this.assemblyVisualCount = 0;
        this.transformChanges.clear();
        this.flagChanges.clear();
        this.structuralChanges.clear();
        this.removedVisuals.clear();
        this.transient.clear();
        this.occMeshes.dispose();
        this.assembly.dispose();
    }

    private readonly handleActiveViewChanged = (view: IView | undefined) => {
        if (view?.document === this.document) this.assembly.resetProgress();
    };

    private readonly markDirty = () => {
        this.revision++;
        this.pickRevisionValue++;
        this.geometryRevisionValue++;
    };

    /// Increment only the geometry version: used by paths such as transforms/visibility that affect
    /// world triangles but do not go through a full rebuild.
    private bumpGeometryRevision(): void {
        this.geometryRevisionValue++;
    }

    private readonly markTransientDirty = () => {
        // Transient visuals go through the engine's transient layer, so the scene need not be rebuilt
        // and neither the scene nor geometry version is incremented.
        this.transientDirty = true;
        this.transientRevisionValue++;
    };

    private watchAncestors(node: INode): void {
        for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
            if (this.nodeMap.has(parent) || this.ancestorListeners.has(parent)) continue;
            const observable = parent as unknown as {
                onPropertyChanged?: (handler: (property: string) => void) => void;
            };
            if (!observable.onPropertyChanged) continue;
            const listener = (property: string) => {
                if (property === "transform") this.handleAncestorTransform();
            };
            observable.onPropertyChanged(listener);
            this.ancestorListeners.set(parent, listener);
        }
    }

    private readonly handleAncestorTransform = () => {
        // A parent transform affects the whole subtree; push world transforms per visual without
        // triggering a full rebuild.
        for (const visual of this.nodeMap.values()) this.transformChanges.add(visual);
        this.pickRevisionValue++;
        this.bumpGeometryRevision();
        this.document.visual.update();
    };

    private unwatchAncestor(node: INode): void {
        const listener = this.ancestorListeners.get(node);
        if (!listener) return;
        (
            node as unknown as { removePropertyChanged?: (handler: (property: string) => void) => void }
        ).removePropertyChanged?.(listener);
        this.ancestorListeners.delete(node);
    }

    private readonly handleMaterialsChanged = (args: CollectionChangedArgs) => {
        if (args.action === "add") {
            for (const material of args.items) {
                DeepObserver.addDeepPropertyChangedHandler(material, this.handleMaterialPropertyChanged);
            }
        } else if (args.action === "remove") {
            for (const material of args.items) {
                DeepObserver.removeDeepPropertyChangedHandler(material, this.handleMaterialPropertyChanged);
            }
        }
        this.materialsDirty = true;
        this.markDirty();
        // `markDirty` only bumps the version; unlike the texture-decoded callback, nothing else would
        // schedule a frame, so a material edit (its colour is changed inside a property Transaction)
        // would leave the viewport drawing the old material.
        this.document.visual.update();
    };

    private readonly handleMaterialPropertyChanged = () => {
        this.materialsDirty = true;
        this.markDirty();
        this.document.visual.update();
    };

    private readonly handleNodeChanged = (records: NodeRecord[]) => {
        const adds: INode[] = [];
        const removes: INode[] = [];
        let moved = false;
        for (const record of records) {
            if (["add", "insertBefore", "insertAfter"].includes(record.action)) {
                NodeUtils.nodeOrChildrenAppendToNodes(adds, record.node);
            } else if (["remove", "transfer"].includes(record.action)) {
                this.unwatchAncestor(record.node);
                NodeUtils.nodeOrChildrenAppendToNodes(removes, record.node);
            } else if (record.action === "move") {
                // A parent change changes worldTransform and parentVisible;
                // unlike Three's re-parenting, Ginger must explicitly re-push these slots.
                const movedNodes: INode[] = [];
                NodeUtils.nodeOrChildrenAppendToNodes(movedNodes, record.node);
                for (const node of movedNodes) {
                    this.watchAncestors(node);
                    // An annotation's world transform comes from the parent chain: after re-parenting it
                    // must be redrawn with the new transform.
                    if (this.annotationMap.has(node)) {
                        this.refreshAnnotations();
                        continue;
                    }
                    const visual = this.nodeMap.get(node);
                    if (!visual) continue;
                    this.transformChanges.add(visual);
                    this.flagChanges.add(visual);
                    this.pickRevisionValue++;
                }
                this.bumpGeometryRevision();
                moved = true;
            }
        }
        this.addNode(adds);
        this.removeNode(removes);
        if (moved) this.document.visual.update();
    };

    private handlePropertyChanged(node: INode, property: string) {
        const visual = this.nodeMap.get(node);
        if (!visual) return;
        // A pure mesh node swapping `mesh` is handled the same as a shape node swapping `shape`:
        // the geometry version increments and a full rebuild occurs.
        if (property === "shape" || property === "sourceId" || property === "mesh") {
            visual.shapeDirty = property === "shape" || property === "mesh";
            this.structuralChanges.add(visual);
        }
        if (property === "transform") {
            this.transformChanges.add(visual);
            this.pickRevisionValue++;
            // World triangles changed; section edges need re-intersection.
            this.bumpGeometryRevision();
        }
        if (property === "visible" || property === "parentVisible") {
            this.flagChanges.add(visual);
            // The set of visible solids changed; section edges need to exclude/include this solid.
            this.bumpGeometryRevision();
        }
        if (["shape", "sourceId", "mesh", "materialId", "faceMaterialPair"].includes(property)) {
            this.markDirty();
        }
        // The per-segment edge color overlay lines follow the mesh/world transform/visibility: when the
        // shape changes the mesh may only just start carrying constraint coloring, so any shape change
        // re-uploads the transient layer, while transform/visibility re-upload only for colored visuals.
        if (
            property === "shape" ||
            property === "mesh" ||
            ((hasEdgeOverlay(visual) || visualHasPoints(visual)) &&
                ["transform", "visible", "parentVisible"].includes(property))
        ) {
            this.markTransientDirty();
        }
    }

    private intersects(a: BoundingBox, b: BoundingBox): boolean {
        return (
            a.min.x <= b.max.x &&
            a.max.x >= b.min.x &&
            a.min.y <= b.max.y &&
            a.max.y >= b.min.y &&
            a.min.z <= b.max.z &&
            a.max.z >= b.min.z
        );
    }
}

/// Whether per-segment color (sketch constraint coloring) is in play for this visual: only changes to
/// such visuals need a transient-layer re-upload; transform/visibility changes of ordinary solids go
/// directly through the document scene, and re-uploading would redraw previews and ghost geometry too.
function hasEdgeOverlay(visual: GingerVisualObject): boolean {
    return visual.entities.some((entity) => Array.isArray(entity.mesh?.edges?.color));
}

/// All annotations in a Component definition (including nested Components), matching Three's member
/// annotation collection scope.
function componentAnnotations(node: ComponentNode): Annotation[] {
    const result: Annotation[] = [];
    const visit = (component: ComponentNode) => {
        for (const member of component.component.nodes) {
            if (member instanceof Annotation) result.push(member);
            else if (member instanceof ComponentNode) visit(member);
        }
    };
    visit(node);
    return result;
}

/// Mesh of standalone points (only vertices, no faces/edges): Three initializes `Points` for such shapes.
function pointOnlyVertices(mesh: IShapeMeshData | undefined): VertexMeshData | undefined {
    if (!mesh) return undefined;
    if (mesh.faces?.index.length || mesh.edges?.position.length) return undefined;
    return mesh.vertexs?.position.length ? mesh.vertexs : undefined;
}

function visualHasPoints(visual: GingerVisualObject): boolean {
    if (visual.entities.length === 0) {
        return visual.node instanceof ShapeNode && pointOnlyVertices(visual.node.mesh) !== undefined;
    }
    return visual.entities.some((entity) => pointOnlyVertices(entity.mesh) !== undefined);
}

/// Expand vertex positions by the world matrix into the input for transient-layer dots.
function worldPoints(
    vertexs: { position: Float32Array; size: number; color?: number | number[] },
    world: Matrix4,
) {
    const position = new Float32Array(vertexs.position.length);
    for (let index = 0; index + 2 < vertexs.position.length; index += 3) {
        const point = world.ofPoint(
            new XYZ(vertexs.position[index], vertexs.position[index + 1], vertexs.position[index + 2]),
        );
        position[index] = point.x;
        position[index + 1] = point.y;
        position[index + 2] = point.z;
    }
    return {
        position,
        size: vertexs.size,
        color: typeof vertexs.color === "number" ? vertexs.color : 0x33ff33,
    };
}

/// Expand segment endpoints of mesh-local coordinates by the world matrix.
function worldSegments(local: readonly number[], world: Matrix4): Float32Array {
    const segments = new Float32Array(local.length);
    for (let index = 0; index + 2 < local.length; index += 3) {
        const point = world.ofPoint(new XYZ(local[index], local[index + 1], local[index + 2]));
        segments[index] = point.x;
        segments[index + 1] = point.y;
        segments[index + 2] = point.z;
    }
    return segments;
}
