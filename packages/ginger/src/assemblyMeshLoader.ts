// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { AssemblyPart, IDocument, IShapeMeshData, ShapeMeshRange } from "@chili3d/core";
import { MathUtils, ShapeTypes, VisualConfig } from "@chili3d/core";
import { AssemblyMeshCache } from "./assemblyMeshCache";
import type {
    AssemblyMeshBatchPart,
    AssemblyMeshBatchRequest,
    AssemblyMeshBatchResponse,
    AssemblyMeshBatchResult,
    AssemblyMeshPayload,
    AssemblyMeshRequest,
    AssemblyMeshResponse,
    AssemblyRangeData,
} from "./assemblyProtocol";

export interface AssemblyMeshLoadResult {
    mesh: IShapeMeshData;
    payload: AssemblyMeshPayload;
    source: "worker" | "indexedDb";
    loadMs: number;
    hydrateMs: number;
}

export interface IAssemblyMeshLoader {
    readonly workerPoolSize?: number;
    load(part: AssemblyPart): Promise<AssemblyMeshLoadResult>;
    dispose(): void;
}

interface PendingRequest {
    resolve: (response: AssemblyMeshResponse | AssemblyMeshBatchResponse) => void;
    reject: (error: Error) => void;
}

interface WorkerSlot {
    worker: Worker;
    pending: Map<number, PendingRequest>;
}

export interface AssemblyWorkerClientOptions {
    size?: number;
    timeoutMs?: number;
    createWorker?: () => Worker;
}

export interface AssemblyMeshLoaderOptions {
    /// Mesh worker pool size, clamped to `1..(cores - 2)`; absent or invalid means the engine default
    /// (`min(6, cores - 2)`). A caller may ask for a smaller pool than the default.
    workerPoolSize?: number;
}

const WORKER_REQUEST_TIMEOUT_MS = 120_000;

function resolveWorkerSize(value: number | undefined): number {
    const hardware = globalThis.navigator?.hardwareConcurrency;
    const cores = typeof hardware === "number" && Number.isFinite(hardware) ? Math.floor(hardware) : 1;
    const defaultSize = Math.min(6, Math.max(1, cores - 2));
    // No more than `cores - 2`, never below one. The caller's value is honoured down to 1: the
    // default is what an absent option means, not a floor.
    const max = Math.max(defaultSize, cores - 2);
    if (value === undefined || !Number.isFinite(value) || value < 1) return defaultSize;
    // A fractional size would create `ceil(size)` Workers and read back as a fraction downstream
    // (the residency queue widens by it).
    return MathUtils.clamp(Math.floor(value), 1, max);
}

function createAssemblyWorker(): Worker {
    return new Worker(new URL("./assemblyWorker.ts", import.meta.url), { type: "module" });
}

export class AssemblyWorkerClient {
    private readonly slots: WorkerSlot[] = [];
    private readonly poolSize: number;
    private readonly timeoutMs: number;
    private readonly createWorker: () => Worker;
    private nextRequestId = 1;
    private nextSlot = 0;
    private disposed = false;

    constructor(options: AssemblyWorkerClientOptions = {}) {
        this.poolSize = resolveWorkerSize(options.size);
        this.timeoutMs = options.timeoutMs ?? WORKER_REQUEST_TIMEOUT_MS;
        this.createWorker = options.createWorker ?? createAssemblyWorker;
    }

    get size(): number {
        return this.poolSize;
    }

    async mesh(part: Pick<AssemblyPart, "id" | "revision" | "brep">): Promise<AssemblyMeshPayload> {
        const request: AssemblyMeshRequest = {
            requestId: this.nextRequestId++,
            partId: part.id,
            revision: part.revision,
            brep: part.brep,
        };
        const response = await this.post(request, part.id);
        if ("results" in response) throw new Error("Assembly Worker answered a single request with a batch");
        if (!response.payload) throw new Error(response.error ?? "Assembly Worker returned no mesh");
        return response.payload;
    }

    /// Meshes several parts in one message. The results keep the order they were asked in; a part
    /// that failed carries its own error, so the caller can fall back for that one alone.
    async meshBatch(parts: AssemblyMeshBatchPart[]): Promise<AssemblyMeshBatchResult[]> {
        if (parts.length === 0) return [];
        const request: AssemblyMeshBatchRequest = { requestId: this.nextRequestId++, parts };
        const response = await this.post(request, `${parts.length} parts`);
        if (!("results" in response)) throw new Error(response.error ?? "Assembly Worker returned no meshes");
        return response.results;
    }

    private post(
        request: AssemblyMeshRequest | AssemblyMeshBatchRequest,
        label: string,
    ): Promise<AssemblyMeshResponse | AssemblyMeshBatchResponse> {
        if (this.disposed) throw new Error("Assembly Worker is closed");
        const slot = this.selectSlot();
        const result = new Promise<AssemblyMeshResponse | AssemblyMeshBatchResponse>((resolve, reject) => {
            const timer = setTimeout(() => {
                // A stuck Worker cannot just drop a single request: terminate that slot and settle its
                // pending requests, so later requests do not hang forever.
                this.resetSlot(slot, new Error(`Assembly Worker request timed out: ${label}`));
            }, this.timeoutMs);
            slot.pending.set(request.requestId, {
                resolve: (response) => {
                    clearTimeout(timer);
                    resolve(response);
                },
                reject: (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            });
        });
        try {
            slot.worker.postMessage(request);
        } catch (error) {
            this.resetSlot(slot, error instanceof Error ? error : new Error(String(error)));
        }
        return result;
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        const error = new Error("Assembly Worker is closed");
        for (const slot of [...this.slots]) this.resetSlot(slot, error);
    }

    private selectSlot(): WorkerSlot {
        const idle = this.slots.filter((slot) => slot.pending.size === 0);
        if (idle.length > 0) return this.rotate(idle);
        if (this.slots.length < this.poolSize) return this.createSlot();
        let pickedIndex = this.nextSlot % this.slots.length;
        for (let offset = 0; offset < this.slots.length; offset++) {
            const index = (this.nextSlot + offset) % this.slots.length;
            if (this.slots[index].pending.size < this.slots[pickedIndex].pending.size) {
                pickedIndex = index;
            }
        }
        this.nextSlot = pickedIndex + 1;
        return this.slots[pickedIndex];
    }

    private rotate<T>(candidates: T[]): T {
        const picked = candidates[this.nextSlot % candidates.length];
        this.nextSlot++;
        return picked;
    }

    private createSlot(): WorkerSlot {
        const worker = this.createWorker();
        const slot: WorkerSlot = { worker, pending: new Map() };
        worker.onmessage = (event: MessageEvent<AssemblyMeshResponse | AssemblyMeshBatchResponse>) =>
            this.handleMessage(slot, event);
        // A Worker crash / message deserialization failure resets only the current slot; other slots keep
        // processing their own requests.
        worker.onerror = (event) =>
            this.resetSlot(slot, new Error(event.message || "Assembly Worker crashed"));
        worker.onmessageerror = () =>
            this.resetSlot(slot, new Error("Assembly Worker message deserialization failed"));
        this.slots.push(slot);
        return slot;
    }

    private handleMessage(
        slot: WorkerSlot,
        event: MessageEvent<AssemblyMeshResponse | AssemblyMeshBatchResponse>,
    ): void {
        // A malformed message from a non-owned Worker must not throw an uncaught exception; when no
        // matching request is found, it is simply ignored.
        const data = event.data as AssemblyMeshResponse | AssemblyMeshBatchResponse | null | undefined;
        if (!data || typeof data.requestId !== "number") return;
        const request = slot.pending.get(data.requestId);
        if (!request) return;
        slot.pending.delete(data.requestId);
        request.resolve(data);
    }

    private resetSlot(slot: WorkerSlot, error: Error): void {
        const index = this.slots.indexOf(slot);
        if (index < 0) return;
        this.slots.splice(index, 1);
        // Reject first, then terminate: even if terminate throws, waiting requests will not hang forever.
        for (const request of slot.pending.values()) request.reject(error);
        slot.pending.clear();
        slot.worker.terminate();
    }
}

export class AssemblyMeshLoader implements IAssemblyMeshLoader {
    readonly cache: AssemblyMeshCache;
    private readonly worker: AssemblyWorkerClient;

    constructor(document: IDocument, options: AssemblyMeshLoaderOptions = {}) {
        this.cache = new AssemblyMeshCache(document.application.storage);
        this.worker = new AssemblyWorkerClient({ size: options.workerPoolSize });
    }

    get workerPoolSize(): number {
        return this.worker.size;
    }

    async load(part: AssemblyPart): Promise<AssemblyMeshLoadResult> {
        const started = performance.now();
        let cached: AssemblyMeshPayload | undefined;
        try {
            cached = await this.cache.get(part);
        } catch {
            // The display cache is an acceleration layer: an unavailable cache (including an IndexedDB
            // open failure or a storage with no `crypto.subtle`) must not block meshing.
            cached = undefined;
        }
        if (cached) {
            try {
                return this.result(part, cached, "indexedDb", started);
            } catch {
                // A structurally valid row whose mesh data is corrupt would fail hydration on every load;
                // drop it and rebuild from the Worker instead of poisoning the cache.
                await this.cache.delete(part).catch(() => {});
            }
        }
        const payload = await this.worker.mesh(part);
        // A quota failure (or any other write failure) must not hide a mesh the Worker already produced.
        await this.cache.put(part, payload).catch(() => {});
        return this.result(part, payload, "worker", started);
    }

    dispose(): void {
        this.worker.dispose();
    }

    private result(
        part: AssemblyPart,
        payload: AssemblyMeshPayload,
        source: "worker" | "indexedDb",
        started: number,
    ): AssemblyMeshLoadResult {
        if (payload.partId !== part.id || payload.revision !== part.revision) {
            throw new Error(`Assembly mesh revision mismatch: ${part.id}`);
        }
        const hydrateStarted = performance.now();
        const mesh = hydrateMesh(part, payload);
        const hydrateMs = performance.now() - hydrateStarted;
        return { mesh, payload, source, hydrateMs, loadMs: performance.now() - started };
    }
}

function hydrateMesh(part: AssemblyPart, payload: AssemblyMeshPayload): IShapeMeshData {
    const ranges = (items: AssemblyRangeData[], shapeType: typeof ShapeTypes.face | typeof ShapeTypes.edge) =>
        items.map(
            (range) =>
                ({
                    start: range.start,
                    count: range.count,
                    shape: {
                        id: `${part.id}_${shapeType === ShapeTypes.face ? "f" : "e"}${range.index}`,
                        index: range.index,
                        shapeType,
                    },
                }) as ShapeMeshRange,
        );
    return {
        faces: payload.faces
            ? {
                  ...payload.faces,
                  range: ranges(payload.faces.range, ShapeTypes.face),
                  color: VisualConfig.defaultFaceColor,
                  groups: [],
              }
            : undefined,
        edges: payload.edges
            ? {
                  ...payload.edges,
                  range: ranges(payload.edges.range, ShapeTypes.edge),
                  lineType: "solid",
                  color: VisualConfig.defaultEdgeColor,
              }
            : undefined,
        vertexs: undefined,
    };
}
