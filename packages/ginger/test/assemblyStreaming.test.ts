// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    AssemblyInstance,
    AssemblyNode,
    AssemblyPart,
    type ISubShape,
    Material,
    Matrix4,
    ShapeTypes,
} from "@chili3d/core";
import { TestDocument } from "@chili3d/core/test-utils";
import type { AssemblyMeshLoadResult, IAssemblyMeshLoader } from "../src/assemblyMeshLoader";
import {
    AssemblyStreamController,
    type AssemblyStreamDirectory,
    type AssemblyStreamStatus,
    assembleMetadataManifest,
    DEFAULT_ASSEMBLY_GEOMETRY_BUDGET_MIB,
} from "../src/assemblyStreaming";
import { GingerIdMap } from "../src/idMap";
import { type AssemblyPartBuilder, SceneAdapter } from "../src/sceneAdapter";
import type { GingerDocument } from "../src/types";
import { GingerVisualObject } from "../src/visualObject";

function status(residentChunkIds: number[], visibleChunkIds: number[]): AssemblyStreamStatus {
    return {
        residency: {
            budgetBytes: 1800,
            residentBytes: residentChunkIds.length * 744,
            totalChunks: 4,
            residentChunks: residentChunkIds.length,
            visibleChunks: visibleChunkIds.length,
            missingVisibleChunks: visibleChunkIds.filter((id) => !residentChunkIds.includes(id)).length,
            blockedChunks: 0,
            loads: 2,
            evictions: 1,
            complete: visibleChunkIds.every((id) => residentChunkIds.includes(id)),
        },
        visibleChunkIds,
        residentChunkIds,
        nextChunk: null,
        blockedReason: null,
        prefetchError: null,
    };
}

function fixture() {
    const document = new TestDocument();
    const parts = [
        new AssemblyPart({ id: "a", brep: "a", bounds: [0, 0, 0, 1, 1, 1] }),
        new AssemblyPart({ id: "b", brep: "b", bounds: [0, 0, 0, 1, 1, 1] }),
    ];
    const node = new AssemblyNode({
        document,
        name: "assembly",
        parts,
        instances: [
            new AssemblyInstance({ id: "a0", partId: "a" }),
            new AssemblyInstance({
                id: "b0",
                partId: "b",
                transform: Matrix4.fromTranslation(100, 0, 0),
            }),
        ],
    });
    const mesh = { faces: undefined, edges: undefined, vertexs: undefined };
    const result = {
        mesh,
        payload: { version: 1, partId: "part", revision: 0, byteLength: 60, workerMeshMs: 1 },
        source: "worker",
        loadMs: 1,
        hydrateMs: 1,
    } as AssemblyMeshLoadResult;
    const directory = {
        hash: "hash",
        manifest: new Uint8Array([1]),
        firstChunk: new Uint8Array([2]),
        totalChunks: 4,
        directoryBytes: 4096,
        exportMs: 1,
        createMs: 2,
        manifestMeshKeys: [],
        parts: [
            { node, part: parts[0], chunks: [0, 1] },
            { node, part: parts[1], chunks: [2, 3] },
        ],
        readChunk: rs.fn(async (_chunkId: number) => new Uint8Array([3])),
    } as AssemblyStreamDirectory;
    const loader = {
        workerPoolSize: 3,
        load: rs.fn(async (_part: AssemblyPart) => result),
        dispose: rs.fn(() => {}),
    } as IAssemblyMeshLoader;
    const changed = rs.fn(() => {});
    const controller = new AssemblyStreamController(document, loader, () => "1", changed);
    return { node, parts, directory, controller, changed };
}

describe("AssemblyStreamController", () => {
    test("hydrates CPU meshes only when all native chunks of a part are resident", async () => {
        const { node, parts, directory, controller } = fixture();
        controller.updateVisibility([node], (bounds) => bounds.min.x < 50);
        await controller.activate(directory);
        expect(node.residentPartIds()).toEqual([]);

        await controller.sync(status([0, 1], [0, 1]));
        expect(node.residentPartIds()).toEqual([parts[0].id]);
        expect(controller.stats().deferredParts).toEqual([]);
        // The first sync re-hydrates only one mesh, for part a.
        expect(controller.stats().meshLoads).toBe(1);

        controller.updateVisibility([node], () => true);
        await controller.sync(status([0, 1], [0, 1, 2, 3]));
        expect(controller.stats().visibleParts).toBe(2);
        expect(controller.stats().deferredParts).toEqual([`${node.id}:b`]);
        expect(node.residentPartIds()).toEqual([parts[0].id]);

        await controller.sync(status([2, 3], [2, 3]));
        expect(node.residentPartIds()).toEqual([parts[1].id]);
        expect(controller.stats().residentBytes).toBe(1488);
        // Once part b is resident it is hydrated again, for two in total.
        expect(controller.stats().meshLoads).toBe(2);
    });

    test("restores the last committed residency and deactivates without stale meshes", async () => {
        const { node, parts, directory, controller, changed } = fixture();
        await controller.activate(directory);
        await controller.sync(status([2, 3], [2, 3]));
        node.setMesh(parts[0].id, { faces: undefined, edges: undefined, vertexs: undefined });

        await controller.restore();
        expect(node.residentPartIds()).toEqual([parts[1].id]);
        controller.deactivate();
        expect(node.residentPartIds()).toEqual([]);
        expect(controller.stats().totalChunks).toBe(0);
        expect(changed).toHaveBeenCalled();
    });

    test("reuses a cached directory from the input fingerprint without loading meshes", async () => {
        const { node, controller } = fixture();
        // No chunk capacity may be reported before a directory create/reuse request has been issued.
        expect(controller.stats().directoryChunkBytes).toBe(0);
        const memory = new Map<string, unknown>();
        const cache = {
            get: async (hash: string, chunkId: number) => memory.get(`${hash}:${chunkId}`),
            put: async (hash: string, chunkId: number, bytes: Uint8Array) => {
                memory.set(`${hash}:${chunkId}`, bytes);
            },
            getIndex: async (fingerprint: string) => memory.get(`index:${fingerprint}`),
            putIndex: async (fingerprint: string, entry: unknown) => {
                memory.set(`index:${fingerprint}`, entry);
            },
        };
        (controller as unknown as { cache: unknown }).cache = cache;
        const manifest = new TextEncoder().encode(
            JSON.stringify({
                formatVersion: 3,
                geometries: [{ chunk_id: 0 }, { chunk_id: 1 }],
                chunks: [
                    { id: 0, byteLength: 8 },
                    { id: 1, byteLength: 8 },
                ],
                meshEntries: { "1": { geometry_ids: [0, 1] } },
                cadIds: { entities: { "1": {}, "2": {} } },
            }),
        );
        const fingerprint = await (
            controller as unknown as {
                fingerprint(nodes: unknown[], chunkBytes: number, budget: number): Promise<string>;
            }
        ).fingerprint([node], 1024, 1);
        await cache.putIndex(fingerprint, { directoryHash: "hash", manifest });
        await cache.put("hash", 0, new Uint8Array([1, 2, 3, 4]));

        const directory = await controller.reuseDirectory([node], 1024, 1);

        expect(directory?.totalChunks).toBe(2);
        expect(directory?.hash).toBe("hash");
        const stats = controller.stats();
        expect(stats.directoryCacheHits).toBe(1);
        expect(stats.directoryExports).toBe(0);
        // A reused directory also counts the stable CAD entities in the manifest.
        expect(stats.directoryCadIdEntities).toBe(2);
        // The chunk capacity passes through the actual value of this reuse request; stats() does not depend
        // on whether the directory is active.
        expect(stats.directoryChunkBytes).toBe(1024);
        expect(directory?.parts.map((entry) => entry.chunks)).toEqual([
            [0, 1],
            [0, 1],
        ]);
        // A directory reused successfully but not yet activated does not count as "in use" and must not be
        // registered as a protected hash.
        expect(protectedHashes(controller)).toEqual([]);
    });

    test("fingerprint and reuse cover includeEdges, visual flags, and quantized pixel ratio", async () => {
        const { node, controller } = fixture();
        const memory = new Map<string, unknown>();
        const cache = {
            get: async (hash: string, chunkId: number) => memory.get(`${hash}:${chunkId}`),
            put: async (hash: string, chunkId: number, bytes: Uint8Array) => {
                memory.set(`${hash}:${chunkId}`, bytes);
            },
            getIndex: async (fingerprint: string) => memory.get(`index:${fingerprint}`),
            putIndex: async (fingerprint: string, entry: unknown) => {
                memory.set(`index:${fingerprint}`, entry);
            },
        };
        (controller as unknown as { cache: unknown }).cache = cache;
        const manifest = new TextEncoder().encode(
            JSON.stringify({
                formatVersion: 3,
                geometries: [{ chunk_id: 0 }],
                chunks: [{ id: 0, byteLength: 8 }],
                meshEntries: { "1": { geometry_ids: [0] } },
            }),
        );
        const typed = controller as unknown as {
            fingerprint(
                nodes: unknown[],
                chunkBytes: number,
                budget: number,
                extras: unknown,
            ): Promise<string>;
        };
        const hiddenWithoutEdges = {
            includeEdges: false,
            flagsByNode: new Map([[node.id, 1 << 4]]),
        };
        const fingerprint = await typed.fingerprint([node], 1024, 1, hiddenWithoutEdges);
        await cache.putIndex(fingerprint, { directoryHash: "hash", manifest });
        await cache.put("hash", 0, new Uint8Array([1]));

        // The same inputs (including the edge switch and visibility) hit. Pixel ratios share a cache entry
        // within one power-of-two bucket, but a different bucket or any other differing input changes the hash.
        expect((await controller.reuseDirectory([node], 1024, 1, hiddenWithoutEdges))?.hash).toBe("hash");
        expect(await controller.reuseDirectory([node], 1024, 1)).toBeUndefined();
        expect(
            await controller.reuseDirectory([node], 1024, 1, {
                includeEdges: true,
                flagsByNode: hiddenWithoutEdges.flagsByNode,
            }),
        ).toBeUndefined();
        expect(
            await controller.reuseDirectory([node], 1024, 1, {
                includeEdges: false,
                flagsByNode: new Map([[node.id, 0]]),
            }),
        ).toBeUndefined();
        expect(
            (
                await controller.reuseDirectory([node], 1024, 1, {
                    ...hiddenWithoutEdges,
                    pixelRatio: 1.25,
                })
            )?.hash,
        ).toBe("hash");
        expect(
            await controller.reuseDirectory([node], 1024, 1, {
                ...hiddenWithoutEdges,
                pixelRatio: 1.5,
            }),
        ).toBeUndefined();
        expect(
            await controller.reuseDirectory([node], 1024, 1, {
                ...hiddenWithoutEdges,
                pixelRatio: 2,
            }),
        ).toBeUndefined();
    });

    test("stats passes through the Worker pool size and accumulates the maximum wasm memory only from Worker sources", async () => {
        const document = new TestDocument();
        const parts = ["a", "b", "c"].map(
            (id) => new AssemblyPart({ id, brep: id, bounds: [0, 0, 0, 1, 1, 1] }),
        );
        const node = new AssemblyNode({
            document,
            name: "assembly",
            parts,
            instances: parts.map((part, index) => new AssemblyInstance({ id: `i${index}`, partId: part.id })),
        });
        const results = new Map<string, AssemblyMeshLoadResult>([
            ["a", loadResult(parts[0], { wasmMemoryBytes: 1024 })],
            ["b", loadResult(parts[1], { wasmMemoryBytes: 4096 })],
            // A cache hit's historical memory value must not raise this round's Worker peak, however
            // large it is.
            ["c", loadResult(parts[2], { source: "indexedDb", wasmMemoryBytes: 8192 })],
        ]);
        const loader = {
            workerPoolSize: 2,
            load: async (part: AssemblyPart) => {
                const result = results.get(part.id);
                if (!result) throw new Error(`Missing load result: ${part.id}`);
                return result;
            },
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const controller = new AssemblyStreamController(
            document,
            loader,
            () => "1",
            () => {},
        );

        await controller.prepare([node]);

        const stats = controller.stats();
        expect(stats.workerPoolSize).toBe(2);
        expect(stats.workerMeshes).toBe(2);
        expect(stats.meshCacheHits).toBe(1);
        expect(stats.maxWorkerWasmBytes).toBe(4096);
        // A cache hit carries a historical Worker duration, which must not be added to
        // this round's workerMeshMs.
        expect(stats.workerMeshMs).toBe(2);
        // meshLoads is the mesh load count (including cache re-hydration), not the chunk load count.
        expect(stats.meshLoads).toBe(3);
    });

    test("only an activated directory is passed to cache cleanup as a protected hash", async () => {
        const { directory, controller } = fixture();
        expect(protectedHashes(controller)).toEqual([]);

        await controller.activate(directory);
        expect(protectedHashes(controller)).toEqual([directory.hash]);

        controller.deactivate();
        expect(protectedHashes(controller)).toEqual([]);
    });

    test("prepare loads with bounded concurrency and sets a mesh for every part", async () => {
        const { node, parts, loader, controller } = prepareFixture(10);
        const prepared = controller.prepare([node]);
        await flush();

        expect(loader.started.length).toBe(4);
        expect(loader.inFlight).toBe(4);

        while (loader.pending.length > 0 || loader.started.length < parts.length) {
            loader.pending.shift()?.resolve();
            await flush();
        }
        await prepared;

        expect(loader.maxInFlight).toBeGreaterThan(1);
        expect(loader.maxInFlight).toBeLessThanOrEqual(4);
        expect(parts.every((part) => node.meshFor(part.id) !== undefined)).toBe(true);
    });

    test("prepare stops starting further requests after one part fails and throws the first error", async () => {
        const { node, parts, loader, controller } = prepareFixture(10);
        const failure = new Error("Meshing failed");
        const outcome = controller.prepare([node]).then(
            () => undefined,
            (error) => error,
        );
        await flush();
        expect(loader.started.length).toBe(4);

        loader.pending.shift()?.reject(failure);
        await flush();
        // In-flight requests are allowed to finish, but no new request may start after the failure.
        expect(loader.started.length).toBe(4);

        while (loader.pending.length > 0) {
            loader.pending.shift()?.resolve();
            await flush();
        }
        expect(await outcome).toBe(failure);
        expect(loader.started.length).toBe(4);
        expect(loader.started.length).toBeLessThan(parts.length);
        // Parts claimed before the failure keep their meshes; no new parts are claimed after it.
        for (let index = 1; index < 4; index++) {
            expect(node.meshFor(parts[index].id)).toBeDefined();
        }
        expect(node.meshFor(parts[0].id)).toBeUndefined();
    });
});

interface ControlledLoad {
    part: AssemblyPart;
    resolve(): void;
    reject(error: unknown): void;
}

/// A controllable fake loader: records the number of in-flight requests and lets the test resolve or reject
/// them in order.
class ControlledLoader implements IAssemblyMeshLoader {
    readonly started: string[] = [];
    readonly pending: ControlledLoad[] = [];
    inFlight = 0;
    maxInFlight = 0;

    async load(part: AssemblyPart): Promise<AssemblyMeshLoadResult> {
        this.started.push(part.id);
        this.inFlight++;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        return new Promise<AssemblyMeshLoadResult>((resolve, reject) => {
            this.pending.push({
                part,
                resolve: () => {
                    this.inFlight--;
                    resolve(loadResult(part));
                },
                reject: (error) => {
                    this.inFlight--;
                    reject(error);
                },
            });
        });
    }

    dispose(): void {}
}

function loadResult(
    part: AssemblyPart,
    options: { source?: "worker" | "indexedDb"; wasmMemoryBytes?: number } = {},
): AssemblyMeshLoadResult {
    return {
        mesh: { faces: undefined, edges: undefined, vertexs: undefined },
        payload: {
            version: 1,
            partId: part.id,
            revision: part.revision,
            byteLength: 8,
            workerMeshMs: 1,
            wasmMemoryBytes: options.wasmMemoryBytes,
        },
        source: options.source ?? "worker",
        loadMs: 1,
        hydrateMs: 1,
    };
}

/// A mesh with one triangle and a valid face range, for the real `SceneAdapter` snapshot build.
function faceMesh(faces?: boolean) {
    if (!faces) return { faces: undefined, edges: undefined, vertexs: undefined };
    const face = { id: "face-0", index: 0, shapeType: ShapeTypes.face } as unknown as ISubShape;
    return {
        faces: {
            position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
            normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
            uv: new Float32Array([0, 0, 1, 0, 0, 1]),
            index: new Uint32Array([0, 1, 2]),
            range: [{ start: 0, count: 3, shape: face }],
            groups: [],
        },
        edges: undefined,
        vertexs: undefined,
    };
}

function faceLoadResult(part: AssemblyPart): AssemblyMeshLoadResult {
    return {
        mesh: faceMesh(true),
        payload: {
            version: 1,
            partId: part.id,
            revision: part.revision,
            byteLength: 8,
            workerMeshMs: 1,
        },
        source: "worker",
        loadMs: 1,
        hydrateMs: 1,
    };
}

/// Produces a valid GCAD document per part with the given key; used by the zero-instance/order tests.
function keyedBuilder(keys: ReadonlyMap<string, string>): AssemblyPartBuilder {
    return {
        build: (_node, part): GingerDocument => {
            const key = keys.get(part.id);
            if (!key) throw new Error(`Test is missing the geometry key: ${part.id}`);
            return {
                materials: [],
                meshes: [{ key, vertices: [], indices: [], faceOfTriangle: [] }],
                lineMeshes: [],
                instances: [
                    {
                        entityId: String(1000 + Number(key)),
                        mesh: key,
                        transform: [],
                        materialId: 0,
                        flags: 0,
                    },
                ],
                lineInstances: [],
            };
        },
        commit: () => {},
    };
}

function prepareFixture(count: number) {
    const document = new TestDocument();
    const parts = Array.from(
        { length: count },
        (_, index) =>
            new AssemblyPart({
                id: `p${index}`,
                brep: `p${index}`,
                bounds: [0, 0, 0, 1, 1, 1],
            }),
    );
    const node = new AssemblyNode({
        document,
        name: "assembly",
        parts,
        instances: parts.map((part, index) => new AssemblyInstance({ id: `i${index}`, partId: part.id })),
    });
    const loader = new ControlledLoader();
    const controller = new AssemblyStreamController(
        document,
        loader,
        () => "1",
        () => {},
    );
    return { node, parts, loader, controller };
}

function flush(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

/// An asynchronous directory build computes the fingerprint before scheduling loads; under parallel test runs
/// a single macrotask is not always enough, so poll the condition instead of assuming a fixed tick count.
async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (condition()) return;
        await flush();
    }
    throw new Error("Timed out waiting for the test condition");
}

function protectedHashes(controller: AssemblyStreamController): string[] {
    return (controller as unknown as { protectedDirectoryHashes(): string[] }).protectedDirectoryHashes();
}

/// Fake for the first-pass plan: reserve hands out contiguous partIds, partOrder returns the order
/// the test specifies.
class FakePartsPlan {
    private next = 0;

    constructor(private readonly order: readonly number[]) {}

    reserve(_min: Float32Array, _max: Float32Array): number {
        return this.next++;
    }

    partOrder(): Uint32Array {
        return new Uint32Array(this.order);
    }

    get partCount(): number {
        return this.next;
    }

    free(): void {}
}

interface FakeWriterOptions {
    /// When off, degrades to the old timing where append seals the current chunk and finish returns nothing;
    /// on by default to mimic the real writer: append seals and returns the previous chunk, finish returns
    /// the last chunk.
    finishSealsOpenChunk?: boolean;
    /// Mimics a spilled CadIdMap: each append emits one delta fragment through the sink, and the finish
    /// header has no cadIds.
    spillCadIds?: boolean;
    /// Fragments emitted through the sink when finish is explicitly requested (for failure cases such
    /// as duplicate keys).
    spillFragments?: string[];
    /// Mimics full metadata spilling: provides setMetadataSink and emits one fragment per
    /// append containing instances/mesh/cad.
    spillMetadata?: boolean;
    /// Overrides the mesh key of automatic fragments, to create cross-fragment duplicate-key failures.
    metadataMeshKey?: string;
}

/// Mimics a per-part CadIdMap delta: entity/instance/mesh keys are all unique, and the content only needs
/// to be mergeable.
function fakeCadIdFragment(partId: number, index: number, meshKey: string): string {
    const entity = String(index + 1);
    return JSON.stringify({
        entities: { [entity]: { partId, source_id: index } },
        instanceEntities: { [String(index)]: entity },
        meshes: { [meshKey]: { partId } },
    });
}

/// Mimics a full metadata fragment: instances, meshEntries and nested cadIds, with all keys unique.
function fakeMetadataFragment(partId: number, index: number, meshKey: string): string {
    const entity = String(index + 1);
    return JSON.stringify({
        instances: [{ geometryId: index, sourceId: index }],
        meshEntries: { [meshKey]: { geometry_ids: [index] } },
        cadIds: {
            entities: { [entity]: { partId, source_id: index } },
            instanceEntities: { [String(index)]: entity },
            meshes: { [meshKey]: { partId } },
        },
    });
}

/// Fake for the second-pass writer: one chunk per part, and finish produces a parseable v3 manifest.
/// By default it follows the real `StreamPartsWriter` ordering: append returns only the already sealed
/// previous chunk while the current chunk stays open; finish then seals and returns the last chunk.
/// So chunk 0 lands on the second append, and firstChunk is set during the append phase too, matching
/// the actual cross-part write timing.
class FakePartsWriter {
    readonly appended: number[] = [];
    /// Records the geometry budget bytes passed through by the factory; stays undefined when not set.
    budgetBytes?: number;
    instanceCount = 0;
    chunkCount = 0;
    peakRetainedChunkPayloadBytes = 0;
    peakRetainedChunkReservedBytes = 0;
    private readonly chunks: { id: number; byteLength: number }[] = [];
    private readonly finishSeals: boolean;
    private readonly spillCadIds: boolean;
    private readonly spillFragments?: string[];
    private readonly spillMetadata: boolean;
    private readonly metadataMeshKey?: string;
    private cadIdSink?: (fragment: string) => void;
    private metadataSink?: (fragment: string) => void;
    /// Provided only when spillMetadata is set; mimics the fallback path for older wasm that
    /// lacks this method.
    readonly setMetadataSink?: (callback: (fragment: string) => void) => void;

    constructor(
        private readonly key: (partId: number) => string,
        private readonly events: string[],
        options: FakeWriterOptions = {},
    ) {
        this.finishSeals = options.finishSealsOpenChunk ?? true;
        this.spillCadIds = options.spillCadIds ?? false;
        this.spillFragments = options.spillFragments;
        this.spillMetadata = options.spillMetadata ?? false;
        this.metadataMeshKey = options.metadataMeshKey;
        if (this.spillMetadata) {
            this.setMetadataSink = (callback) => {
                this.metadataSink = callback;
            };
        }
    }

    setGeometryBudgetBytes(bytes: number): void {
        this.budgetBytes = bytes;
        this.events.push(`budget:${bytes}`);
    }

    setCadIdSink(callback: (fragment: string) => void): void {
        this.cadIdSink = callback;
    }

    append(partId: number, _gcad: Uint8Array) {
        this.events.push(`append:${partId}`);
        this.appended.push(partId);
        this.instanceCount++;
        if (this.spillCadIds && !this.spillFragments) {
            this.cadIdSink?.(fakeCadIdFragment(partId, this.appended.length - 1, this.key(partId)));
        }
        if (this.spillMetadata) {
            this.metadataSink?.(
                fakeMetadataFragment(
                    partId,
                    this.appended.length - 1,
                    this.metadataMeshKey ?? this.key(partId),
                ),
            );
        }
        const id = this.chunkCount++;
        this.chunks.push({ id, byteLength: 1 });
        this.peakRetainedChunkPayloadBytes = Math.max(this.peakRetainedChunkPayloadBytes, 1);
        this.peakRetainedChunkReservedBytes = Math.max(this.peakRetainedChunkReservedBytes, 2);
        if (this.finishSeals) {
            // Only the previous chunk is sealed by the next append; the current chunk stays open until
            // finish returns it.
            if (id === 0) return { chunks: [], ids: new Uint32Array(0), sealedChunks: 0, sealedBytes: 0 };
            return {
                chunks: [new Uint8Array([id])],
                ids: new Uint32Array([id - 1]),
                sealedChunks: 1,
                sealedBytes: 1,
            };
        }
        return {
            chunks: [new Uint8Array([id + 1])],
            ids: new Uint32Array([id]),
            sealedChunks: 1,
            sealedBytes: 1,
        };
    }

    finish() {
        const geometries = this.chunks.map((chunk) => ({ chunk_id: chunk.id }));
        const meshEntries: Record<string, { geometry_ids: number[] }> = {};
        this.appended.forEach((partId, index) => {
            meshEntries[this.key(partId)] = { geometry_ids: [index] };
        });
        for (const fragment of this.spillFragments ?? []) {
            this.cadIdSink?.(fragment);
        }
        // The incremental writer now merges stable CAD IDs; simulate the manifest statistics with one entity
        // per appended part.
        const cadEntities = Object.fromEntries(
            this.appended.map((partId, index) => [String(index + 1), { partId }]),
        );
        const metadataSpill = this.spillMetadata;
        const header: Record<string, unknown> = {
            formatVersion: 3,
            geometries,
            chunks: this.chunks,
            stats: { renderInstances: this.instanceCount },
        };
        // The full-spill header does not even contain meshEntries; cad-only/non-spilled
        // headers keep meshEntries.
        if (!metadataSpill) header["meshEntries"] = meshEntries;
        // The spilled mode's manifest header has no cadIds; the controller restores them after
        // merging the fragments.
        if (!metadataSpill && !this.spillCadIds && !this.spillFragments) {
            header["cadIds"] = { entities: cadEntities };
        }
        const manifest = new TextEncoder().encode(JSON.stringify(header));
        this.events.push("finish");
        if (this.finishSeals && this.chunks.length > 0) {
            const last = this.chunks[this.chunks.length - 1];
            return {
                manifest,
                chunks: [new Uint8Array([last.id + 1])],
                ids: new Uint32Array([last.id]),
                sealedChunks: 1,
                sealedBytes: 1,
            };
        }
        return { manifest, chunks: [], ids: new Uint32Array(0), sealedChunks: 0, sealedBytes: 0 };
    }
}

interface FakeIndexEntry {
    directoryHash: string;
    manifest: Uint8Array;
    partKeys?: Record<string, { surface: string; line: string }>;
}

function fakeIncrementalCache(events: string[]) {
    const indexes: { fingerprint: string; entry: FakeIndexEntry }[] = [];
    const chunks = new Map<string, Uint8Array>();
    const metadata = new Map<string, string>();
    return {
        indexes,
        chunks,
        metadata,
        get: async (hash: string, chunkId: number) => chunks.get(`${hash}:${chunkId}`),
        put: async (hash: string, chunkId: number, bytes: Uint8Array) => {
            events.push(`put:${chunkId}`);
            chunks.set(`${hash}:${chunkId}`, bytes);
        },
        deleteDirectoryChunks: async (hash: string, chunkIds: readonly number[]) => {
            events.push(`delete:${hash}:${chunkIds.join(",")}`);
            let deleted = 0;
            for (const chunkId of chunkIds) {
                chunks.delete(`${hash}:${chunkId}`);
                deleted++;
            }
            return deleted;
        },
        putMetadata: async (hash: string, nonce: string, index: number, fragment: string) => {
            events.push(`meta:${index}`);
            metadata.set(`${hash}:${nonce}:${index}`, fragment);
        },
        getMetadata: async (hash: string, nonce: string, index: number) =>
            metadata.get(`${hash}:${nonce}:${index}`),
        deleteDirectoryMetadata: async (hash: string, nonce: string, count: number) => {
            events.push(`delete-meta:${hash}:${count}`);
            let deleted = 0;
            for (let index = 0; index < count; index++) {
                if (metadata.delete(`${hash}:${nonce}:${index}`)) deleted++;
            }
            return deleted;
        },
        getIndex: async (fingerprint: string) =>
            indexes.find((item) => item.fingerprint === fingerprint)?.entry,
        isDirectoryReferenced: async (hash: string) =>
            indexes.some((item) => item.entry.directoryHash === hash),
        putIndex: async (fingerprint: string, entry: FakeIndexEntry) => {
            indexes.push({ fingerprint, entry });
        },
    };
}

/// GCAD geometry keys and entity IDs must be decimal u64; the tests derive stable values from the part index.
function numericGeometryKey(partIndex: number): string {
    return String(partIndex + 1);
}

/// A valid document containing one part; the mock writer does not parse the bytes, but encoding still runs.
function incrementalBuilder(): AssemblyPartBuilder {
    return {
        build: (_node, part): GingerDocument => {
            const index = Number(part.id.slice(1));
            const key = numericGeometryKey(index);
            return {
                materials: [],
                meshes: [{ key, vertices: [], indices: [], faceOfTriangle: [] }],
                lineMeshes: [],
                instances: [
                    {
                        entityId: String(1000 + index),
                        mesh: key,
                        transform: [],
                        materialId: 0,
                        flags: 0,
                    },
                ],
                lineInstances: [],
            };
        },
        commit: () => {},
    };
}

function testGeometryKey(_node: unknown, part: AssemblyPart): string {
    return numericGeometryKey(Number(part.id.slice(1)));
}

function immediateLoader(): IAssemblyMeshLoader {
    return {
        workerPoolSize: 1,
        load: async (part: AssemblyPart) => loadResult(part),
        dispose: () => {},
    } as IAssemblyMeshLoader;
}

function incrementalPartsFixture(count: number) {
    const document = new TestDocument();
    const parts = Array.from(
        { length: count },
        (_, index) =>
            new AssemblyPart({
                id: `p${index}`,
                brep: `p${index}`,
                bounds: [index * 2, 0, 0, index * 2 + 1, 1, 1],
            }),
    );
    const node = new AssemblyNode({
        document,
        name: "assembly",
        parts,
        instances: parts.map((part, index) => new AssemblyInstance({ id: `i${index}`, partId: part.id })),
    });
    return { document, node, parts };
}

function injectIncremental(
    controller: AssemblyStreamController,
    plan: FakePartsPlan,
    writer: FakePartsWriter,
    cache: ReturnType<typeof fakeIncrementalCache>,
    extra: object = {},
): void {
    Object.assign(controller as unknown as object, {
        createPartsPlan: () => plan,
        // Matching the real factory: hand the CadIdMap sink to the fake writer before the first append.
        createPartsWriter: (
            _plan: unknown,
            _edges: boolean,
            _budget: number,
            onCadIdFragment?: (fragment: string) => void,
            onMetadataFragment?: (fragment: string) => void,
        ) => {
            if (onMetadataFragment && writer.setMetadataSink) {
                writer.setMetadataSink(onMetadataFragment);
            } else if (onCadIdFragment) {
                writer.setCadIdSink?.(onCadIdFragment);
            }
            return writer;
        },
        cache,
        ...extra,
    });
}

/// Builds a GCAD document with a single surface part using the given geometry key function; the key
/// function is usually backed by `GingerIdMap`, so keys are allocated in the order build is called.
function idMapBuilder(
    geometryKey: (node: AssemblyNode, part: AssemblyPart, line: boolean) => string,
): AssemblyPartBuilder {
    return {
        build: (node, part): GingerDocument => {
            const surface = geometryKey(node, part, false);
            geometryKey(node, part, true);
            return {
                materials: [],
                meshes: [{ key: surface, vertices: [], indices: [], faceOfTriangle: [] }],
                lineMeshes: [],
                instances: [
                    {
                        entityId: String(1000 + Number(surface)),
                        mesh: surface,
                        transform: [],
                        materialId: 0,
                        flags: 0,
                    },
                ],
                lineInstances: [],
            };
        },
        commit: () => {},
    };
}

/// An empty valid GingerDocument, used only for GCAD encoding on the batch path; the injected exporter
/// ignores the bytes.
function emptyScene(): GingerDocument {
    return { materials: [], meshes: [], lineMeshes: [], instances: [], lineInstances: [] };
}

function snapshotOf(
    controller: AssemblyStreamController,
    nodes: readonly AssemblyNode[],
    includeEdges = true,
    flagsByNode: ReadonlyMap<string, number> = new Map(),
) {
    return controller.snapshotDirectoryInputs(nodes, includeEdges, flagsByNode);
}

function fingerprintOf(controller: AssemblyStreamController, node: AssemblyNode): Promise<string> {
    return (
        controller as unknown as {
            fingerprint(
                nodes: unknown[],
                chunkBytes: number,
                budget: number,
                extras: unknown,
            ): Promise<string>;
        }
    ).fingerprint([node], 1024, 1, snapshotOf(controller, [node]));
}

describe("AssemblyStreamController incremental writer", () => {
    test("consumes parts in plan order with bounded concurrency even when loads complete out of order", async () => {
        const { document, node } = incrementalPartsFixture(6);
        const loader = new ControlledLoader();
        const events: string[] = [];
        const plan = new FakePartsPlan([5, 4, 3, 2, 1, 0]);
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events);
        const cache = fakeIncrementalCache(events);
        const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
        injectIncremental(controller, plan, writer, cache);

        const pendingDirectory = controller.createDirectoryIncremental(
            [node],
            1024,
            1,
            incrementalBuilder(),
            snapshotOf(controller, [node]),
        );
        await waitFor(() => loader.started.length >= 4);
        expect(loader.started).toEqual(["p5", "p4", "p3", "p2"]);
        expect(loader.maxInFlight).toBe(4);

        // Completing in reverse: the last-started request resolves first, yet consumption must still
        // follow plan order.
        while (loader.pending.length > 0 || loader.started.length < 6) {
            loader.pending.pop()?.resolve();
            await flush();
        }
        const directory = await pendingDirectory;

        expect(writer.appended).toEqual([5, 4, 3, 2, 1, 0]);
        expect(loader.maxInFlight).toBeLessThanOrEqual(4);
        expect(directory.totalChunks).toBe(6);
        expect(directory.parts.every((entry) => entry.chunks.length === 1)).toBe(true);
    });

    test("stops scheduling new parts after the first load failure", async () => {
        const { document, node } = incrementalPartsFixture(6);
        const loader = new ControlledLoader();
        const events: string[] = [];
        const plan = new FakePartsPlan([0, 1, 2, 3, 4, 5]);
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events);
        const cache = fakeIncrementalCache(events);
        const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
        injectIncremental(controller, plan, writer, cache);
        const failure = new Error("Meshing failed");
        const outcome = controller
            .createDirectoryIncremental([node], 1024, 1, incrementalBuilder(), snapshotOf(controller, [node]))
            .then(
                () => undefined,
                (error) => error,
            );
        await waitFor(() => loader.started.length >= 4);
        expect(loader.started).toHaveLength(4);

        // Reject a later part first, then let the first part through; no new parts are claimed after the
        // failure is flagged.
        loader.pending[1].reject(failure);
        loader.pending[0].resolve();
        await flush();
        loader.pending[2].resolve();
        loader.pending[3].resolve();

        expect(await outcome).toBe(failure);
        expect(loader.started).toHaveLength(4);
        expect(writer.appended).toEqual([0]);
        expect(node.meshFor("p0")).toBeUndefined();
    });

    test("persists each chunk immediately under the fingerprint and writes the index once", async () => {
        const { document, node } = incrementalPartsFixture(3);
        const events: string[] = [];
        const plan = new FakePartsPlan([2, 0, 1]);
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events);
        const cache = fakeIncrementalCache(events);
        const loader = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => loadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
        injectIncremental(controller, plan, writer, cache);
        const fingerprint = await fingerprintOf(controller, node);

        const directory = await controller.createDirectoryIncremental(
            [node],
            1024,
            1,
            incrementalBuilder(),
            snapshotOf(controller, [node]),
        );

        // Real writer timing: append returns only the previous chunk, chunk 0 lands when the second
        // part is appended, and finish returns the last chunk; every sealed chunk is put immediately
        // during the append phase.
        expect(events).toEqual(["append:2", "append:0", "put:0", "append:1", "put:1", "finish", "put:2"]);
        expect(events.indexOf("put:0")).toBeLessThan(events.indexOf("finish"));
        expect(cache.chunks.has(`${fingerprint}:0`)).toBe(true);
        expect(cache.indexes).toHaveLength(1);
        expect(cache.indexes[0].fingerprint).toBe(fingerprint);
        expect(cache.indexes[0].entry.directoryHash).toBe(fingerprint);
        // firstChunk is set during the append phase (the second part), not after finish.
        expect(Array.from(directory.firstChunk)).toEqual([1]);
        expect(directory.hash).toBe(fingerprint);
        const stats = controller.stats();
        expect(stats.directoryWriter).toBe("incremental");
        expect(stats.directoryChunkWrites).toBe(3);
        expect(stats.directoryExports).toBe(1);
        expect(stats.directoryCacheWrites).toBe(1);
        // The incremental directory also carries stable CAD IDs: one entity per appended part.
        expect(stats.directoryCadIdEntities).toBe(3);
        // A non-spilling fake emits no fragments.
        expect(stats.directoryCadIdFragments).toBe(0);
        expect(stats.directoryCadIdFragmentBytes).toBe(0);
        // The success path does not trigger orphan cleanup; the exact events assertion contains
        // no delete either.
        expect(stats.directoryOrphanChunksDeleted).toBe(0);
        expect(stats.writerPeakRetainedChunkPayloadBytes).toBe(1);
        expect(stats.writerPeakRetainedChunkReservedBytes).toBe(2);
    });

    test("the manifest header contains the complete cadIds after merging spilled CadIdMap fragments", async () => {
        const { document, node } = incrementalPartsFixture(3);
        const events: string[] = [];
        const plan = new FakePartsPlan([2, 0, 1]);
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events, {
            spillCadIds: true,
        });
        const cache = fakeIncrementalCache(events);
        const loader = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => loadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
        injectIncremental(controller, plan, writer, cache);

        const directory = await controller.createDirectoryIncremental(
            [node],
            1024,
            1,
            incrementalBuilder(),
            snapshotOf(controller, [node]),
        );

        const stats = controller.stats();
        expect(stats.directoryCadIdEntities).toBe(3);
        expect(stats.directoryCadIdFragments).toBe(3);
        expect(stats.directoryCadIdFragmentBytes).toBeGreaterThan(0);
        const entry = cache.indexes[0].entry;
        expect(Array.from(entry.manifest)).toEqual(Array.from(directory.manifest));
        const manifest = JSON.parse(new TextDecoder().decode(entry.manifest));
        expect(Object.keys(manifest.cadIds.entities)).toHaveLength(3);
        expect(Object.keys(manifest.cadIds.instanceEntities)).toHaveLength(3);
        expect(Object.keys(manifest.cadIds.meshes)).toHaveLength(3);
    });

    test("a duplicate key in spilled CadIdMap fragments fails without writing the index", async () => {
        const { document, node } = incrementalPartsFixture(1);
        const events: string[] = [];
        const plan = new FakePartsPlan([0]);
        const duplicate = fakeCadIdFragment(0, 0, "mesh-a");
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events, {
            spillFragments: [duplicate, duplicate],
        });
        const cache = fakeIncrementalCache(events);
        const loader = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => loadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
        injectIncremental(controller, plan, writer, cache);

        await expect(
            controller.createDirectoryIncremental(
                [node],
                1024,
                1,
                incrementalBuilder(),
                snapshotOf(controller, [node]),
            ),
        ).rejects.toThrow("Duplicate key");
        expect(cache.indexes).toHaveLength(0);
        // The merge failure happens after persistChunks; the failure path must clean up the chunks
        // written this round.
        expect(events.some((event) => event.startsWith("delete:"))).toBe(true);
        expect(cache.chunks.size).toBe(0);
    });

    test("a persisted full metadata fragment is assembled into the complete manifest and the IndexedDB fragments are cleaned up", async () => {
        const { document, node } = incrementalPartsFixture(3);
        const events: string[] = [];
        const plan = new FakePartsPlan([2, 0, 1]);
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events, {
            spillMetadata: true,
        });
        const cache = fakeIncrementalCache(events);
        const loader = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => loadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
        injectIncremental(controller, plan, writer, cache);

        const directory = await controller.createDirectoryIncremental(
            [node],
            1024,
            1,
            incrementalBuilder(),
            snapshotOf(controller, [node]),
        );

        const stats = controller.stats();
        expect(stats.directoryMetadataFragments).toBe(3);
        expect(stats.directoryMetadataFragmentBytes).toBeGreaterThan(0);
        expect(stats.directoryCadIdFragments).toBe(3);
        expect(stats.directoryCadIdEntities).toBe(3);
        expect(events).toContain("meta:0");
        // After a successful assembly the IndexedDB metadata fragments should be deleted.
        expect(cache.metadata.size).toBe(0);
        expect(events.some((event) => event.startsWith("delete-meta:"))).toBe(true);
        const entry = cache.indexes[0].entry;
        expect(Array.from(entry.manifest)).toEqual(Array.from(directory.manifest));
        const manifest = JSON.parse(new TextDecoder().decode(entry.manifest));
        expect(manifest.instances).toHaveLength(3);
        expect(Object.keys(manifest.meshEntries)).toHaveLength(3);
        expect(Object.keys(manifest.cadIds.entities)).toHaveLength(3);
        expect(Object.keys(manifest.cadIds.meshes)).toHaveLength(3);
    });

    test("a duplicate mesh key in full metadata fragments fails and cleans up the fragments and chunks", async () => {
        const { document, node } = incrementalPartsFixture(2);
        const events: string[] = [];
        const plan = new FakePartsPlan([0, 1]);
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events, {
            spillMetadata: true,
            metadataMeshKey: "same-mesh",
        });
        const cache = fakeIncrementalCache(events);
        const loader = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => loadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
        injectIncremental(controller, plan, writer, cache);

        await expect(
            controller.createDirectoryIncremental(
                [node],
                1024,
                1,
                incrementalBuilder(),
                snapshotOf(controller, [node]),
            ),
        ).rejects.toThrow(/Duplicate key .*meshEntries/);
        expect(cache.indexes).toHaveLength(0);
        expect(cache.metadata.size).toBe(0);
        expect(cache.chunks.size).toBe(0);
        expect(events.some((event) => event.startsWith("delete-meta:"))).toBe(true);
    });

    test("while another same-hash build is in flight, a successful cleanup skips metadata fragments and the last build to finish cleans them up", async () => {
        const { document, node } = incrementalPartsFixture(2);
        const events: string[] = [];
        const cache = fakeIncrementalCache(events);

        // Build A: the first part completes and writes meta:0, while the second stays pending, simulating
        // an in-flight build.
        const loaderA = new ControlledLoader();
        const writerA = new FakePartsWriter((partId) => numericGeometryKey(partId), events, {
            spillMetadata: true,
        });
        const controllerA = new AssemblyStreamController(document, loaderA, testGeometryKey, () => {});
        injectIncremental(controllerA, new FakePartsPlan([0, 1]), writerA, cache);
        const pendingA = controllerA.createDirectoryIncremental(
            [node],
            1024,
            1,
            incrementalBuilder(),
            snapshotOf(controllerA, [node]),
        );
        await waitFor(() => loaderA.started.length >= 2);
        loaderA.pending[0].resolve();
        await waitFor(() => cache.metadata.size > 0);

        // Build B: completes successfully with the same fingerprint; A is still in flight, so B's successful
        // cleanup must skip the metadata fragments.
        const loaderB = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => loadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const writerB = new FakePartsWriter((partId) => numericGeometryKey(partId), events, {
            spillMetadata: true,
        });
        const controllerB = new AssemblyStreamController(document, loaderB, testGeometryKey, () => {});
        injectIncremental(controllerB, new FakePartsPlan([0, 1]), writerB, cache);
        await controllerB.createDirectoryIncremental(
            [node],
            1024,
            1,
            incrementalBuilder(),
            snapshotOf(controllerB, [node]),
        );
        expect(cache.metadata.size).toBeGreaterThan(0);

        // Once A finishes there are no other in-flight builds, so the last build cleans up
        // the metadata fragments.
        loaderA.pending[1].resolve();
        await pendingA;
        expect(cache.metadata.size).toBe(0);
    });

    test("assembling a single-part metadata fragment with 200k instances item by item does not hit the argument limit", () => {
        const count = 200_000;
        const header = new TextEncoder().encode(
            JSON.stringify({
                formatVersion: 3,
                geometries: [],
                chunks: [],
                meshEntries: {},
                stats: { renderInstances: count },
            }),
        );
        const fragment = JSON.stringify({ instances: Array.from({ length: count }, () => ({})) });
        const merged = assembleMetadataManifest(header, [fragment]);
        const manifest = JSON.parse(new TextDecoder().decode(merged));
        expect(manifest.instances).toHaveLength(count);
    });

    test("when A fails after B has published its index, only A's nonce is cleared and metadata ends at 0", async () => {
        const { document, node } = incrementalPartsFixture(2);
        const events: string[] = [];
        const cache = fakeIncrementalCache(events);

        const loaderB = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => loadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const writerB = new FakePartsWriter((partId) => numericGeometryKey(partId), events, {
            spillMetadata: true,
        });
        const controllerB = new AssemblyStreamController(document, loaderB, testGeometryKey, () => {});
        injectIncremental(controllerB, new FakePartsPlan([0, 1]), writerB, cache);
        await controllerB.createDirectoryIncremental(
            [node],
            1024,
            1,
            incrementalBuilder(),
            snapshotOf(controllerB, [node]),
        );

        const loaderA = new ControlledLoader();
        const writerA = new FakePartsWriter((partId) => numericGeometryKey(partId), events, {
            spillMetadata: true,
        });
        const controllerA = new AssemblyStreamController(document, loaderA, testGeometryKey, () => {});
        injectIncremental(controllerA, new FakePartsPlan([0, 1]), writerA, cache);
        const pendingA = controllerA.createDirectoryIncremental(
            [node],
            1024,
            1,
            incrementalBuilder(),
            snapshotOf(controllerA, [node]),
        );
        await waitFor(() => loaderA.started.length >= 2);
        loaderA.pending[0].resolve();
        await waitFor(() => cache.metadata.size > 0);
        loaderA.pending[1].reject(new Error("A second part failed"));
        await expect(pendingA).rejects.toThrow("A second part failed");
        expect(cache.metadata.size).toBe(0);
    });

    test("rebuilding after activation with the same input uses a new nonce and leaves no metadata behind", async () => {
        const { document, node } = incrementalPartsFixture(1);
        const events: string[] = [];
        const cache = fakeIncrementalCache(events);
        const run = async () => {
            const loader = {
                workerPoolSize: 1,
                load: async (part: AssemblyPart) => loadResult(part),
                dispose: () => {},
            } as IAssemblyMeshLoader;
            const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events, {
                spillMetadata: true,
            });
            const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
            injectIncremental(controller, new FakePartsPlan([0]), writer, cache);
            await controller.createDirectoryIncremental(
                [node],
                1024,
                1,
                incrementalBuilder(),
                snapshotOf(controller, [node]),
            );
        };
        await run();
        await run();
        expect(cache.metadata.size).toBe(0);
        expect(events.filter((event) => event.startsWith("delete-meta:"))).toHaveLength(2);
    });

    test("uses the start-of-build transform/flags snapshot even when the node changes mid-build", async () => {
        const document = new TestDocument();
        const parts = ["a", "b"].map((id) => new AssemblyPart({ id, brep: id, bounds: [0, 0, 0, 1, 1, 1] }));
        const node = new AssemblyNode({
            document,
            name: "assembly",
            parts,
            instances: parts.map((part, index) => new AssemblyInstance({ id: `i${index}`, partId: part.id })),
        });
        const visual = new GingerVisualObject(node, () => {});
        const ids = new GingerIdMap();
        const adapter = new SceneAdapter(document, ids);
        const loads: { part: AssemblyPart; resolve(): void }[] = [];
        const loader = {
            workerPoolSize: 1,
            load: (part: AssemblyPart) =>
                new Promise<AssemblyMeshLoadResult>((resolve) => {
                    loads.push({ part, resolve: () => resolve(faceLoadResult(part)) });
                }),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const events: string[] = [];
        const plan = new FakePartsPlan([0, 1]);
        const writer = new FakePartsWriter(
            (partId) => adapter.assemblyGeometryKey(node, parts[partId], false),
            events,
            { finishSealsOpenChunk: true },
        );
        const cache = fakeIncrementalCache(events);
        const controller = new AssemblyStreamController(
            document,
            loader,
            (n, part, line) => adapter.assemblyGeometryKey(n, part, line),
            () => {},
        );
        injectIncremental(controller, plan, writer, cache);

        const snapshot = controller.snapshotDirectoryInputs(
            [node],
            false,
            new Map([[node.id, visual.flags]]),
        );
        const inner = adapter.prepareAssemblyParts([visual], false, snapshot);
        const captured: GingerDocument[] = [];
        const builder: AssemblyPartBuilder = {
            build: (n, part) => {
                const built = inner.build(n, part);
                captured.push(built);
                return built;
            },
            commit: () => inner.commit(),
            abort: () => inner.abort?.(),
        };
        const pendingDirectory = controller.createDirectoryIncremental([node], 1024, 1, builder, snapshot);
        await waitFor(() => loads.length >= 2);

        // Change the node's world transform and visibility after the first part is built; the second part
        // must still use the snapshot.
        loads[0].resolve();
        await waitFor(() => writer.appended.length === 1);
        node.transform = Matrix4.fromTranslation(100, 0, 0);
        visual.visible = false;
        loads[1].resolve();
        await pendingDirectory;

        expect(captured).toHaveLength(2);
        for (const built of captured) {
            expect(built.instances).toHaveLength(1);
            // At snapshot time both the node and its instances are at the origin, visible and unlocked.
            expect(built.instances[0].transform.slice(12, 15)).toEqual([0, 0, 0]);
            expect(built.instances[0].flags).toBe(0);
        }
        // The live state really has changed during the build, so the assertions above come from the snapshot
        // rather than live state.
        expect(node.worldTransform().toArray().slice(12, 15)).toEqual([100, 0, 0]);
        expect(visual.flags).toBe(1 << 4);
    });

    test("releases consumed meshes, frees the writer on failure and not after success", async () => {
        const { document, node } = incrementalPartsFixture(3);
        const counts: { freed: number } = { freed: 0 };
        const loader = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => loadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const plan = new FakePartsPlan([0, 1, 2]);
        const writer = Object.assign(new FakePartsWriter((partId) => numericGeometryKey(partId), []), {
            free: () => counts.freed++,
        });
        const cache = fakeIncrementalCache([]);
        const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
        injectIncremental(controller, plan, writer, cache);

        const directory = await controller.createDirectoryIncremental(
            [node],
            1024,
            1,
            incrementalBuilder(),
            snapshotOf(controller, [node]),
        );
        expect(directory.totalChunks).toBe(3);
        // Each part is evicted right after it is appended, not kept until the build ends.
        expect(node.residentPartIds()).toEqual([]);
        // finish consumed the writer successfully, so it must not be freed again.
        expect(counts.freed).toBe(0);

        // Failure path: a load failure frees the wasm writer.
        const failingLoader = {
            workerPoolSize: 1,
            load: async () => {
                throw new Error("Meshing failed");
            },
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const failingWriter = Object.assign(new FakePartsWriter((partId) => numericGeometryKey(partId), []), {
            free: () => counts.freed++,
        });
        const failingController = new AssemblyStreamController(
            document,
            failingLoader,
            testGeometryKey,
            () => {},
        );
        injectIncremental(
            failingController,
            new FakePartsPlan([0, 1, 2]),
            failingWriter,
            fakeIncrementalCache([]),
        );
        await expect(
            failingController.createDirectoryIncremental(
                [node],
                1024,
                1,
                incrementalBuilder(),
                snapshotOf(failingController, [node]),
            ),
        ).rejects.toThrow("Meshing failed");
        expect(counts.freed).toBe(1);
    });

    test("finish-sealed chunk sets firstChunk and counts the final write", async () => {
        const { document, node } = incrementalPartsFixture(1);
        const events: string[] = [];
        const loader = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => loadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events, {
            finishSealsOpenChunk: true,
        });
        const cache = fakeIncrementalCache(events);
        const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
        injectIncremental(controller, new FakePartsPlan([0]), writer, cache);

        const directory = await controller.createDirectoryIncremental(
            [node],
            1024,
            1,
            incrementalBuilder(),
            snapshotOf(controller, [node]),
        );

        // append does not seal, so finish returns the first chunk; both firstChunk and the write count
        // come from finish.
        expect(events).toEqual(["append:0", "finish", "put:0"]);
        expect(Array.from(directory.firstChunk)).toEqual([1]);
        const stats = controller.stats();
        expect(stats.directoryChunkWrites).toBe(1);
        expect(stats.directoryWriteMs).toBeGreaterThanOrEqual(0);
    });

    test("skips parts without instances while keeping partId contiguous", async () => {
        const document = new TestDocument();
        const parts = ["p0", "p1", "p2"].map(
            (id) => new AssemblyPart({ id, brep: id, bounds: [0, 0, 0, 1, 1, 1] }),
        );
        const node = new AssemblyNode({
            document,
            name: "assembly",
            parts,
            // Part p1 has no instances: it takes no part in the directory and occupies no partId.
            instances: [
                new AssemblyInstance({ id: "a0", partId: "p0" }),
                new AssemblyInstance({ id: "c0", partId: "p2" }),
            ],
        });
        const events: string[] = [];
        // The controller derives geometry keys from part.id (p0→1, p2→3);
        // the writer supplies the same keys in partId order.
        const writer = new FakePartsWriter((partId) => (partId === 0 ? "1" : "3"), events);
        const loader = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => loadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
        injectIncremental(controller, new FakePartsPlan([1, 0]), writer, fakeIncrementalCache(events));

        const directory = await controller.createDirectoryIncremental(
            [node],
            1024,
            1,
            keyedBuilder(
                new Map([
                    ["p0", "1"],
                    ["p2", "3"],
                ]),
            ),
            snapshotOf(controller, [node]),
        );

        // The plan order is the reverse of the entries order, but partId only covers the instantiated p0/p2
        // and stays contiguous.
        expect(writer.appended).toEqual([1, 0]);
        expect(directory.parts.find((entry) => entry.part.id === "p1")?.chunks).toEqual([]);
        // p2 (partId 1) is consumed before p0 (partId 0), and chunk ownership follows the consumption order.
        expect(directory.parts.find((entry) => entry.part.id === "p2")?.chunks).toEqual([0]);
        expect(directory.parts.find((entry) => entry.part.id === "p0")?.chunks).toEqual([1]);
    });

    test("rejects a part with instances but no faces or lines without writing the directory index", async () => {
        const { document, node } = incrementalPartsFixture(2);
        const events: string[] = [];
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events);
        const loader = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => loadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
        const cache = fakeIncrementalCache(events);
        injectIncremental(controller, new FakePartsPlan([0, 1]), writer, cache);

        await expect(
            controller.createDirectoryIncremental(
                [node],
                1024,
                1,
                {
                    build: (): GingerDocument => ({
                        materials: [],
                        meshes: [],
                        lineMeshes: [],
                        instances: [],
                        lineInstances: [],
                    }),
                    commit: () => {},
                },
                snapshotOf(controller, [node]),
            ),
        ).rejects.toThrow("has no faces or edges");
        // On failure the directory index is not written, so the currently active directory is not polluted.
        expect(cache.indexes).toHaveLength(0);
        expect(controller.stats().directoryCacheWrites).toBe(0);
    });

    test("strictly rejects a missing shapes record for an expected part", () => {
        const { document, node, parts } = incrementalPartsFixture(2);
        const controller = new AssemblyStreamController(
            document,
            { workerPoolSize: 1, load: async () => loadResult(parts[0]), dispose: () => {} },
            testGeometryKey,
            () => {},
        );
        const manifest = {
            formatVersion: 3,
            geometries: [{ chunk_id: 0 }],
            chunks: [{ id: 0, byteLength: 1 }],
            meshEntries: { "1": { geometry_ids: [0] } },
        };
        const expectedParts = new Set([`${node.id}:p0`, `${node.id}:p1`]);
        const shapes = new Map([[`${node.id}:p0`, { faces: true, edges: false }]]);
        const invoke = (
            controller as unknown as {
                directoryParts(
                    nodes: unknown[],
                    manifest: unknown,
                    strict: boolean,
                    shapes: unknown,
                    expectedParts: unknown,
                ): unknown;
            }
        ).directoryParts.bind(controller);
        expect(() => invoke([node], manifest, true, shapes, expectedParts)).toThrow(
            "missing the geometry record",
        );
    });

    test("persists build-order geometry keys so a fresh idMap reuses the same per-part chunks", async () => {
        const { document, node, parts } = incrementalPartsFixture(3);
        // Build-time idMap: plan order [2,0,1] (simulating Morton), with keys allocated in that order.
        const buildIds = new GingerIdMap();
        const buildKey = (n: AssemblyNode, part: AssemblyPart, line: boolean) =>
            line ? buildIds.assemblyLineGeometry(n, part) : buildIds.assemblyGeometry(n, part);
        const events: string[] = [];
        const loader = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => loadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const writer = new FakePartsWriter((partId) => buildKey(node, parts[partId], false), events);
        const cache = fakeIncrementalCache(events);
        const controller = new AssemblyStreamController(document, loader, buildKey, () => {});
        injectIncremental(controller, new FakePartsPlan([2, 0, 1]), writer, cache);

        const directory = await controller.createDirectoryIncremental(
            [node],
            1024,
            1,
            idMapBuilder(buildKey),
            snapshotOf(controller, [node]),
        );
        const buildChunks = new Map(
            parts.map((part) => [
                `${node.id}:${part.id}`,
                directory.parts.find((entry) => entry.part === part)!.chunks,
            ]),
        );
        // Build order determines the keys: p2→1/2, p0→3/4, p1→5/6;
        // recomputing in document order would give a different mapping.
        expect(cache.indexes).toHaveLength(1);
        const persisted = cache.indexes[0].entry.partKeys!;
        expect(persisted[`${node.id}:p2`]).toEqual({ surface: "1", line: "2" });
        expect(persisted[`${node.id}:p0`]).toEqual({ surface: "3", line: "4" });
        expect(persisted[`${node.id}:p1`]).toEqual({ surface: "5", line: "6" });

        // A fresh session: the new idMap/controller reuses the directory relying only on the partKeys
        // in the index.
        const freshIds = new GingerIdMap();
        const freshKey = (n: AssemblyNode, part: AssemblyPart, line: boolean) =>
            line ? freshIds.assemblyLineGeometry(n, part) : freshIds.assemblyGeometry(n, part);
        const fresh = new AssemblyStreamController(document, loader, freshKey, () => {});
        injectIncremental(fresh, new FakePartsPlan([0, 1, 2]), new FakePartsWriter(() => "999", []), cache);
        const reused = await fresh.reuseDirectory([node], 1024, 1);
        expect(reused).toBeDefined();
        for (const part of parts) {
            expect(reused!.parts.find((entry) => entry.part === part)!.chunks).toEqual(
                buildChunks.get(`${node.id}:${part.id}`),
            );
        }
    });

    test("batch directory persists build-order keys so a fresh idMap maps parts to the same chunks", async () => {
        const { document, node, parts } = incrementalPartsFixture(3);
        // Simulate buildScene allocating geometry keys in instance order [2,0,1] while the document parts
        // order is [p0,p1,p2].
        const sceneIds = new GingerIdMap();
        const sceneKey = (n: AssemblyNode, part: AssemblyPart, line: boolean) =>
            line ? sceneIds.assemblyLineGeometry(n, part) : sceneIds.assemblyGeometry(n, part);
        const order = [2, 0, 1];
        const exportDirectory = () => {
            const meshEntries: Record<string, { geometry_ids: number[] }> = {};
            const chunks = order.map((partIndex, position) => {
                meshEntries[sceneKey(node, parts[partIndex], false)] = { geometry_ids: [position] };
                return { id: position, byteLength: 1 };
            });
            const manifest = new TextEncoder().encode(
                JSON.stringify({
                    formatVersion: 3,
                    geometries: chunks.map((chunk) => ({ chunk_id: chunk.id })),
                    chunks,
                    meshEntries,
                }),
            );
            return { manifest, chunks: order.map(() => new Uint8Array([1])) };
        };
        const loader = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => loadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const cache = fakeIncrementalCache([]);
        const controller = new AssemblyStreamController(document, loader, sceneKey, () => {});
        injectIncremental(
            controller,
            new FakePartsPlan([0, 1, 2]),
            new FakePartsWriter(() => "", []),
            cache,
            {
                exportDirectory,
            },
        );
        await controller.prepare([node]);
        const directory = await controller.createDirectory(emptyScene(), [node], 1024, 1);
        const buildChunks = new Map(
            parts.map((part) => [
                `${node.id}:${part.id}`,
                directory.parts.find((entry) => entry.part === part)!.chunks,
            ]),
        );
        expect(cache.indexes).toHaveLength(1);
        const persisted = cache.indexes[0].entry.partKeys!;
        // Surface keys are allocated in instance order [2,0,1] as p2→1, p0→2, p1→3;
        // the line keys are then filled in document order.
        expect(persisted[`${node.id}:p0`]).toEqual({ surface: "2", line: "4" });
        expect(persisted[`${node.id}:p2`]).toEqual({ surface: "1", line: "6" });
        // This differs from what a fresh session recomputing in document order would get
        // (p0→1/2, p1→3/4, p2→5/6).
        expect(persisted[`${node.id}:p0`].surface).not.toBe("1");

        const freshIds = new GingerIdMap();
        const freshKey = (n: AssemblyNode, part: AssemblyPart, line: boolean) =>
            line ? freshIds.assemblyLineGeometry(n, part) : freshIds.assemblyGeometry(n, part);
        const fresh = new AssemblyStreamController(document, loader, freshKey, () => {});
        injectIncremental(fresh, new FakePartsPlan([0, 1, 2]), new FakePartsWriter(() => "", []), cache);
        const reused = await fresh.reuseDirectory([node], 1024, 1);
        expect(reused).toBeDefined();
        for (const part of parts) {
            expect(reused!.parts.find((entry) => entry.part === part)!.chunks).toEqual(
                buildChunks.get(`${node.id}:${part.id}`),
            );
        }
    });

    test("batch create recomputes the fingerprint instead of reusing a stale reuse fingerprint", async () => {
        const { document, node, parts } = incrementalPartsFixture(2);
        const material = new Material({ document, id: "paint", name: "paint", color: 0xff0000 });
        document.modelManager.materials.push(material);
        const ids = new GingerIdMap();
        const key = (n: AssemblyNode, part: AssemblyPart, line: boolean) =>
            line ? ids.assemblyLineGeometry(n, part) : ids.assemblyGeometry(n, part);
        const exportDirectory = () => {
            const meshEntries: Record<string, { geometry_ids: number[] }> = {};
            const chunks = parts.map((part, position) => {
                meshEntries[key(node, part, false)] = { geometry_ids: [position] };
                return { id: position, byteLength: 1 };
            });
            return {
                manifest: new TextEncoder().encode(
                    JSON.stringify({
                        formatVersion: 3,
                        geometries: chunks.map((chunk) => ({ chunk_id: chunk.id })),
                        chunks,
                        meshEntries,
                    }),
                ),
                chunks: parts.map(() => new Uint8Array([1])),
            };
        };
        const loader = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => loadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const cache = fakeIncrementalCache([]);
        const controller = new AssemblyStreamController(document, loader, key, () => {});
        injectIncremental(controller, new FakePartsPlan([0, 1]), new FakePartsWriter(() => "", []), cache, {
            exportDirectory,
        });
        const fingerprintOfNow = () =>
            (
                controller as unknown as {
                    fingerprint(nodes: unknown[], chunkBytes: number, budget: number): Promise<string>;
                }
            ).fingerprint([node], 1024, 1);

        await controller.prepare([node]);
        await controller.createDirectory(emptyScene(), [node], 1024, 1);
        const firstFingerprint = cache.indexes[0].fingerprint;
        expect(await controller.reuseDirectory([node], 1024, 1)).toBeDefined();

        // Change the material after the reuse and then trigger a batch create: the index must write the new
        // fingerprint, not the stale one from the reuse.
        material.color = 0x00ff00;
        await controller.prepare([node]);
        await controller.createDirectory(emptyScene(), [node], 1024, 1);
        const latest = cache.indexes[cache.indexes.length - 1];
        expect(latest.fingerprint).not.toBe(firstFingerprint);
        expect(latest.fingerprint).toBe(await fingerprintOfNow());
    });

    test("cancel midway frees the writer and writes no directory index", async () => {
        const { document, node } = incrementalPartsFixture(3);
        const loader = new ControlledLoader();
        let freed = 0;
        const writer = Object.assign(new FakePartsWriter((partId) => numericGeometryKey(partId), []), {
            free: () => freed++,
        });
        const cache = fakeIncrementalCache([]);
        const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
        injectIncremental(controller, new FakePartsPlan([0, 1, 2]), writer, cache);
        const pending = controller.createDirectoryIncremental(
            [node],
            1024,
            1,
            incrementalBuilder(),
            snapshotOf(controller, [node]),
            // After the first part is appended, the cancellation check at the top of the next
            // loop iteration hits.
            () => writer.appended.length >= 1,
        );
        await waitFor(() => loader.started.length >= 1);
        loader.pending.shift()?.resolve();

        await expect(pending).rejects.toThrow("cancelled");
        // The unfinished writer must be freed; cancellation writes no index and does not
        // activate the directory.
        expect(freed).toBe(1);
        expect(cache.indexes).toHaveLength(0);
        expect(controller.stats().totalChunks).toBe(0);
    });
});

describe("AssemblyStreamController incremental geometry budget and orphan chunk cleanup", () => {
    test("converts geometryBudgetMiB to bytes and hands them to the incremental writer", async () => {
        const { document, node } = incrementalPartsFixture(1);
        const events: string[] = [];
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events);
        const cache = fakeIncrementalCache(events);
        const controller = new AssemblyStreamController(
            document,
            immediateLoader(),
            testGeometryKey,
            () => {},
        );
        const budgetCalls: number[] = [];
        injectIncremental(controller, new FakePartsPlan([0]), writer, cache, {
            createPartsWriter: (_plan: unknown, _edges: boolean, bytes: number) => {
                budgetCalls.push(bytes);
                // Matching the real factory: after construction, set the budget bytes if the
                // writer supports it.
                writer.setGeometryBudgetBytes(bytes);
                return writer;
            },
        });

        await controller.createDirectoryIncremental(
            [node],
            1024,
            3,
            incrementalBuilder(),
            snapshotOf(controller, [node]),
        );

        expect(budgetCalls).toEqual([3 * 1024 * 1024]);
        expect(writer.budgetBytes).toBe(3 * 1024 * 1024);
    });

    test("a budget of 0 maps to the default 2048 MiB for the incremental writer, consistent with the batch entry point, rather than meaning unlimited", async () => {
        const { document, node } = incrementalPartsFixture(1);
        const events: string[] = [];
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events);
        const cache = fakeIncrementalCache(events);
        const controller = new AssemblyStreamController(
            document,
            immediateLoader(),
            testGeometryKey,
            () => {},
        );
        const budgetCalls: number[] = [];
        injectIncremental(controller, new FakePartsPlan([0]), writer, cache, {
            createPartsWriter: (_plan: unknown, _edges: boolean, bytes: number) => {
                budgetCalls.push(bytes);
                writer.setGeometryBudgetBytes(bytes);
                return writer;
            },
        });

        await controller.createDirectoryIncremental(
            [node],
            1024,
            0,
            incrementalBuilder(),
            snapshotOf(controller, [node]),
        );

        expect(DEFAULT_ASSEMBLY_GEOMETRY_BUDGET_MIB).toBe(2048);
        expect(budgetCalls).toEqual([DEFAULT_ASSEMBLY_GEOMETRY_BUDGET_MIB * 1024 * 1024]);
        expect(writer.budgetBytes).toBe(2048 * 1024 * 1024);
    });

    test("a throwing geometry-budget setter frees the constructed writer and rethrows the original error", () => {
        const { document } = incrementalPartsFixture(1);
        const controller = new AssemblyStreamController(
            document,
            immediateLoader(),
            testGeometryKey,
            () => {},
        );
        const failure = new Error("Budget setup failed");
        let freed = 0;
        const writer = Object.assign(new FakePartsWriter(() => "1", []), {
            setGeometryBudgetBytes: () => {
                throw failure;
            },
            free: () => {
                freed++;
            },
        });
        // Replace only the construction seam; createPartsWriter still runs the real budget-setting
        // and exception-release logic.
        Object.assign(controller as unknown as object, {
            newPartsWriter: () => writer,
        });
        const createPartsWriter = (
            controller as unknown as {
                createPartsWriter(plan: unknown, edges: boolean, bytes: number): unknown;
            }
        ).createPartsWriter.bind(controller);

        let caught: unknown;
        try {
            createPartsWriter(new FakePartsPlan([0]), false, 1024);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBe(failure);
        // The writer was constructed successfully, so a failed budget set must free its geometry pool, and
        // the error propagates unchanged.
        expect(freed).toBe(1);
    });

    test("a write failure cleans up only the chunks written this round and rethrows the original error", async () => {
        const { document, node } = incrementalPartsFixture(3);
        const events: string[] = [];
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events);
        const cache = fakeIncrementalCache(events);
        const controller = new AssemblyStreamController(
            document,
            immediateLoader(),
            testGeometryKey,
            () => {},
        );
        injectIncremental(controller, new FakePartsPlan([0, 1, 2]), writer, cache);
        const fingerprint = await fingerprintOf(controller, node);
        const put = cache.put;
        const failure = new Error("Disk write failed");
        cache.put = async (hash: string, chunkId: number, bytes: Uint8Array) => {
            // chunk 0 is already written; chunk 1 fails after being registered but before actually landing,
            // simulating a half record.
            if (chunkId === 1) throw failure;
            await put(hash, chunkId, bytes);
        };

        const outcome = await controller
            .createDirectoryIncremental([node], 1024, 1, incrementalBuilder(), snapshotOf(controller, [node]))
            .then(
                () => undefined,
                (error) => error,
            );

        expect(outcome).toBe(failure);
        expect(events).toContain(`delete:${fingerprint}:0,1`);
        expect(cache.chunks.size).toBe(0);
        // The failure path writes no directory index, and the original error is not replaced by
        // a cleanup exception.
        expect(cache.indexes).toHaveLength(0);
        expect(controller.stats().directoryOrphanChunksDeleted).toBe(2);
    });

    test("midway cancellation cleans up the written chunks and writes no index", async () => {
        const { document, node } = incrementalPartsFixture(3);
        const events: string[] = [];
        const loader = new ControlledLoader();
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events);
        const cache = fakeIncrementalCache(events);
        const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
        injectIncremental(controller, new FakePartsPlan([0, 1, 2]), writer, cache);
        const pending = controller.createDirectoryIncremental(
            [node],
            1024,
            1,
            incrementalBuilder(),
            snapshotOf(controller, [node]),
            // After the second part seals and writes chunk 0, the cancellation check at the top of the next
            // loop iteration hits.
            () => cache.chunks.size >= 1,
        );
        await waitFor(() => loader.started.length >= 3);
        loader.pending[0].resolve();
        loader.pending[1].resolve();

        await expect(pending).rejects.toThrow("cancelled");
        expect(events.some((event) => event.startsWith("delete:"))).toBe(true);
        expect(cache.chunks.size).toBe(0);
        expect(cache.indexes).toHaveLength(0);
        expect(controller.stats().directoryOrphanChunksDeleted).toBe(1);
    });

    test("deletes no chunks when the fingerprint already has a directory index", async () => {
        const { document, node } = incrementalPartsFixture(3);
        const events: string[] = [];
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events);
        const cache = fakeIncrementalCache(events);
        const controller = new AssemblyStreamController(
            document,
            immediateLoader(),
            testGeometryKey,
            () => {},
        );
        injectIncremental(controller, new FakePartsPlan([0, 1, 2]), writer, cache);
        const fingerprint = await fingerprintOf(controller, node);
        // The same input has a successfully built directory from before: the chunks this failure leaves
        // belong to a valid directory and must not be deleted.
        cache.indexes.push({
            fingerprint,
            entry: { directoryHash: fingerprint, manifest: new Uint8Array([1]) },
        });
        const put = cache.put;
        const failure = new Error("Disk write failed");
        cache.put = async (hash: string, chunkId: number, bytes: Uint8Array) => {
            if (chunkId === 1) throw failure;
            await put(hash, chunkId, bytes);
        };

        const outcome = await controller
            .createDirectoryIncremental([node], 1024, 1, incrementalBuilder(), snapshotOf(controller, [node]))
            .then(
                () => undefined,
                (error) => error,
            );

        expect(outcome).toBe(failure);
        expect(events.some((event) => event.startsWith("delete:"))).toBe(false);
        expect(cache.chunks.size).toBe(1);
        expect(controller.stats().directoryOrphanChunksDeleted).toBe(0);
    });

    test("treats a failed directory-index read as unknown and keeps the orphan chunks", async () => {
        const { document, node } = incrementalPartsFixture(3);
        const events: string[] = [];
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events);
        const cache = fakeIncrementalCache(events);
        const controller = new AssemblyStreamController(
            document,
            immediateLoader(),
            testGeometryKey,
            () => {},
        );
        injectIncremental(controller, new FakePartsPlan([0, 1, 2]), writer, cache);
        cache.isDirectoryReferenced = async () => {
            throw new Error("Index read failed");
        };
        const put = cache.put;
        const failure = new Error("Disk write failed");
        cache.put = async (hash: string, chunkId: number, bytes: Uint8Array) => {
            if (chunkId === 1) throw failure;
            await put(hash, chunkId, bytes);
        };

        const outcome = await controller
            .createDirectoryIncremental([node], 1024, 1, incrementalBuilder(), snapshotOf(controller, [node]))
            .then(
                () => undefined,
                (error) => error,
            );

        // When the index is unknown, leaving an orphan chunk is preferable to wrongly deleting a chunk that
        // may belong to a valid directory.
        expect(outcome).toBe(failure);
        expect(events.some((event) => event.startsWith("delete:"))).toBe(false);
        expect(controller.stats().directoryOrphanChunksDeleted).toBe(0);
    });

    test("a failure while another same-fingerprint build is in flight deletes no shared chunks, and the in-flight build still writes the index successfully", async () => {
        const { document, node } = incrementalPartsFixture(2);
        const events: string[] = [];
        // Both controllers share one fake storage/cache, simulating different documents on the same page
        // building the same fingerprint.
        const cache = fakeIncrementalCache(events);

        // Build A: controlled loading. Let the first part through first (writing F:0) and keep
        // the second pending.
        const loaderA = new ControlledLoader();
        const writerA = new FakePartsWriter((partId) => numericGeometryKey(partId), events, {
            finishSealsOpenChunk: false,
        });
        const controllerA = new AssemblyStreamController(document, loaderA, testGeometryKey, () => {});
        injectIncremental(controllerA, new FakePartsPlan([0, 1]), writerA, cache);
        const pendingA = controllerA.createDirectoryIncremental(
            [node],
            1024,
            1,
            incrementalBuilder(),
            snapshotOf(controllerA, [node]),
        );
        await waitFor(() => loaderA.started.length >= 2);
        loaderA.pending[0].resolve();
        const fingerprint = await fingerprintOf(controllerA, node);
        await waitFor(() => cache.chunks.has(`${fingerprint}:0`));

        // Build B: same fingerprint. The first part appends successfully (writing F:0) and the second
        // fails to load.
        let calls = 0;
        const failure = new Error("Second part failed to load");
        const loaderB = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => {
                calls++;
                if (calls === 1) return loadResult(part);
                throw failure;
            },
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const writerB = new FakePartsWriter((partId) => numericGeometryKey(partId), events, {
            finishSealsOpenChunk: false,
        });
        const controllerB = new AssemblyStreamController(document, loaderB, testGeometryKey, () => {});
        injectIncremental(controllerB, new FakePartsPlan([0, 1]), writerB, cache);

        expect(
            await controllerB
                .createDirectoryIncremental(
                    [node],
                    1024,
                    1,
                    incrementalBuilder(),
                    snapshotOf(controllerB, [node]),
                )
                .then(
                    () => undefined,
                    (error) => error,
                ),
        ).toBe(failure);
        // Build A with the same hash is still in flight: B must not delete any chunks, or A's successfully
        // written index would point at missing chunks.
        expect(events.some((event) => event.startsWith("delete:"))).toBe(false);
        expect(cache.chunks.has(`${fingerprint}:0`)).toBe(true);

        // Let A through: it still completes and writes the directory index, with chunks 0/1 both retained.
        loaderA.pending[1].resolve();
        const directory = await pendingA;
        expect(directory.hash).toBe(fingerprint);
        expect(cache.indexes.some((item) => item.fingerprint === fingerprint)).toBe(true);
        expect(cache.chunks.has(`${fingerprint}:0`)).toBe(true);
        expect(cache.chunks.has(`${fingerprint}:1`)).toBe(true);
    });

    test("a failure with no other in-flight build for the same hash still cleans up the chunks written this round", async () => {
        const { document, node } = incrementalPartsFixture(2);
        const events: string[] = [];
        const loader = new ControlledLoader();
        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events, {
            finishSealsOpenChunk: false,
        });
        const cache = fakeIncrementalCache(events);
        const controller = new AssemblyStreamController(document, loader, testGeometryKey, () => {});
        injectIncremental(controller, new FakePartsPlan([0, 1]), writer, cache);
        const fingerprint = await fingerprintOf(controller, node);
        const failure = new Error("Second part failed to load");
        const pending = controller
            .createDirectoryIncremental([node], 1024, 1, incrementalBuilder(), snapshotOf(controller, [node]))
            .then(
                () => undefined,
                (error) => error,
            );

        await waitFor(() => loader.started.length >= 2);
        loader.pending[0].resolve();
        await waitFor(() => cache.chunks.has(`${fingerprint}:0`));
        loader.pending[1].reject(failure);

        expect(await pending).toBe(failure);
        // With only this build in flight, the protection condition must not disable cleanup.
        expect(events).toContain(`delete:${fingerprint}:0`);
        expect(cache.chunks.size).toBe(0);
        expect(controller.stats().directoryOrphanChunksDeleted).toBe(1);
    });

    test("the active directory hash is protected: with the index deleted, a failure of a same-hash build still deletes no chunks", async () => {
        const { document, node, parts } = incrementalPartsFixture(2);
        const events: string[] = [];
        const cache = fakeIncrementalCache(events);
        const controller = new AssemblyStreamController(
            document,
            immediateLoader(),
            testGeometryKey,
            () => {},
        );
        const fingerprint = await fingerprintOf(controller, node);
        // Activate a directory that uses this hash: the absence of deletion must come from the
        // "active directory" protection.
        await controller.activate({
            hash: fingerprint,
            manifest: new Uint8Array([1]),
            firstChunk: new Uint8Array([1]),
            totalChunks: 1,
            directoryBytes: 1,
            exportMs: 0,
            createMs: 0,
            parts: [{ node, part: parts[0], chunks: [0] }],
            manifestMeshKeys: [],
            readChunk: async () => new Uint8Array([1]),
        });
        expect(protectedHashes(controller)).toEqual([fingerprint]);
        // This fingerprint has no directory index, ensuring the non-deletion can only come from the
        // active-directory protection, not the index-exists branch.

        const writer = new FakePartsWriter((partId) => numericGeometryKey(partId), events, {
            finishSealsOpenChunk: false,
        });
        let calls = 0;
        const failure = new Error("Second part failed to load");
        const failingLoader = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) => {
                calls++;
                if (calls === 1) return loadResult(part);
                throw failure;
            },
            dispose: () => {},
        } as IAssemblyMeshLoader;
        injectIncremental(controller, new FakePartsPlan([0, 1]), writer, cache, {
            loader: failingLoader,
        });

        expect(
            await controller
                .createDirectoryIncremental(
                    [node],
                    1024,
                    1,
                    incrementalBuilder(),
                    snapshotOf(controller, [node]),
                )
                .then(
                    () => undefined,
                    (error) => error,
                ),
        ).toBe(failure);
        expect(events.some((event) => event.startsWith("delete:"))).toBe(false);
        expect(cache.chunks.has(`${fingerprint}:0`)).toBe(true);
        expect(controller.stats().directoryOrphanChunksDeleted).toBe(0);
    });
});

function solidLoadResult(part: AssemblyPart): AssemblyMeshLoadResult {
    const base = loadResult(part);
    return {
        ...base,
        payload: {
            ...base.payload,
            faces: {
                position: new Float32Array(9),
                normal: new Float32Array(9),
                uv: new Float32Array(6),
                index: new Uint32Array([0, 1, 2]),
                range: [],
            },
        },
    };
}

function wireLoadResult(part: AssemblyPart): AssemblyMeshLoadResult {
    const base = loadResult(part);
    return {
        ...base,
        payload: {
            ...base.payload,
            edges: { position: new Float32Array([0, 0, 0, 1, 0, 0]), range: [] },
        },
    };
}

async function sha256(bytes: Uint8Array): Promise<string> {
    const input = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const hash = await crypto.subtle.digest("SHA-256", input);
    return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, "0")).join("");
}

function batchDirectoryManifest(
    meshEntries: Record<string, { geometry_ids: number[] }>,
    chunks: { id: number; byteLength: number }[] = [{ id: 0, byteLength: 1 }],
): Uint8Array {
    return new TextEncoder().encode(
        JSON.stringify({
            formatVersion: 3,
            geometries: chunks.map((chunk) => ({ chunk_id: chunk.id })),
            chunks,
            meshEntries,
        }),
    );
}

describe("AssemblyStreamController batch validation and failure cleanup", () => {
    test("batch skips a wire-only part when edges are hidden instead of failing the directory", async () => {
        const { document, node, parts } = incrementalPartsFixture(2);
        const ids = new GingerIdMap();
        const key = (n: AssemblyNode, part: AssemblyPart, line: boolean) =>
            line ? ids.assemblyLineGeometry(n, part) : ids.assemblyGeometry(n, part);
        // With includeEdges=false the wire-only part contributes no directory geometry at all.
        const exportDirectory = () => ({
            manifest: batchDirectoryManifest({ [key(node, parts[0], false)]: { geometry_ids: [0] } }),
            chunks: [new Uint8Array([1])],
        });
        const loader = {
            workerPoolSize: 1,
            load: async (part: AssemblyPart) =>
                part.id === parts[1].id ? wireLoadResult(part) : solidLoadResult(part),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        const cache = fakeIncrementalCache([]);
        const controller = new AssemblyStreamController(document, loader, key, () => {});
        injectIncremental(controller, new FakePartsPlan([0, 1]), new FakePartsWriter(() => "", []), cache, {
            exportDirectory,
        });
        await controller.prepare([node]);

        const directory = await controller.createDirectory(emptyScene(), [node], 1024, 1, {
            includeEdges: false,
            flagsByNode: new Map(),
        });

        expect(directory.parts.find((entry) => entry.part === parts[0])!.chunks).toEqual([0]);
        expect(directory.parts.find((entry) => entry.part === parts[1])!.chunks).toEqual([]);
    });

    test("batch deletes the chunks it wrote when a chunk write fails", async () => {
        const { document, node, parts } = incrementalPartsFixture(2);
        const exportDirectory = () => ({
            manifest: batchDirectoryManifest(
                {
                    [numericGeometryKey(0)]: { geometry_ids: [0] },
                    [numericGeometryKey(1)]: { geometry_ids: [1] },
                },
                [
                    { id: 0, byteLength: 1 },
                    { id: 1, byteLength: 1 },
                ],
            ),
            chunks: [new Uint8Array([1]), new Uint8Array([2])],
        });
        const cache = fakeIncrementalCache([]);
        const originalPut = cache.put;
        cache.put = async (hash: string, chunkId: number, bytes: Uint8Array) => {
            if (chunkId === 1) throw new Error("put failed");
            await originalPut(hash, chunkId, bytes);
        };
        const controller = new AssemblyStreamController(
            document,
            immediateLoader(),
            testGeometryKey,
            () => {},
        );
        injectIncremental(controller, new FakePartsPlan([0, 1]), new FakePartsWriter(() => "", []), cache, {
            exportDirectory,
        });
        await controller.prepare([node]);

        await expect(controller.createDirectory(emptyScene(), [node], 1024, 1)).rejects.toThrow("put failed");

        expect([...cache.chunks.keys()]).toEqual([]);
        // Both attempted ids are handed to the delete API, including the one whose put failed (it may have left half a record).
        expect(controller.stats().directoryOrphanChunksDeleted).toBe(2);
        expect(parts).toHaveLength(2);
    });

    test("batch deletes its chunks when writing the directory index fails", async () => {
        const { document, node } = incrementalPartsFixture(2);
        const exportDirectory = () => ({
            manifest: batchDirectoryManifest(
                {
                    [numericGeometryKey(0)]: { geometry_ids: [0] },
                    [numericGeometryKey(1)]: { geometry_ids: [1] },
                },
                [
                    { id: 0, byteLength: 1 },
                    { id: 1, byteLength: 1 },
                ],
            ),
            chunks: [new Uint8Array([1]), new Uint8Array([2])],
        });
        const cache = fakeIncrementalCache([]);
        cache.putIndex = async () => {
            throw new Error("index failed");
        };
        const controller = new AssemblyStreamController(
            document,
            immediateLoader(),
            testGeometryKey,
            () => {},
        );
        injectIncremental(controller, new FakePartsPlan([0, 1]), new FakePartsWriter(() => "", []), cache, {
            exportDirectory,
        });
        await controller.prepare([node]);

        await expect(controller.createDirectory(emptyScene(), [node], 1024, 1)).rejects.toThrow(
            "index failed",
        );

        expect([...cache.chunks.keys()]).toEqual([]);
        expect(controller.stats().directoryOrphanChunksDeleted).toBe(2);
    });

    test("batch keeps chunks referenced by an index row with a different fingerprint when the index write fails", async () => {
        const { document, node } = incrementalPartsFixture(1);
        const manifest = batchDirectoryManifest({ [numericGeometryKey(0)]: { geometry_ids: [0] } }, [
            { id: 0, byteLength: 1 },
        ]);
        const hash = await sha256(manifest);
        const exportDirectory = () => ({ manifest, chunks: [new Uint8Array([1])] });
        const cache = fakeIncrementalCache([]);
        // Chunks are keyed by the hash alone, so two fingerprints can share one directory. Another build's
        // row references this hash; the failed build's own fingerprint has no row.
        cache.indexes.push({
            fingerprint: "other-fingerprint",
            entry: { directoryHash: hash, manifest },
        });
        cache.putIndex = async () => {
            throw new Error("index failed");
        };
        const controller = new AssemblyStreamController(
            document,
            immediateLoader(),
            testGeometryKey,
            () => {},
        );
        injectIncremental(controller, new FakePartsPlan([0]), new FakePartsWriter(() => "", []), cache, {
            exportDirectory,
        });
        await controller.prepare([node]);

        await expect(controller.createDirectory(emptyScene(), [node], 1024, 1)).rejects.toThrow(
            "index failed",
        );

        expect(cache.chunks.has(`${hash}:0`)).toBe(true);
        expect(controller.stats().directoryOrphanChunksDeleted).toBe(0);
    });

    test("batch rejects a manifest whose chunk ids do not match the written positions", async () => {
        const { document, node } = incrementalPartsFixture(1);
        const exportDirectory = () => ({
            manifest: batchDirectoryManifest({ [numericGeometryKey(0)]: { geometry_ids: [0] } }, [
                { id: 5, byteLength: 1 },
            ]),
            chunks: [new Uint8Array([1])],
        });
        const cache = fakeIncrementalCache([]);
        const controller = new AssemblyStreamController(
            document,
            immediateLoader(),
            testGeometryKey,
            () => {},
        );
        injectIncremental(controller, new FakePartsPlan([0]), new FakePartsWriter(() => "", []), cache, {
            exportDirectory,
        });
        await controller.prepare([node]);

        await expect(controller.createDirectory(emptyScene(), [node], 1024, 1)).rejects.toThrow(
            "chunk id does not match its write position",
        );
        expect([...cache.chunks.keys()]).toEqual([]);
        expect(cache.indexes).toHaveLength(0);
    });
});

describe("AssemblyStreamController residency sync lifecycle", () => {
    test("does not re-attach meshes when deactivated while a resident mesh load is pending", async () => {
        const { node, directory, controller, changed } = fixture();
        const loader = new ControlledLoader();
        Object.assign(controller as unknown as object, { loader });
        await controller.activate(directory);
        expect(loader.pending).toHaveLength(0);

        const pending = controller.sync(status([0, 1], [0, 1]));
        expect(loader.pending).toHaveLength(1);
        controller.deactivate();
        expect(changed).toHaveBeenCalledTimes(1);

        loader.pending[0].resolve();
        await pending;

        expect(node.residentPartIds()).toEqual([]);
        expect(changed).toHaveBeenCalledTimes(1);
    });

    test("defers a resident mesh load failure instead of rejecting the frame", async () => {
        const { node, directory, controller } = fixture();
        const loader = {
            workerPoolSize: 1,
            load: rs.fn(async (part: AssemblyPart) => {
                if (part.id === "b") throw new Error("bad record");
                return loadResult(part);
            }),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        Object.assign(controller as unknown as object, { loader });
        await controller.activate(directory);

        await expect(controller.sync(status([0, 1, 2, 3], [0, 1, 2, 3]))).resolves.toBeUndefined();

        expect(node.residentPartIds()).toEqual(["a"]);
        expect(controller.stats().errors).toEqual([`${node.id}:b: Error: bad record`]);
        // The failure is deferred: the next sync does not retry the same broken record.
        await controller.sync(status([0, 1, 2, 3], [0, 1, 2, 3]));
        expect(loader.load).toHaveBeenCalledTimes(2);
    });
});

describe("AssemblyStreamController directory reuse validation", () => {
    test.each([
        ["chunks", { geometries: [], meshEntries: {} }],
        ["geometries", { chunks: [{ id: 0, byteLength: 1 }], meshEntries: {} }],
        ["meshEntries", { chunks: [{ id: 0, byteLength: 1 }], geometries: [] }],
        [
            "geometry chunk ids",
            {
                chunks: [{ id: 0, byteLength: 1 }],
                geometries: [{ chunk_id: 9 }],
                meshEntries: {},
            },
        ],
        [
            "mesh entry geometry ids",
            {
                chunks: [{ id: 0, byteLength: 1 }],
                geometries: [{ chunk_id: 0 }],
                meshEntries: { "1": { geometry_ids: [3] } },
            },
        ],
    ])("treats an index row with unusable %s as a cache miss", async (_label, body) => {
        const { node, controller } = fixture();
        const cache = {
            get: async (_hash: string, _chunkId: number) => new Uint8Array([1]),
            getIndex: async (_fingerprint: string) => ({
                directoryHash: "hash",
                manifest: new TextEncoder().encode(JSON.stringify({ formatVersion: 3, ...body })),
            }),
        };
        Object.assign(controller as unknown as object, { cache });

        await expect(controller.reuseDirectory([node], 1024, 1)).resolves.toBeUndefined();
    });
});
