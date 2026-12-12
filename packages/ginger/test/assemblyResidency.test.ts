// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { AssemblyInstance, AssemblyNode, AssemblyPart, Matrix4 } from "@chili3d/core";
import { TestDocument as Document } from "@chili3d/core/test-utils";
import type { AssemblyMeshLoadResult, IAssemblyMeshLoader } from "../src/assemblyMeshLoader";
import { AssemblyResidencyManager } from "../src/assemblyResidency";

class Loader implements IAssemblyMeshLoader {
    readonly calls: string[] = [];
    source: "worker" | "indexedDb" = "worker";
    failure?: string;
    sizes: Record<string, number> = {};
    disposed = false;
    /// Lets a test stand in for the real Worker pool: `hold` keeps every load in flight until
    /// `releaseAll`, and `maxInFlight` records the widest wave the manager asked for.
    workerPoolSize?: number;
    hold = false;
    inFlight = 0;
    maxInFlight = 0;
    private readonly releases: (() => void)[] = [];

    releaseAll(): void {
        for (const release of this.releases.splice(0)) release();
    }

    async load(part: AssemblyPart): Promise<AssemblyMeshLoadResult> {
        this.calls.push(part.id);
        if (this.hold) {
            this.inFlight++;
            this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
            await new Promise<void>((resolve) => this.releases.push(resolve));
            this.inFlight--;
        }
        if (this.failure === part.id) throw new Error("mesh failed");
        return {
            mesh: { faces: undefined, edges: undefined, vertexs: undefined },
            payload: {
                version: 1,
                partId: part.id,
                revision: part.revision,
                byteLength: this.sizes[part.id] ?? 60,
                workerMeshMs: 2,
            },
            source: this.source,
            loadMs: 3,
            hydrateMs: 1,
        };
    }

    dispose(): void {
        this.disposed = true;
    }
}

function fixture() {
    const document = new Document();
    const node = new AssemblyNode({
        document,
        name: "assembly",
        parts: [
            new AssemblyPart({ id: "a", brep: "a", bounds: [0, 0, 0, 10, 10, 10] }),
            new AssemblyPart({ id: "b", brep: "b", bounds: [100, 0, 0, 110, 10, 10] }),
        ],
        instances: [
            new AssemblyInstance({ id: "a0", partId: "a" }),
            new AssemblyInstance({ id: "a1", partId: "a", transform: Matrix4.fromTranslation(20, 0, 0) }),
            new AssemblyInstance({ id: "b0", partId: "b" }),
        ],
    });
    const loader = new Loader();
    const changed = rs.fn((_node: AssemblyNode) => {});
    const manager = new AssemblyResidencyManager(loader, 100, changed);
    return { node, loader, manager, changed };
}

describe("AssemblyResidencyManager", () => {
    test("loads a unique visible part once and uses LRU for non-visible parts", async () => {
        const { node, loader, manager } = fixture();
        let visibleX = 0;
        const visible = (bounds: { min: { x: number } }) => bounds.min.x === visibleX;
        await manager.sync([node], visible);
        expect(loader.calls).toEqual(["a"]);
        expect(node.residentPartIds()).toEqual(["a"]);
        expect(manager.stats().residentBytes).toBe(60);
        expect(manager.stats().visibleParts).toBe(1);

        visibleX = 100;
        await manager.sync([node], visible);
        expect(loader.calls).toEqual(["a", "b"]);
        expect(node.residentPartIds()).toEqual(["b"]);
        expect(manager.stats().evictions).toBe(1);
        expect(manager.stats().deferredParts).toEqual([]);
    });

    test("defers an over-budget visible set without evicting visible geometry", async () => {
        const { node, loader, manager } = fixture();
        await manager.sync([node], () => true);
        expect(loader.calls).toEqual(["a", "b"]);
        expect(node.residentPartIds()).toEqual(["a"]);
        expect(manager.stats().deferredParts).toEqual([`${node.id}:b`]);
        expect(manager.stats().evictions).toBe(0);
        expect(manager.stats().residentBytes).toBe(60);
        await manager.sync([node], () => true);
        expect(loader.calls).toEqual(["a", "b"]);
        expect(manager.stats().deferredParts).toEqual([`${node.id}:b`]);
    });

    test("meshes a visible set in waves the size of the Worker pool", async () => {
        const document = new Document();
        const parts = ["a", "b", "c"].map(
            (id) => new AssemblyPart({ id, brep: id, bounds: [0, 0, 0, 10, 10, 10] }),
        );
        const node = new AssemblyNode({
            document,
            name: "assembly",
            parts,
            instances: parts.map((part, index) => new AssemblyInstance({ id: `i${index}`, partId: part.id })),
        });
        const loader = new Loader();
        loader.workerPoolSize = 2;
        loader.hold = true;
        const manager = new AssemblyResidencyManager(
            loader,
            1000,
            rs.fn((_node: AssemblyNode) => {}),
        );

        const done = manager.sync([node], () => true);
        // The first wave is in flight: both slots taken, the third part still waiting.
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(loader.inFlight).toBe(2);
        expect(loader.calls).toEqual(["a", "b"]);

        loader.releaseAll();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(loader.calls).toEqual(["a", "b", "c"]);
        // The pool was never exceeded, and the next wave starts only after the previous one lands.
        expect(loader.maxInFlight).toBe(2);

        loader.releaseAll();
        await done;
        expect(node.residentPartIds()).toEqual(["a", "b", "c"]);
    });

    test("schedule starts loads without waiting and announces arrivals together", async () => {
        const { node, loader, manager, changed } = fixture();
        loader.hold = true;
        // Only the part at x = 0 is in view, so the budget cannot defer it.
        const visible = (bounds: { min: { x: number } }) => bounds.min.x === 0;
        manager.schedule([node], visible);
        // The request is out and the call has returned: nothing is resident yet.
        expect(loader.calls).toEqual(["a"]);
        expect(node.residentPartIds()).toEqual([]);
        expect(changed).not.toHaveBeenCalled();
        // The frame that calls again must not ask for the part twice while it is in flight.
        manager.schedule([node], visible);
        expect(loader.calls).toEqual(["a"]);

        loader.releaseAll();
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(node.residentPartIds()).toEqual(["a"]);
        // One notice for the arrival, not one per part.
        expect(changed).toHaveBeenCalledTimes(1);
    });

    test("keeps the previous resident set when a worker request fails", async () => {
        const { node, loader, manager } = fixture();
        let visibleX = 0;
        await manager.sync([node], (bounds) => bounds.min.x === visibleX);
        loader.failure = "b";
        visibleX = 100;
        await manager.sync([node], (bounds) => bounds.min.x === visibleX);
        expect(node.residentPartIds()).toEqual(["a"]);
        expect(manager.stats().errors).toHaveLength(1);
        expect(manager.stats().deferredParts).toEqual([`${node.id}:b`]);
        expect(manager.stats().evictions).toBe(0);
    });

    test("counts Worker meshing time only for worker sources", async () => {
        const { node, loader, manager } = fixture();
        loader.source = "indexedDb";
        await manager.sync([node], (bounds) => bounds.min.x === 0);
        expect(manager.stats().cacheHits).toBe(1);
        expect(manager.stats().workerMeshes).toBe(0);
        // A cache hit carries the historical Worker timing; it must not be added to this session's total.
        expect(manager.stats().workerMeshMs).toBe(0);

        loader.source = "worker";
        await manager.sync([node], (bounds) => bounds.min.x === 100);
        expect(manager.stats().cacheHits).toBe(1);
        expect(manager.stats().workerMeshes).toBe(1);
        expect(manager.stats().workerMeshMs).toBe(2);
    });

    test("reloads a part whose residency record became detached from the actual mesh", async () => {
        const { node, loader, manager } = fixture();
        const visible = (bounds: { min: { x: number } }) => bounds.min.x === 0;
        await manager.sync([node], visible);
        expect(node.residentPartIds()).toEqual(["a"]);

        // Simulate another residency manager evicting the mesh while the record still exists.
        node.evictMesh("a");
        await manager.sync([node], visible);

        expect(loader.calls).toEqual(["a", "a"]);
        expect(node.residentPartIds()).toEqual(["a"]);
        expect(manager.stats().residentParts).toBe(1);
    });

    test("dispose clears residency and disposes the loader", async () => {
        const { node, loader, manager } = fixture();
        await manager.sync([node], (bounds) => bounds.min.x === 0);

        manager.dispose();

        expect(manager.stats().residentParts).toBe(0);
        expect(manager.stats().residentBytes).toBe(0);
        expect(loader.disposed).toBe(true);
    });

    test("notifies the changed callback when a visible part is loaded", async () => {
        const { node, manager, changed } = fixture();
        await manager.sync([node], (bounds) => bounds.min.x === 0);
        expect(changed).toHaveBeenCalledWith(node);
    });

    test("retries a space-deferred part after the visible set changes", async () => {
        const { node, loader, manager } = fixture();
        await manager.sync([node], () => true);
        expect(manager.stats().deferredParts).toEqual([`${node.id}:b`]);

        await manager.sync([node], (bounds) => bounds.min.x === 100);

        // The first b load was deferred (no non-visible resident could be evicted); the visibility
        // change retries it and now a is evictable.
        expect(loader.calls).toEqual(["a", "b", "b"]);
        expect(node.residentPartIds()).toEqual(["b"]);
        expect(manager.stats().deferredParts).toEqual([]);
    });

    test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("rejects an invalid budget: %p", (budget) => {
        expect(() => new AssemblyResidencyManager(new Loader(), budget, () => {})).toThrow(
            "residency budget must be greater than 0",
        );
    });

    test("a part larger than the whole budget is deferred without evicting and is not reloaded", async () => {
        const document = new Document();
        const node = new AssemblyNode({
            document,
            name: "assembly",
            parts: [
                new AssemblyPart({ id: "a", brep: "a", bounds: [0, 0, 0, 10, 10, 10] }),
                new AssemblyPart({ id: "b", brep: "b", bounds: [100, 0, 0, 110, 10, 10] }),
                new AssemblyPart({ id: "c", brep: "c", bounds: [200, 0, 0, 210, 10, 10] }),
            ],
            instances: [
                new AssemblyInstance({ id: "a0", partId: "a" }),
                new AssemblyInstance({ id: "b0", partId: "b" }),
                new AssemblyInstance({ id: "c0", partId: "c" }),
            ],
        });
        const loader = new Loader();
        loader.sizes = { a: 60, b: 60, c: 150 };
        const manager = new AssemblyResidencyManager(loader, 100, () => {});

        await manager.sync([node], (bounds) => bounds.min.x === 0);
        expect(node.residentPartIds()).toEqual(["a"]);

        // c alone (150 B) exceeds the 100 B budget: makeRoom must not throw a away only to defer c.
        await manager.sync([node], (bounds) => bounds.min.x === 200);
        expect(node.residentPartIds()).toEqual(["a"]);
        expect(manager.stats().evictions).toBe(0);
        expect(manager.stats().deferredParts).toEqual([`${node.id}:c`]);

        // A visibility change must not reload a part already known not to fit at this revision.
        await manager.sync([node], (bounds) => bounds.min.x === 0);
        await manager.sync([node], (bounds) => bounds.min.x === 200);
        expect(loader.calls).toEqual(["a", "c"]);
        expect(node.residentPartIds()).toEqual(["a"]);
        expect(manager.stats().evictions).toBe(0);
    });
});
