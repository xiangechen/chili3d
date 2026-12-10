// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type AssemblyNode, type AssemblyPart, BoundingBox } from "@chili3d/core";
import type { AssemblyMeshLoadResult, IAssemblyMeshLoader } from "./assemblyMeshLoader";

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

    constructor(
        private readonly loader: IAssemblyMeshLoader,
        readonly budgetBytes: number,
        private readonly changed: (node: AssemblyNode) => void,
    ) {
        if (!Number.isFinite(budgetBytes) || budgetBytes <= 0) {
            throw new Error("Assembly residency budget must be greater than 0");
        }
    }

    async sync(nodes: readonly AssemblyNode[], visible: (bounds: BoundingBox) => boolean): Promise<void> {
        const generation = ++this.generation;
        const active = new Set(nodes);
        const visibleKeys = this.visibleKeys(nodes, visible);
        const signature = [...visibleKeys].sort().join("|");
        if (signature !== this.visibleSignature) {
            this.visibleSignature = signature;
            this.deferredAttempts.clear();
        }
        this.visibleParts = visibleKeys.size;
        this.deferredParts = [...visibleKeys].filter((key) => this.deferredAttempts.has(key));
        this.errors = [];
        for (const [key, entry] of this.resident) {
            if (!active.has(entry.node)) this.evict(key, entry);
        }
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
                if (this.oversized.get(key) === part.revision) {
                    this.defer(key);
                    continue;
                }
                if (this.deferredAttempts.has(key)) continue;
                await this.loadVisible(node, part, key, visibleKeys, generation);
            }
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
        this.changed(node);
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
