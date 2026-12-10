// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type AssemblyNode, type AssemblyPart, BoundingBox, type IDocument, Matrix4 } from "@chili3d/core";
import { exportCadBinaryStreamDirectory, StreamPartsPlan, StreamPartsWriter } from "../lib/ginger_web";
import type { AssemblyMeshLoadResult, IAssemblyMeshLoader } from "./assemblyMeshLoader";
import type { AssemblyResidencyStats } from "./assemblyResidency";
import {
    type AssemblyDirectoryCacheStats,
    type AssemblyPartGeometryKeys,
    AssemblyStreamCache,
} from "./assemblyStreamCache";
import { encodeCadBinary, renderPixelRatio } from "./gcad";
import type { AssemblyBuildSnapshot, AssemblyPartBuilder } from "./sceneAdapter";
import type { GingerDocument } from "./types";

interface StreamManifestEntry {
    geometry_ids: number[];
}

interface StreamManifest {
    formatVersion: number;
    geometries: { chunk_id: number }[];
    chunks: { id: number; byteLength: number }[];
    instances?: unknown[];
    meshEntries: Record<string, StreamManifestEntry>;
    cadIds?: {
        entities?: Record<string, unknown>;
        instanceEntities?: Record<string, unknown>;
        meshes?: Record<string, unknown>;
    };
    stats?: { renderInstances?: number };
}

export type AssemblyMaterialFingerprint = readonly (string | number)[];

export interface AssemblyStreamControllerOptions {
    /// Directory cache entry limit (positive integer); absent or invalid means the cache default.
    directoryCacheEntries?: number;
    /// Directory cache byte limit (positive integer); absent or invalid means the cache default.
    directoryCacheBytes?: number;
}

export interface AssemblyFingerprintExtras {
    readonly includeEdges: boolean;
    readonly flagsByNode: ReadonlyMap<string, number>;
    readonly pixelRatio?: number;
    readonly nodeWorldTransforms?: ReadonlyMap<string, readonly number[]>;
    readonly instanceTransforms?: ReadonlyMap<string, readonly number[]>;
    readonly materials?: readonly AssemblyMaterialFingerprint[];
}

export interface AssemblyDirectorySnapshot extends AssemblyBuildSnapshot {
    readonly includeEdges: boolean;
    readonly flagsByNode: ReadonlyMap<string, number>;
    readonly pixelRatio: number;
    readonly nodeWorldTransforms: ReadonlyMap<string, readonly number[]>;
    readonly instanceTransforms: ReadonlyMap<string, readonly number[]>;
    readonly materials: readonly AssemblyMaterialFingerprint[];
}

interface IncrementalPartShape {
    faces: boolean;
    edges: boolean;
}

interface ReservedPart {
    partId: number;
    node: AssemblyNode;
    part: AssemblyPart;
}

interface AssemblyPartsPlanLike {
    reserve(min: Float32Array, max: Float32Array): number;
    partOrder(): Uint32Array;
    free?(): void;
}

interface AssemblyPartsChunks {
    chunks: Uint8Array[];
    ids: Uint32Array;
}

interface AssemblyPartsFinished extends AssemblyPartsChunks {
    manifest: Uint8Array;
}

interface AssemblyPartsWriterLike {
    /// Optional: the real wasm writer sets the geometry budget before the first append;
    setGeometryBudgetBytes?(bytes: number): void;
    /// Optional: sets a per-part externalization callback for the CadIdMap; once set, finish's manifest header omits
    /// cadIds, which `assembleIncrementalManifest` merges back in from the fragments.
    setCadIdSink?(callback: (fragment: string) => void): void;
    /// Optional: sets a full-metadata externalization callback (instances/mesh_entries/cadIds combined into fragments). When
    /// present it takes precedence over `setCadIdSink`; the writer's finish header omits these three kinds of metadata.
    setMetadataSink?(callback: (fragment: string) => void): void;
    append(partId: number, gcad: Uint8Array): AssemblyPartsChunks;
    finish(): AssemblyPartsFinished;
    readonly instanceCount: number;
    readonly chunkCount: number;
    readonly peakRetainedChunkPayloadBytes: number;
    readonly peakRetainedChunkReservedBytes: number;
    free?(): void;
}

interface ReservedParts {
    plan: AssemblyPartsPlanLike;
    entries: ReservedPart[];
    /// Must be obtained before handing the plan to the writer; constructing the writer takes ownership of the plan.
    order: Uint32Array;
}

interface IncrementalWriteState {
    firstChunk?: Uint8Array;
    writes: number;
    writeMs: number;
    /// CadIdMap delta fragments of the Cad-only externalization path; merged back into the manifest header after finish.
    cadIdFragments: string[];
    /// Single-fragment buffer of the full-metadata externalization path: flushed to IndexedDB and cleared immediately after each append.
    metadataFragments: string[];
    /// Unique metadata nonce for this build; a fragment key is hash:nonce:index, so builds with the same hash don't delete each other's.
    metadataNonce: string;
    /// Number of metadata fragments successfully written to IndexedDB (deleted by 0..count).
    metadataWritten: number;
    /// Cumulative wall-clock time for writing metadata fragments to IndexedDB; not counted in the chunks' directoryWriteMs.
    metadataWriteMs: number;
    /// Cumulative UTF-8 bytes of metadata fragments and the statistics of the cad portion within them.
    metadataFragmentBytes: number;
    metadataCadIdFragments: number;
    metadataCadIdFragmentBytes: number;
    /// Chunk ids this round has attempted to write; registered before `put`, and on failure handed to `discardIncrementalChunks`
    /// to decide whether to clean up (not deleted when this page has other in-flight builds of the same hash, when the hash is the
    /// active directory, or when the index already exists).
    writtenIds: number[];
}

type AssemblyLoadOutcome = { ok: true; result: AssemblyMeshLoadResult } | { ok: false; error: unknown };

export interface AssemblyStreamStatus {
    residency: {
        budgetBytes: number;
        residentBytes: number;
        totalChunks: number;
        residentChunks: number;
        visibleChunks: number;
        missingVisibleChunks: number;
        blockedChunks: number;
        loads: number;
        evictions: number;
        complete: boolean;
    };
    visibleChunkIds: number[];
    residentChunkIds: number[];
    nextChunk: number | null;
    blockedReason: string | null;
    prefetchError: string | null;
}

interface DirectoryPart {
    node: AssemblyNode;
    part: AssemblyPart;
    chunks: number[];
}

export interface AssemblyStreamDirectory {
    hash: string;
    manifest: Uint8Array;
    firstChunk: Uint8Array;
    totalChunks: number;
    directoryBytes: number;
    exportMs: number;
    createMs: number;
    parts: DirectoryPart[];
    manifestMeshKeys: string[];
    readChunk(chunkId: number): Promise<Uint8Array>;
}

export interface NativeAssemblyResidencyStats extends AssemblyResidencyStats {
    mode: "native-v3";
    totalChunks: number;
    residentChunks: number;
    visibleChunks: number;
    complete: boolean;
    meshCacheHits: number;
    chunkReads: number;
    chunkReadMs: number;
    directoryExports: number;
    directoryExportMs: number;
    directoryCreateMs: number;
    /// Number of directory index writes; one directory export writes only one, so it does not equal the number of chunks written.
    directoryCacheWrites: number;
    directoryCacheHits: number;
    directoryCacheEntries: number;
    directoryCacheBytes: number;
    directoryCacheEvictions: number;
    directoryCacheEvictedBytes: number;
    /// Number of successful delete calls after a batch or incremental build fails/is cancelled (cumulative, best-effort cleanup, not a
    /// disk-quota guarantee). It includes keys that didn't exist originally — IndexedDB delete succeeds even for missing keys, so it is
    /// not the "number of orphans actually cleaned".
    directoryOrphanChunksDeleted: number;
    /// Worker pool size resolved by the Assembly Mesh Loader; 0 means the fake loader didn't provide it.
    workerPoolSize: number;
    maxWorkerWasmBytes: number;
    /// Number of mesh loads initiated by this controller (Worker meshing + IndexedDB rehydration), not the number of chunk loads.
    meshLoads: number;
    preprocessPayloadBytes: number;
    directoryHash?: string;
    directoryBytes: number;
    directoryWriter: "batch" | "incremental";
    /// Number of chunk writes to IndexedDB during the build (counted for both batch and incremental).
    directoryChunkWrites: number;
    /// Cumulative wall-clock time of chunk writes during the build (including IndexedDB put); excludes Worker meshing.
    directoryWriteMs: number;
    /// Peak retained chunk request payload observed by the incremental writer; 0 for the batch path.
    writerPeakRetainedChunkPayloadBytes: number;
    /// Peak actual Vec capacity on the same basis as the previous item; 0 for the batch path.
    writerPeakRetainedChunkReservedBytes: number;
    /// The chunk capacity passed in the most recent directory creation or reuse, so reports record the actual value.
    directoryChunkBytes: number;
    /// Entity count of the manifest's `cadIds.entities` at the most recent directory creation/reuse; 0 when empty or missing.
    directoryCadIdEntities: number;
    /// Number of CadIdMap externalized fragments received at incremental finish; 0 for batch/reuse.
    directoryCadIdFragments: number;
    /// Total UTF-8 bytes of the above externalized fragments (re-encoded from the fragment strings); 0 for batch/reuse.
    /// In full-metadata externalization mode this counts the whole fragment's bytes (including cadIds), without splitting out the cad
    /// sub-object, so it cannot be compared directly against the cad delta bytes of P1f's cad-only mode.
    directoryCadIdFragmentBytes: number;
    /// Number and UTF-8 bytes of metadata fragments written to IndexedDB at incremental finish; 0 for batch/reuse.
    directoryMetadataFragments: number;
    directoryMetadataFragmentBytes: number;
    /// Cumulative wall-clock time for writing metadata fragments to IndexedDB; 0 for batch/reuse.
    directoryMetadataWriteMs: number;
    /// Wall-clock time for deleting this build's nonce metadata fragments after a successful publish; 0 for batch/reuse.
    directoryMetadataDeleteMs: number;
    chunkIdsByPart: Record<string, number[]>;
    manifestMeshKeys: string[];
}

/// Preprocessing concurrency cap: consistent with typical default pools on 4+ cores, avoiding an unbounded Promise.all;
/// if the pool is smaller or shrunk via URL, the extra requests queue within that Worker slot.
const ASSEMBLY_PREPARE_CONCURRENCY = 4;

export const DEFAULT_ASSEMBLY_GEOMETRY_BUDGET_MIB = 2048;

/// In-progress incremental build count for this page, maintained by directory hash. Two builds of the same fingerprint share a
/// chunk namespace: the earlier writer may have already stored `F:0` without having written the directory index yet, so if the
/// later failing side cleaned up directly it would delete blocks the earlier writer is still using. Therefore as long as this
/// page has any other in-flight build of the same hash, the failing side skips cleanup (better to leave an orphan than delete
/// wrongly). Cross-tab is not protected, consistent with the existing cross-tab boundary of the directory cache: when the same
/// storage is building the same fingerprint in multiple tabs simultaneously they may still delete each other; this module-level
/// count only covers concurrent builds within the current page.
const inFlightIncrementalBuilds = new Map<string, number>();

function createBuildNonce(): string {
    const randomUUID = globalThis.crypto?.randomUUID;
    if (typeof randomUUID === "function") return randomUUID.call(globalThis.crypto);
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

const EMPTY_DIRECTORY_CACHE_STATS: AssemblyDirectoryCacheStats = {
    entries: 0,
    bytes: 0,
    evictions: 0,
    evictedBytes: 0,
};

const EMPTY_STATUS: AssemblyStreamStatus = {
    residency: {
        budgetBytes: 0,
        residentBytes: 0,
        totalChunks: 0,
        residentChunks: 0,
        visibleChunks: 0,
        missingVisibleChunks: 0,
        blockedChunks: 0,
        loads: 0,
        evictions: 0,
        complete: true,
    },
    visibleChunkIds: [],
    residentChunkIds: [],
    nextChunk: null,
    blockedReason: null,
    prefetchError: null,
};

export class AssemblyStreamController {
    private readonly cache: AssemblyStreamCache;
    private readonly loaded = new Map<string, AssemblyMeshLoadResult>();
    private active?: AssemblyStreamDirectory;
    private status = EMPTY_STATUS;
    private visiblePartKeys = new Set<string>();
    private residentSignature = "";
    /// Bumped on activate/deactivate so an in-flight sync can tell its directory is no longer the active one.
    private generation = 0;
    /// Parts whose resident mesh load failed; not retried until they leave the resident set or the directory changes.
    private readonly deferredMeshKeys = new Set<string>();
    /// Most recent resident mesh load failures, surfaced through stats().errors instead of rejecting the frame.
    private meshErrors: string[] = [];
    /// Chunk capacity of the most recent directory creation/reuse request; stats() can read it before the directory is activated.
    private lastDirectoryChunkBytes = 0;
    /// Generation mode of the most recent directory; the reuse path keeps the mode of the previous creation.
    private directoryWriter: "batch" | "incremental" = "batch";
    /// Test-replaceable plan/writer factory; the real implementation constructs the wasm objects directly.
    private readonly createPartsPlan = (chunkBytes: number): AssemblyPartsPlanLike =>
        new StreamPartsPlan(chunkBytes);
    /// Replaceable seam for constructing the wasm writer: after a test injects a fake, it still goes through `createPartsWriter`'s
    /// budget-setting and error-release logic rather than bypassing the whole factory path.
    private readonly newPartsWriter = (
        plan: AssemblyPartsPlanLike,
        edges: boolean,
    ): AssemblyPartsWriterLike => new StreamPartsWriter(plan as StreamPartsPlan, edges);
    private readonly createPartsWriter = (
        plan: AssemblyPartsPlanLike,
        edges: boolean,
        geometryBudgetBytes: number,
        onCadIdFragment?: (fragment: string) => void,
        onMetadataFragment?: (fragment: string) => void,
    ): AssemblyPartsWriterLike => {
        const writer = this.newPartsWriter(plan, edges);
        try {
            // Both the budget and the sink only take effect before the first append; when an older wasm lacks setMetadataSink, fall
            // back to the cad-only/non-externalized compatibility path.
            writer.setGeometryBudgetBytes?.(geometryBudgetBytes);
            if (onMetadataFragment && writer.setMetadataSink) {
                writer.setMetadataSink(onMetadataFragment);
            } else if (onCadIdFragment) {
                writer.setCadIdSink?.(onCadIdFragment);
            }
        } catch (error) {
            // The writer was constructed successfully, but if setting the budget fails we must immediately release its geometry
            // pool/instances/normal table, or wasm memory leaks; an error during the release itself must not mask the original error.
            writer.free?.();
            throw error;
        }
        return writer;
    };
    /// Batch export entry point; unit tests inject a fake to avoid depending on wasm initialization.
    private readonly exportDirectory = (
        bytes: Uint8Array,
        chunkBytes: number,
        geometryBudgetMiB: number,
    ): { manifest: Uint8Array; chunks: Uint8Array[] } =>
        exportCadBinaryStreamDirectory(bytes, chunkBytes, geometryBudgetMiB) as unknown as {
            manifest: Uint8Array;
            chunks: Uint8Array[];
        };
    private readonly totals = {
        loads: 0,
        loadMs: 0,
        hydrateMs: 0,
        workerMeshMs: 0,
        workerMeshes: 0,
        meshCacheHits: 0,
        cacheHits: 0,
        chunkReads: 0,
        chunkReadMs: 0,
        directoryExports: 0,
        directoryExportMs: 0,
        directoryCreateMs: 0,
        directoryChunkWrites: 0,
        directoryWriteMs: 0,
        writerPeakRetainedChunkPayloadBytes: 0,
        writerPeakRetainedChunkReservedBytes: 0,
        directoryCacheWrites: 0,
        directoryCacheHits: 0,
        directoryCadIdEntities: 0,
        directoryCadIdFragments: 0,
        directoryCadIdFragmentBytes: 0,
        directoryMetadataFragments: 0,
        directoryMetadataFragmentBytes: 0,
        directoryMetadataWriteMs: 0,
        directoryMetadataDeleteMs: 0,
        directoryOrphanChunksDeleted: 0,
        preprocessedPayloadBytes: 0,
        maxWorkerWasmBytes: 0,
    };

    constructor(
        private readonly document: IDocument,
        private readonly loader: IAssemblyMeshLoader,
        private readonly geometryKey: (node: AssemblyNode, part: AssemblyPart, line: boolean) => string,
        private readonly residencyChanged: () => void,
        options: AssemblyStreamControllerOptions = {},
    ) {
        this.cache = new AssemblyStreamCache(document.application.storage, {
            maxDirectories: positiveInteger(options.directoryCacheEntries),
            maxBytes: positiveInteger(options.directoryCacheBytes),
        });
        // Let the synchronous stats() get a mirror as early as possible; a failure doesn't affect later reads and writes.
        this.cache.warmup();
    }

    updateVisibility(nodes: readonly AssemblyNode[], visible: (bounds: BoundingBox) => boolean): void {
        const result = new Set<string>();
        for (const node of nodes) {
            for (const instance of node.instances) {
                const part = node.part(instance.partId);
                if (!part) continue;
                const transform = instance.transform.multiply(node.worldTransform());
                if (visible(BoundingBox.transformed(part.boundingBox(), transform))) {
                    result.add(partKey(node, part));
                }
            }
        }
        this.visiblePartKeys = result;
        const active = new Set(nodes.flatMap((node) => node.parts.map((part) => partKey(node, part))));
        for (const key of this.loaded.keys()) {
            if (!active.has(key)) this.loaded.delete(key);
        }
    }

    async prepare(nodes: readonly AssemblyNode[]): Promise<void> {
        const active = new Set<string>();
        const entries: { node: AssemblyNode; part: AssemblyPart; key: string }[] = [];
        for (const node of nodes) {
            for (const part of node.parts) {
                const key = partKey(node, part);
                active.add(key);
                entries.push({ node, part, key });
            }
        }
        await this.loadEntries(entries);
        for (const key of this.loaded.keys()) {
            if (!active.has(key)) this.loaded.delete(key);
        }
    }

    /// Preprocessing claims at most 4 loads at once; when the pool is smaller than 4, the extra requests queue in the Worker
    /// slot, so an unbounded Promise.all won't create too many requests at once. After a failure, already-claimed requests
    /// (including queued ones) still wait to complete or time out, consistent with the old serial implementation's "parts that
    /// began loading before the failure keep their results".
    private async loadEntries(
        entries: readonly { node: AssemblyNode; part: AssemblyPart; key: string }[],
    ): Promise<void> {
        let next = 0;
        let failed = false;
        let firstError: unknown;
        const drain = async () => {
            while (!failed && next < entries.length) {
                const entry = entries[next++];
                try {
                    const result = await this.loader.load(entry.part);
                    this.loaded.set(entry.key, result);
                    this.recordLoad(result);
                    entry.node.setMesh(entry.part.id, result.mesh);
                } catch (error) {
                    // The first error determines the object ultimately thrown; other in-flight loads are allowed to finish naturally.
                    if (!failed) {
                        failed = true;
                        firstError = error;
                    }
                    return;
                }
            }
        };
        const concurrency = Math.min(ASSEMBLY_PREPARE_CONCURRENCY, entries.length);
        await Promise.all(Array.from({ length: concurrency }, () => drain()));
        if (failed) throw firstError;
    }

    async reuseDirectory(
        nodes: readonly AssemblyNode[],
        chunkBytes: number,
        geometryBudgetMiB: number,
        extras?: AssemblyFingerprintExtras,
    ): Promise<AssemblyStreamDirectory | undefined> {
        if (nodes.length === 0) return undefined;
        const started = performance.now();
        this.lastDirectoryChunkBytes = chunkBytes;
        const fingerprint = await this.fingerprint(nodes, chunkBytes, geometryBudgetMiB, extras);
        const entry = await this.cache.getIndex(fingerprint);
        if (!entry) return undefined;
        // A structurally broken row (not just an unparseable one) is a cache miss, not a failure of this render.
        const manifest = parseReusableManifest(entry.manifest);
        if (!manifest) return undefined;
        const firstChunk = await this.cache.get(entry.directoryHash, 0);
        if (!firstChunk || manifest.chunks.length === 0) return undefined;
        const partKeys = entry.partKeys ? new Map(Object.entries(entry.partKeys)) : undefined;
        const parts = this.directoryParts(nodes, manifest, false, undefined, undefined, partKeys);
        const directory: AssemblyStreamDirectory = {
            hash: entry.directoryHash,
            manifest: entry.manifest,
            firstChunk,
            totalChunks: manifest.chunks.length,
            directoryBytes: manifest.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
            exportMs: 0,
            createMs: performance.now() - started,
            parts,
            manifestMeshKeys: Object.keys(manifest.meshEntries),
            readChunk: (chunkId) => this.readChunk(entry.directoryHash, chunkId),
        };
        this.totals.directoryCacheHits++;
        this.totals.directoryCadIdEntities = manifestCadIdEntities(manifest);
        this.totals.directoryCadIdFragments = 0;
        this.totals.directoryCadIdFragmentBytes = 0;
        this.totals.directoryMetadataFragments = 0;
        this.totals.directoryMetadataFragmentBytes = 0;
        this.totals.directoryMetadataWriteMs = 0;
        this.totals.directoryMetadataDeleteMs = 0;
        return directory;
    }

    async createDirectory(
        scene: GingerDocument,
        nodes: readonly AssemblyNode[],
        chunkBytes: number,
        geometryBudgetMiB: number,
        extras?: AssemblyFingerprintExtras,
    ): Promise<AssemblyStreamDirectory> {
        const createStarted = performance.now();
        this.lastDirectoryChunkBytes = chunkBytes;
        this.directoryWriter = "batch";
        // The fingerprint must be taken from a live-state snapshot synchronously on entry to this function (description is built
        // synchronously before digest), not reusing the old fingerprint left by reuse, nor reading live state after the awaits of
        // chunk writing.
        const fingerprintPromise = this.fingerprint(nodes, chunkBytes, geometryBudgetMiB, extras);
        const exportStarted = performance.now();
        const exported = this.exportDirectory(
            encodeCadBinary(scene, extras?.pixelRatio),
            chunkBytes,
            geometryBudgetMiB,
        );
        const exportMs = performance.now() - exportStarted;
        const manifest = parseManifest(exported.manifest);
        this.totals.directoryCadIdEntities = manifestCadIdEntities(manifest);
        // The batch path's manifest carries complete cadIds itself, with no externalized fragments.
        this.totals.directoryCadIdFragments = 0;
        this.totals.directoryCadIdFragmentBytes = 0;
        this.totals.directoryMetadataFragments = 0;
        this.totals.directoryMetadataFragmentBytes = 0;
        this.totals.directoryMetadataWriteMs = 0;
        this.totals.directoryMetadataDeleteMs = 0;
        const hash = await digest(exported.manifest);
        this.validateBatchManifest(manifest, exported.chunks.length);
        // Build-time geometry keys: idMap remembers the keys allocated by this buildScene, so reading in document order still yields build-time values.
        const partKeys = this.collectPartKeys(nodes);
        const parts = this.directoryParts(
            nodes,
            manifest,
            true,
            undefined,
            undefined,
            partKeys,
            extras?.includeEdges ?? true,
        );
        // Chunk keys are the array positions, but readers resolve chunk ids from the manifest; the two must agree.
        const writtenIds: number[] = [];
        try {
            await this.writeChunks(hash, exported.chunks, writtenIds);
            // The directory and chunks are on disk: the full meshes used for preprocessing no longer stay resident on the main thread.
            // Residency hydration moves into sync, reading from IndexedDB on demand; otherwise a large assembly would keep the whole
            // display mesh around for a long time.
            this.releasePreprocessedMeshes(nodes);
            const fingerprint = await fingerprintPromise;
            // Cleanup happens after the new directory is written: the on-screen directory is protected, and the new directory is itself
            // protected by the write fingerprint. The new directory only counts as in use once activate succeeds, so it must not be
            // registered as a protected directory early here, or a subsequent render failure would leave a hash that is never evicted.
            await this.cache.putIndex(
                fingerprint,
                {
                    directoryHash: hash,
                    manifest: exported.manifest,
                    partKeys: Object.fromEntries(partKeys),
                },
                this.protectedDirectoryHashes(),
            );
        } catch (error) {
            // Without an index row the chunks written so far are unreachable: prune/evict only walk index rows.
            await this.discardBatchChunks(hash, fingerprintPromise, writtenIds);
            throw error;
        }
        // One directory export writes only one index; chunk writing is handled by writeChunks and not counted again here.
        this.totals.directoryCacheWrites++;
        this.totals.directoryExports++;
        this.totals.directoryExportMs += exportMs;
        const directory: AssemblyStreamDirectory = {
            hash,
            manifest: exported.manifest,
            firstChunk: exported.chunks[0],
            totalChunks: exported.chunks.length,
            // Consistent with the reuse path and cache statistics: the manifest declares chunk payload bytes, excluding the 56 B transport header.
            directoryBytes: manifest.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
            exportMs,
            createMs: performance.now() - createStarted,
            parts,
            manifestMeshKeys: Object.keys(manifest.meshEntries),
            readChunk: (chunkId) => this.readChunk(hash, chunkId),
        };
        this.totals.directoryCreateMs += directory.createMs;
        return directory;
    }

    async createDirectoryIncremental(
        nodes: readonly AssemblyNode[],
        chunkBytes: number,
        geometryBudgetMiB: number,
        builder: AssemblyPartBuilder,
        snapshot: AssemblyDirectorySnapshot,
        cancelled?: () => boolean,
    ): Promise<AssemblyStreamDirectory> {
        const createStarted = performance.now();
        this.lastDirectoryChunkBytes = chunkBytes;
        this.directoryWriter = "incremental";
        if (cancelled?.()) throw new Error("Assembly incremental directory build was cancelled");
        const fingerprint = await this.fingerprint(nodes, chunkBytes, geometryBudgetMiB, snapshot);
        const hash = fingerprint;
        retainInFlightBuild(hash);
        try {
            const reserved = this.reserveParts(nodes, chunkBytes, snapshot);
            const expectedParts = new Set(reserved.entries.map((entry) => partKey(entry.node, entry.part)));
            const state: IncrementalWriteState = {
                writes: 0,
                writeMs: 0,
                writtenIds: [],
                cadIdFragments: [],
                metadataFragments: [],
                metadataNonce: createBuildNonce(),
                metadataWritten: 0,
                metadataWriteMs: 0,
                metadataFragmentBytes: 0,
                metadataCadIdFragments: 0,
                metadataCadIdFragmentBytes: 0,
            };
            const shapes = new Map<string, IncrementalPartShape>();
            const writer = this.createPartsWriter(
                reserved.plan,
                snapshot.includeEdges,
                assemblyGeometryBudgetBytes(geometryBudgetMiB),
                // Cad-only compatibility path: the writer externalizes the CadIdMap delta per part.
                (fragment) => state.cadIdFragments.push(fragment),
                // Full-metadata path: single-fragment buffer, flushed to IndexedDB immediately after each append.
                (fragment) => state.metadataFragments.push(fragment),
            );
            let consumed = false;
            try {
                await this.appendIncremental(
                    writer,
                    reserved,
                    hash,
                    builder,
                    state,
                    shapes,
                    snapshot.pixelRatio,
                    cancelled,
                );
                // Parts have been built in Morton order; idMap remembered the key pairs each part actually used, so fix them by partKey
                // here, allowing a cross-session directory reuse to retrieve by part rather than recomputing document order.
                const partKeys = this.collectPartKeys(nodes);
                // Gather statistics before finish: finish consumes the writer by value, after which the object can't be read again.
                const expectedInstances = writer.instanceCount;
                const expectedChunks = writer.chunkCount;
                const peakPayload = writer.peakRetainedChunkPayloadBytes;
                const peakReserved = writer.peakRetainedChunkReservedBytes;
                const finished = writer.finish();
                // After finish succeeds the writer has been consumed, so it must not be freed again in finally.
                consumed = true;
                return await this.completeIncrementalDirectory(
                    finished,
                    expectedInstances,
                    expectedChunks,
                    peakPayload,
                    peakReserved,
                    nodes,
                    hash,
                    fingerprint,
                    partKeys,
                    shapes,
                    expectedParts,
                    state,
                    createStarted,
                );
            } catch (error) {
                // On failure or cancellation the index isn't written yet, so the chunks/metadata fragments this round attempted to
                // write are orphans; an error in cleanup itself must not mask the original error. If this page has other in-flight
                // builds of the same hash, cleanup is skipped.
                await this.discardIncrementalChunks(hash, state.writtenIds);
                // Metadata fragment keys contain this build's nonce, so on failure/cancellation only our own fragments are cleared.
                await this.clearMetadataFragments(hash, state.metadataNonce, state.metadataWritten);
                throw error;
            } finally {
                // Any failure path (loading, encoding, writing, validation, cancellation) releases the geometry pool held by the wasm
                // writer; after finish succeeds the object has been consumed and must not be freed again.
                if (!consumed) writer.free?.();
            }
        } finally {
            releaseInFlightBuild(hash);
        }
    }

    /// Registers parts that actually have instances in a stable order; parts with no instances don't appear in the directory.
    /// Instances are pre-indexed by partId first, avoiding rescanning all instances for each part.
    private reserveParts(
        nodes: readonly AssemblyNode[],
        chunkBytes: number,
        snapshot: AssemblyDirectorySnapshot,
    ): ReservedParts {
        const plan = this.createPartsPlan(chunkBytes);
        const entries: ReservedPart[] = [];
        try {
            for (const node of nodes) {
                const instancesByPart = new Map<string, { id: string; transform: readonly number[] }[]>();
                for (const instance of node.instances) {
                    const list = instancesByPart.get(instance.partId) ?? [];
                    list.push({
                        id: instance.id,
                        transform:
                            snapshot.instanceTransforms.get(`${node.id}:${instance.id}`) ??
                            instance.transform.toArray(),
                    });
                    instancesByPart.set(instance.partId, list);
                }
                for (const part of node.parts) {
                    const instances = instancesByPart.get(part.id);
                    if (!instances || instances.length === 0) continue;
                    const bounds = partWorldBounds(node, part, instances, snapshot);
                    const partId = plan.reserve(
                        new Float32Array([bounds.min.x, bounds.min.y, bounds.min.z]),
                        new Float32Array([bounds.max.x, bounds.max.y, bounds.max.z]),
                    );
                    if (partId !== entries.length) {
                        throw new Error(`Assembly part planning IDs are not contiguous: ${partId}`);
                    }
                    entries.push({ partId, node, part });
                }
            }
        } catch (error) {
            plan.free?.();
            throw error;
        }
        if (entries.length === 0) {
            plan.free?.();
            throw new Error("Assembly has no parts to write to the incremental directory");
        }
        // The order must be obtained before createPartsWriter takes ownership of the plan.
        const order = plan.partOrder();
        return { plan, entries, order };
    }

    /// Bounded-concurrency loading (≤4): completion order may be out of order, but consumption and appending strictly follow
    /// plan order; after any load fails no new parts are claimed, and it aborts on the first error thrown in consumption order.
    /// Each part is removed from `pending` immediately after consumption, so all meshes are no longer kept until the build ends.
    private async appendIncremental(
        writer: AssemblyPartsWriterLike,
        reserved: ReservedParts,
        hash: string,
        builder: AssemblyPartBuilder,
        state: IncrementalWriteState,
        shapes: Map<string, IncrementalPartShape>,
        pixelRatio: number,
        cancelled?: () => boolean,
    ): Promise<void> {
        const pending = new Map<number, Promise<AssemblyLoadOutcome>>();
        let scheduled = 0;
        let consumed = 0;
        let failed = false;
        const schedule = () => {
            while (
                !failed &&
                !cancelled?.() &&
                scheduled < reserved.order.length &&
                scheduled < consumed + ASSEMBLY_PREPARE_CONCURRENCY
            ) {
                const index = scheduled++;
                const entry = reserved.entries[reserved.order[index]];
                pending.set(
                    index,
                    this.loader.load(entry.part).then(
                        (result): AssemblyLoadOutcome => ({ ok: true, result }),
                        (error): AssemblyLoadOutcome => {
                            failed = true;
                            return { ok: false, error };
                        },
                    ),
                );
            }
        };
        try {
            schedule();
            for (; consumed < reserved.order.length; consumed++) {
                if (cancelled?.()) throw new Error("Assembly incremental directory build was cancelled");
                // Refill the window before each consumption: in-flight/completed-but-unconsumed parts never exceed the concurrency cap.
                schedule();
                const outcome = await pending.get(consumed);
                // On success or failure alike, immediately release that slot's Promise and result reference.
                pending.delete(consumed);
                if (!outcome) throw new Error(`Assembly incremental load is missing part ${consumed}`);
                if (!outcome.ok) throw outcome.error;
                await this.appendIncrementalPart(
                    writer,
                    reserved.entries[reserved.order[consumed]],
                    outcome.result,
                    hash,
                    builder,
                    state,
                    shapes,
                    pixelRatio,
                );
            }
        } finally {
            pending.clear();
        }
    }

    /// Encodes and appends a single part, releasing that part's mesh and payload immediately after the returned chunks are written.
    private async appendIncrementalPart(
        writer: AssemblyPartsWriterLike,
        entry: ReservedPart,
        result: AssemblyMeshLoadResult,
        hash: string,
        builder: AssemblyPartBuilder,
        state: IncrementalWriteState,
        shapes: Map<string, IncrementalPartShape>,
        pixelRatio: number,
    ): Promise<void> {
        this.recordLoad(result);
        entry.node.setMesh(entry.part.id, result.mesh);
        try {
            const document = builder.build(entry.node, entry.part);
            if (document.meshes.length === 0 && document.lineMeshes.length === 0) {
                // The batch path silently drops empty "has instances but no faces/edges" parts; the incremental writer's plan order
                // doesn't allow skipping parts, so fail explicitly here. The directory index is only written after finish, so a failure
                // leaves no index; the already-written chunks are just unindexed orphan blocks; known differences are in the scene
                // report boundary.
                throw new IncrementalEmptyPartError(
                    `Assembly part ${entry.node.id}:${entry.part.id} has no faces or edges and cannot ` +
                        "be encoded as GCAD; the incremental path requires every instantiated part to have " +
                        "at least one face or edge (the batch path skips such parts)",
                );
            }
            const appended = writer.append(entry.partId, encodeCadBinary(document, pixelRatio));
            await this.persistChunks(hash, appended.chunks, appended.ids, state);
            // Full-metadata externalization: the single-fragment buffer produced by append is flushed to IndexedDB and cleared immediately.
            await this.flushMetadataFragments(hash, state);
            shapes.set(partKey(entry.node, entry.part), {
                faces: document.meshes.length > 0,
                edges: document.lineMeshes.length > 0,
            });
            this.totals.preprocessedPayloadBytes += result.payload.byteLength;
        } finally {
            // Release immediately after appending, no longer going through this.loaded, so a large assembly doesn't keep the whole display mesh around.
            entry.node.evictMesh(entry.part.id);
        }
    }

    /// Writes the current single-fragment buffer to the IndexedDB metadata table; clears the buffer on both success and failure.
    ///
    /// Fragments are stored with 0..n keys in append order; write time is accumulated separately into `directoryMetadataWriteMs`,
    /// not mixed into the chunks' `directoryWriteMs` basis. Fails when the cache lacks metadata capability.
    private async flushMetadataFragments(hash: string, state: IncrementalWriteState): Promise<void> {
        if (state.metadataFragments.length === 0) return;
        const cache = this.cache as Partial<Pick<AssemblyStreamCache, "putMetadata">>;
        if (!cache.putMetadata) throw new Error("Assembly cache does not support metadata fragment writes");
        const encoder = new TextEncoder();
        const started = performance.now();
        try {
            for (const fragment of state.metadataFragments) {
                await cache.putMetadata(hash, state.metadataNonce, state.metadataWritten, fragment);
                state.metadataWritten++;
                // Parse once + encode once, reused: cad statistics count the whole fragment's bytes (including cadIds), no longer doing an
                // extra stringify/encode for the cad sub-object.
                const bytes = encoder.encode(fragment).length;
                state.metadataFragmentBytes += bytes;
                const cad = (JSON.parse(fragment) as { cadIds?: unknown }).cadIds;
                if (cad !== undefined) {
                    state.metadataCadIdFragments++;
                    state.metadataCadIdFragmentBytes += bytes;
                }
            }
        } finally {
            state.metadataFragments.length = 0;
            state.metadataWriteMs += performance.now() - started;
        }
    }

    /// Reads the already-persisted metadata fragments by index; the count is determined by state.metadataWritten.
    private async readMetadataFragments(hash: string, nonce: string, count: number): Promise<string[]> {
        const cache = this.cache as Partial<Pick<AssemblyStreamCache, "getMetadata">>;
        if (count > 0 && !cache.getMetadata) {
            throw new Error("Assembly cache does not support metadata fragment reads");
        }
        const fragments: string[] = [];
        for (let index = 0; index < count; index++) {
            const fragment = await cache.getMetadata?.(hash, nonce, index);
            if (fragment === undefined) {
                throw new Error(`Assembly metadata fragment ${index} is missing`);
            }
            fragments.push(fragment);
        }
        return fragments;
    }

    /// Each chunk is persisted immediately and chunk 0 is recorded as the render entry; a write failure is thrown upward and the
    /// caller aborts the build. Write time is accumulated per call into `directoryWriteMs`, including the parts already written on a
    /// failure path.
    private async persistChunks(
        hash: string,
        chunks: readonly Uint8Array[],
        ids: Uint32Array,
        state: IncrementalWriteState,
    ): Promise<void> {
        if (chunks.length !== ids.length) {
            throw new Error("Assembly incremental chunk and ID counts do not match");
        }
        for (let index = 0; index < chunks.length; index++) {
            // Must be registered before put: a failed write may still leave half a record, so failure cleanup must cover that id.
            state.writtenIds.push(ids[index]);
            const started = performance.now();
            await this.cache.put(hash, ids[index], chunks[index]);
            const elapsed = performance.now() - started;
            state.writeMs += elapsed;
            this.totals.directoryWriteMs += elapsed;
            state.writes++;
            this.totals.directoryChunkWrites++;
            if (ids[index] === 0) state.firstChunk = chunks[index];
        }
    }

    /// Best-effort cleanup of orphan chunks this build attempted to write but whose directory index wasn't persisted.
    /// Deletion happens only when all of these hold: ids is non-empty, this page has no other in-flight build of the same hash,
    /// the hash isn't the current active directory, and no index row references the hash.
    /// The same-hash in-flight check avoids wrongly deleting blocks another build is writing; consulting every index row (not only
    /// this fingerprint's) matters because chunks are keyed by the hash alone and two fingerprints can produce identical manifest
    /// bytes. An index read failure is treated as "unknown" and chooses not to delete: better to leave an orphan block than to
    /// wrongly delete a valid directory or another build's chunks. Between the checks and the deletion there pass
    /// `await isDirectoryReferenced`/`await deleteDirectoryChunks`; if another controller starts a new build of the same hash and
    /// writes same-named keys during that time, a wrong deletion is still possible. That window is unclosed, and same-fingerprint
    /// concurrency across documents/tabs is not guaranteed.
    private async discardIncrementalChunks(hash: string, ids: readonly number[]): Promise<void> {
        if (ids.length === 0) return;
        try {
            // This build itself counts toward the in-flight number, so only >1 means there are other builds of the same hash writing the same keys.
            if (hasOtherInFlightBuild(hash)) return;
            if (this.protectedDirectoryHashes().includes(hash)) return;
            if (await this.cache.isDirectoryReferenced(hash)) return;
            this.totals.directoryOrphanChunksDeleted += await this.cache.deleteDirectoryChunks(hash, ids);
        } catch {
            // A cleanup exception must not mask the original build error; the statistics keep the completed deletion count.
        }
    }

    /// Deletes only this build's nonce metadata fragments; a single failure isn't thrown, avoiding masking the original error.
    private async clearMetadataFragments(hash: string, nonce: string, count: number): Promise<void> {
        if (count === 0) return;
        const cache = this.cache as Partial<Pick<AssemblyStreamCache, "deleteDirectoryMetadata">>;
        try {
            await cache.deleteDirectoryMetadata?.(hash, nonce, count);
        } catch {
            // Residual fragments are reclaimed by hash when the directory is evicted, not changing the caller's result.
        }
    }

    /// Cleans up this build's nonce fragments after the index is successfully published; other builds have different nonces, so no
    /// chunk-like guard is needed. Delete time is accumulated separately into `directoryMetadataDeleteMs`.
    private async cleanupPublishedMetadata(hash: string, nonce: string, count: number): Promise<void> {
        if (count === 0) return;
        const started = performance.now();
        await this.clearMetadataFragments(hash, nonce, count);
        this.totals.directoryMetadataDeleteMs += performance.now() - started;
    }

    /// Wrap-up: validate that the manifest matches the writer's counts, write the last batch of chunks, then write the directory index.
    /// Before the call `writer.finish()` has completed and consumed the writer, so the writer is not touched again here.
    private async completeIncrementalDirectory(
        finished: AssemblyPartsFinished,
        expectedInstances: number,
        expectedChunks: number,
        peakPayload: number,
        peakReserved: number,
        nodes: readonly AssemblyNode[],
        hash: string,
        fingerprint: string,
        partKeys: ReadonlyMap<string, AssemblyPartGeometryKeys>,
        shapes: ReadonlyMap<string, IncrementalPartShape>,
        expectedParts: ReadonlySet<string>,
        state: IncrementalWriteState,
        createStarted: number,
    ): Promise<AssemblyStreamDirectory> {
        await this.persistChunks(hash, finished.chunks, finished.ids, state);
        if (!state.firstChunk) throw new Error("Assembly incremental directory is missing its first chunk");
        // In full externalization mode, read metadata fragments from IndexedDB by index; the cad-only compatibility path uses in-memory fragments.
        const metadataFragments = await this.readMetadataFragments(
            hash,
            state.metadataNonce,
            state.metadataWritten,
        );
        const manifestBytes = this.assembleIncrementalManifest(
            finished.manifest,
            state.cadIdFragments,
            metadataFragments,
        );
        const manifest = parseManifest(manifestBytes);
        this.validateIncrementalManifest(manifest, expectedInstances, expectedChunks, state.writes);
        this.totals.directoryCadIdEntities = manifestCadIdEntities(manifest);
        this.totals.directoryMetadataFragments = state.metadataWritten;
        this.totals.directoryMetadataFragmentBytes = state.metadataFragmentBytes;
        this.totals.directoryMetadataWriteMs = state.metadataWriteMs;
        // cad statistics in full externalization mode come from the cadIds in the fragments; the cad-only path still counts cad fragments.
        if (metadataFragments.length > 0) {
            this.totals.directoryCadIdFragments = state.metadataCadIdFragments;
            this.totals.directoryCadIdFragmentBytes = state.metadataCadIdFragmentBytes;
        } else {
            const encoder = new TextEncoder();
            this.totals.directoryCadIdFragments = state.cadIdFragments.length;
            this.totals.directoryCadIdFragmentBytes = state.cadIdFragments.reduce(
                (sum, fragment) => sum + encoder.encode(fragment).length,
                0,
            );
        }
        const parts = this.directoryParts(nodes, manifest, true, shapes, expectedParts, partKeys);
        // The directory index is written last: all chunks are already persisted, so the index never points at half a directory. partKeys
        // is saved on the same row as the manifest and not written into the manifest bytes; eviction still cleans up by the manifest's chunk list.
        await this.cache.putIndex(
            fingerprint,
            {
                directoryHash: hash,
                manifest: manifestBytes,
                partKeys: Object.fromEntries(partKeys),
            },
            this.protectedDirectoryHashes(),
        );
        // The index already points at the complete manifest and the metadata fragments are only used for this assembly; delete only this build's nonce fragments.
        await this.cleanupPublishedMetadata(hash, state.metadataNonce, state.metadataWritten);
        this.totals.directoryCacheWrites++;
        this.totals.directoryExports++;
        this.totals.writerPeakRetainedChunkPayloadBytes = peakPayload;
        this.totals.writerPeakRetainedChunkReservedBytes = peakReserved;
        const directory: AssemblyStreamDirectory = {
            hash,
            manifest: manifestBytes,
            firstChunk: state.firstChunk,
            totalChunks: manifest.chunks.length,
            directoryBytes: manifest.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
            exportMs: 0,
            createMs: performance.now() - createStarted,
            parts,
            manifestMeshKeys: Object.keys(manifest.meshEntries),
            readChunk: (chunkId) => this.readChunk(hash, chunkId),
        };
        this.totals.directoryCreateMs += directory.createMs;
        return directory;
    }

    /// Merges the per-part externalized fragments back into a complete v3 manifest.
    ///
    /// `metadataFragments` (full externalization) takes precedence: concatenate `instances` in append order, merge `meshEntries` and
    /// `cadIds`; a duplicate key across fragments is an error. Otherwise go through the cad-only compatibility path, merging only
    /// the CadIdMap delta back into the manifest header; when there are no fragments of either kind, return the header unchanged.
    private assembleIncrementalManifest(
        header: Uint8Array,
        cadFragments: readonly string[],
        metadataFragments: readonly string[] = [],
    ): Uint8Array {
        if (metadataFragments.length > 0) {
            return assembleMetadataManifest(header, metadataFragments);
        }
        if (cadFragments.length === 0) return header;
        const manifest = parseManifest(header);
        const existing = manifest.cadIds;
        const entities: Record<string, unknown> = { ...(existing?.entities ?? {}) };
        const instanceEntities: Record<string, unknown> = { ...(existing?.instanceEntities ?? {}) };
        const meshes: Record<string, unknown> = { ...(existing?.meshes ?? {}) };
        for (const [index, fragment] of cadFragments.entries()) {
            const delta = parseCadIdFragment(fragment, index);
            mergeCadIdField(entities, delta.entities, "entities");
            mergeCadIdField(instanceEntities, delta.instanceEntities, "instanceEntities");
            mergeCadIdField(meshes, delta.meshes, "meshes");
        }
        manifest.cadIds = { entities, instanceEntities, meshes };
        return new TextEncoder().encode(JSON.stringify(manifest));
    }

    private validateIncrementalManifest(
        manifest: StreamManifest,
        instances: number,
        chunkCount: number,
        writes: number,
    ): void {
        if (manifest.chunks.length !== chunkCount) {
            throw new Error(
                `Assembly incremental directory chunk count mismatch: ${manifest.chunks.length} != ${chunkCount}`,
            );
        }
        if (writes !== manifest.chunks.length) {
            throw new Error(
                `Assembly incremental directory written chunk count does not match the manifest: ` +
                    `${writes} != ${manifest.chunks.length}`,
            );
        }
        if (manifest.stats?.renderInstances !== instances) {
            throw new Error(
                `Assembly incremental directory instance count mismatch: ` +
                    `${manifest.stats?.renderInstances} != ${instances}`,
            );
        }
    }

    /// Synchronous snapshot at build start: node world transforms, instance local transforms, visual flags, includeEdges,
    /// materials, and pixel ratio. The fingerprint, spatial planning, and per-part documents must all use this one snapshot,
    /// not re-read live state after any await.
    ///
    /// Coverage boundary (I-3): the snapshot includes only the above transforms/flags/materials/includeEdges/pixelRatio. Part definitions (parts)
    /// and instance member lists are currently assumed read-only; adding/removing parts or instances during a build is outside the
    /// snapshot, and such structural changes must be handled by the upper layer cancelling/rebuilding the whole directory.
    snapshotDirectoryInputs(
        nodes: readonly AssemblyNode[],
        includeEdges: boolean,
        flagsByNode: ReadonlyMap<string, number>,
        pixelRatio = 1,
    ): AssemblyDirectorySnapshot {
        const nodeWorldTransforms = new Map<string, readonly number[]>();
        const instanceTransforms = new Map<string, readonly number[]>();
        for (const node of nodes) {
            nodeWorldTransforms.set(node.id, node.worldTransform().toArray());
            for (const instance of node.instances) {
                instanceTransforms.set(`${node.id}:${instance.id}`, instance.transform.toArray());
            }
        }
        return {
            includeEdges,
            flagsByNode,
            pixelRatio,
            nodeWorldTransforms,
            instanceTransforms,
            materials: this.materialFingerprint(),
        };
    }

    /// Material fingerprint entries: order and content must cover every field of the GCAD material.
    materialFingerprint(): readonly AssemblyMaterialFingerprint[] {
        return [...this.document.modelManager.materials].map((material) => [
            material.id,
            material.color,
            material.metalness,
            material.roughness,
            material.emissive,
            material.emissiveIntensity,
            material.opacity,
            material.map.image ? 1 : 0,
        ]);
    }

    /// The directory cache fingerprint must cover every input that affects v3 directory bytes: part B-rep/revision, instance and
    /// node transforms, material content, includeEdges, per-visual flags, pixel ratio, binning, and geometry budget parameters.
    ///
    /// Known uncovered items: texture pixel content (streaming/GCAD don't currently support textures), `faceMaterialPair` array
    /// materials (unsupported), transient previews (not part of the directory). Once such an input enters the directory, it must be
    /// added to the fingerprint and the format version must be bumped accordingly.
    private async fingerprint(
        nodes: readonly AssemblyNode[],
        chunkBytes: number,
        geometryBudgetMiB: number,
        extras?: AssemblyFingerprintExtras,
    ): Promise<string> {
        const materials = extras?.materials ?? this.materialFingerprint();
        const description = JSON.stringify({
            // v2: adds includeEdges and per-visual flags; v3: from P1e the incremental directory carries stable CAD IDs (cadIds);
            // v4: line widths are encoded in physical pixels; ratios in one quantization bucket share a directory.
            format: "ginger-assembly-stream-fingerprint-v4",
            chunkBytes,
            geometryBudgetMiB,
            includeEdges: extras?.includeEdges ?? true,
            pixelRatio: renderPixelRatio(extras?.pixelRatio ?? 1),
            materials,
            nodes: nodes.map((node) => ({
                id: node.id,
                transform:
                    extras?.nodeWorldTransforms?.get(node.id) ?? Array.from(node.worldTransform().toArray()),
                materialId: node.materialId ?? null,
                flags: extras?.flagsByNode?.get(node.id) ?? 0,
                parts: node.parts.map((part) => [part.id, part.revision, part.brep, part.bounds]),
                instances: node.instances.map((instance) => [
                    instance.id,
                    instance.partId,
                    extras?.instanceTransforms?.get(`${node.id}:${instance.id}`) ??
                        Array.from(instance.transform.toArray()),
                    instance.materialId ?? null,
                ]),
            })),
        });
        return digest(new TextEncoder().encode(description));
    }

    async activate(directory: AssemblyStreamDirectory): Promise<void> {
        // Any sync still awaiting a mesh load for the previous directory must not commit its result here.
        this.generation++;
        this.deferredMeshKeys.clear();
        this.meshErrors = [];
        this.active = directory;
        this.status = {
            ...EMPTY_STATUS,
            residency: {
                ...EMPTY_STATUS.residency,
                totalChunks: directory.totalChunks,
                residentChunks: 1,
            },
            residentChunkIds: [0],
        };
        await this.sync(this.status);
    }

    deactivate(): void {
        this.generation++;
        if (this.active) {
            for (const entry of this.active.parts) entry.node.evictMesh(entry.part.id);
        }
        this.active = undefined;
        this.status = EMPTY_STATUS;
        this.visiblePartKeys.clear();
        this.residentSignature = "";
        this.deferredMeshKeys.clear();
        this.meshErrors = [];
        // After switching to non-streaming these CPU mesh payloads are no longer used; the next streaming activation reloads them (including from cache).
        this.loaded.clear();
        this.residencyChanged();
    }

    async restore(): Promise<void> {
        if (this.active) await this.sync(this.status);
    }

    async sync(status: AssemblyStreamStatus): Promise<void> {
        if (!this.active) return;
        const generation = this.generation;
        this.status = status;
        const resident = new Set(status.residentChunkIds);
        const residentParts: string[] = [];
        for (const entry of this.active.parts) {
            // A close/deactivate during an awaited mesh load bumps the generation; the directory being synced is no longer displayed.
            if (generation !== this.generation) return;
            const key = partKey(entry.node, entry.part);
            const isResident = entry.chunks.length > 0 && entry.chunks.every((id) => resident.has(id));
            if (!isResident) {
                entry.node.evictMesh(entry.part.id);
                // Retry a previously failed part once it leaves and later re-enters the resident set.
                this.deferredMeshKeys.delete(key);
                continue;
            }
            if (this.deferredMeshKeys.has(key)) continue;
            try {
                await this.ensureMesh(entry.node, entry.part, generation);
            } catch (error) {
                if (generation !== this.generation) return;
                // One bad mesh record must not abort the frame: defer this part and record it like the residency manager does.
                this.deferredMeshKeys.add(key);
                this.meshErrors.push(`${key}: ${String(error)}`);
                continue;
            }
            if (generation !== this.generation) return;
            residentParts.push(key);
        }
        if (generation !== this.generation) return;
        residentParts.sort();
        const signature = residentParts.join("|");
        if (signature !== this.residentSignature) {
            this.residentSignature = signature;
            this.residencyChanged();
        }
    }

    /// A resident part must have a pickable CPU mesh; read it from IndexedDB when it first enters the working set, so that after the
    /// directory build the whole parts' display meshes don't stay resident on the main thread.
    private async ensureMesh(node: AssemblyNode, part: AssemblyPart, generation: number): Promise<void> {
        if (node.meshFor(part.id)) return;
        const result = await this.loader.load(part);
        // Deactivated while loading: do not record the load or attach a mesh to a part that is no longer displayed.
        if (generation !== this.generation) return;
        this.recordLoad(result);
        node.setMesh(part.id, result.mesh);
    }

    /// Every part must have a mesh during the directory build; after all chunks are written, release them all and clear the preprocessing cache.
    private releasePreprocessedMeshes(nodes: readonly AssemblyNode[]): void {
        let bytes = 0;
        for (const node of nodes) {
            for (const part of node.parts) {
                node.evictMesh(part.id);
            }
        }
        for (const result of this.loaded.values()) bytes += result.payload.byteLength;
        this.totals.preprocessedPayloadBytes += bytes;
        this.loaded.clear();
    }

    stats(): NativeAssemblyResidencyStats {
        const parts = this.active?.parts ?? [];
        const resident = new Set(this.status.residentChunkIds);
        const visibleParts = parts.filter((entry) =>
            this.visiblePartKeys.has(partKey(entry.node, entry.part)),
        );
        const residentParts = parts.filter(
            (entry) => entry.chunks.length > 0 && entry.chunks.every((id) => resident.has(id)),
        );
        const residentKeys = new Set(residentParts.map((entry) => partKey(entry.node, entry.part)));
        const cacheStats = this.cacheStats();
        return {
            mode: "native-v3",
            budgetBytes: this.status.residency.budgetBytes,
            residentBytes: this.status.residency.residentBytes,
            residentParts: residentParts.length,
            visibleParts: visibleParts.length,
            deferredParts: visibleParts
                .filter((entry) => !residentKeys.has(partKey(entry.node, entry.part)))
                .map((entry) => partKey(entry.node, entry.part)),
            errors: [...(this.status.blockedReason ? [this.status.blockedReason] : []), ...this.meshErrors],
            loads: this.status.residency.loads,
            evictions: this.status.residency.evictions,
            cacheHits: this.totals.cacheHits,
            workerMeshes: this.totals.workerMeshes,
            loadMs: this.totals.loadMs,
            hydrateMs: this.totals.hydrateMs,
            workerMeshMs: this.totals.workerMeshMs,
            staleUpdates: 0,
            totalChunks: this.status.residency.totalChunks,
            residentChunks: this.status.residency.residentChunks,
            visibleChunks: this.status.residency.visibleChunks,
            complete: this.status.residency.complete,
            meshCacheHits: this.totals.meshCacheHits,
            chunkReads: this.totals.chunkReads,
            chunkReadMs: this.totals.chunkReadMs,
            directoryExports: this.totals.directoryExports,
            directoryExportMs: this.totals.directoryExportMs,
            directoryCreateMs: this.totals.directoryCreateMs,
            directoryWriter: this.directoryWriter,
            directoryChunkWrites: this.totals.directoryChunkWrites,
            directoryWriteMs: this.totals.directoryWriteMs,
            writerPeakRetainedChunkPayloadBytes: this.totals.writerPeakRetainedChunkPayloadBytes,
            writerPeakRetainedChunkReservedBytes: this.totals.writerPeakRetainedChunkReservedBytes,
            directoryCacheWrites: this.totals.directoryCacheWrites,
            directoryCacheHits: this.totals.directoryCacheHits,
            directoryCacheEntries: cacheStats.entries,
            directoryCacheBytes: cacheStats.bytes,
            directoryCacheEvictions: cacheStats.evictions,
            directoryCacheEvictedBytes: cacheStats.evictedBytes,
            directoryOrphanChunksDeleted: this.totals.directoryOrphanChunksDeleted,
            workerPoolSize: this.loader.workerPoolSize ?? 0,
            maxWorkerWasmBytes: this.totals.maxWorkerWasmBytes,
            meshLoads: this.totals.loads,
            preprocessPayloadBytes: this.totals.preprocessedPayloadBytes,
            directoryHash: this.active?.hash,
            directoryBytes: this.active?.directoryBytes ?? 0,
            directoryChunkBytes: this.lastDirectoryChunkBytes,
            directoryCadIdEntities: this.totals.directoryCadIdEntities,
            directoryCadIdFragments: this.totals.directoryCadIdFragments,
            directoryCadIdFragmentBytes: this.totals.directoryCadIdFragmentBytes,
            directoryMetadataFragments: this.totals.directoryMetadataFragments,
            directoryMetadataFragmentBytes: this.totals.directoryMetadataFragmentBytes,
            directoryMetadataWriteMs: this.totals.directoryMetadataWriteMs,
            directoryMetadataDeleteMs: this.totals.directoryMetadataDeleteMs,
            chunkIdsByPart: Object.fromEntries(
                parts.map((entry) => [partKey(entry.node, entry.part), [...entry.chunks]]),
            ),
            manifestMeshKeys: this.active?.manifestMeshKeys ?? [],
        };
    }

    /// Tests replace cache with a minimal fake implementing only read/write; when stats capability is missing, treat it as empty statistics,
    /// but an error thrown by the real stats still propagates upward.
    private cacheStats(): AssemblyDirectoryCacheStats {
        const cache = this.cache as Partial<Pick<AssemblyStreamCache, "stats">>;
        // Return a copy: when the caller mutates statistics fields it must not pollute the shared empty-statistics object.
        return cache.stats ? cache.stats() : { ...EMPTY_DIRECTORY_CACHE_STATS };
    }

    /// Only after activate succeeds does active point at the displayed directory; this is exactly what is protected during a rebuild.
    private protectedDirectoryHashes(): string[] {
        return this.active ? [this.active.hash] : [];
    }

    private recordLoad(result: AssemblyMeshLoadResult): void {
        this.totals.loads++;
        this.totals.loadMs += result.loadMs;
        this.totals.hydrateMs += result.hydrateMs;
        if (result.source === "indexedDb") {
            this.totals.meshCacheHits++;
        } else {
            this.totals.workerMeshes++;
            // Only accumulate this round's real Worker meshing time; cache hits carry historical timing, and adding them would inflate the reuse path.
            this.totals.workerMeshMs += result.payload.workerMeshMs;
            // Only record this round's real Worker meshing observations; a cache hit must not count historical Worker memory as resident.
            const bytes = result.payload.wasmMemoryBytes;
            if (typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0) {
                this.totals.maxWorkerWasmBytes = Math.max(this.totals.maxWorkerWasmBytes, bytes);
            }
        }
    }

    /// `shapes` is the build-time record for the incremental path (whether each part has faces/edges); the batch path leaves it undefined
    /// and still uses `this.loaded` as the basis for "has geometry".
    /// `partKeys` are the geometry key pairs fixed at build time (directory index / this build). On a hit they are used directly,
    /// avoiding a new session recomputing in document order and getting the same number set but misaligned parts; only on a miss (old
    /// index or new parts) does that part fall back to the live idMap. The build-time `strict` path always carries a complete mapping.
    private directoryParts(
        nodes: readonly AssemblyNode[],
        manifest: StreamManifest,
        strict: boolean,
        shapes?: ReadonlyMap<string, IncrementalPartShape>,
        expectedParts?: ReadonlySet<string>,
        partKeys?: ReadonlyMap<string, AssemblyPartGeometryKeys>,
        includeEdges = true,
    ): DirectoryPart[] {
        const result: DirectoryPart[] = [];
        for (const node of nodes) {
            for (const part of node.parts) {
                const key = partKey(node, part);
                const loaded = shapes ? undefined : this.loaded.get(key);
                if (strict && !shapes && !loaded) {
                    throw new Error(`Assembly directory is missing the part mesh: ${part.id}`);
                }
                const shape = shapes?.get(key);
                // Incremental path: a part that "has instances" in the snapshot must produce a geometry record; otherwise it's silently treated as
                // "has instances but no geometry in the directory", bypassing strict validation. Zero-instance parts aren't in expectedParts, so
                // they can be skipped.
                if (shapes && expectedParts?.has(key) && !shape) {
                    throw new Error(
                        `Assembly incremental directory is missing the geometry record for ${node.id}:${part.id}`,
                    );
                }
                const chunks = new Set<number>();
                const fixed = partKeys?.get(key);
                const keys = fixed
                    ? [fixed.surface, fixed.line]
                    : [false, true].map((line) => this.geometryKey(node, part, line));
                for (const meshKey of keys) {
                    const entry = manifest.meshEntries[meshKey];
                    for (const id of entry?.geometry_ids ?? []) chunks.add(geometryChunk(manifest, id));
                }
                // The reuse path has no preloaded mesh; missing keys in the directory mean the part has no drawable geometry.
                // The loader payload always carries edges, so when the directory was written with edges hidden a wire-only part
                // contributes no geometry at all and must be skipped (the batch path's documented behavior for empty parts).
                const hasGeometry = shape
                    ? shape.faces || shape.edges
                    : Boolean(loaded?.payload.faces || (includeEdges && loaded?.payload.edges));
                if (strict && chunks.size === 0 && hasGeometry) {
                    throw new Error(
                        `Assembly part ${part.id} directory keys ${keys.join("/")} do not match ` +
                            Object.keys(manifest.meshEntries).join("/"),
                    );
                }
                result.push({ node, part, chunks: [...chunks].sort((a, b) => a - b) });
            }
        }
        return result;
    }

    /// Fixes the geometry key pair each part actually used in this build session. `GingerIdMap` remembers the first-allocated ID for the same
    /// (node, part, line), so reading after the build completes still returns build-time values, regardless of call order; collect them by
    /// `partKey` here for index persistence, without writing them into the manifest.
    private collectPartKeys(nodes: readonly AssemblyNode[]): Map<string, AssemblyPartGeometryKeys> {
        const result = new Map<string, AssemblyPartGeometryKeys>();
        for (const node of nodes) {
            for (const part of node.parts) {
                result.set(partKey(node, part), {
                    surface: this.geometryKey(node, part, false),
                    line: this.geometryKey(node, part, true),
                });
            }
        }
        return result;
    }

    /// Chunks are keyed by their array position, while readers resolve ids from `manifest.chunks[id]` and `geometries[*].chunk_id`;
    /// a mismatch would write bytes the manifest never points at, so the kernel's contract is checked before anything is persisted.
    private validateBatchManifest(manifest: StreamManifest, chunkCount: number): void {
        if (manifest.chunks.length !== chunkCount) {
            throw new Error(
                `Assembly batch directory chunk count mismatch: ${manifest.chunks.length} != ${chunkCount}`,
            );
        }
        for (const [index, chunk] of manifest.chunks.entries()) {
            if (chunk.id !== index) {
                throw new Error(
                    `Assembly batch directory chunk id does not match its write position: ${chunk.id} != ${index}`,
                );
            }
        }
    }

    private async writeChunks(hash: string, chunks: Uint8Array[], writtenIds: number[]): Promise<void> {
        if (chunks.length === 0 || chunks.some((chunk) => chunk.byteLength === 0)) {
            throw new Error("Assembly streaming directory must not be empty");
        }
        for (let id = 0; id < chunks.length; id++) {
            // Registered before put: a failed write may still leave half a record, so failure cleanup must cover that id.
            writtenIds.push(id);
            const started = performance.now();
            await this.cache.put(hash, id, chunks[id]);
            // Same basis as the incremental path: accumulate write wall-clock per call, including the parts already written on a failure path.
            this.totals.directoryWriteMs += performance.now() - started;
            this.totals.directoryChunkWrites++;
        }
    }

    /// Best-effort cleanup of the chunks a failed batch build wrote before its index row existed; prune/evict only walk index rows,
    /// so they would otherwise be unreachable. Deletion is skipped when the hash is the active directory, when any index row
    /// references the same content-addressed hash (two fingerprints can produce identical manifest bytes, so a row for a *different*
    /// fingerprint may own these keys), or when the fingerprint cannot be computed. A failed index enumeration keeps the chunks too.
    private async discardBatchChunks(
        hash: string,
        fingerprint: Promise<string>,
        ids: readonly number[],
    ): Promise<void> {
        if (ids.length === 0) return;
        try {
            if (this.protectedDirectoryHashes().includes(hash)) return;
            try {
                await fingerprint;
            } catch {
                return;
            }
            if (await this.cache.isDirectoryReferenced(hash)) return;
            this.totals.directoryOrphanChunksDeleted += await this.cache.deleteDirectoryChunks(hash, ids);
        } catch {
            // A cleanup exception must not mask the original build error.
        }
    }

    private async readChunk(hash: string, chunkId: number): Promise<Uint8Array> {
        const started = performance.now();
        const bytes = await this.cache.get(hash, chunkId);
        this.totals.chunkReadMs += performance.now() - started;
        this.totals.chunkReads++;
        if (!bytes) throw new Error(`Assembly chunk ${chunkId} was not written to IndexedDB`);
        this.totals.cacheHits++;
        return bytes;
    }
}

function parseManifest(bytes: Uint8Array): StreamManifest {
    const manifest = JSON.parse(new TextDecoder().decode(bytes)) as StreamManifest;
    if (manifest.formatVersion !== 3) {
        throw new Error(`Assembly streaming directory version mismatch: ${manifest.formatVersion}`);
    }
    return manifest;
}

/// Reuse reads a row persisted by an earlier session: an unparseable or structurally unusable manifest is a cache miss, not a
/// failure of the current render. The checks cover exactly what `directoryParts` and `geometryChunk` dereference.
function parseReusableManifest(bytes: Uint8Array): StreamManifest | undefined {
    let manifest: StreamManifest;
    try {
        manifest = parseManifest(bytes);
    } catch {
        return undefined;
    }
    if (!Array.isArray(manifest.chunks) || manifest.chunks.length === 0) return undefined;
    const chunkIds = new Set<number>();
    for (const chunk of manifest.chunks) {
        if (
            !chunk ||
            !Number.isInteger(chunk.id) ||
            chunk.id < 0 ||
            typeof chunk.byteLength !== "number" ||
            !Number.isFinite(chunk.byteLength)
        ) {
            return undefined;
        }
        chunkIds.add(chunk.id);
    }
    if (!Array.isArray(manifest.geometries)) return undefined;
    for (const geometry of manifest.geometries) {
        if (!geometry || !Number.isInteger(geometry.chunk_id) || !chunkIds.has(geometry.chunk_id)) {
            return undefined;
        }
    }
    if (typeof manifest.meshEntries !== "object" || manifest.meshEntries === null) return undefined;
    for (const entry of Object.values(manifest.meshEntries)) {
        if (!entry || !Array.isArray(entry.geometry_ids)) return undefined;
        for (const id of entry.geometry_ids) {
            if (!Number.isInteger(id) || id < 0 || id >= manifest.geometries.length) return undefined;
        }
    }
    return manifest;
}

/// Entity count of the manifest's `cadIds.entities`; returns 0 for old directories or when there are no stable IDs.
function manifestCadIdEntities(manifest: StreamManifest): number {
    const entities = manifest.cadIds?.entities;
    return entities ? Object.keys(entities).length : 0;
}

/// Full externalized-fragment assembly: concatenate instances in append order, merge meshEntries/cadIds, and check for duplicate keys.
export function assembleMetadataManifest(header: Uint8Array, fragments: readonly string[]): Uint8Array {
    const manifest = parseManifest(header);
    const instances: unknown[] = [];
    const meshEntries: Record<string, unknown> = {};
    const entities: Record<string, unknown> = {};
    const instanceEntities: Record<string, unknown> = {};
    const meshes: Record<string, unknown> = {};
    let hasCad = false;
    for (const [index, fragment] of fragments.entries()) {
        const delta = parseCadIdFragment(fragment, index) as MetadataFragment;
        if (!Array.isArray(delta.instances)) {
            throw new Error(`Assembly metadata fragment ${index} is missing the instances array`);
        }
        // A single part with a huge instance count must not let spread trigger the argument limit; insert item by item.
        for (const instance of delta.instances) instances.push(instance);
        mergeCadIdField(meshEntries, delta.meshEntries, "meshEntries");
        if (delta.cadIds) {
            hasCad = true;
            mergeCadIdField(entities, delta.cadIds.entities, "cadIds.entities");
            mergeCadIdField(instanceEntities, delta.cadIds.instanceEntities, "cadIds.instanceEntities");
            mergeCadIdField(meshes, delta.cadIds.meshes, "cadIds.meshes");
        }
    }
    const expected = manifest.stats?.renderInstances;
    if (typeof expected === "number" && expected !== instances.length) {
        throw new Error(
            `Assembly external instance count ${instances.length} does not match the manifest header ${expected}`,
        );
    }
    manifest.instances = instances;
    manifest.meshEntries = meshEntries as Record<string, StreamManifestEntry>;
    if (hasCad) manifest.cadIds = { entities, instanceEntities, meshes };
    return new TextEncoder().encode(JSON.stringify(manifest));
}

interface CadIdFragment {
    entities?: Record<string, unknown>;
    instanceEntities?: Record<string, unknown>;
    meshes?: Record<string, unknown>;
}

interface MetadataFragment {
    /// Full-metadata fragment: the part's instance array, mesh entries, and nested CadIdMap delta.
    instances?: unknown[];
    meshEntries?: Record<string, StreamManifestEntry>;
    cadIds?: CadIdFragment;
}

function parseCadIdFragment(fragment: string, index: number): CadIdFragment {
    try {
        return JSON.parse(fragment) as CadIdFragment;
    } catch (error) {
        throw new Error(`Failed to parse Assembly incremental CAD ID fragment ${index}: ${String(error)}`);
    }
}

/// Merges one CadIdMap top-level field; a duplicate key across fragments must error, not silently overwrite.
function mergeCadIdField(
    target: Record<string, unknown>,
    source: Record<string, unknown> | undefined,
    field: string,
): void {
    if (!source) return;
    for (const [key, value] of Object.entries(source)) {
        if (Object.hasOwn(target, key)) {
            throw new Error(`Duplicate key ${key} in Assembly incremental CAD ID fragment ${field}`);
        }
        target[key] = value;
    }
}

function geometryChunk(manifest: StreamManifest, geometryId: number): number {
    const chunkId = manifest.geometries[geometryId]?.chunk_id;
    if (!Number.isInteger(chunkId)) {
        throw new Error(`Assembly geometry ${geometryId} is missing its streaming chunk`);
    }
    return chunkId;
}

async function digest(bytes: Uint8Array): Promise<string> {
    const input = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const hash = await crypto.subtle.digest("SHA-256", input);
    return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, "0")).join("");
}

function partKey(node: AssemblyNode, part: AssemblyPart): string {
    return `${node.id}:${part.id}`;
}

/// Thrown by the incremental path when it encounters a part that "has instances but no faces/edges". It is module-private: no caller
/// currently distinguishes it by type, and the message identifies the case. The batch path silently skips such parts; see
/// `appendIncrementalPart` for the difference and the boundary of unindexed orphan chunks.
class IncrementalEmptyPartError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "IncrementalEmptyPartError";
    }
}

/// The part's world bounding box across all instances; the caller has pre-indexed instances by partId and excluded zero-instance parts.
/// All transforms come from the same snapshot taken at build start, so moving nodes during the build doesn't change the spatial planning order.
function partWorldBounds(
    node: AssemblyNode,
    part: AssemblyPart,
    instances: readonly { id: string; transform: readonly number[] }[],
    snapshot: AssemblyDirectorySnapshot,
): BoundingBox {
    const world = snapshot.nodeWorldTransforms.get(node.id);
    const worldMatrix = world ? Matrix4.fromArray(world) : node.worldTransform();
    let result: BoundingBox | undefined;
    for (const instance of instances) {
        const local = Matrix4.fromArray(instance.transform);
        const bounds = BoundingBox.transformed(part.boundingBox(), local.multiply(worldMatrix));
        result = result ? BoundingBox.combine(result, bounds) : bounds;
    }
    // The caller guarantees instances is non-empty, but a fallback is still needed at the type level.
    if (!result) throw new Error(`Assembly part is missing its instance bounding box: ${node.id}:${part.id}`);
    return result;
}

/// An option takes effect only when it is a positive integer; otherwise the cache keeps its default
/// (consistent with the assembly budget option's validation).
function positiveInteger(value: number | undefined): number | undefined {
    return value !== undefined && Number.isInteger(value) && value > 0 ? value : undefined;
}

/// Registers an in-flight incremental build for this page; used in pairs with `releaseInFlightBuild`.
function retainInFlightBuild(hash: string): void {
    inFlightIncrementalBuilds.set(hash, (inFlightIncrementalBuilds.get(hash) ?? 0) + 1);
}

/// Unregisters an in-flight incremental build; deletes the key once the count reaches zero, avoiding unbounded hash accumulation.
function releaseInFlightBuild(hash: string): void {
    const remaining = (inFlightIncrementalBuilds.get(hash) ?? 1) - 1;
    if (remaining > 0) inFlightIncrementalBuilds.set(hash, remaining);
    else inFlightIncrementalBuilds.delete(hash);
}

/// The current build itself is counted, so only a count >1 means this page has other in-flight builds of the same hash.
function hasOtherInFlightBuild(hash: string): boolean {
    return (inFlightIncrementalBuilds.get(hash) ?? 0) > 1;
}

/// Consistent with the batch entry point: 0 means the default 2048 MiB, not "unlimited".
function assemblyGeometryBudgetBytes(mib: number): number {
    return (mib > 0 ? mib : DEFAULT_ASSEMBLY_GEOMETRY_BUDGET_MIB) * 1024 * 1024;
}
