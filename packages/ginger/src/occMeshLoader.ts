// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    type EdgeMeshData,
    type FaceMeshData,
    type IDisposable,
    type IDocument,
    type IShape,
    type IShapeMeshData,
    Logger,
    ShapeTypes,
    VisualConfig,
} from "@chili3d/core";
import type { OccEdge, OccFace } from "@chili3d/wasm";
import { Mesher, type OccShape, OccSubEdgeShape, OccSubFaceShape } from "@chili3d/wasm";
import { AssemblyWorkerClient, workerSizeOption } from "./assemblyMeshLoader";
import type { AssemblyMeshPayload, AssemblyRangeData } from "./assemblyProtocol";

/// This request sits in front of a frame, so a stuck shape falls back to the synchronous mesher instead
/// of holding the render for the general assembly timeout.
const WORKER_TIMEOUT_MS = 20_000;
/// Attempts before a shape that keeps failing the Worker pool is meshed synchronously for the session.
const MAX_WORKER_FAILURES = 2;

class OccWorkerMesh implements IShapeMeshData, IDisposable {
    readonly faces: FaceMeshData | undefined;
    readonly edges: EdgeMeshData | undefined;
    private readonly vertexMesher: Mesher;
    private disposed = false;

    constructor(
        private readonly shape: OccShape,
        payload: AssemblyMeshPayload,
    ) {
        // `findSubShapes` order is where the ranges were numbered; a duplicate or reordered range
        // would label the geometry with the wrong sub-shape.
        if (payload.faces?.range.some((range, position) => range.index !== position)) {
            throw new Error("Worker mesh face ranges are not in sub-shape order");
        }
        if (payload.edges?.range.some((range, position) => range.index !== position)) {
            throw new Error("Worker mesh edge ranges are not in sub-shape order");
        }
        this.vertexMesher = new Mesher(shape);
        const faces = payload.faces;
        const edges = payload.edges;
        this.faces = faces && {
            ...faces,
            range: faces.range.map((range) => this.faceRange(range)),
            color: VisualConfig.defaultFaceColor,
            groups: [],
        };
        this.edges = edges && {
            ...edges,
            range: edges.range.map((range) => this.edgeRange(range)),
            lineType: "solid",
            color: VisualConfig.defaultEdgeColor,
        };
    }

    get vertexs() {
        return this.vertexMesher.vertexs;
    }

    private disposeRanges(mesh: FaceMeshData | EdgeMeshData | undefined): void {
        for (const range of mesh?.range ?? []) range.shape.dispose();
    }

    /// The range keeps parent + index and resolves the kernel handle on first use
    /// (`OccDeferredSubShapeOptions`): a document holds one per face and edge (50k bodies: ~900k)
    /// and all but the picked one are never read, while an eager handle would keep a registered
    /// wasm proxy alive for each.
    private faceRange(range: AssemblyRangeData) {
        const shape = new OccSubFaceShape({ parent: this.shape, index: range.index });
        return { start: range.start, count: range.count, shape };
    }

    private edgeRange(range: AssemblyRangeData) {
        const shape = new OccSubEdgeShape({ parent: this.shape, index: range.index });
        return { start: range.start, count: range.count, shape };
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.disposeRanges(this.faces);
        this.disposeRanges(this.edges);
        this.vertexMesher.dispose();
    }
}

/// The worker names a range by its position in `TopExp::MapShapes` order, and the loader resolves it
/// against the same order from `findSubShapes`. The kernel skips a face whose triangulation failed
/// (the loose-vertex fallback in `mesher.cpp`), which shifts every later range onto the wrong face,
/// so a short list is refused. The shape then keeps the synchronous mesher, which numbers its ranges
/// the same way — the fallback preserves the previous behaviour, it does not fix the attribution.
function rangesMatchSources(payload: AssemblyMeshPayload, faceCount: number, edgeCount: number): boolean {
    return (
        (payload.faces?.range.length ?? 0) === faceCount && (payload.edges?.range.length ?? 0) === edgeCount
    );
}

/// A BREP round trip that keeps every sub-shape but reorders them would pass the count check and label
/// each range with the wrong face/edge. The meshed geometry is therefore measured against the kernel's
/// own reading: a face and an edge are compared by area and length, and the tolerance only has to absorb
/// the tessellation itself — an inscribed curved face comes out a little small when the mesh is coarse
/// (at the mesher's 0.5 rad, 108 of a 1457-part STEP assembly tripped a 2 % bound), while a reordered
/// range is off by a whole face, far outside it.
const RANGE_DEVIATION = 0.02;

function rangesMatchGeometry(
    payload: AssemblyMeshPayload,
    faceSources: IShape[],
    edgeSources: IShape[],
): boolean {
    const faces = payload.faces;
    if (faces) {
        for (const range of faces.range) {
            const source = faceSources[range.index] as OccFace | undefined;
            if (!source) return false;
            if (!closeEnough(triangleArea(faces.position, faces.index, range), source.area())) return false;
        }
    }
    const edges = payload.edges;
    if (edges) {
        for (const range of edges.range) {
            const source = edgeSources[range.index] as OccEdge | undefined;
            if (!source) return false;
            if (!closeEnough(polylineLength(edges.position, range), source.length())) return false;
        }
    }
    return true;
}

function closeEnough(actual: number, expected: number): boolean {
    return Math.abs(actual - expected) <= Math.abs(expected) * RANGE_DEVIATION + 1e-9;
}

function triangleArea(position: Float32Array, index: Uint32Array, range: AssemblyRangeData): number {
    let area = 0;
    const end = range.start + range.count;
    for (let at = range.start; at + 2 < end; at += 3) {
        const a = index[at] * 3;
        const b = index[at + 1] * 3;
        const c = index[at + 2] * 3;
        const ux = position[b] - position[a];
        const uy = position[b + 1] - position[a + 1];
        const uz = position[b + 2] - position[a + 2];
        const vx = position[c] - position[a];
        const vy = position[c + 1] - position[a + 1];
        const vz = position[c + 2] - position[a + 2];
        area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    }
    return area;
}

function polylineLength(position: Float32Array, range: AssemblyRangeData): number {
    let length = 0;
    const end = range.start + range.count;
    for (let at = range.start + 1; at < end; at++) {
        const previous = (at - 1) * 3;
        const current = at * 3;
        length += Math.hypot(
            position[current] - position[previous],
            position[current + 1] - position[previous + 1],
            position[current + 2] - position[previous + 2],
        );
    }
    return length;
}

export class OccMeshLoader {
    private readonly worker: AssemblyWorkerClient;
    /// Shapes whose mesh cannot be mapped back to their sub-shapes (a deterministic refusal). They keep
    /// the synchronous mesher; remembering them stops every later rebuild from queueing a doomed request.
    private readonly refused = new WeakSet<OccShape>();
    private readonly warned = new WeakSet<OccShape>();
    /// Transient failures are retried, but a shape that keeps stalling the pool would hold a frame for
    /// the full timeout on every edit; after this many attempts it falls back for the session.
    private readonly failures = new WeakMap<OccShape, number>();

    constructor(
        private readonly document: IDocument,
        workerPoolSize?: number,
    ) {
        this.worker = new AssemblyWorkerClient({
            size: workerSizeOption(workerPoolSize),
            timeoutMs: WORKER_TIMEOUT_MS,
        });
    }

    async prepare(shapes: Iterable<OccShape>): Promise<void> {
        const pending = [...shapes].filter((shape) => !shape.hasMesh && !this.refused.has(shape));
        // One outstanding request per Worker: the slot timeout starts at `postMessage`, so queueing a
        // second request behind a slow shape would time out work that never ran and reject that shape
        // (plus everything else queued on the slot) on the next timeout.
        const size = this.worker.size;
        const concurrency = Number.isFinite(size) ? Math.max(1, size) : 1;
        for (let start = 0; start < pending.length; start += concurrency) {
            await Promise.all(
                pending.slice(start, start + concurrency).map((shape) => this.prepareShape(shape)),
            );
        }
    }

    /// A failed Worker mesh must not fail the frame: the shape keeps `hasMesh === false` and the scene
    /// build reads it through the synchronous `Mesher`. Worker errors and timeouts are transient and are
    /// retried on the next rebuild, until `MAX_WORKER_FAILURES`; a deterministic refusal is remembered
    /// in `refused` immediately.
    private async prepareShape(shape: OccShape): Promise<void> {
        try {
            await this.mesh(shape);
            this.failures.delete(shape);
        } catch (error) {
            const failures = (this.failures.get(shape) ?? 0) + 1;
            if (failures >= MAX_WORKER_FAILURES) this.refused.add(shape);
            else this.failures.set(shape, failures);
            if (!this.warned.has(shape)) {
                this.warned.add(shape);
                Logger.warn("Worker meshing failed; falling back to the synchronous mesher", error);
            }
        }
    }

    dispose(): void {
        this.worker.dispose();
    }

    private async mesh(shape: OccShape): Promise<void> {
        // Another batch may have awaited while this shape was removed: its wrapper has no handle left,
        // and the converter would hand the kernel a null shape.
        if (!shape.shape) {
            this.refused.add(shape);
            return;
        }
        // The indices are matched against `findSubShapes` on this shape after a BREP round trip through
        // the worker, so both enumerations must see the same sub-shape order. `BRepTools_ShapeSet`
        // writes children in their stored order, which is why the correspondence holds, but the kernel
        // does not document it as a contract — the count and geometry checks below are what verifies it.
        const converted = this.document.application.shapeProvider.converter.convertToBrep(shape);
        if (!converted.isOk) throw new Error(String(converted.error));
        const payload = await this.worker.mesh({
            id: shape.id,
            revision: 0,
            brep: converted.value as string,
        });
        // The node can be removed (or re-evaluated) while the Worker meshes. Its wrapper is disposed
        // then, and enumerating sub-shapes of a deleted handle would hand the kernel a null shape.
        if (!shape.shape) {
            this.refused.add(shape);
            return;
        }
        const faceSources = shape.findSubShapes(ShapeTypes.face);
        const edgeSources = shape.findSubShapes(ShapeTypes.edge);
        if (
            !rangesMatchSources(payload, faceSources.length, edgeSources.length) ||
            !rangesMatchGeometry(payload, faceSources, edgeSources)
        ) {
            for (const source of [...faceSources, ...edgeSources]) source.dispose();
            this.refused.add(shape);
            return;
        }
        let mesh: OccWorkerMesh;
        try {
            mesh = new OccWorkerMesh(shape, payload);
        } finally {
            // The ranges resolve their handles from the shape on demand, so these wrappers were only
            // needed to check the worker's order and geometry above.
            for (const source of [...faceSources, ...edgeSources]) source.dispose();
        }
        if (!shape.adoptMesh(mesh)) mesh.dispose();
    }
}
