// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    AssemblyNode,
    BoundingBox,
    ComponentNode,
    type FaceMeshData,
    type INodeVisual,
    type IShape,
    type IShapeMeshData,
    type Matrix4,
    type Mesh,
    MeshNode,
    Result,
    type ShapeMeshRange,
    ShapeNode,
    type VisualNode,
} from "@chili3d/core";

/// Same meaning as the engine's `INSTANCE_FLAG_ON_TOP` and the transient visual's `ON_TOP`.
const ON_TOP_FLAG = 1 << 6;
/// Same meaning as bit 4 of the engine instance flags: both C1 and the CPU reference skip this instance.
export const HIDDEN_FLAG = 1 << 4;
/// Same meaning as the engine's `INSTANCE_FLAG_GHOSTED`: display skips this instance, but selection Overlay still draws it.
/// Ghost uses this instead of HIDDEN so that when shelling/boolean picks a target face, the hovered and selected faces stay visible.
export const GHOST_FLAG = 1 << 7;

export interface GingerEntityMetadata {
    entityId: string;
    geometryKey: string;
    lineGeometryKey?: string;
    /// The engine ID of each face range, in range order (empty when the range has no triangle), and of
    /// each edge range the same way. The two arrays are the pick mapping: an ID names one sub-shape,
    /// and its position among the distinct IDs is the engine's local face/edge ID. They replace the
    /// former `Map<engine ID, range indexes>` — a document holds one per face and edge (900k for 50k
    /// bodies), where a map costs a key, an array and a table slot for every one of them.
    faceSources: readonly string[];
    edgeSources: readonly string[];
    faceRangeOffset: number;
    edgeRangeOffset: number;
    vertexRangeOffset?: number;
}

export class GingerVisualEntity {
    metadata?: GingerEntityMetadata;
    instanceIndex?: number;
    lineInstanceIndex?: number;
    surfaceInstanceIndexes: number[] = [];
    lineInstanceIndexes: number[] = [];

    constructor(
        readonly node: ShapeNode | AssemblyNode | MeshNode,
        readonly localTransform: Matrix4,
        readonly owner: GingerVisualObject,
        readonly partId?: string,
        readonly instanceId?: string,
    ) {}

    get mesh(): IShapeMeshData | undefined {
        if (this.node instanceof MeshNode) return meshNodeMeshData(this.node.mesh);
        if (this.node instanceof ShapeNode) return this.node.mesh;
        return this.partId ? this.node.meshFor(this.partId) : undefined;
    }

    get shape(): Result<IShape> {
        // Pure mesh nodes have no B-rep shape: whole-entity picking goes through the visual path (`pickVisuals`),
        // while face/edge picking returns no result, same as Three.
        if (this.node instanceof MeshNode) return Result.err("Mesh nodes have no B-rep shape");
        if (this.node instanceof ShapeNode) return this.node.shape;
        return this.partId
            ? this.node.materializePart(this.partId)
            : Result.err("Assembly entity is missing its part ID");
    }

    get materialId(): string | string[] {
        if (this.node instanceof MeshNode || this.node instanceof ShapeNode) return this.node.materialId;
        const instance = this.instanceId ? this.node.instance(this.instanceId) : undefined;
        return (
            instance?.materialId ??
            this.node.materialId ??
            this.node.document.modelManager.materials.at(0)?.id ??
            ""
        );
    }

    resolveRange(range: ShapeMeshRange): void {
        if (this.node instanceof AssemblyNode && this.partId) this.node.resolveRange(this.partId, range);
    }

    worldTransform(): Matrix4 {
        return this.localTransform.multiply(this.owner.node.worldTransform());
    }

    boundingBox(): BoundingBox | undefined {
        return meshBoundingBox(this.mesh);
    }

    worldBoundingBox(): BoundingBox | undefined {
        const bounds = this.boundingBox();
        if (bounds) return BoundingBox.transformed(bounds, this.worldTransform());
        // After streaming residency evicts it there is no CPU mesh: fall back to the part bounding box,
        // so transform pushes, picking, and framing aren't skipped just because the part isn't resident.
        if (this.node instanceof AssemblyNode && this.partId) {
            const part = this.node.part(this.partId);
            if (part) return BoundingBox.transformed(part.boundingBox(), this.worldTransform());
        }
        return undefined;
    }
}

/// Which state a visual's flag callback reports. Every kind reaches the engine, but `locked` travels
/// through the cheaper binary flag batch (and skips the transient re-upload) while the others also
/// refresh the transient layer, so the context has to tell them apart.
export type VisualFlagKind = "visible" | "ghost" | "onTop" | "isolated" | "locked";

export class GingerVisualObject implements INodeVisual {
    entities: GingerVisualEntity[] = [];
    shapeDirty = false;
    shapeId?: string;
    private contextVisible = true;
    private isLocked = false;
    private isOnTop = false;
    private isGhosted = false;
    /// View isolation (Three's `Constants.Layers.Isolation`): affects display only, not picking —
    /// Three's raycaster calls `enableAll` in normal mode, so isolated-out objects can still be selected.
    private isolationHidden = false;

    constructor(
        readonly node: VisualNode,
        private readonly onFlagsChanged: (kind: VisualFlagKind) => void,
    ) {}

    get metadata(): GingerEntityMetadata | undefined {
        return this.entities[0]?.metadata;
    }

    get instanceIndex(): number | undefined {
        return this.entities[0]?.instanceIndex;
    }

    get lineInstanceIndex(): number | undefined {
        return this.entities[0]?.lineInstanceIndex;
    }

    get flags(): number {
        return (
            (this.visible && !this.isolationHidden ? 0 : HIDDEN_FLAG) |
            (this.locked ? 1 << 5 : 0) |
            (this.isOnTop ? ON_TOP_FLAG : 0)
        );
    }

    /// View-isolation hidden: neither display nor the selection Overlay draws it, but `pickable` stays unchanged (consistent with Three's layer semantics).
    get isolated(): boolean {
        return this.isolationHidden;
    }

    set isolated(value: boolean) {
        if (this.isolationHidden === value) return;
        this.isolationHidden = value;
        this.onFlagsChanged("isolated");
    }

    /// Surface instance flags: when ghosted the surface steps aside (`GHOST_FLAG`), while the edge instance still uses
    /// `flags` to stay visible.
    ///
    /// The engine has no per-object transparency, so Three's `faceTransparent` (a translucent ghost) is expressed as
    /// "the engine doesn't draw the original surface + the transient layer draws the same source geometry at 10%".
    /// GHOST must be used here rather than HIDDEN: HIDDEN likewise makes the Overlay drop the instance, so when
    /// shelling/boolean picks a target face, both the hover highlight and the selected faces would be invisible.
    get surfaceFlags(): number {
        return this.flags | (this.isGhosted ? GHOST_FLAG : 0);
    }

    /// Whole-entity `faceTransparent` state: hides only the surface, not the edges, and does not change picking.
    get ghostFaces(): boolean {
        return this.isGhosted;
    }

    set ghostFaces(value: boolean) {
        if (this.isGhosted === value) return;
        this.isGhosted = value;
        this.onFlagsChanged("ghost");
    }

    /// Session-level "on top": the sketch being edited must show through the entities occluding it.
    ///
    /// Per instance flags bit 6, the engine draws the surface at the near plane while the same object's edges still
    /// write `z = w`, matching the visible effect of the Three backend's `renderOrder 999 + depthTest false`.
    get onTop(): boolean {
        return this.isOnTop;
    }

    set onTop(value: boolean) {
        if (this.isOnTop === value) return;
        this.isOnTop = value;
        this.onFlagsChanged("onTop");
    }

    get locked(): boolean {
        return this.isLocked;
    }

    /// Lock is a display state, not a pick state: Three swaps the surface/edge materials for grey and
    /// leaves the visual raycastable, and the engine paints the same grey from the flag bit in `flags`.
    /// The bit is pushed incrementally through the binary flag batch, so locking every other visual in
    /// a 50k-body document does not build one upload message per surface and edge.
    set locked(value: boolean) {
        if (this.isLocked === value) return;
        this.isLocked = value;
        this.onFlagsChanged("locked");
    }

    get visible(): boolean {
        return this.pickable(false);
    }

    pickable(includeHiddenVisuals = false): boolean {
        return (includeHiddenVisuals || this.contextVisible) && this.node.visible && this.node.parentVisible;
    }

    set visible(value: boolean) {
        if (this.contextVisible === value) return;
        this.contextVisible = value;
        this.onFlagsChanged("visible");
    }

    get transform(): Matrix4 {
        return this.node.transform;
    }

    set transform(value: Matrix4) {
        this.node.transform = value;
    }

    worldTransform(): Matrix4 {
        let placement = this.transform;
        for (let parent = this.node.parent; parent !== undefined; parent = parent.parent) {
            const transform = (parent as unknown as { transform?: Matrix4 }).transform;
            if (transform !== undefined) placement = placement.multiply(transform);
        }
        return placement;
    }

    entity(entityId: string | undefined): GingerVisualEntity | undefined {
        return this.entities.find((entity) => entity.metadata?.entityId === entityId);
    }

    boundingBox(): BoundingBox | undefined {
        if (this.entities.length === 0) return this.definitionBoundingBox();
        return this.entities.reduce<BoundingBox | undefined>((bounds, entity) => {
            const next = entity.boundingBox();
            if (!next) return bounds;
            return bounds ? BoundingBox.combine(bounds, next) : next;
        }, undefined);
    }

    worldBoundingBox(): BoundingBox | undefined {
        if (this.entities.length === 0) {
            const bounds = this.definitionBoundingBox();
            return bounds ? BoundingBox.transformed(bounds, this.worldTransform()) : undefined;
        }
        return this.entities.reduce<BoundingBox | undefined>((bounds, entity) => {
            const next = entity.worldBoundingBox();
            if (!next) return bounds;
            return bounds ? BoundingBox.combine(bounds, next) : next;
        }, undefined);
    }

    private definitionBoundingBox(): BoundingBox | undefined {
        if (this.node instanceof ComponentNode) return this.node.component.boundingBox;
        if (this.node instanceof AssemblyNode) return this.node.localBoundingBox();
        if (this.node instanceof MeshNode) {
            const positions = this.node.mesh.position;
            return positions?.length ? BoundingBox.fromNumbers(positions) : undefined;
        }
        if (!(this.node instanceof ShapeNode)) return undefined;
        // `fit`, selection bounds, box selection and the section offset all ask for a box before the
        // frame that prepares meshes: reading `node.mesh` here would run the synchronous mesher on the
        // main thread for every shape of a fresh batch. A shape the Worker pool has not filled in yet
        // answers with the kernel's own box (`kernelBoundingBox`, which never tessellates); once the
        // mesh exists the reading goes back to it (it carries the node's extra display edges).
        const shape = this.node.shape;
        if (shape.isOk && shape.value.hasMesh === false) {
            const box = shape.value.kernelBoundingBox?.();
            if (box) return box;
        }
        return meshBoundingBox(this.node.mesh);
    }

    dispose(): void {}
}

/// The union of a mesh's faces and edges. An edge can sit outside its faces' box — a sketch's
/// standalone axis line next to a closed profile, or its point crosses — and the box feeds the
/// pick BVH, fit and box selection, so it must cover both. A lone-vertex shape has no faces or
/// edges; its points are the only geometry, and building them is deferred until asked for.
function meshBoundingBox(mesh: IShapeMeshData | undefined): BoundingBox | undefined {
    if (!mesh) return undefined;
    let bounds: BoundingBox | undefined;
    if (mesh.faces?.position.length) bounds = BoundingBox.fromNumbers(mesh.faces.position);
    if (mesh.edges?.position.length) {
        const edgeBounds = BoundingBox.fromNumbers(mesh.edges.position);
        bounds = bounds === undefined ? edgeBounds : BoundingBox.combine(bounds, edgeBounds);
    }
    if (bounds === undefined && mesh.vertexs?.position.length) {
        bounds = BoundingBox.fromNumbers(mesh.vertexs.position);
    }
    return bounds;
}

/// Converts a pure mesh node's (`MeshNode`/`MeshInstanceNode`) mesh into the `IShapeMeshData` used by the adapter:
/// it has no kernel range, so face/edge picking returns an empty shape like Three's `ThreeMeshObject`; whole-entity
/// picking still works (`pickVisuals` returns the visual object directly). Missing normals/UVs are filled with zeros,
/// and their length must match the positions.
function meshNodeMeshData(mesh: Mesh): IShapeMeshData {
    const position = mesh.position ?? new Float32Array(0);
    if (mesh.meshType === "surface") {
        const vertexCount = position.length / 3;
        const normal =
            mesh.normal?.length === position.length ? mesh.normal : new Float32Array(position.length);
        const uv = mesh.uv?.length === vertexCount * 2 ? mesh.uv : new Float32Array(vertexCount * 2);
        const index = mesh.index ?? new Uint32Array(0);
        return {
            faces: { position, normal, uv, index, range: [], groups: [] } as FaceMeshData,
            edges: undefined,
            vertexs: undefined,
        };
    }
    return {
        faces: undefined,
        edges: { position, range: [], lineType: "solid", color: mesh.color },
        vertexs: undefined,
    };
}
