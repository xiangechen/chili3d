// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { AssemblyPart, type IStorage } from "@chili3d/core";
import { createMockApplication, TestDocument } from "@chili3d/core/test-utils";
import { AssemblyMeshLoader, AssemblyWorkerClient } from "../src/assemblyMeshLoader";
import {
    ASSEMBLY_MESH_FORMAT_VERSION,
    type AssemblyMeshPayload,
    type AssemblyMeshRequest,
    type AssemblyMeshResponse,
} from "../src/assemblyProtocol";

class FakeWorker {
    onmessage: ((event: MessageEvent<AssemblyMeshResponse>) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    onmessageerror: ((event: MessageEvent) => void) | null = null;
    readonly posted: AssemblyMeshRequest[] = [];
    terminated = false;

    postMessage(message: AssemblyMeshRequest): void {
        this.posted.push(message);
    }

    terminate(): void {
        this.terminated = true;
    }

    /// Simulates a Worker returning a mesh for the index-th posted request.
    respond(index: number): void {
        const request = this.posted[index];
        this.onmessage?.({
            data: {
                requestId: request.requestId,
                payload: {
                    version: 1,
                    partId: request.partId,
                    revision: request.revision,
                    byteLength: 8,
                    workerMeshMs: 1,
                },
            },
        } as MessageEvent<AssemblyMeshResponse>);
    }
}

function fakeFactory() {
    const workers: FakeWorker[] = [];
    const createWorker = () => {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker as unknown as Worker;
    };
    return { workers, createWorker };
}

function part(id: string): AssemblyPart {
    return new AssemblyPart({ id, brep: id, bounds: [0, 0, 0, 1, 1, 1] });
}

describe("AssemblyWorkerClient", () => {
    test("with size=2, two concurrent requests are handled in parallel by two Workers and resolved separately", async () => {
        const { workers, createWorker } = fakeFactory();
        const client = new AssemblyWorkerClient({ size: 2, createWorker });
        expect(client.size).toBe(2);

        const first = client.mesh(part("a"));
        const second = client.mesh(part("b"));

        expect(workers.length).toBe(2);
        expect(workers[0].posted.map((request) => request.partId)).toEqual(["a"]);
        expect(workers[1].posted.map((request) => request.partId)).toEqual(["b"]);

        workers[0].respond(0);
        workers[1].respond(0);
        expect((await first).partId).toBe("a");
        expect((await second).partId).toBe("b");
        client.dispose();
    });

    test("with size=1, requests queue and complete in order", async () => {
        const { workers, createWorker } = fakeFactory();
        const client = new AssemblyWorkerClient({ size: 1, createWorker });
        expect(client.size).toBe(1);

        const first = client.mesh(part("a"));
        let secondResolved = false;
        const second = client.mesh(part("b")).then((payload) => {
            secondResolved = true;
            return payload;
        });

        expect(workers.length).toBe(1);
        expect(workers[0].posted.map((request) => request.partId)).toEqual(["a", "b"]);

        workers[0].respond(0);
        expect((await first).partId).toBe("a");
        await Promise.resolve();
        expect(secondResolved).toBe(false);

        workers[0].respond(1);
        expect((await second).partId).toBe("b");
        client.dispose();
    });

    test("a Worker timeout rejects only that slot's request; other slots continue and later requests can create new Workers", async () => {
        const { workers, createWorker } = fakeFactory();
        const client = new AssemblyWorkerClient({ size: 2, timeoutMs: 20, createWorker });

        const timedOut = client.mesh(part("slow")).catch((error: Error) => error);
        const fast = client.mesh(part("fast"));

        expect(workers.length).toBe(2);
        workers[1].respond(0);
        expect((await fast).partId).toBe("fast");

        const error = await timedOut;
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("timed out");
        expect(workers[0].terminated).toBe(true);
        expect(workers[1].terminated).toBe(false);

        // An idle surviving slot is reused; a second concurrent request needs a new slot to fill in.
        const third = client.mesh(part("c"));
        const fourth = client.mesh(part("d"));
        expect(workers.length).toBe(3);
        workers[1].respond(1);
        workers[2].respond(0);
        expect((await third).partId).toBe("c");
        expect((await fourth).partId).toBe("d");
        client.dispose();
    });

    test("dispose terminates all Workers and rejects unfinished requests; mesh errors afterwards", async () => {
        const { workers, createWorker } = fakeFactory();
        const client = new AssemblyWorkerClient({ size: 2, createWorker });

        const first = client.mesh(part("a")).catch((error: Error) => error);
        const second = client.mesh(part("b")).catch((error: Error) => error);
        expect(workers.length).toBe(2);

        client.dispose();
        const errors = await Promise.all([first, second]);
        for (const error of errors) {
            expect(error).toBeInstanceOf(Error);
            expect((error as Error).message).toContain("closed");
        }
        expect(workers.every((worker) => worker.terminated)).toBe(true);

        await expect(client.mesh(part("c"))).rejects.toThrow("Assembly Worker is closed");
    });

    test("a Worker crash rejects only that slot's request; other slots continue", async () => {
        const { workers, createWorker } = fakeFactory();
        const client = new AssemblyWorkerClient({ size: 2, createWorker });

        const crashed = client.mesh(part("a")).catch((error: Error) => error);
        const healthy = client.mesh(part("b"));
        workers[0].onerror?.({ message: "boom" } as ErrorEvent);

        expect(workers[0].terminated).toBe(true);
        workers[1].respond(0);
        expect((await healthy).partId).toBe("b");
        const error = await crashed;
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("boom");
        client.dispose();
    });

    test("a throwing postMessage terminates that Worker and rejects the request", async () => {
        const worker = new FakeWorker();
        worker.postMessage = () => {
            throw new Error("Channel is closed");
        };
        const client = new AssemblyWorkerClient({
            size: 1,
            createWorker: () => worker as unknown as Worker,
        });

        await expect(client.mesh(part("a"))).rejects.toThrow("Channel is closed");
        expect(worker.terminated).toBe(true);
        client.dispose();
    });

    test("an invalid pool size falls back to the default and is capped", async () => {
        const nan = fakeFactory();
        const nanClient = new AssemblyWorkerClient({ size: Number.NaN, createWorker: nan.createWorker });
        // The default pool falls back within the cap, so the size getter must return the resolved
        // value rather than the raw NaN.
        expect(nanClient.size).toBe(4);
        const fallback = Array.from({ length: 4 }, (_, index) => nanClient.mesh(part(`n${index}`)));
        // happy-dom reports 8 cores, so the default pool is min(4, 8 - 1) = 4; NaN must fall back
        // to this value.
        expect(nan.workers.length).toBe(4);
        for (const worker of nan.workers) {
            worker.posted.forEach((_, index) => {
                worker.respond(index);
            });
        }
        await Promise.all(fallback);
        nanClient.dispose();

        const capped = fakeFactory();
        const bigClient = new AssemblyWorkerClient({ size: 100, createWorker: capped.createWorker });
        expect(bigClient.size).toBe(8);
        const requests = Array.from({ length: 10 }, (_, index) => bigClient.mesh(part(`p${index}`)));
        expect(capped.workers.length).toBe(8);
        for (const worker of capped.workers) {
            worker.posted.forEach((_, index) => {
                worker.respond(index);
            });
        }
        await Promise.all(requests);
        bigClient.dispose();
    });

    test("a message deserialization failure resets only that slot", async () => {
        const { workers, createWorker } = fakeFactory();
        const client = new AssemblyWorkerClient({ size: 2, createWorker });

        const failed = client.mesh(part("a")).catch((error: Error) => error);
        const healthy = client.mesh(part("b"));
        workers[0].onmessageerror?.({} as MessageEvent);

        expect(workers[0].terminated).toBe(true);
        workers[1].respond(0);
        expect((await healthy).partId).toBe("b");
        expect(((await failed) as Error).message).toContain("deserialization");
        client.dispose();
    });

    test("dispose is idempotent", async () => {
        const { createWorker } = fakeFactory();
        const client = new AssemblyWorkerClient({ size: 1, createWorker });
        const pending = client.mesh(part("a")).catch(() => undefined);

        client.dispose();
        expect(() => client.dispose()).not.toThrow();
        await pending;
    });
});

describe("AssemblyMeshLoader's workerPoolSize option", () => {
    test("accepts only positive integers, clamps to 8, and falls back to the default pool otherwise", () => {
        const defaultPool = expectedDefaultPool();
        const cases: [number | undefined, number][] = [
            [undefined, defaultPool],
            [0, defaultPool],
            // 4.5 is not an integer, so it falls back to the default pool rather than truncating.
            [4.5, defaultPool],
            [Number.NaN, defaultPool],
            [999, 8],
            [3, 3],
        ];
        for (const [value, expected] of cases) {
            const loader = new AssemblyMeshLoader(
                new TestDocument({ application: createMockApplication() }),
                {
                    workerPoolSize: value,
                },
            );
            expect(loader.workerPoolSize).toBe(expected);
            loader.dispose();
        }
    });
});

/// Same rule as defaultWorkerSize: keep one core in reserve by default and clamp to 1..4.
function expectedDefaultPool(): number {
    const hardware = globalThis.navigator?.hardwareConcurrency;
    const cores = typeof hardware === "number" && Number.isFinite(hardware) ? Math.floor(hardware) : 1;
    return Math.min(4, Math.max(1, cores - 1));
}

class TestStorage implements IStorage {
    private readonly rows = new Map<string, unknown>();
    readonly deleted: string[] = [];
    getFailure?: Error;
    putFailure?: Error;

    async createDBIfNeeded(): Promise<void> {}

    async get(_database: string, _table: string, id: string): Promise<unknown> {
        if (this.getFailure) throw this.getFailure;
        return this.rows.get(id);
    }

    async put(_database: string, _table: string, id: string, value: unknown): Promise<boolean> {
        if (this.putFailure) throw this.putFailure;
        this.rows.set(id, value);
        return true;
    }

    async delete(_database: string, _table: string, id: string): Promise<boolean> {
        this.deleted.push(id);
        return this.rows.delete(id);
    }

    async page(_database: string, table: string, page: number): Promise<unknown[]> {
        return (await this.pageEntries(_database, table, page)).map((entry) => entry.value);
    }

    async pageEntries(
        _database: string,
        _table: string,
        page: number,
    ): Promise<{ id: string; value: unknown }[]> {
        return [...this.rows.entries()]
            .slice(page * 20, page * 20 + 20)
            .map(([id, value]) => ({ id, value }));
    }

    get size(): number {
        return this.rows.size;
    }
}

function meshPayload(source: AssemblyPart, revision = source.revision): AssemblyMeshPayload {
    return {
        version: ASSEMBLY_MESH_FORMAT_VERSION,
        partId: source.id,
        revision,
        byteLength: 8,
        workerMeshMs: 1,
    };
}

function loaderWith(storage: IStorage): AssemblyMeshLoader {
    const application = createMockApplication();
    // `createMockApplication` spreads partial overrides, which drops a class instance's prototype
    // methods; assign the storage object itself.
    (application as unknown as { storage: IStorage }).storage = storage;
    return new AssemblyMeshLoader(new TestDocument({ application }));
}

function stubWorker(loader: AssemblyMeshLoader, payload: AssemblyMeshPayload) {
    const mesh = rs.fn(async (_part: AssemblyPart) => payload);
    (loader as unknown as { worker: unknown }).worker = { mesh, dispose: () => {} };
    return mesh;
}

describe("AssemblyMeshLoader.load", () => {
    test("returns a cache hit with source indexedDb without asking the Worker", async () => {
        const storage = new TestStorage();
        const loader = loaderWith(storage);
        const target = part("cached");
        await loader.cache.put(target, meshPayload(target));
        const mesh = stubWorker(loader, meshPayload(target));

        const result = await loader.load(target);

        expect(result.source).toBe("indexedDb");
        expect(mesh).not.toHaveBeenCalled();
        expect(result.mesh).toBeDefined();
        loader.dispose();
    });

    test("falls back to the Worker when the cache read fails", async () => {
        const storage = new TestStorage();
        storage.getFailure = new Error("Database is closed");
        const loader = loaderWith(storage);
        const mesh = stubWorker(loader, meshPayload(part("a")));

        const result = await loader.load(part("a"));

        expect(result.source).toBe("worker");
        expect(mesh).toHaveBeenCalledTimes(1);
        loader.dispose();
    });

    test("a cache write failure does not hide the Worker's mesh", async () => {
        const storage = new TestStorage();
        storage.putFailure = new Error("QuotaExceededError");
        const loader = loaderWith(storage);
        stubWorker(loader, meshPayload(part("a")));

        const result = await loader.load(part("a"));

        expect(result.source).toBe("worker");
        expect(result.mesh).toBeDefined();
        loader.dispose();
    });

    test("a corrupt cache row is deleted and rebuilt from the Worker", async () => {
        const storage = new TestStorage();
        const loader = loaderWith(storage);
        const target = part("corrupt");
        const corrupt = { ...meshPayload(target), faces: {} } as unknown as AssemblyMeshPayload;
        await loader.cache.put(target, corrupt);
        expect(storage.size).toBe(1);
        stubWorker(loader, meshPayload(target));

        const result = await loader.load(target);

        expect(result.source).toBe("worker");
        expect(storage.deleted).toHaveLength(1);
        // The Worker's good payload is stored again under the same key.
        expect(storage.size).toBe(1);
        loader.dispose();
    });

    test("rejects a Worker payload from another part revision", async () => {
        const storage = new TestStorage();
        const loader = loaderWith(storage);
        const target = part("a");
        stubWorker(loader, meshPayload(target, target.revision + 1));

        await expect(loader.load(target)).rejects.toThrow("mesh revision mismatch");
        loader.dispose();
    });
});
