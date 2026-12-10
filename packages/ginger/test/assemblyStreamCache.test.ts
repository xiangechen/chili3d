// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IStorage } from "@chili3d/core";
import { AssemblyStreamCache } from "../src/assemblyStreamCache";

const DATABASE = "chili3d-assembly";
const CHUNKS = "stream-chunks-v3";
const INDEX = "stream-directories-v1";
const METADATA = "stream-metadata-v1";
const PAGE_SIZE = 20;

/// An in-memory implementation with the same semantics as IndexedDBStorage: page returns values rather than
/// keys, 20 entries per page.
class MemoryStorage implements IStorage {
    private readonly tables = new Map<string, Map<string, unknown>>();
    readonly deleted: string[] = [];
    /// Records the table list requested by each initialization, to assert the metadata table
    /// is actually created.
    readonly createdTables: (readonly string[])[] = [];
    /// Fails the first N initializations, to verify a rejected promise is not cached.
    createFailures = 0;

    async createDBIfNeeded(_database: string, tables: readonly string[]): Promise<void> {
        if (this.createFailures > 0) {
            this.createFailures--;
            throw new Error("IndexedDB is temporarily unavailable");
        }
        this.createdTables.push(tables);
    }

    async get(_database: string, table: string, id: string): Promise<unknown> {
        return this.tables.get(table)?.get(id);
    }

    async put(_database: string, table: string, id: string, value: unknown): Promise<boolean> {
        let rows = this.tables.get(table);
        if (!rows) {
            rows = new Map();
            this.tables.set(table, rows);
        }
        rows.set(id, value);
        return true;
    }

    async delete(_database: string, table: string, id: string): Promise<boolean> {
        this.deleted.push(`${table}:${id}`);
        return this.tables.get(table)?.delete(id) ?? false;
    }

    async page(_database: string, table: string, page: number): Promise<unknown[]> {
        return (await this.pageEntries(_database, table, page)).map((entry) => entry.value);
    }

    async pageEntries(
        _database: string,
        table: string,
        page: number,
    ): Promise<{ id: string; value: unknown }[]> {
        const rows = [...(this.tables.get(table)?.entries() ?? [])];
        return rows
            .slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE)
            .map(([id, value]) => ({ id, value }));
    }
}

function manifest(byteLengths: number[]): Uint8Array {
    return new TextEncoder().encode(
        JSON.stringify({
            formatVersion: 3,
            geometries: [],
            chunks: byteLengths.map((byteLength, id) => ({ id, byteLength })),
            meshEntries: {},
        }),
    );
}

async function seedIndex(
    storage: MemoryStorage,
    fingerprint: string,
    directoryHash: string,
    byteLengths: number[],
    lastUsed: number,
): Promise<void> {
    await storage.put(DATABASE, INDEX, fingerprint, {
        directoryHash,
        fingerprint,
        lastUsed,
        bytes: byteLengths.reduce((sum, value) => sum + value, 0),
        manifest: manifest(byteLengths),
    });
}

describe("AssemblyStreamCache capacity cleanup", () => {
    test("creates the chunk, index and metadata tables together when initializing the database", async () => {
        const storage = new MemoryStorage();
        const cache = new AssemblyStreamCache(storage);
        await cache.get("hash", 0);
        // The fake storage creates tables automatically, so the real table list must be asserted explicitly
        // to cover the metadata table.
        expect(storage.createdTables[0]).toEqual([CHUNKS, INDEX, METADATA]);
    });

    test("evicts the oldest directory by lastUsed when the entry count exceeds the limit", async () => {
        const storage = new MemoryStorage();
        await seedIndex(storage, "a", "hash-a", [10], 1);
        await seedIndex(storage, "b", "hash-b", [10], 2);
        await seedIndex(storage, "c", "hash-c", [10], 3);
        const cache = new AssemblyStreamCache(storage, { maxDirectories: 2 });

        await cache.putIndex("d", { directoryHash: "hash-d", manifest: manifest([10]) });

        expect(await storage.get(DATABASE, INDEX, "a")).toBeUndefined();
        expect(await storage.get(DATABASE, INDEX, "b")).toBeUndefined();
        expect(await storage.get(DATABASE, INDEX, "c")).toBeDefined();
        expect(await storage.get(DATABASE, INDEX, "d")).toBeDefined();
        expect(cache.stats()).toEqual({ entries: 2, bytes: 20, evictions: 2, evictedBytes: 20 });
    });

    test("deleting metadata fragments removes only this build's nonce and keeps other nonces", async () => {
        const storage = new MemoryStorage();
        const cache = new AssemblyStreamCache(storage);
        await cache.putMetadata("hash", "nonce-a", 0, "{}");
        await cache.putMetadata("hash", "nonce-b", 0, "{}");
        await cache.deleteDirectoryMetadata("hash", "nonce-a", 1);
        expect(await storage.get(DATABASE, METADATA, "hash:nonce-a:0")).toBeUndefined();
        expect(await storage.get(DATABASE, METADATA, "hash:nonce-b:0")).toBeDefined();
    });

    test("directory eviction reclaims metadata fragments of every nonce by hash", async () => {
        const storage = new MemoryStorage();
        await seedIndex(storage, "a", "hash-a", [10], 1);
        // More than one page (20) of fragments covers the pagination regression where "deleting while
        // paging skips entries".
        for (let index = 0; index < 25; index++) {
            await storage.put(DATABASE, METADATA, `hash-a:nonce-${index % 2}:${index}`, new Uint8Array([1]));
        }
        await storage.put(DATABASE, METADATA, "other-hash:nonce:0", new Uint8Array([1]));
        const cache = new AssemblyStreamCache(storage, { maxDirectories: 1 });

        await cache.putIndex("b", { directoryHash: "hash-b", manifest: manifest([10]) });

        expect(await storage.get(DATABASE, INDEX, "a")).toBeUndefined();
        expect(await storage.get(DATABASE, METADATA, "hash-a:nonce-0:0")).toBeUndefined();
        expect(await storage.get(DATABASE, METADATA, "hash-a:nonce-0:24")).toBeUndefined();
        expect(await storage.get(DATABASE, METADATA, "other-hash:nonce:0")).toBeDefined();
    });

    test("evicts by lastUsed when total bytes exceed the limit", async () => {
        const storage = new MemoryStorage();
        await seedIndex(storage, "a", "hash-a", [40], 1);
        await seedIndex(storage, "b", "hash-b", [40], 2);
        const cache = new AssemblyStreamCache(storage, { maxBytes: 50 });

        await cache.putIndex("c", { directoryHash: "hash-c", manifest: manifest([40]) });

        expect(await storage.get(DATABASE, INDEX, "a")).toBeUndefined();
        expect(await storage.get(DATABASE, INDEX, "b")).toBeUndefined();
        expect(await storage.get(DATABASE, INDEX, "c")).toBeDefined();
        expect(cache.stats()).toEqual({ entries: 1, bytes: 40, evictions: 2, evictedBytes: 80 });
    });

    test("a directory hit refreshes lastUsed so the directory survives the next cleanup", async () => {
        const storage = new MemoryStorage();
        await seedIndex(storage, "a", "hash-a", [10], 1);
        await seedIndex(storage, "b", "hash-b", [10], 2);
        const cache = new AssemblyStreamCache(storage, { maxDirectories: 2 });

        const hit = await cache.getIndex("a");
        expect(hit?.directoryHash).toBe("hash-a");
        const refreshed = (await storage.get(DATABASE, INDEX, "a")) as { lastUsed: number };
        expect(refreshed.lastUsed).toBeGreaterThan(2);

        await cache.putIndex("c", { directoryHash: "hash-c", manifest: manifest([10]) });

        expect(await storage.get(DATABASE, INDEX, "a")).toBeDefined();
        expect(await storage.get(DATABASE, INDEX, "b")).toBeUndefined();
    });

    test("isDirectoryReferenced sees a row published under a different fingerprint", async () => {
        const storage = new MemoryStorage();
        // Chunks are content-addressed and shared, so two fingerprints can point at one directory.
        await seedIndex(storage, "fingerprint-a", "hash-shared", [10], 1);
        await seedIndex(storage, "fingerprint-b", "hash-other", [10], 2);
        const cache = new AssemblyStreamCache(storage);

        expect(await cache.isDirectoryReferenced("hash-shared")).toBe(true);
        expect(await cache.isDirectoryReferenced("hash-other")).toBe(true);
        expect(await cache.isDirectoryReferenced("hash-absent")).toBe(false);
    });

    test("isDirectoryReferenced keeps chunks when the index cannot be enumerated", async () => {
        const storage = new MemoryStorage();
        const cache = new AssemblyStreamCache(storage);
        storage.pageEntries = async () => {
            throw new Error("Index read failed");
        };

        // Unknown must not be read as "unreferenced": the caller would delete another entry's chunks.
        await expect(cache.isDirectoryReferenced("hash-anything")).resolves.toBe(true);
    });

    test("protected directory hashes are not evicted", async () => {
        const storage = new MemoryStorage();
        await seedIndex(storage, "a", "hash-shared", [10], 1);
        await seedIndex(storage, "b", "hash-other", [10], 2);
        const cache = new AssemblyStreamCache(storage, { maxDirectories: 1 });

        await cache.putIndex("c", { directoryHash: "hash-new", manifest: manifest([10]) }, ["hash-shared"]);

        expect(await storage.get(DATABASE, INDEX, "a")).toBeDefined();
        expect(await storage.get(DATABASE, INDEX, "b")).toBeUndefined();
        expect(await storage.get(DATABASE, INDEX, "c")).toBeDefined();
        expect(cache.stats().evictions).toBe(1);
    });

    test("evicting a directory also deletes all of its chunks", async () => {
        const storage = new MemoryStorage();
        await seedIndex(storage, "a", "hash-dead", [11, 22], 1);
        await storage.put(DATABASE, CHUNKS, "hash-dead:0", new Uint8Array([1]));
        await storage.put(DATABASE, CHUNKS, "hash-dead:1", new Uint8Array([2]));
        const cache = new AssemblyStreamCache(storage, { maxDirectories: 1 });

        await cache.putIndex("b", { directoryHash: "hash-live", manifest: manifest([10]) });

        expect(await storage.get(DATABASE, CHUNKS, "hash-dead:0")).toBeUndefined();
        expect(await storage.get(DATABASE, CHUNKS, "hash-dead:1")).toBeUndefined();
        expect(storage.deleted).toContain(`${CHUNKS}:hash-dead:0`);
        expect(storage.deleted).toContain(`${CHUNKS}:hash-dead:1`);
    });

    test("keeps chunks when another index entry references the same directory hash", async () => {
        const storage = new MemoryStorage();
        await seedIndex(storage, "a", "hash-shared", [10, 20], 1);
        await seedIndex(storage, "b", "hash-shared", [10, 20], 2);
        await storage.put(DATABASE, CHUNKS, "hash-shared:0", new Uint8Array([1]));
        await storage.put(DATABASE, CHUNKS, "hash-shared:1", new Uint8Array([2]));
        const cache = new AssemblyStreamCache(storage, { maxDirectories: 2 });

        await cache.putIndex("c", { directoryHash: "hash-new", manifest: manifest([10]) });

        expect(await storage.get(DATABASE, INDEX, "a")).toBeUndefined();
        expect(await storage.get(DATABASE, INDEX, "b")).toBeDefined();
        expect(await storage.get(DATABASE, CHUNKS, "hash-shared:0")).toBeDefined();
        expect(await storage.get(DATABASE, CHUNKS, "hash-shared:1")).toBeDefined();
        expect(storage.deleted).not.toContain(`${CHUNKS}:hash-shared:0`);
    });

    test("a legacy index entry missing the new fields is still readable and gets upgraded", async () => {
        const storage = new MemoryStorage();
        await storage.put(DATABASE, INDEX, "legacy", {
            directoryHash: "hash-legacy",
            manifest: manifest([7, 3]),
        });
        const cache = new AssemblyStreamCache(storage);

        const entry = await cache.getIndex("legacy");

        expect(entry?.directoryHash).toBe("hash-legacy");
        const stored = (await storage.get(DATABASE, INDEX, "legacy")) as {
            fingerprint: string;
            bytes: number;
            lastUsed: number;
        };
        expect(stored.fingerprint).toBe("legacy");
        expect(stored.bytes).toBe(10);
        expect(stored.lastUsed).toBeGreaterThan(0);
        expect(cache.stats()).toEqual({ entries: 1, bytes: 10, evictions: 0, evictedBytes: 0 });
    });

    test("legacy index entries take part in capacity eviction and their chunks are reclaimed", async () => {
        const storage = new MemoryStorage();
        await storage.put(DATABASE, INDEX, "legacy", {
            directoryHash: "hash-legacy",
            manifest: manifest([9]),
        });
        await storage.put(DATABASE, CHUNKS, "hash-legacy:0", new Uint8Array([1]));
        const cache = new AssemblyStreamCache(storage, { maxDirectories: 1 });

        await cache.putIndex("fresh", { directoryHash: "hash-fresh", manifest: manifest([10]) });

        expect(await storage.get(DATABASE, INDEX, "legacy")).toBeUndefined();
        expect(await storage.get(DATABASE, CHUNKS, "hash-legacy:0")).toBeUndefined();
        expect(cache.stats()).toEqual({ entries: 1, bytes: 10, evictions: 1, evictedBytes: 9 });
    });

    test("a legacy entry referencing a shared hash does not delete the chunk by mistake", async () => {
        const storage = new MemoryStorage();
        await storage.put(DATABASE, INDEX, "legacy", {
            directoryHash: "hash-shared",
            manifest: manifest([10]),
        });
        await seedIndex(storage, "b", "hash-shared", [10], 2);
        await storage.put(DATABASE, CHUNKS, "hash-shared:0", new Uint8Array([1]));
        const cache = new AssemblyStreamCache(storage, { maxDirectories: 2 });

        await cache.putIndex("fresh", { directoryHash: "hash-fresh", manifest: manifest([10]) });

        // legacy has lastUsed 0 and is evicted first, but b still references the same directory hash, so the
        // chunk must be kept.
        expect(await storage.get(DATABASE, INDEX, "legacy")).toBeUndefined();
        expect(await storage.get(DATABASE, INDEX, "b")).toBeDefined();
        expect(await storage.get(DATABASE, CHUNKS, "hash-shared:0")).toBeDefined();
        expect(storage.deleted).not.toContain(`${CHUNKS}:hash-shared:0`);
    });

    test("reading after cleanup does not resurrect an evicted index", async () => {
        const storage = new MemoryStorage();
        const cache = new AssemblyStreamCache(storage, { maxDirectories: 1 });
        await cache.putIndex("a", { directoryHash: "hash-a", manifest: manifest([10]) });
        await cache.putIndex("b", { directoryHash: "hash-b", manifest: manifest([10]) });

        expect(await cache.getIndex("a")).toBeUndefined();
        expect(await storage.get(DATABASE, INDEX, "a")).toBeUndefined();
        expect(cache.stats()).toEqual({ entries: 1, bytes: 10, evictions: 1, evictedBytes: 10 });
    });

    test("a corrupt manifest is charged by its bytes and does not bypass the byte limit", async () => {
        const storage = new MemoryStorage();
        await storage.put(DATABASE, INDEX, "broken", {
            directoryHash: "hash-broken",
            fingerprint: "broken",
            lastUsed: 1,
            manifest: new TextEncoder().encode("not-json"),
        });
        const cache = new AssemblyStreamCache(storage, { maxBytes: 5 });

        await cache.putIndex("fresh", { directoryHash: "hash-fresh", manifest: manifest([10]) });

        expect(await storage.get(DATABASE, INDEX, "broken")).toBeUndefined();
        expect(cache.stats().evictions).toBe(1);
    });

    test("charges by manifest bytes when the manifest chunks lack byteLength", async () => {
        const storage = new MemoryStorage();
        const raw = new TextEncoder().encode(
            JSON.stringify({
                formatVersion: 3,
                geometries: [],
                chunks: [{ id: 0 }, { id: 1 }],
                meshEntries: {},
            }),
        );
        const cache = new AssemblyStreamCache(storage, { maxBytes: 1 });

        await cache.putIndex("broken", { directoryHash: "hash-broken", manifest: raw });

        expect(cache.stats().bytes).toBe(raw.byteLength);
    });

    test("a zero-byte field in the index record is recomputed from the manifest", async () => {
        const storage = new MemoryStorage();
        await storage.put(DATABASE, INDEX, "zero", {
            directoryHash: "hash-zero",
            fingerprint: "zero",
            lastUsed: 1,
            bytes: 0,
            manifest: manifest([10, 20]),
        });
        const cache = new AssemblyStreamCache(storage);

        expect((await cache.getIndex("zero"))?.directoryHash).toBe("hash-zero");
        expect(cache.stats().bytes).toBe(30);
    });

    test("the next access retries after database initialization fails", async () => {
        const storage = new MemoryStorage();
        storage.createFailures = 1;
        const cache = new AssemblyStreamCache(storage);

        await expect(cache.getIndex("a")).rejects.toThrow("IndexedDB is temporarily unavailable");
        await expect(cache.getIndex("a")).resolves.toBeUndefined();
    });

    test("capacity eviction still works after enumerating the index across pages", async () => {
        const storage = new MemoryStorage();
        for (let index = 0; index < 25; index++) {
            await seedIndex(storage, `f${index}`, `h${index}`, [1], index);
        }
        const cache = new AssemblyStreamCache(storage, { maxDirectories: 3 });

        await cache.putIndex("fresh", { directoryHash: "h-fresh", manifest: manifest([1]) });

        expect(cache.stats()).toEqual({ entries: 3, bytes: 3, evictions: 23, evictedBytes: 23 });
        expect(await storage.get(DATABASE, INDEX, "f23")).toBeDefined();
        expect(await storage.get(DATABASE, INDEX, "f24")).toBeDefined();
        expect(await storage.get(DATABASE, INDEX, "fresh")).toBeDefined();
    });

    test("partKeys round-trips on the same index row and reads back undefined when missing from a legacy entry", async () => {
        const storage = new MemoryStorage();
        const cache = new AssemblyStreamCache(storage);
        const partKeys = {
            "node:part-a": { surface: "3", line: "4" },
            "node:part-b": { surface: "1", line: "2" },
        };
        await cache.putIndex("with-keys", {
            directoryHash: "hash-keys",
            manifest: manifest([10]),
            partKeys,
        });
        await seedIndex(storage, "legacy", "hash-legacy", [10], 1);

        expect((await cache.getIndex("with-keys"))?.partKeys).toEqual(partKeys);
        expect((await cache.getIndex("legacy"))?.partKeys).toBeUndefined();
        // The mapping does not enter the manifest bytes; the manifest is still plain JSON format v3.
        const stored = (await storage.get(DATABASE, INDEX, "with-keys")) as {
            manifest: Uint8Array;
            partKeys: unknown;
        };
        const parsed = JSON.parse(new TextDecoder().decode(stored.manifest)) as Record<string, unknown>;
        expect(parsed["partKeys"]).toBeUndefined();
        expect(parsed["formatVersion"]).toBe(3);
        expect(stored.partKeys).toEqual(partKeys);
    });

    test("replacing a fingerprint that pointed at another hash reclaims the old hash's chunks and metadata", async () => {
        const storage = new MemoryStorage();
        await seedIndex(storage, "fp", "hash-old", [10], 1);
        await storage.put(DATABASE, CHUNKS, "hash-old:0", new Uint8Array([1]));
        await storage.put(DATABASE, METADATA, "hash-old:nonce:0", new Uint8Array([1]));
        await storage.put(DATABASE, CHUNKS, "hash-new:0", new Uint8Array([2]));
        const cache = new AssemblyStreamCache(storage);

        await cache.putIndex("fp", { directoryHash: "hash-new", manifest: manifest([10]) });

        expect((await storage.get(DATABASE, INDEX, "fp")) as { directoryHash: string }).toMatchObject({
            directoryHash: "hash-new",
        });
        expect(await storage.get(DATABASE, CHUNKS, "hash-old:0")).toBeUndefined();
        expect(await storage.get(DATABASE, METADATA, "hash-old:nonce:0")).toBeUndefined();
        expect(await storage.get(DATABASE, CHUNKS, "hash-new:0")).toBeDefined();
    });

    test("reclaiming a replaced hash keeps it when it is the active directory", async () => {
        const storage = new MemoryStorage();
        await seedIndex(storage, "fp", "hash-active", [10], 1);
        await storage.put(DATABASE, CHUNKS, "hash-active:0", new Uint8Array([1]));
        await storage.put(DATABASE, METADATA, "hash-active:nonce:0", new Uint8Array([1]));
        const cache = new AssemblyStreamCache(storage);

        await cache.putIndex("fp", { directoryHash: "hash-new", manifest: manifest([10]) }, ["hash-active"]);

        expect(await storage.get(DATABASE, CHUNKS, "hash-active:0")).toBeDefined();
        expect(await storage.get(DATABASE, METADATA, "hash-active:nonce:0")).toBeDefined();
    });

    test("reclaiming a replaced hash keeps it when another index entry still references it", async () => {
        const storage = new MemoryStorage();
        await seedIndex(storage, "fp", "hash-shared", [10], 1);
        await seedIndex(storage, "other", "hash-shared", [10], 2);
        await storage.put(DATABASE, CHUNKS, "hash-shared:0", new Uint8Array([1]));
        await storage.put(DATABASE, METADATA, "hash-shared:nonce:0", new Uint8Array([1]));
        const cache = new AssemblyStreamCache(storage);

        await cache.putIndex("fp", { directoryHash: "hash-new", manifest: manifest([10]) });

        expect(await storage.get(DATABASE, CHUNKS, "hash-shared:0")).toBeDefined();
        expect(await storage.get(DATABASE, METADATA, "hash-shared:nonce:0")).toBeDefined();
    });

    test("a failed reclaim never fails the put", async () => {
        const storage = new MemoryStorage();
        await seedIndex(storage, "fp", "hash-old", [10], 1);
        await storage.put(DATABASE, CHUNKS, "hash-old:0", new Uint8Array([1]));
        storage.delete = async () => {
            throw new Error("Delete failed");
        };
        const cache = new AssemblyStreamCache(storage);

        await expect(
            cache.putIndex("fp", { directoryHash: "hash-new", manifest: manifest([10]) }),
        ).resolves.toBeUndefined();

        const stored = (await storage.get(DATABASE, INDEX, "fp")) as { directoryHash: string };
        expect(stored.directoryHash).toBe("hash-new");
    });

    test("evicting a directory with an unparseable manifest deletes its chunks by hash prefix", async () => {
        const storage = new MemoryStorage();
        await storage.put(DATABASE, INDEX, "broken", {
            directoryHash: "hash-broken",
            fingerprint: "broken",
            lastUsed: 1,
            bytes: 10,
            manifest: new TextEncoder().encode("not-json"),
        });
        await storage.put(DATABASE, CHUNKS, "hash-broken:0", new Uint8Array([1]));
        await storage.put(DATABASE, CHUNKS, "hash-broken:1", new Uint8Array([2]));
        await storage.put(DATABASE, CHUNKS, "hash-other:0", new Uint8Array([3]));
        const cache = new AssemblyStreamCache(storage, { maxDirectories: 1 });

        await cache.putIndex("fresh", { directoryHash: "hash-fresh", manifest: manifest([10]) });

        expect(await storage.get(DATABASE, INDEX, "broken")).toBeUndefined();
        expect(await storage.get(DATABASE, CHUNKS, "hash-broken:0")).toBeUndefined();
        expect(await storage.get(DATABASE, CHUNKS, "hash-broken:1")).toBeUndefined();
        // A different hash is not matched by the prefix.
        expect(await storage.get(DATABASE, CHUNKS, "hash-other:0")).toBeDefined();
    });

    test("deleteDirectoryChunks swallows a per-entry failure and continues, returning the number handled successfully", async () => {
        const storage = new MemoryStorage();
        await storage.put(DATABASE, CHUNKS, "hash:0", new Uint8Array([1]));
        const original = storage.delete.bind(storage);
        storage.delete = async (database: string, table: string, id: string) => {
            if (id === "hash:1") throw new Error("Delete failed");
            return original(database, table, id);
        };
        const cache = new AssemblyStreamCache(storage);

        // 0 succeeds, 1's failure is swallowed, 2 does not exist but the delete call itself succeeds.
        expect(await cache.deleteDirectoryChunks("hash", [0, 1, 2])).toBe(2);
        expect(await storage.get(DATABASE, CHUNKS, "hash:0")).toBeUndefined();
    });
});
