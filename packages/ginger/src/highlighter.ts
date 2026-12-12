// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    Annotation,
    type IHighlighter,
    type ShapeMeshData,
    type ShapeType,
    ShapeTypeUtils,
    type VertexMeshData,
    VisualConfig,
    type VisualNode,
    type VisualState,
    VisualStates,
    VisualStateUtils,
    XYZ,
} from "@chili3d/core";
import type { WebModel } from "../lib/ginger_web";
import type { GingerTransientRenderer } from "./transientRenderer";
import type { GingerSelectionInput } from "./types";
import type { GingerVisualObject } from "./visualObject";

interface VisualStatesEntry {
    visual: GingerVisualObject;
    states: Map<string, VisualState>;
}

interface VertexMarker {
    id: number;
    /// Color plus a cheap position checksum: the same state on rebuilt geometry must move its point.
    signature: string;
}

/// The engine's selection Overlay understands whole instances, faces and edges, but no vertex.
/// A single vertex is therefore drawn by the transient layer as a point marker (Three's
/// `subVertexPart` creates a `Points` object for exactly the same reason). The marker size matches
/// Three's highlight/selected point material (5 px).
const VERTEX_MARKER_SIZE = 5;

export class GingerHighlighter implements IHighlighter {
    private readonly stateMap = new Map<VisualNode, VisualStatesEntry>();
    private revisionValue = 0;
    private applied?: {
        renderer: WebModel;
        selections: GingerSelectionInput[];
        colors: number[];
        sceneRevision?: number;
        /// World positions of the instances/vertices (`GingerVisualContext.pickRevision`, not its
        /// `geometryRevisionValue`, which misses streaming hydration). A transform moves a vertex
        /// marker without touching the scene revision, so the marker sync cannot key on the scene alone.
        pickRevision?: number;
        highlightRevision: number;
    };
    /// Transient point markers standing in for the engine's missing vertex selection, per node and state key.
    private readonly vertexMarkers = new Map<VisualNode, Map<string, VertexMarker>>();

    constructor(
        private readonly transient?: GingerTransientRenderer,
        private readonly onTransientChanged: () => void = () => {},
        private readonly visuals?: () => GingerVisualObject[],
        private readonly onAnnotationState: (node: Annotation, state: VisualState) => void = () => {},
    ) {}

    get revision(): number {
        return this.revisionValue;
    }

    /// Device recovery discards GPU-side state without moving the scene or highlight revisions, so the
    /// publication cache must go; the next apply re-sends colors and selections to the rebuilt device.
    invalidateApplied(): void {
        this.applied = undefined;
    }

    getState(shape: GingerVisualObject, type: ShapeType, index?: number): VisualState | undefined {
        return this.stateMap.get(shape.node)?.states.get(this.key(type, index));
    }

    clear(): void {
        for (const [node, entry] of this.stateMap) {
            if (node instanceof Annotation) this.onAnnotationState(node, VisualStates.normal);
            entry.visual.ghostFaces = false;
            this.removeVertexMarkers(node);
        }
        this.stateMap.clear();
        this.revisionValue++;
    }

    resetState(shape: GingerVisualObject): void {
        if (shape.node instanceof Annotation) this.onAnnotationState(shape.node, VisualStates.normal);
        this.stateMap.delete(shape.node);
        this.removeVertexMarkers(shape.node);
        shape.ghostFaces = false;
        this.revisionValue++;
    }

    addState(shape: GingerVisualObject, state: VisualState, type: ShapeType, ...index: number[]): void {
        this.update(shape, state, type, index, true);
    }

    removeState(shape: GingerVisualObject, state: VisualState, type: ShapeType, ...index: number[]): void {
        this.update(shape, state, type, index, false);
    }

    highlightMesh(...datas: ShapeMeshData[]): number {
        if (!this.transient) return -1;
        const id = this.transient.displayMesh(datas, { unlit: true, onTop: true });
        this.onTransientChanged();
        return id;
    }

    removeHighlightMesh(id: number): void {
        this.transient?.removeMesh(id);
        this.onTransientChanged();
    }

    apply(renderer: WebModel, sceneRevision?: number, pickRevision?: number): boolean {
        const colors = [
            VisualConfig.highlightFaceColor,
            VisualConfig.highlightEdgeColor,
            VisualConfig.selectedFaceColor,
            VisualConfig.selectedEdgeColor,
        ];
        const sameColors = this.applied?.colors.every((color, index) => color === colors[index]);
        // Both revisions are required: a caller that passes only the scene revision would otherwise
        // cache a stale vertex marker through a transform (the reason `pickRevision` exists).
        if (
            sceneRevision !== undefined &&
            pickRevision !== undefined &&
            this.applied?.renderer === renderer &&
            sameColors &&
            this.applied.sceneRevision === sceneRevision &&
            this.applied.pickRevision === pickRevision &&
            this.applied.highlightRevision === this.revisionValue
        ) {
            return false;
        }
        const byNode =
            this.visuals && this.stateMap.size > 0
                ? new Map(this.visuals().map((visual) => [visual.node, visual]))
                : undefined;
        // Vertex states never reach the Overlay (the engine cannot name a vertex); they are drawn as
        // transient point markers instead, independent of the selection cache below.
        this.syncVertexMarkers(byNode);
        const selections: GingerSelectionInput[] = [];
        for (const [node, entry] of this.stateMap) {
            const visual = byNode
                ? (byNode.get(node) ?? (node instanceof Annotation ? entry.visual : undefined))
                : entry.visual;
            if (!visual) continue;
            if (node instanceof Annotation) {
                this.onAnnotationState(node, aggregateState(entry.states));
                continue;
            }
            for (const [key, state] of entry.states) {
                if (state === VisualStates.normal) continue;
                const [typeText, indexText] = key.split(":");
                const type = Number(typeText) as ShapeType;
                if (this.isGhostState(type, indexText, state)) continue;
                const indexes = indexText ? indexText.split(",").map(Number) : [];
                selections.push(...this.selection(visual, type, indexes, state));
            }
        }
        const sameSelections =
            this.applied?.renderer === renderer &&
            sameColors &&
            this.sameSelections(this.applied.selections, selections);
        let changed = false;
        if (this.applied?.renderer !== renderer || !sameColors) {
            renderer.setHighlightColors(JSON.stringify(colors));
            changed = true;
        }
        if (!sameSelections) {
            renderer.setCadSelections(JSON.stringify(selections));
            changed = true;
        }
        // Record the revisions even when nothing was sent: the selection cache is valid for this scene
        // and highlight state, so the next apply can take the early return instead of re-enumerating
        // every visual just because the scene moved on since the last push.
        this.applied = {
            renderer,
            selections,
            colors,
            sceneRevision,
            pickRevision,
            highlightRevision: this.revisionValue,
        };
        return changed;
    }

    /// Unchanged only if both the instance index and the local face/edge ID are identical; after an entity is rebuilt or the instance mapping changes, they must be re-sent.
    private sameSelections(previous: GingerSelectionInput[], next: GingerSelectionInput[]): boolean {
        if (previous.length !== next.length) return false;
        for (let index = 0; index < next.length; index++) {
            const a = previous[index];
            const b = next[index];
            if (
                a.instanceIndex !== b.instanceIndex ||
                a.faceId !== b.faceId ||
                a.edgeId !== b.edgeId ||
                a.state !== b.state
            ) {
                return false;
            }
        }
        return true;
    }

    /// Number of transient entries this highlighter currently uses for vertex markers. The assembly
    /// streaming gate subtracts them from the transient layer's count: a marker is a highlight detail,
    /// not scene content, so hovering a vertex must not drop a native assembly into the fallback path.
    get transientMarkerCount(): number {
        let count = 0;
        for (const markers of this.vertexMarkers.values()) count += markers.size;
        return count;
    }

    /// Reconcile the transient point markers with the vertex states in `stateMap`. Runs on every `apply`
    /// so a state that moved with rebuilt geometry gets a fresh position; unchanged markers are kept.
    private syncVertexMarkers(byNode?: Map<VisualNode, GingerVisualObject>): void {
        if (!this.transient) return;
        let changed = false;
        const live = new Set<VisualNode>();
        for (const [node, entry] of this.stateMap) {
            if (node instanceof Annotation) continue;
            // A node no longer in `visuals` was removed (or is being replaced): its markers must not
            // keep reconciling from a stale visual and outlive the body.
            const visual = byNode ? byNode.get(node) : entry.visual;
            if (!visual) continue;
            const wanted = new Map<string, { signature: string; data: VertexMeshData }>();
            for (const [key, state] of entry.states) {
                const color = vertexMarkerColor(state);
                if (color === undefined) continue;
                const [typeText, indexText] = key.split(":");
                // A face or edge key's index names a surface/edge range, not a vertex range: feeding it
                // to the marker table drew a point on an unrelated vertex. A combined type keeps its
                // vertex bit, matching Three's `subVertexPart`.
                if (!ShapeTypeUtils.hasVertex(Number(typeText) as ShapeType)) continue;
                const indexes = indexText ? indexText.split(",").map(Number) : [];
                const data = vertexMarkerData(visual, indexes, color);
                if (data === undefined) continue;
                wanted.set(key, { signature: `${color}:${checksum(data.position)}`, data });
            }
            const existing = this.vertexMarkers.get(node) ?? new Map<string, VertexMarker>();
            for (const [key, marker] of existing) {
                const next = wanted.get(key);
                if (next && next.signature === marker.signature) {
                    wanted.delete(key);
                    continue;
                }
                this.transient.removeMesh(marker.id);
                existing.delete(key);
                changed = true;
            }
            for (const [key, next] of wanted) {
                const id = this.transient.displayMesh([next.data], { onTop: true });
                existing.set(key, { id, signature: next.signature });
                changed = true;
            }
            if (existing.size > 0) {
                this.vertexMarkers.set(node, existing);
                live.add(node);
            } else {
                this.vertexMarkers.delete(node);
            }
        }
        for (const [node, markers] of this.vertexMarkers) {
            if (live.has(node)) continue;
            for (const marker of markers.values()) this.transient.removeMesh(marker.id);
            this.vertexMarkers.delete(node);
            changed = true;
        }
        if (changed) this.onTransientChanged();
    }

    private removeVertexMarkers(node: VisualNode): void {
        const markers = this.vertexMarkers.get(node);
        if (!markers || !this.transient) return;
        for (const marker of markers.values()) this.transient.removeMesh(marker.id);
        this.vertexMarkers.delete(node);
        this.onTransientChanged();
    }

    private update(
        visual: GingerVisualObject,
        state: VisualState,
        type: ShapeType,
        indexes: number[],
        add: boolean,
    ) {
        const entry = this.stateMap.get(visual.node) ?? { visual, states: new Map() };
        entry.visual = visual;
        this.stateMap.set(visual.node, entry);
        for (const index of indexes.length ? indexes : [undefined]) {
            const key = this.key(type, index);
            const previous = entry.states.get(key);
            const next = previous
                ? add
                    ? VisualStateUtils.addState(previous, state)
                    : VisualStateUtils.removeState(previous, state)
                : add
                  ? state
                  : VisualStates.normal;
            entry.states.set(key, next);
        }
        this.refreshGhost(entry);
        this.revisionValue++;
    }

    private refreshGhost(entry: VisualStatesEntry): void {
        let ghost = false;
        for (const [key, state] of entry.states) {
            if ((state & VisualStates.faceTransparent) === 0) continue;
            const [, indexText] = key.split(":");
            if (indexText) continue;
            ghost = true;
            break;
        }
        entry.visual.ghostFaces = ghost;
    }

    private isGhostState(_type: ShapeType, indexText: string, state: VisualState): boolean {
        return indexText === "" && (state & ~VisualStates.faceTransparent) === 0;
    }

    private selection(
        visual: GingerVisualObject,
        type: ShapeType,
        indexes: number[],
        visualState: VisualState,
    ): GingerSelectionInput[] {
        const selected = (visualState & (VisualStates.edgeSelected | VisualStates.faceSelected)) !== 0;
        const state = selected ? ("selected" as const) : ("highlight" as const);
        // The Overlay has no vertex selection; naming one here used to tint every surface instance of
        // the body. Vertex feedback is the transient marker in `syncVertexMarkers`.
        if (ShapeTypeUtils.hasVertex(type)) return [];
        if (indexes.length === 0 || ShapeTypeUtils.isWhole(type)) {
            const faces =
                (visualState &
                    (VisualStates.faceTransparent |
                        VisualStates.faceHighlight |
                        VisualStates.faceSelected)) !==
                0;
            const edges = (visualState & (VisualStates.edgeHighlight | VisualStates.edgeSelected)) !== 0;
            return visual.entities.flatMap((entity) =>
                [
                    ...(faces ? entity.surfaceInstanceIndexes : []),
                    ...(edges ? entity.lineInstanceIndexes : []),
                ].map((instanceIndex) => ({ instanceIndex, state })),
            );
        }
        const preferFace =
            ShapeTypeUtils.hasFace(type) ||
            ShapeTypeUtils.hasSolid(type) ||
            ShapeTypeUtils.hasShell(type) ||
            ShapeTypeUtils.hasCompound(type) ||
            ShapeTypeUtils.hasCompoundSolid(type);
        const roles: ("face" | "edge")[] = preferFace ? ["face", "edge"] : ["edge", "face"];
        return indexes.flatMap((rangeIndex) => {
            for (const entity of visual.entities) {
                const metadata = entity.metadata;
                if (!metadata) continue;
                for (const role of roles) {
                    const face = role === "face";
                    const slots = face ? entity.surfaceInstanceIndexes : entity.lineInstanceIndexes;
                    if (slots.length === 0) continue;
                    const sources = face ? metadata.faceSources : metadata.edgeSources;
                    const offset = face ? metadata.faceRangeOffset : metadata.edgeRangeOffset;
                    const at = rangeIndex - offset;
                    if (!sources[at]) continue;
                    const local = this.localSourceId(sources, at);
                    return slots.map((instanceIndex) => ({
                        instanceIndex,
                        state,
                        ...(face ? { faceId: local } : { edgeId: local }),
                    }));
                }
            }
            return [];
        });
    }

    /// The engine's local ID of a range: it numbers the IDs a mesh introduces by first appearance
    /// (`MeshIds::intern_face` in the renderer), so a source's position among the distinct sources in
    /// range order is its local ID; a range with no geometry (`""`) takes no slot.
    private localSourceId(sources: readonly string[], at: number): number {
        const seen = new Map<string, number>();
        for (let index = 0; index <= at; index++) {
            const source = sources[index];
            if (!source || seen.has(source)) continue;
            seen.set(source, seen.size);
        }
        return seen.get(sources[at]) ?? -1;
    }

    private key(type: ShapeType, index?: number): string {
        return `${type}:${index ?? ""}`;
    }
}

function aggregateState(states: Map<string, VisualState>): VisualState {
    let result: VisualState = VisualStates.normal;
    for (const state of states.values()) result = VisualStateUtils.addState(result, state);
    return result;
}

/// Marker color of a vertex state, or none. A vertex has no fill to ghost, so only hover and selection
/// draw it (either bit, exactly like Three's `vertexMaterialOf`).
function vertexMarkerColor(state: VisualState): number | undefined {
    if ((state & (VisualStates.edgeSelected | VisualStates.faceSelected)) !== 0) {
        return VisualConfig.selectedEdgeColor;
    }
    if ((state & (VisualStates.edgeHighlight | VisualStates.faceHighlight)) !== 0) {
        return VisualConfig.highlightEdgeColor;
    }
    return undefined;
}

/// World positions of the vertex ranges named by `indexes`; an empty list means every vertex of the
/// visual (Three's whole visitual vertex state).
function vertexMarkerData(
    visual: GingerVisualObject,
    indexes: number[],
    color: number,
): VertexMeshData | undefined {
    const points: number[] = [];
    // `indexes` are visual-global range indexes: the pick path adds the vertex range counts of every
    // preceding entity (`PickMapper.rangeOffset`), since a ComponentNode expands into one entity per
    // member. Resolve the owning entity by subtracting its starting offset instead of applying the
    // global index to every entity's local range table.
    let offset = 0;
    for (const entity of visual.entities) {
        const mesh = entity.mesh?.vertexs;
        const rangeCount = mesh?.range.length ?? 0;
        if (!mesh?.position.length) {
            offset += rangeCount;
            continue;
        }
        const world = entity.worldTransform();
        const push = (vertex: number) => {
            const point = world.ofPoint(
                new XYZ(
                    mesh.position[vertex * 3],
                    mesh.position[vertex * 3 + 1],
                    mesh.position[vertex * 3 + 2],
                ),
            );
            points.push(point.x, point.y, point.z);
        };
        if (indexes.length === 0) {
            if (mesh.range.length === 0) {
                for (let vertex = 0; vertex < mesh.position.length / 3; vertex++) push(vertex);
            } else {
                for (const range of mesh.range) {
                    for (let vertex = range.start; vertex < range.start + range.count; vertex++) push(vertex);
                }
            }
            offset += rangeCount;
            continue;
        }
        for (const index of indexes) {
            const local = index - offset;
            if (local < 0 || local >= rangeCount) continue;
            const range = mesh.range[local];
            for (let vertex = range.start; vertex < range.start + range.count; vertex++) push(vertex);
        }
        offset += rangeCount;
    }
    if (points.length === 0) return undefined;
    return {
        position: new Float32Array(points),
        range: [],
        size: VERTEX_MARKER_SIZE,
        color,
    };
}

function checksum(values: Float32Array): number {
    let hash = 0;
    for (const value of values) hash = (hash * 31 + Math.round(value * 1e4)) | 0;
    return hash;
}
