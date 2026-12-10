// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { AssemblyPart, IStorage } from "@chili3d/core";
import { ASSEMBLY_MESH_FORMAT_VERSION, type AssemblyMeshPayload } from "./assemblyProtocol";

const DATABASE = "chili3d-assembly";
const TABLE = "display-meshes";
const PAGE_SIZE = 20;
/// Floor for the entry budget when the caller sets none; the cache then grows with the assembly.
const MIN_ENTRY_CAPACITY = 128;
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;

interface CacheIndexEntry {
    key: string;
    bytes: number;
    lastUsed: number;
}

export interface AssemblyMeshCacheOptions {
    /// Hard entry bound. When absent, the capacity grows to twice the distinct parts seen (see
    /// `capacity()`), so an assembly never evicts a part before its own size does.
    maxEntries?: number;
    maxBytes?: number;
}

export class AssemblyMeshCache {
    private initialization?: Promise<void>;
    private indexLoad?: Promise<void>;
    private indexLoaded = false;
    private readonly entries = new Map<string, CacheIndexEntry>();
    private clock = 0;
    private readonly maxEntries?: number;
    private readonly maxBytes: number;
    private readonly seenParts = new Set<string>();

    constructor(
        private readonly storage: IStorage,
        options: AssemblyMeshCacheOptions = {},
    ) {
        this.maxEntries = options.maxEntries;
        this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    }

    async get(part: AssemblyPart): Promise<AssemblyMeshPayload | undefined> {
        await this.initialize();
        this.seenParts.add(part.id);
        const key = await this.key(part);
        const value = (await this.storage.get(DATABASE, TABLE, key)) as AssemblyMeshPayload | undefined;
        if (
            value?.version !== ASSEMBLY_MESH_FORMAT_VERSION ||
            value.partId !== part.id ||
            value.revision !== part.revision
        ) {
            return undefined;
        }
        const tracked = this.entries.get(key);
        if (tracked) tracked.lastUsed = ++this.clock;
        return value;
    }

    async put(part: AssemblyPart, payload: AssemblyMeshPayload): Promise<void> {
        await this.initialize();
        this.seenParts.add(part.id);
        const key = await this.key(part);
        await this.storage.put(DATABASE, TABLE, key, payload);
        await this.track(key, payload.byteLength);
        await this.prune(key);
    }

    async delete(part: AssemblyPart): Promise<void> {
        await this.initialize();
        const key = await this.key(part);
        this.entries.delete(key);
        await this.storage.delete(DATABASE, TABLE, key);
    }

    private initialize(): Promise<void> {
        this.initialization ??= this.storage.createDBIfNeeded(DATABASE, [TABLE]).catch((error) => {
            // Opening the database may fail transiently; clear the cached rejected promise so the next
            // access can retry.
            this.initialization = undefined;
            throw error;
        });
        return this.initialization;
    }

    /// Loads the size/insertion index once so eviction can bound a table that predates this instance.
    private ensureIndex(): Promise<void> {
        if (this.indexLoaded) return Promise.resolve();
        this.indexLoad ??= this.loadIndex()
            .then(() => {
                this.indexLoaded = true;
            })
            .catch(() => {
                // The index only serves eviction; a failed enumeration must not block writing. Clear the
                // memo so a later write can retry.
                this.indexLoad = undefined;
            });
        return this.indexLoad;
    }

    private async loadIndex(): Promise<void> {
        for (let page = 0; ; page++) {
            const rows = await this.storage.pageEntries(DATABASE, TABLE, page);
            for (const row of rows) {
                this.entries.set(row.id, {
                    key: row.id,
                    bytes: this.payloadBytes(row.value),
                    lastUsed: ++this.clock,
                });
            }
            if (rows.length < PAGE_SIZE) return;
        }
    }

    private async track(key: string, bytes: number): Promise<void> {
        await this.ensureIndex();
        const size = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
        this.entries.set(key, { key, bytes: size, lastUsed: ++this.clock });
    }

    private async prune(writtenKey: string): Promise<void> {
        if (this.withinBudget()) return;
        const victims = [...this.entries.values()]
            .filter((entry) => entry.key !== writtenKey)
            .sort((left, right) => left.lastUsed - right.lastUsed);
        for (const victim of victims) {
            if (this.withinBudget()) return;
            try {
                await this.storage.delete(DATABASE, TABLE, victim.key);
            } catch {
                // A single failed delete leaves the entry counted; normal accesses do not depend on it.
                continue;
            }
            this.entries.delete(victim.key);
        }
    }

    private withinBudget(): boolean {
        return this.entries.size <= this.capacity() && this.indexBytes() <= this.maxBytes;
    }

    /// An explicit `maxEntries` is a hard bound. Otherwise the capacity follows the assembly:
    /// one part can need two rows at once — its current revision and the one an undo or an
    /// older streamed directory still points to — and a fixed cap below the part count makes
    /// the LRU evict rows that are still in use, forcing the workers to mesh those parts again
    /// on the next pass.
    private capacity(): number {
        if (this.maxEntries !== undefined) return this.maxEntries;
        return Math.max(MIN_ENTRY_CAPACITY, 2 * this.seenParts.size);
    }

    private indexBytes(): number {
        let bytes = 0;
        for (const entry of this.entries.values()) bytes += entry.bytes;
        return bytes;
    }

    private payloadBytes(value: unknown): number {
        if (typeof value !== "object" || value === null) return 0;
        const bytes = (value as { byteLength?: unknown }).byteLength;
        return typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    }

    private async key(part: AssemblyPart): Promise<string> {
        const input = `${ASSEMBLY_MESH_FORMAT_VERSION}:${part.id}:${part.revision}:${part.brep}`;
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
        return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
    }
}
