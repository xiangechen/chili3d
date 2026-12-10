// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IStorage } from "@chili3d/core";

const DATABASE = "chili3d-assembly";
const TABLE = "stream-chunks-v3";
const INDEX_TABLE = "stream-directories-v1";
const METADATA_TABLE = "stream-metadata-v1";
const PAGE_SIZE = 20;

function metadataKey(directoryHash: string, nonce: string, index: number): string {
    return `${directoryHash}:${nonce}:${index}`;
}
const DEFAULT_MAX_DIRECTORIES = 8;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024 * 1024;
const MIRROR_RETRY_MS = 30_000;

export interface AssemblyPartGeometryKeys {
    readonly surface: string;
    readonly line: string;
}

export interface StreamDirectoryIndexEntry {
    directoryHash: string;
    manifest: Uint8Array;
    partKeys?: Record<string, AssemblyPartGeometryKeys>;
}

export interface AssemblyStreamCacheOptions {
    maxDirectories?: number;
    maxBytes?: number;
}

export interface AssemblyDirectoryCacheStats {
    entries: number;
    bytes: number;
    evictions: number;
    evictedBytes: number;
}

interface StoredDirectoryIndexEntry extends StreamDirectoryIndexEntry {
    fingerprint: string;
    lastUsed: number;
    bytes: number;
}

interface MirrorEntry {
    directoryHash: string;
    bytes: number;
    lastUsed: number;
}

export class AssemblyStreamCache {
    private initialization?: Promise<void>;
    private mirrorLoad?: Promise<void>;
    private mirrorLoaded = false;
    private mirrorRetryAt = 0;
    private readonly mirror = new Map<string, MirrorEntry>();
    private queue: Promise<void> = Promise.resolve();
    private evictions = 0;
    private evictedBytes = 0;
    private readonly maxDirectories: number;
    private readonly maxBytes: number;

    constructor(
        private readonly storage: IStorage,
        options: AssemblyStreamCacheOptions = {},
    ) {
        this.maxDirectories = options.maxDirectories ?? DEFAULT_MAX_DIRECTORIES;
        this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    }

    warmup(): void {
        void this.initialize().catch(() => {});
    }

    async get(directoryHash: string, chunkId: number): Promise<Uint8Array | undefined> {
        await this.initialize();
        return this.bytes(await this.storage.get(DATABASE, TABLE, `${directoryHash}:${chunkId}`));
    }

    async put(directoryHash: string, chunkId: number, bytes: Uint8Array): Promise<void> {
        await this.initialize();
        await this.storage.put(DATABASE, TABLE, `${directoryHash}:${chunkId}`, bytes);
    }

    async putMetadata(directoryHash: string, nonce: string, index: number, fragment: string): Promise<void> {
        await this.initialize();
        await this.storage.put(
            DATABASE,
            METADATA_TABLE,
            metadataKey(directoryHash, nonce, index),
            new TextEncoder().encode(fragment),
        );
    }

    async getMetadata(directoryHash: string, nonce: string, index: number): Promise<string | undefined> {
        await this.initialize();
        const bytes = this.bytes(
            await this.storage.get(DATABASE, METADATA_TABLE, metadataKey(directoryHash, nonce, index)),
        );
        return bytes ? new TextDecoder().decode(bytes) : undefined;
    }

    async deleteDirectoryMetadata(directoryHash: string, nonce: string, count: number): Promise<number> {
        if (count === 0) return 0;
        await this.initialize();
        let deleted = 0;
        for (let index = 0; index < count; index++) {
            try {
                await this.storage.delete(DATABASE, METADATA_TABLE, metadataKey(directoryHash, nonce, index));
                deleted++;
            } catch {
                // Leftover fragments can only be reclaimed on directory eviction or later explicit
                // cleanup; the original error is not masked.
            }
        }
        return deleted;
    }

    async deleteHashMetadata(directoryHash: string): Promise<number> {
        await this.initialize();
        return this.deleteByPrefix(METADATA_TABLE, directoryHash);
    }

    private async deleteByPrefix(table: string, directoryHash: string): Promise<number> {
        const prefix = `${directoryHash}:`;
        const ids: string[] = [];
        for (let page = 0; ; page++) {
            let rows: { id: string; value: unknown }[];
            try {
                rows = await this.storage.pageEntries(DATABASE, table, page);
            } catch {
                break;
            }
            if (rows.length === 0) break;
            for (const row of rows) {
                if (row.id.startsWith(prefix)) ids.push(row.id);
            }
        }
        let deleted = 0;
        for (const id of ids) {
            try {
                await this.storage.delete(DATABASE, table, id);
                deleted++;
            } catch {
                // A single failure does not block the remaining entries; orphans are retried by later
                // eviction.
            }
        }
        return deleted;
    }

    async deleteDirectoryChunks(directoryHash: string, chunkIds: readonly number[]): Promise<number> {
        if (chunkIds.length === 0) return 0;
        await this.initialize();
        let deleted = 0;
        for (const chunkId of chunkIds) {
            try {
                await this.storage.delete(DATABASE, TABLE, `${directoryHash}:${chunkId}`);
                deleted++;
            } catch {
                // A single delete failure does not block the remaining chunks; leftovers at most become
                // orphans that a rebuild with the same hash can overwrite.
            }
        }
        return deleted;
    }

    async getIndex(fingerprint: string): Promise<StreamDirectoryIndexEntry | undefined> {
        await this.initialize();
        return this.enqueue(async () => {
            const value = await this.storage.get(DATABASE, INDEX_TABLE, fingerprint);
            const stored = this.normalize(value, fingerprint);
            if (!stored) return undefined;
            try {
                const refreshed = { ...stored, fingerprint, lastUsed: Date.now() };
                await this.storage.put(DATABASE, INDEX_TABLE, fingerprint, refreshed);
                this.mirror.set(fingerprint, this.mirrorEntry(refreshed));
            } catch {
                // The hit itself does not depend on the write-back; the cache is an acceleration layer,
                // so a failed lastUsed refresh should not make directory reuse fail.
            }
            return {
                directoryHash: stored.directoryHash,
                manifest: stored.manifest,
                ...(stored.partKeys ? { partKeys: stored.partKeys } : {}),
            };
        });
    }

    /// Whether any directory index row references this content-addressed hash. Chunks are keyed by the
    /// hash alone, so rows with different fingerprints can share them; checking only one fingerprint
    /// would let a failed build delete another entry's chunks. A failed enumeration reports `true`:
    /// leaving orphan chunks is preferable to deleting chunks a valid directory may still need.
    async isDirectoryReferenced(directoryHash: string): Promise<boolean> {
        await this.initialize();
        return this.enqueue(async () => {
            try {
                const entries = await this.listEntries();
                return entries.some((entry) => entry.directoryHash === directoryHash);
            } catch {
                return true;
            }
        });
    }

    async putIndex(
        fingerprint: string,
        entry: StreamDirectoryIndexEntry,
        protectedHashes: readonly string[] = [],
    ): Promise<void> {
        await this.initialize();
        const partKeys = this.normalizePartKeys(entry.partKeys);
        const record: StoredDirectoryIndexEntry = {
            directoryHash: entry.directoryHash,
            fingerprint,
            lastUsed: Date.now(),
            bytes: this.manifestBytes(entry.manifest),
            manifest: entry.manifest,
            ...(partKeys ? { partKeys } : {}),
        };
        await this.enqueue(async () => {
            // Replacing a fingerprint that used a different directory hash makes the old hash's chunks and
            // metadata unreachable (eviction only walks index rows), so reclaim them first.
            const previous = await this.previousEntry(fingerprint);
            await this.storage.put(DATABASE, INDEX_TABLE, fingerprint, record);
            this.mirror.set(fingerprint, this.mirrorEntry(record));
            if (previous && previous.directoryHash !== entry.directoryHash) {
                await this.releaseUnreferencedHash(previous, protectedHashes);
            }
            await this.prune(fingerprint, protectedHashes);
        });
    }

    stats(): AssemblyDirectoryCacheStats {
        let bytes = 0;
        for (const entry of this.mirror.values()) bytes += entry.bytes;
        return {
            entries: this.mirror.size,
            bytes,
            evictions: this.evictions,
            evictedBytes: this.evictedBytes,
        };
    }

    private enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.queue.then(operation, operation);
        this.queue = result.then(
            () => undefined,
            () => undefined,
        );
        return result;
    }

    private async prune(writtenFingerprint: string, protectedHashes: readonly string[]): Promise<void> {
        let entries: StoredDirectoryIndexEntry[];
        try {
            entries = await this.listEntries();
        } catch {
            // Keep the existing cache when enumeration fails; the cache is an acceleration layer and
            // must not block directory creation.
            return;
        }
        this.replaceMirror(entries);
        const references = new Map<string, number>();
        for (const entry of entries) {
            references.set(entry.directoryHash, (references.get(entry.directoryHash) ?? 0) + 1);
        }
        const protectedSet = new Set(protectedHashes);
        let count = entries.length;
        let bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
        const victims = entries
            .filter(
                (entry) => entry.fingerprint !== writtenFingerprint && !protectedSet.has(entry.directoryHash),
            )
            .sort((a, b) => a.lastUsed - b.lastUsed);
        for (const victim of victims) {
            if (count <= this.maxDirectories && bytes <= this.maxBytes) break;
            const remaining = (references.get(victim.directoryHash) ?? 1) - 1;
            if (!(await this.evict(victim, remaining <= 0))) continue;
            references.set(victim.directoryHash, remaining);
            count--;
            bytes -= victim.bytes;
            this.evictions++;
            this.evictedBytes += victim.bytes;
        }
    }

    private async evict(entry: StoredDirectoryIndexEntry, deleteChunks: boolean): Promise<boolean> {
        try {
            await this.storage.delete(DATABASE, INDEX_TABLE, entry.fingerprint);
        } catch {
            return false;
        }
        this.mirror.delete(entry.fingerprint);
        if (deleteChunks) {
            await this.deleteChunks(entry.directoryHash, entry.manifest);
            // When the directory is no longer referenced, reclaim the metadata fragments of every nonce
            // under that hash (including leftovers from crashes).
            await this.deleteHashMetadata(entry.directoryHash);
        }
        return true;
    }

    private async previousEntry(fingerprint: string): Promise<StoredDirectoryIndexEntry | undefined> {
        try {
            return this.normalize(await this.storage.get(DATABASE, INDEX_TABLE, fingerprint), fingerprint);
        } catch {
            // Without knowing the previous row's hash, reclamation would be a guess; leave those chunks
            // to normal eviction.
            return undefined;
        }
    }

    /// Deletes a replaced directory hash's chunks and metadata unless another index entry still
    /// references it or it is the active directory.
    private async releaseUnreferencedHash(
        entry: StoredDirectoryIndexEntry,
        protectedHashes: readonly string[],
    ): Promise<void> {
        if (protectedHashes.includes(entry.directoryHash)) return;
        let entries: StoredDirectoryIndexEntry[];
        try {
            entries = await this.listEntries();
        } catch {
            return;
        }
        if (entries.some((candidate) => candidate.directoryHash === entry.directoryHash)) return;
        await this.deleteChunks(entry.directoryHash, entry.manifest);
        await this.deleteHashMetadata(entry.directoryHash);
    }

    private async deleteChunks(directoryHash: string, manifest: Uint8Array): Promise<void> {
        const chunks = this.manifestChunks(manifest);
        if (chunks.length === 0) {
            // An unparseable (or empty) manifest cannot name its chunks; delete by the hash prefix so
            // they do not stay behind as unreachable orphans.
            await this.deleteByPrefix(TABLE, directoryHash);
            return;
        }
        for (const chunk of chunks) {
            try {
                await this.storage.delete(DATABASE, TABLE, `${directoryHash}:${chunk.id}`);
            } catch {
                // A single chunk delete failure does not block index cleanup; rebuilding with the same
                // directory hash overwrites the keys of the same names.
            }
        }
    }

    private async listEntries(): Promise<StoredDirectoryIndexEntry[]> {
        const result: StoredDirectoryIndexEntry[] = [];
        for (let page = 0; ; page++) {
            const rows = await this.storage.pageEntries(DATABASE, INDEX_TABLE, page);
            for (const row of rows) {
                const entry = this.normalize(row.value, row.id);
                if (entry) result.push(entry);
            }
            if (rows.length < PAGE_SIZE) return result;
        }
    }

    private normalize(value: unknown, fingerprint?: string): StoredDirectoryIndexEntry | undefined {
        if (typeof value !== "object" || value === null) return undefined;
        const record = value as {
            directoryHash?: unknown;
            fingerprint?: unknown;
            lastUsed?: unknown;
            bytes?: unknown;
            manifest?: unknown;
            partKeys?: unknown;
        };
        if (typeof record.directoryHash !== "string") return undefined;
        const manifest = this.bytes(record.manifest);
        const key = typeof record.fingerprint === "string" ? record.fingerprint : fingerprint;
        if (!manifest || !key) return undefined;
        const recorded =
            typeof record.bytes === "number" && Number.isFinite(record.bytes) && record.bytes > 0
                ? record.bytes
                : undefined;
        const bytes = recorded ?? this.manifestBytes(manifest);
        const lastUsed =
            typeof record.lastUsed === "number" && Number.isFinite(record.lastUsed) ? record.lastUsed : 0;
        const partKeys = this.normalizePartKeys(record.partKeys);
        return {
            directoryHash: record.directoryHash,
            fingerprint: key,
            lastUsed,
            bytes,
            manifest,
            ...(partKeys ? { partKeys } : {}),
        };
    }

    private normalizePartKeys(value: unknown): Record<string, AssemblyPartGeometryKeys> | undefined {
        if (typeof value !== "object" || value === null) return undefined;
        const result: Record<string, AssemblyPartGeometryKeys> = {};
        for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
            if (typeof raw !== "object" || raw === null) continue;
            const pair = raw as { surface?: unknown; line?: unknown };
            if (typeof pair.surface !== "string" || typeof pair.line !== "string") continue;
            result[key] = { surface: pair.surface, line: pair.line };
        }
        return Object.keys(result).length > 0 ? result : undefined;
    }

    private manifestChunks(manifest: Uint8Array): { id: number; byteLength: number }[] {
        try {
            const parsed = JSON.parse(new TextDecoder().decode(manifest)) as { chunks?: unknown };
            if (!Array.isArray(parsed.chunks)) return [];
            const result: { id: number; byteLength: number }[] = [];
            for (const value of parsed.chunks) {
                const chunk = value as { id?: unknown; byteLength?: unknown };
                if (typeof chunk.id !== "number" || !Number.isFinite(chunk.id)) continue;
                const byteLength =
                    typeof chunk.byteLength === "number" && Number.isFinite(chunk.byteLength)
                        ? chunk.byteLength
                        : 0;
                result.push({ id: chunk.id, byteLength });
            }
            return result;
        } catch {
            return [];
        }
    }

    private manifestBytes(manifest: Uint8Array): number {
        const chunks = this.manifestChunks(manifest);
        const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
        return total > 0 ? total : manifest.byteLength;
    }

    private bytes(value: unknown): Uint8Array | undefined {
        if (value instanceof Uint8Array) return value;
        if (value instanceof ArrayBuffer) return new Uint8Array(value);
        return undefined;
    }

    private initialize(): Promise<void> {
        this.initialization ??= this.initializeDatabase().catch((error) => {
            // Opening the database may fail transiently; clear the cached rejected promise so the next
            // access can retry.
            this.initialization = undefined;
            throw error;
        });
        return this.initialization.then(() => this.mirrorIfDue());
    }

    private async initializeDatabase(): Promise<void> {
        await this.storage.createDBIfNeeded(DATABASE, [TABLE, INDEX_TABLE, METADATA_TABLE]);
    }

    private mirrorIfDue(): Promise<void> | undefined {
        if (this.mirrorLoaded || Date.now() < this.mirrorRetryAt) return undefined;
        return this.loadMirror().then(() => {
            if (!this.mirrorLoaded) this.mirrorRetryAt = Date.now() + MIRROR_RETRY_MS;
        });
    }

    private loadMirror(): Promise<void> {
        if (this.mirrorLoaded) return Promise.resolve();
        this.mirrorLoad ??= this.listEntries()
            .then((entries) => {
                this.replaceMirror(entries);
                this.mirrorLoaded = true;
            })
            .catch(() => {
                // The mirror only serves statistics; keep it empty when enumeration fails, and reads and
                // writes continue as usual.
                // Clear the memo so the next access can retry, preventing one transient failure from
                // leaving statistics empty for the whole session.
                this.mirrorLoad = undefined;
            });
        return this.mirrorLoad;
    }

    private replaceMirror(entries: readonly StoredDirectoryIndexEntry[]): void {
        this.mirror.clear();
        for (const entry of entries) this.mirror.set(entry.fingerprint, this.mirrorEntry(entry));
    }

    private mirrorEntry(entry: StoredDirectoryIndexEntry): MirrorEntry {
        return {
            directoryHash: entry.directoryHash,
            bytes: entry.bytes,
            lastUsed: entry.lastUsed,
        };
    }
}
