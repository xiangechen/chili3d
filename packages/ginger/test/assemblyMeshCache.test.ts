// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IStorage } from "@chili3d/core";
import { AssemblyPart } from "@chili3d/core";
import { AssemblyMeshCache } from "../src/assemblyMeshCache";
import { ASSEMBLY_MESH_FORMAT_VERSION, type AssemblyMeshPayload } from "../src/assemblyProtocol";

const PAGE_SIZE = 20;

/// In-memory storage with the same paging semantics as IndexedDBStorage (page values rather than keys,
/// 20 entries per page).
class MemoryStorage implements IStorage {
    private readonly tables = new Map<string, Map<string, unknown>>();
    readonly deleted: string[] = [];
    createFailures = 0;

    async createDBIfNeeded(): Promise<void> {
        if (this.createFailures > 0) {
            this.createFailures--;
            throw new Error("IndexedDB is temporarily unavailable");
        }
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

    ids(table: string): string[] {
        return [...(this.tables.get(table)?.keys() ?? [])];
    }
}

function part(id: string, revision = 0, brep = id): AssemblyPart {
    return new AssemblyPart({ id, brep, revision, bounds: [0, 0, 0, 1, 1, 1] });
}

function payload(source: AssemblyPart, byteLength = 16): AssemblyMeshPayload {
    return {
        version: ASSEMBLY_MESH_FORMAT_VERSION,
        partId: source.id,
        revision: source.revision,
        byteLength,
        workerMeshMs: 1,
    };
}

describe("AssemblyMeshCache", () => {
    test("round-trips a part and invalidates by revision and brep", async () => {
        const storage = new MemoryStorage();
        const cache = new AssemblyMeshCache(storage);
        const value = payload(part("a"));

        await cache.put(part("a"), value);

        expect(await cache.get(part("a"))).toBe(value);
        // Same id but a new revision is a different key.
        expect(await cache.get(part("a", 1))).toBeUndefined();
        // Same id/revision but different geometry is a different key.
        expect(await cache.get(part("a", 0, "other-brep"))).toBeUndefined();
        // A fresh AssemblyPart instance with the same fields hits the same key.
        expect(await cache.get(part("a"))).toBe(value);
    });

    test("rejects a stored row whose format version or identity does not match", async () => {
        const storage = new MemoryStorage();
        const cache = new AssemblyMeshCache(storage);
        const target = part("a");
        await cache.put(target, payload(target));
        const keys = storage.ids("display-meshes");
        expect(keys).toHaveLength(1);

        await storage.put("", "display-meshes", keys[0], { ...payload(target), version: 99 });
        expect(await cache.get(target)).toBeUndefined();

        await storage.put("", "display-meshes", keys[0], { ...payload(target), partId: "b" });
        expect(await cache.get(target)).toBeUndefined();

        await storage.put("", "display-meshes", keys[0], { ...payload(target), revision: 7 });
        expect(await cache.get(target)).toBeUndefined();
    });

    test("a corrupt value is not returned as a hit", async () => {
        const storage = new MemoryStorage();
        const cache = new AssemblyMeshCache(storage);
        const target = part("a");
        await cache.put(target, payload(target));
        const key = storage.ids("display-meshes")[0];

        await storage.put("", "display-meshes", key, { nonsense: true });

        expect(await cache.get(target)).toBeUndefined();
    });

    test("a failed database open is retried on the next access", async () => {
        const storage = new MemoryStorage();
        storage.createFailures = 1;
        const cache = new AssemblyMeshCache(storage);

        await expect(cache.get(part("a"))).rejects.toThrow("IndexedDB is temporarily unavailable");
        await expect(cache.get(part("a"))).resolves.toBeUndefined();
    });

    test("delete removes the row and the tracked size", async () => {
        const storage = new MemoryStorage();
        const cache = new AssemblyMeshCache(storage);
        await cache.put(part("a"), payload(part("a")));

        await cache.delete(part("a"));

        expect(await cache.get(part("a"))).toBeUndefined();
        expect(storage.deleted).toHaveLength(1);
    });

    test("evicts the least recently used entry when the entry budget is exceeded", async () => {
        const storage = new MemoryStorage();
        const cache = new AssemblyMeshCache(storage, { maxEntries: 2 });

        await cache.put(part("a"), payload(part("a")));
        await cache.put(part("b"), payload(part("b")));
        await cache.put(part("c"), payload(part("c")));

        expect(await cache.get(part("a"))).toBeUndefined();
        expect(await cache.get(part("b"))).toBeDefined();
        expect(await cache.get(part("c"))).toBeDefined();
        expect(storage.deleted).toHaveLength(1);
    });

    test("without an explicit budget the capacity follows the assembly's part count", async () => {
        const storage = new MemoryStorage();
        const cache = new AssemblyMeshCache(storage);
        const parts = Array.from({ length: 128 }, (_, index) => part(`part-${index}`));
        for (const value of parts) await cache.put(value, payload(value));

        // A revision change is a second key for a part that is still in the assembly; a fixed
        // 128-entry cap would evict another in-use part here and make the workers mesh it again.
        const updated = part("part-0", 1);
        await cache.put(updated, payload(updated));

        expect(await cache.get(updated)).toBeDefined();
        expect(await cache.get(part("part-0"))).toBeDefined();
        expect(await cache.get(parts[127])).toBeDefined();
        expect(storage.deleted).toHaveLength(0);
    });

    test("evicts until the byte budget is met", async () => {
        const storage = new MemoryStorage();
        const cache = new AssemblyMeshCache(storage, { maxBytes: 60 });

        await cache.put(part("a"), payload(part("a"), 40));
        await cache.put(part("b"), payload(part("b"), 40));
        await cache.put(part("c"), payload(part("c"), 40));

        expect(await cache.get(part("a"))).toBeUndefined();
        expect(await cache.get(part("b"))).toBeUndefined();
        expect(await cache.get(part("c"))).toBeDefined();
    });

    test("a later cache instance indexes rows written by an earlier one before pruning", async () => {
        const storage = new MemoryStorage();
        const first = new AssemblyMeshCache(storage);
        const value = payload(part("a"));
        await first.put(part("a"), value);

        const second = new AssemblyMeshCache(storage, { maxEntries: 1 });
        await second.put(part("b"), payload(part("b")));

        expect(await second.get(part("a"))).toBeUndefined();
        expect(await second.get(part("b"))).toBeDefined();
    });
});
