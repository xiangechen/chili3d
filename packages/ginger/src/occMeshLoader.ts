// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    type EdgeMeshData,
    type FaceMeshData,
    type IDisposable,
    type IDocument,
    type IShapeMeshData,
    Logger,
    PubSub,
    ShapeTypes,
    VisualConfig,
} from "@chili3d/core";
import { Mesher, type OccShape, OccSubEdgeShape, OccSubFaceShape } from "@chili3d/wasm";
import { AssemblyWorkerClient } from "./assemblyMeshLoader";
import type {
    AssemblyMeshBatchPart,
    AssemblyMeshBatchResult,
    AssemblyMeshPayload,
    AssemblyRangeData,
} from "./assemblyProtocol";

/// This request sits in front of a frame, so a stuck shape falls back to the synchronous mesher instead
/// of holding the render for the general assembly timeout.
const WORKER_TIMEOUT_MS = 20_000;
/// Attempts before a shape that keeps failing the Worker pool is meshed synchronously for the session.
const MAX_WORKER_FAILURES = 2;
/// The progress reading is a time-lapse, not a log: a rebuild may span thousands of Worker round
/// trips, and a DOM write per batch would cost more than the meshing it reports.
const PROGRESS_INTERVAL_MS = 100;
/// Batches below this size are meshed within a couple of frames — the box a user just drew, the
/// handful of shapes an edit re-evaluated — and a bar for them would flash rather than inform.
const PROGRESS_MIN_SHAPES = 32;
/// Shapes per Worker message. A request costs a round trip — waking a Worker, parsing the BREP
/// there, transferring the mesh back — which on a small shape is more than the meshing itself; the
/// batch pays that once for the whole group.
const MESH_BATCH_SIZE = 32;
/// How many shapes the scene build may still mesh itself on the main thread. It is not one batch:
/// the synchronous mesher costs ~0.3 ms per shape, so a whole 32-shape batch would spend a frame's
/// budget before the scene lands, while the pool would only save a round trip it runs concurrently.
const SYNC_MESH_LIMIT = 16;

export interface OccMeshLoaderOptions {
    /// Mesh worker pool size; absent or invalid means the engine default.
    workerPoolSize?: number;
    /// Batches of at most this many shapes are left to the synchronous mesher in the scene build.
    /// Such a batch fits in one Worker message, so the pool runs it on a single Worker while
    /// `prepareMeshes` holds the frame waiting for the reply — the round trip, the BREP round trip
    /// and the range check are all added to the frame for no parallel gain (measured: ~0.3 ms per
    /// shape meshed synchronously against 0.7–3 ms of round trip). `0` sends every batch to the pool.
    /// Defaults to `SYNC_MESH_LIMIT`.
    syncMeshLimit?: number;
}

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
    faceAreas: Float64Array,
    edgeLengths: Float64Array,
): boolean {
    const faces = payload.faces;
    if (faces) {
        for (const range of faces.range) {
            const expected = faceAreas[range.index];
            if (expected === undefined) return false;
            if (!closeEnough(triangleArea(faces.position, faces.index, range), expected)) return false;
        }
    }
    const edges = payload.edges;
    if (edges) {
        for (const range of edges.range) {
            const expected = edgeLengths[range.index];
            if (expected === undefined) return false;
            if (!closeEnough(polylineLength(edges.position, range), expected)) return false;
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

/// Called as each Worker chunk settles, with the shapes it contained — adopted, or left to the
/// synchronous mesher because the pool refused or failed them. A progressive frame draws these
/// while the remaining chunks are still meshing.
export type OccMeshReadyCallback = (shapes: readonly OccShape[]) => void;

export interface OccMeshPrepareOptions {
    readonly onReady?: OccMeshReadyCallback;
    /// Called once, right before the wave this call queues starts. A call that queues nothing does
    /// not call it: its shapes belong to an earlier wave.
    readonly onStart?: () => void;
    /// Called once the wave this call queued is over. A call that queues nothing (everything already
    /// meshed or in flight) does not call it, so a caller cannot mistake a no-op frame for a wave end.
    readonly onSettled?: () => void;
}

export class OccMeshLoader {
    private readonly worker: AssemblyWorkerClient;
    /// Shapes this loader has queued to the Worker pool and not yet settled. The progressive scene
    /// build asks before reading a shape's mesh: reading it would run the synchronous mesher on the
    /// main thread, and its `adoptMesh` would then refuse the Worker's answer.
    private readonly queued = new WeakSet<OccShape>();
    /// Shapes whose mesh cannot be mapped back to their sub-shapes (a deterministic refusal). They keep
    /// the synchronous mesher; remembering them stops every later rebuild from queueing a doomed request.
    private readonly refused = new WeakSet<OccShape>();
    private readonly warned = new WeakSet<OccShape>();
    /// Transient failures are retried, but a shape that keeps stalling the pool would hold a frame for
    /// the full timeout on every edit; after this many attempts it falls back for the session.
    private readonly failures = new WeakMap<OccShape, number>();
    /// When the last progress reading was sent; the batch start always reports, the rest throttle.
    private lastProgressMs = 0;
    private readonly syncMeshLimit: number;

    constructor(
        private readonly document: IDocument,
        options: OccMeshLoaderOptions = {},
    ) {
        this.syncMeshLimit = options.syncMeshLimit ?? SYNC_MESH_LIMIT;
        this.worker = new AssemblyWorkerClient({
            size: options.workerPoolSize,
            timeoutMs: WORKER_TIMEOUT_MS,
        });
    }

    /// Whether the Worker pool is meshing this shape right now. A scene build that would otherwise
    /// read `shape.mesh` (and with it run the synchronous mesher) must skip a pending shape instead.
    isPending(shape: OccShape): boolean {
        return this.queued.has(shape);
    }

    async prepare(shapes: Iterable<OccShape>, options: OccMeshPrepareOptions = {}): Promise<void> {
        const pending = [...shapes].filter(
            (shape) => !shape.hasMesh && !this.refused.has(shape) && !this.queued.has(shape),
        );
        if (pending.length === 0) return;
        // A batch this small reaches a single Worker: the pool has nothing to run beside it, and
        // `prepareMeshes` is awaited before the scene build, so the round trip would only lengthen the
        // frame. The scene build meshes what is left behind synchronously, which also keeps the
        // pool's own wasm initialization off the first shape a user draws.
        if (pending.length <= this.syncMeshLimit) return;
        const total = pending.length;
        const report = total >= PROGRESS_MIN_SHAPES;
        if (report) this.reportProgress(0, total, true);
        options.onStart?.();
        for (const shape of pending) this.queued.add(shape);
        // One outstanding request per Worker: the slot timeout starts at `postMessage`, so queueing a
        // second request behind a slow batch would time out work that never ran and reject that batch
        // (plus everything else queued on the slot) on the next timeout. Each request carries a batch,
        // because a round trip costs more than meshing one small shape.
        const size = this.worker.size;
        const concurrency = Number.isFinite(size) ? Math.max(1, size) : 1;
        const round = concurrency * MESH_BATCH_SIZE;
        try {
            for (let start = 0; start < total; start += round) {
                const end = Math.min(start + round, total);
                const chunks: OccShape[][] = [];
                for (let chunkStart = start; chunkStart < end; chunkStart += MESH_BATCH_SIZE) {
                    chunks.push(pending.slice(chunkStart, Math.min(chunkStart + MESH_BATCH_SIZE, end)));
                }
                // A chunk reports as soon as its own Worker answers, not when the whole round is
                // over: the progressive frame draws it while the rest of the round is still meshing.
                await Promise.all(
                    chunks.map((chunk) =>
                        this.prepareChunk(chunk).finally(() => {
                            for (const shape of chunk) this.queued.delete(shape);
                            options.onReady?.(chunk);
                        }),
                    ),
                );
                // Counted whether or not the Worker succeeded: a shape it refused is done waiting for,
                // and the scene build meshes it synchronously before the frame lands.
                if (report) this.reportProgress(end, total, false);
            }
        } finally {
            // A round that aborts (an `onReady` throw) skips the rounds after it; every shape is
            // still released, or those shapes would look pending forever and stay out of the scene.
            for (const shape of pending) this.queued.delete(shape);
            // Only a call that queued work owns a wave: a frame finding everything in flight must not
            // be mistaken for the end of the wave and flush a patch on every frame.
            options.onSettled?.();
        }
        // The last reading may have been throttled away, and a bar left standing would describe work
        // that is over.
        if (report) this.reportProgress(total, total, true);
    }

    private reportProgress(done: number, total: number, force: boolean): void {
        const now = performance.now();
        if (!force && now - this.lastProgressMs < PROGRESS_INTERVAL_MS) return;
        this.lastProgressMs = now;
        // A document that is not the one on screen keeps meshing, but its readings belong to a
        // picture nobody is looking at: the status bar shows one document's work and must not be
        // driven by another's.
        if (this.document.application.activeView?.document !== this.document) return;
        PubSub.default.pub("meshProgress", done, total);
    }

    dispose(): void {
        this.worker.dispose();
    }

    /// Converts a chunk here — a kernel handle exists only on this thread — meshes it in one Worker
    /// message, then checks and adopts the results in the order they were asked for.
    private async prepareChunk(shapes: OccShape[]): Promise<void> {
        const parts: { shape: OccShape; request: AssemblyMeshBatchPart }[] = [];
        for (const shape of shapes) {
            try {
                const brep = this.brepOf(shape);
                if (brep !== undefined) {
                    parts.push({ shape, request: { partId: shape.id, revision: 0, brep } });
                }
            } catch (error) {
                this.recordFailure(shape, error);
            }
        }
        if (parts.length === 0) return;
        let results: AssemblyMeshBatchResult[];
        try {
            results = await this.worker.meshBatch(parts.map((part) => part.request));
        } catch (error) {
            // The batch shares one slot timeout: a stuck or crashed Worker costs its whole chunk,
            // which every shape in it survives through the synchronous fallback.
            for (const part of parts) this.recordFailure(part.shape, error);
            return;
        }
        for (const [index, part] of parts.entries()) {
            const result = results[index];
            // The Worker answers in the order it was asked. A batch that breaks that order cannot be
            // trusted with its sub-shape indices, so those shapes keep the synchronous mesher.
            if (!result || result.partId !== part.shape.id) {
                this.refused.add(part.shape);
                continue;
            }
            if (!result.payload) {
                this.recordFailure(part.shape, new Error(result.error ?? "Assembly Worker returned no mesh"));
                continue;
            }
            try {
                this.adopt(part.shape, result.payload);
            } catch (error) {
                // A mesh that cannot even be mapped (out-of-order ranges) is that shape's failure; the
                // rest of the batch has already been adopted or is about to be.
                this.recordFailure(part.shape, error);
            }
        }
    }

    /// The BREP the Worker parses, written here where the handle lives. Another batch may have
    /// awaited while this shape was removed: its wrapper has no handle left, and the converter would
    /// hand the kernel a null shape.
    private brepOf(shape: OccShape): string | undefined {
        if (!shape.shape) {
            this.refused.add(shape);
            return undefined;
        }
        // The indices are matched against `findSubShapes` on this shape after a BREP round trip through
        // the worker, so both enumerations must see the same sub-shape order. `BRepTools_ShapeSet`
        // writes children in their stored order, which is why the correspondence holds, but the kernel
        // does not document it as a contract — the count and geometry checks in `adopt` verify it.
        const converted = this.document.application.shapeProvider.converter.convertToBrep(shape);
        if (!converted.isOk) throw new Error(String(converted.error));
        return converted.value as string;
    }

    /// A failed Worker mesh must not fail the frame: the shape keeps `hasMesh === false` and the scene
    /// build reads it through the synchronous `Mesher`. Worker errors and timeouts are transient and are
    /// retried on the next rebuild, until `MAX_WORKER_FAILURES`; a deterministic refusal is remembered
    /// in `refused` immediately.
    private recordFailure(shape: OccShape, error: unknown): void {
        const failures = (this.failures.get(shape) ?? 0) + 1;
        if (failures >= MAX_WORKER_FAILURES) this.refused.add(shape);
        else this.failures.set(shape, failures);
        if (!this.warned.has(shape)) {
            this.warned.add(shape);
            Logger.warn("Worker meshing failed; falling back to the synchronous mesher", error);
        }
    }

    private adopt(shape: OccShape, payload: AssemblyMeshPayload): void {
        // The node can be removed (or re-evaluated) while the Worker meshes. Its wrapper is disposed
        // then, and enumerating sub-shapes of a deleted handle would hand the kernel a null shape.
        if (!shape.shape) {
            this.refused.add(shape);
            return;
        }
        // The kernel's own readings for the sub-shapes the ranges are numbered by — one call per
        // type, no wrapper per face or edge. Building those wrappers to read a single number off
        // each cost more than meshing the shape did.
        const faceAreas = shape.subShapeMeasures(ShapeTypes.face);
        const edgeLengths = shape.subShapeMeasures(ShapeTypes.edge);
        if (
            !rangesMatchSources(payload, faceAreas.length, edgeLengths.length) ||
            !rangesMatchGeometry(payload, faceAreas, edgeLengths)
        ) {
            this.refused.add(shape);
            return;
        }
        const mesh = new OccWorkerMesh(shape, payload);
        if (!shape.adoptMesh(mesh)) mesh.dispose();
        this.failures.delete(shape);
    }
}
