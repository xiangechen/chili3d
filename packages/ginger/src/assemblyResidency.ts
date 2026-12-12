// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type AssemblyNode, type AssemblyPart, BoundingBox } from "@chili3d/core";
import type { AssemblyMeshLoadResult, IAssemblyMeshLoader } from "./assemblyMeshLoader";

/// How often parts that arrived within one interval are drawn together, at least. A redraw of an
/// assembly refills every instance of it (about 100 ms for a 1457-instance robot), so drawing each
/// arriving part would cost more than the meshing it reports. The interval also grows with the last
/// redraw's own cost, the way SolidCraft's opening view lets its rebuild stay a sixth of the clock:
/// redrawing is only worth it when meshing had the time to add something visible.
const NOTIFY_INTERVAL_MS = 250;
const NOTIFY_COST_SHARE = 6;

interface ResidentPart {
    node: AssemblyNode;
    part: AssemblyPart;
    bytes: number;
    lastUsed: number;
}

export interface AssemblyResidencyStats {
    budgetBytes: number;
    residentBytes: number;
    residentParts: number;
    visibleParts: number;
    deferredParts: string[];
    errors: string[];
    loads: number;
    evictions: number;
    cacheHits: number;
    workerMeshes: number;
    loadMs: number;
    hydrateMs: number;
    workerMeshMs: number;
    staleUpdates: number;
}

export class AssemblyResidencyManager {
    private readonly resident = new Map<string, ResidentPart>();
    private readonly totals = {
        loads: 0,
        evictions: 0,
        cacheHits: 0,
        workerMeshes: 0,
        loadMs: 0,
        hydrateMs: 0,
        workerMeshMs: 0,
        staleUpdates: 0,
    };
    private clock = 0;
    private generation = 0;
    private deferredParts: string[] = [];
    private errors: string[] = [];
    private visibleParts = 0;
    private visibleSignature = "";
    private readonly deferredAttempts = new Set<string>();
    /// Parts whose payload alone exceeds the whole budget. They can never become resident until their
    /// revision changes, so a visibility change must not reload them (and must not evict around them).
    private readonly oversized = new Map<string, number>();
    /// Loads `schedule` has started and not finished; a part in here must not be requested twice.
    private readonly loading = new Set<string>();
    /// The parts the last plan found visible and not loaded. The Workers are kept fed from this queue
    /// by `pump` — a completion starts the next part at once — rather than waiting for the next frame:
    /// a picture that refreshes a few times a second would otherwise hold the meshing to the same rate.
    private queue: { node: AssemblyNode; part: AssemblyPart; key: string }[] = [];
    /// The visible set of the last plan, which `loadVisible` consults before evicting.
    private lastVisibleKeys: ReadonlySet<string> = new Set();
    /// Nodes a scheduled load has filled in, waiting for the next coalesced notice.
    private readonly notifyPending = new Set<AssemblyNode>();
    private notifyTimer: ReturnType<typeof setTimeout> | undefined;
    private disposed = false;

    constructor(
        private readonly loader: IAssemblyMeshLoader,
        readonly budgetBytes: number,
        private readonly changed: (node: AssemblyNode) => void,
        /// How long the last redraw of an assembly took, in milliseconds: the notice waits several
        /// times that long, so a growing picture never spends more than a share of the clock on
        /// redrawing itself.
        private readonly redrawCostMs: () => number = () => 0,
    ) {
        if (!Number.isFinite(budgetBytes) || budgetBytes <= 0) {
            throw new Error("Assembly residency budget must be greater than 0");
        }
    }

    async sync(nodes: readonly AssemblyNode[], visible: (bounds: BoundingBox) => boolean): Promise<void> {
        const generation = ++this.generation;
        const { visibleKeys, pending } = this.plan(nodes, visible, true);
        // The Worker pool meshes several parts at once, so it is handed a wave at a time rather than a
        // request at a time: one imported 1027-part assembly was 4.5 s of Worker time, and awaiting
        // the parts one by one made the frame after the import wait for that sum instead of its share.
        // A wave can overshoot the budget by its own parts — bounded by the pool size — while a loader
        // without a pool size stays serial, and its budget arithmetic exact.
        const width = Math.max(1, this.loader.workerPoolSize ?? 1);
        for (let start = 0; start < pending.length; start += width) {
            await Promise.all(
                pending
                    .slice(start, start + width)
                    .map((item) =>
                        this.loadVisible(
                            item.node,
                            item.part,
                            item.key,
                            visibleKeys,
                            generation,
                            this.changed,
                        ),
                    ),
            );
            if (generation !== this.generation) return;
        }
        if (generation !== this.generation) return;
        const changed = new Set<AssemblyNode>();
        for (const [key, entry] of this.resident) {
            if (!visibleKeys.has(key)) continue;
            entry.lastUsed = ++this.clock;
            if (entry.node.meshFor(entry.part.id) === undefined) changed.add(entry.node);
        }
        for (const node of changed) this.changed(node);
    }

    /// Plans the visible parts that are not loaded yet and starts them. The Workers run ahead on
    /// their own from here — `pump` refills a slot the moment one frees — while `changed` hears about
    /// arrivals through a coalesced notice, so the caller's frame draws what is ready instead of
    /// waiting for every part. The next call — the next frame — replans, which is also how a camera
    /// move picks up whatever came into view.
    schedule(nodes: readonly AssemblyNode[], visible: (bounds: BoundingBox) => boolean): void {
        const { visibleKeys, pending } = this.plan(nodes, visible, false);
        this.lastVisibleKeys = visibleKeys;
        this.queue = pending;
        this.pump();
    }

    /// Feeds the Worker pool: up to twice its width in flight, so no worker waits for the next frame
    /// while another completes. A part that became resident (or is already loading) since the plan
    /// is skipped.
    private pump(): void {
        if (this.disposed) return;
        const width = Math.max(1, this.loader.workerPoolSize ?? 1);
        while (this.loading.size < width * 2 && this.queue.length > 0) {
            const item = this.queue.shift() as { node: AssemblyNode; part: AssemblyPart; key: string };
            if (this.resident.has(item.key) || this.loading.has(item.key)) continue;
            this.loading.add(item.key);
            void this.loadVisible(
                item.node,
                item.part,
                item.key,
                this.lastVisibleKeys,
                this.generation,
                this.announce,
            )
                // A rejected load must not become an unhandled rejection: the residency of one part
                // failing is a fact to report, not the end of the stream.
                .catch((error) => this.errors.push(`${item.key}: ${String(error)}`))
                .finally(() => {
                    this.loading.delete(item.key);
                    this.pump();
                });
        }
        if (this.queue.length === 0 && this.loading.size === 0) this.flushNotice();
    }

    /// One redraw of an assembly refills every instance of it, so it is not free: the parts that
    /// arrive within one interval are drawn together, and the next batch is drawn a moment later.
    private readonly announce = (node: AssemblyNode) => {
        this.notifyPending.add(node);
        const wait = Math.max(NOTIFY_INTERVAL_MS, this.redrawCostMs() * NOTIFY_COST_SHARE);
        this.notifyTimer ??= setTimeout(() => this.flushNotice(), wait);
    };

    /// Draws what arrived since the last notice — on the interval, or at once when `pump` finds
    /// nothing left to load, since waiting then would only hold the last parts back.
    private flushNotice(): void {
        if (this.notifyTimer !== undefined) {
            clearTimeout(this.notifyTimer);
            this.notifyTimer = undefined;
        }
        if (this.notifyPending.size === 0) return;
        const nodes = [...this.notifyPending];
        this.notifyPending.clear();
        for (const node of nodes) this.changed(node);
    }

    /// Both entry points share this: which parts are visible and absent, after pruning what is gone,
    /// and the deferred/oversized bookkeeping. `generation` is only advanced by `sync`; `schedule`
    /// runs again on every frame and a new generation would mark the loads in flight as stale.
    private plan(
        nodes: readonly AssemblyNode[],
        visible: (bounds: BoundingBox) => boolean,
        resetErrors: boolean,
    ) {
        const active = new Set(nodes);
        const visibleKeys = this.visibleKeys(nodes, visible);
        const signature = [...visibleKeys].sort().join("|");
        if (signature !== this.visibleSignature) {
            this.visibleSignature = signature;
            this.deferredAttempts.clear();
        }
        this.visibleParts = visibleKeys.size;
        this.deferredParts = [...visibleKeys].filter((key) => this.deferredAttempts.has(key));
        // A scheduled load that failed is worth keeping until the visible set changes, rather than
        // being wiped by the next frame's plan.
        if (resetErrors) this.errors = [];
        for (const [key, entry] of this.resident) {
            if (!active.has(entry.node)) this.evict(key, entry);
        }
        const pending: { node: AssemblyNode; part: AssemblyPart; key: string }[] = [];
        for (const node of nodes) {
            for (const part of node.parts) {
                const key = partKey(node, part);
                const existing = this.resident.get(key);
                // When the residency record has become detached from the actual mesh (evicted by another residency
                // manager), drop the record first and then reload.
                if (existing && existing.node.meshFor(existing.part.id) === undefined) {
                    this.resident.delete(key);
                }
                if (!visibleKeys.has(key) || this.resident.has(key)) continue;
                if (this.loading.has(key)) continue;
                if (this.oversized.get(key) === part.revision) {
                    this.defer(key);
                    continue;
                }
                if (this.deferredAttempts.has(key)) continue;
                pending.push({ node, part, key });
            }
        }
        return { visibleKeys, pending };
    }

    stats(): AssemblyResidencyStats {
        return {
            budgetBytes: this.budgetBytes,
            residentBytes: [...this.resident.values()].reduce((sum, entry) => sum + entry.bytes, 0),
            residentParts: this.resident.size,
            visibleParts: this.visibleParts,
            deferredParts: [...this.deferredParts],
            errors: [...this.errors],
            ...this.totals,
        };
    }

    dispose(): void {
        this.generation++;
        this.disposed = true;
        this.queue = [];
        if (this.notifyTimer !== undefined) {
            clearTimeout(this.notifyTimer);
            this.notifyTimer = undefined;
        }
        this.notifyPending.clear();
        this.loading.clear();
        this.resident.clear();
        this.loader.dispose();
    }

    private visibleKeys(
        nodes: readonly AssemblyNode[],
        visible: (bounds: BoundingBox) => boolean,
    ): Set<string> {
        const result = new Set<string>();
        for (const node of nodes) {
            for (const instance of node.instances) {
                const part = node.part(instance.partId);
                if (!part) continue;
                const transform = instance.transform.multiply(node.worldTransform());
                if (visible(BoundingBox.transformed(part.boundingBox(), transform)))
                    result.add(partKey(node, part));
            }
        }
        return result;
    }

    private async loadVisible(
        node: AssemblyNode,
        part: AssemblyPart,
        key: string,
        visibleKeys: ReadonlySet<string>,
        generation: number,
        notify: (node: AssemblyNode) => void,
    ): Promise<void> {
        let result: AssemblyMeshLoadResult;
        try {
            result = await this.loader.load(part);
        } catch (error) {
            this.errors.push(`${key}: ${String(error)}`);
            this.defer(key);
            return;
        }
        if (generation !== this.generation) {
            this.totals.staleUpdates++;
            return;
        }
        const bytes = result.payload.byteLength;
        // A part larger than the entire budget can never fit. Check before makeRoom so every visibility
        // change does not evict the resident set and then defer the same part again.
        if (bytes > this.budgetBytes) {
            this.oversized.set(key, part.revision);
            this.defer(key);
            return;
        }
        this.makeRoom(bytes, visibleKeys);
        if (this.residentBytes() + bytes > this.budgetBytes) {
            this.defer(key);
            return;
        }
        this.oversized.delete(key);
        this.deferredAttempts.delete(key);
        node.setMesh(part.id, result.mesh);
        this.resident.set(key, { node, part, bytes, lastUsed: ++this.clock });
        this.totals.loads++;
        this.totals.loadMs += result.loadMs;
        this.totals.hydrateMs += result.hydrateMs;
        if (result.source === "indexedDb") {
            this.totals.cacheHits++;
        } else {
            this.totals.workerMeshes++;
            // Cache hits carry historical Worker timing; counting it would inflate the reuse path.
            this.totals.workerMeshMs += result.payload.workerMeshMs;
        }
        notify(node);
    }

    private defer(key: string): void {
        this.deferredAttempts.add(key);
        if (!this.deferredParts.includes(key)) this.deferredParts.push(key);
    }

    private makeRoom(required: number, visibleKeys: ReadonlySet<string>): void {
        const candidates = [...this.resident]
            .filter(([key]) => !visibleKeys.has(key))
            .sort(([, left], [, right]) => left.lastUsed - right.lastUsed);
        for (const [key, entry] of candidates) {
            if (this.residentBytes() + required <= this.budgetBytes) return;
            this.evict(key, entry);
        }
    }

    private evict(key: string, entry: ResidentPart): void {
        // Even when the mesh has already been removed by another path, the residency record must be deleted and its
        // bytes freed, or it will be stuck forever.
        const removed = entry.node.evictMesh(entry.part.id);
        this.resident.delete(key);
        if (removed) this.totals.evictions++;
        this.changed(entry.node);
    }

    private residentBytes(): number {
        let bytes = 0;
        for (const entry of this.resident.values()) bytes += entry.bytes;
        return bytes;
    }
}

function partKey(node: AssemblyNode, part: AssemblyPart): string {
    return `${node.id}:${part.id}`;
}
