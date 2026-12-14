// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type AssemblyPart, Logger, PubSub, ShapeTypes } from "@chili3d/core";
import type { OccShape } from "@chili3d/wasm";
import type { AssemblyMeshPayload } from "../src/assemblyProtocol";

const workerMock = rs.hoisted(() => {
    const mock = {
        mesh: rs.fn(
            async (_part: Pick<AssemblyPart, "id" | "revision" | "brep">): Promise<AssemblyMeshPayload> => {
                throw new Error("no payload configured");
            },
        ),
        dispose: rs.fn(() => {}),
    };
    // The loader meshes in batches; the mock keeps the old one-shape-per-call assertions by running
    // each part through `mesh` and reporting a rejection as that part's own error.
    const meshBatch = rs.fn((parts: { partId: string; revision: number; brep: string }[]) =>
        Promise.all(
            parts.map((part) =>
                mock.mesh({ id: part.partId, revision: part.revision, brep: part.brep }).then(
                    (payload) => ({ partId: part.partId, payload }),
                    (error: unknown) => ({
                        partId: part.partId,
                        error: error instanceof Error ? error.message : String(error),
                    }),
                ),
            ),
        ),
    );
    return Object.assign(mock, { meshBatch });
});

const wasmMock = rs.hoisted(() => {
    const subFaces: { options: Record<string, unknown>; disposed: boolean }[] = [];
    const subEdges: { options: Record<string, unknown>; disposed: boolean }[] = [];
    const meshers: { shape: unknown; disposed: boolean }[] = [];
    class Mesher {
        readonly shape: unknown;
        disposed = false;
        constructor(shape: unknown) {
            this.shape = shape;
            meshers.push(this);
        }
        get vertexs() {
            return undefined;
        }
        dispose() {
            this.disposed = true;
        }
    }
    class OccSubFaceShape {
        readonly options: Record<string, unknown>;
        disposed = false;
        constructor(options: Record<string, unknown>) {
            this.options = options;
            subFaces.push(this);
        }
        dispose() {
            this.disposed = true;
        }
    }
    class OccSubEdgeShape {
        readonly options: Record<string, unknown>;
        disposed = false;
        constructor(options: Record<string, unknown>) {
            this.options = options;
            subEdges.push(this);
        }
        dispose() {
            this.disposed = true;
        }
    }
    return { subFaces, subEdges, meshers, Mesher, OccSubFaceShape, OccSubEdgeShape };
});

rs.mock("@chili3d/wasm", () => ({
    Mesher: wasmMock.Mesher,
    OccSubFaceShape: wasmMock.OccSubFaceShape,
    OccSubEdgeShape: wasmMock.OccSubEdgeShape,
}));

rs.mock("../src/assemblyMeshLoader", () => ({
    AssemblyWorkerClient: class {
        readonly size = 2;
        mesh = workerMock.mesh;
        meshBatch = workerMock.meshBatch;
        dispose = workerMock.dispose;
    },
    workerSizeOption: (value: number | undefined) => value,
}));

import { OccMeshLoader } from "../src/occMeshLoader";

function documentMock(
    convertToBrep = (_shape: unknown) => ({ isOk: true, value: "brep" }),
    activeView = true,
) {
    const document = {
        application: {
            shapeProvider: {
                converter: { convertToBrep },
            },
            activeView: undefined as { document: unknown } | undefined,
        },
    };
    // The progress readings are sent only for the document on screen; the default mock is that one.
    if (activeView) document.application.activeView = { document };
    return document as never;
}

/// The small-batch shortcut keeps a batch of one Worker message and under off the pool; the tests
/// below assert what the pool does with a handful of shapes, so they opt out of it.
function workerLoader(convert?: (shape: unknown) => { isOk: boolean; value: string }) {
    return new OccMeshLoader(documentMock(convert), { syncMeshLimit: 0 });
}

function source(kind: "face" | "edge", log: string[], measured = 0) {
    // `OccShape.dispose` is idempotent; the fake must be too, since the constructor already disposed
    // the source before the caller's error path disposes every source again. `area`/`length` are the
    // kernel reading the geometry fingerprint compares against; the zero-filled payload measures 0.
    let disposed = false;
    return {
        [kind]: { kind },
        area: rs.fn(() => measured),
        length: rs.fn(() => measured),
        releaseShapeOwnership: rs.fn(() => log.push(`release:${kind}`)),
        dispose: rs.fn(() => {
            if (disposed) return;
            disposed = true;
            log.push(`dispose:${kind}`);
        }),
    };
}

function shapeMock(faces: unknown[], edges: unknown[]) {
    return {
        id: "shape-1",
        // A live wrapper still owns its kernel handle; a disposed one has null here.
        shape: { handle: true },
        hasMesh: false,
        adoptMesh: rs.fn((_mesh: unknown): boolean => true),
        findSubShapes: rs.fn((type: number) => (type === ShapeTypes.face ? faces : edges)),
        // The kernel reading the loader compares each range against; the mock sources report theirs.
        subShapeMeasures: rs.fn((type: number) =>
            Float64Array.from(
                (type === ShapeTypes.face ? faces : edges).map((source) =>
                    type === ShapeTypes.face
                        ? (source as { area(): number }).area()
                        : (source as { length(): number }).length(),
                ),
            ),
        ),
    };
}

function payload(faceRanges: number, edgeRanges: number): AssemblyMeshPayload {
    const ranges = (count: number, size: number) =>
        Array.from({ length: count }, (_, index) => ({ start: 0, count: size, index }));
    return {
        version: 1,
        partId: "shape-1",
        revision: 0,
        faces:
            faceRanges > 0
                ? {
                      position: new Float32Array(9),
                      normal: new Float32Array(9),
                      uv: new Float32Array(6),
                      index: new Uint32Array([0, 1, 2]),
                      range: ranges(faceRanges, 3),
                  }
                : undefined,
        edges: edgeRanges > 0 ? { position: new Float32Array(6), range: ranges(edgeRanges, 2) } : undefined,
        byteLength: 0,
        workerMeshMs: 0,
    };
}

describe("OccMeshLoader", () => {
    beforeEach(() => {
        workerMock.mesh.mockReset();
        workerMock.meshBatch.mockClear();
        workerMock.dispose.mockClear();
        wasmMock.subFaces.length = 0;
        wasmMock.subEdges.length = 0;
        wasmMock.meshers.length = 0;
    });

    test("skips shapes that already have a mesh", async () => {
        const shape = shapeMock([], []);
        (shape as unknown as { hasMesh: boolean }).hasMesh = true;
        const loader = new OccMeshLoader(documentMock());

        await loader.prepare([shape as unknown as OccShape]);

        expect(workerMock.mesh).not.toHaveBeenCalled();
    });

    test("leaves a batch below the synchronous limit to the main-thread mesher", async () => {
        // Sixteen shapes are still within the synchronous limit: the pool gives no parallel gain, and
        // `prepareMeshes` is awaited before the scene build, so a round trip would only lengthen the
        // frame. The scene build's mesher fills these in without leaving the main thread.
        const shapes = Array.from({ length: 16 }, () => shapeMock([], []));
        workerMock.mesh.mockResolvedValue(payload(0, 0));
        const loader = new OccMeshLoader(documentMock());

        await loader.prepare(shapes as unknown as OccShape[]);

        expect(workerMock.meshBatch).not.toHaveBeenCalled();
        // Nothing was adopted here: these shapes are the scene build's to mesh.
        expect(shapes.every((shape) => shape.adoptMesh.mock.calls.length === 0)).toBe(true);
        // Nor is any of them pending: the progressive build must still mesh them in the same frame.
        expect(shapes.every((shape) => loader.isPending(shape as unknown as OccShape) === false)).toBe(true);
    });

    test("hands a batch one shape past the synchronous limit to the pool", async () => {
        const shapes = Array.from({ length: 17 }, () => shapeMock([], []));
        workerMock.mesh.mockResolvedValue(payload(0, 0));
        const loader = new OccMeshLoader(documentMock());

        await loader.prepare(shapes as unknown as OccShape[]);

        // Past the synchronous limit the batch goes to the pool; all seventeen still fit in one
        // Worker message.
        expect(workerMock.meshBatch).toHaveBeenCalledTimes(1);
        expect(shapes.every((shape) => shape.adoptMesh.mock.calls.length === 1)).toBe(true);
    });

    test("reports a batch big enough to wait on and clears the reading when it is over", async () => {
        const readings: [number, number][] = [];
        const handler = (done: number, total: number) => readings.push([done, total]);
        PubSub.default.sub("meshProgress", handler);
        try {
            const log: string[] = [];
            const shapes = Array.from({ length: 64 }, () => shapeMock([source("face", log)], []));
            workerMock.mesh.mockResolvedValue(payload(1, 0));
            const loader = new OccMeshLoader(documentMock());

            await loader.prepare(shapes as unknown as OccShape[]);

            expect(workerMock.mesh).toHaveBeenCalledTimes(64);
            // The batch opens on 0, and the last reading says it is over (the status bar clears on
            // `done === total`); the ones in between may be throttled away.
            expect(readings[0]).toEqual([0, 64]);
            expect(readings.at(-1)).toEqual([64, 64]);
            expect(readings.every(([done]) => done <= 64)).toBe(true);
        } finally {
            PubSub.default.remove("meshProgress", handler);
        }
    });

    test("keeps a background document's progress off the status bar", async () => {
        const readings: [number, number][] = [];
        const handler = (done: number, total: number) => readings.push([done, total]);
        PubSub.default.sub("meshProgress", handler);
        try {
            const shapes = Array.from({ length: 64 }, () => shapeMock([], []));
            workerMock.mesh.mockResolvedValue(payload(0, 0));
            const loader = new OccMeshLoader(documentMock(undefined, false));

            await loader.prepare(shapes as unknown as OccShape[]);

            // The batch still went to the pool; only its reading is withheld.
            expect(workerMock.meshBatch).toHaveBeenCalled();
            expect(readings).toEqual([]);
        } finally {
            PubSub.default.remove("meshProgress", handler);
        }
    });

    test("reports nothing for a batch that finishes within a frame or two", async () => {
        const readings: [number, number][] = [];
        const handler = (done: number, total: number) => readings.push([done, total]);
        PubSub.default.sub("meshProgress", handler);
        try {
            const log: string[] = [];
            const shapes = Array.from({ length: 2 }, () => shapeMock([source("face", log)], []));
            workerMock.mesh.mockResolvedValue(payload(1, 0));
            const loader = workerLoader();

            await loader.prepare(shapes as unknown as OccShape[]);

            expect(workerMock.mesh).toHaveBeenCalledTimes(2);
            expect(readings).toEqual([]);
        } finally {
            PubSub.default.remove("meshProgress", handler);
        }
    });

    test("meshes a big batch as chunks of 32 per Worker message", async () => {
        // 40 shapes: one 32-shape message, then the remaining 8 — two round trips instead of 40,
        // which is what the per-message overhead wants.
        const log: string[] = [];
        const shapes = Array.from({ length: 40 }, () => shapeMock([source("face", log)], []));
        workerMock.mesh.mockResolvedValue(payload(1, 0));
        const loader = new OccMeshLoader(documentMock());

        await loader.prepare(shapes as unknown as OccShape[]);

        expect(workerMock.meshBatch).toHaveBeenCalledTimes(2);
        const sizes = workerMock.meshBatch.mock.calls
            .map(([parts]) => (parts as unknown[]).length)
            .sort((a, b) => a - b);
        expect(sizes).toEqual([8, 32]);
        expect(shapes.filter((shape) => shape.adoptMesh.mock.calls.length === 1)).toHaveLength(40);
    });

    test("reports each Worker chunk as soon as it lands and stops treating it as pending", async () => {
        // 40 shapes, two chunks: the first frame may draw the 32 that landed without waiting for the
        // remaining 8, which is what `prepared` reports chunk by chunk.
        const shapes = Array.from({ length: 40 }, () => shapeMock([], []));
        const releases: (() => void)[] = [];
        const pendingBatch = (parts: { partId: string; revision: number; brep: string }[]) =>
            new Promise<{ partId: string; payload: AssemblyMeshPayload }[]>((resolve) => {
                releases.push(() =>
                    resolve(parts.map((part) => ({ partId: part.partId, payload: payload(0, 0) }))),
                );
            });
        workerMock.meshBatch.mockImplementationOnce(pendingBatch).mockImplementationOnce(pendingBatch);
        const reported: (readonly OccShape[])[] = [];
        const settled = rs.fn(() => {});
        const loader = workerLoader();
        const prepared = loader.prepare(shapes as unknown as OccShape[], {
            onReady: (batch) => {
                reported.push(batch);
            },
            onSettled: settled,
        });

        expect(releases).toHaveLength(2);
        expect(loader.isPending(shapes[0] as unknown as OccShape)).toBe(true);
        (releases[0] as () => void)();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(reported.map((batch) => batch.length)).toEqual([32]);
        expect(loader.isPending(shapes[0] as unknown as OccShape)).toBe(false);
        expect(loader.isPending(shapes[39] as unknown as OccShape)).toBe(true);

        (releases[1] as () => void)();
        await prepared;
        expect(reported.map((batch) => batch.length)).toEqual([32, 8]);
        expect(shapes.every((shape) => loader.isPending(shape as unknown as OccShape) === false)).toBe(true);
        expect(settled).toHaveBeenCalledOnce();
    });

    test("starts a wave only for a call that queues it", async () => {
        const started = rs.fn(() => {});
        const shapes = Array.from({ length: 40 }, () => shapeMock([], []));
        const loader = workerLoader();
        await loader.prepare(shapes as unknown as OccShape[], { onStart: started });

        expect(started).toHaveBeenCalledOnce();

        // The pool adopted every mesh; a later frame queues nothing, so it starts no wave.
        for (const shape of shapes) (shape as unknown as { hasMesh: boolean }).hasMesh = true;
        const again = rs.fn(() => {});
        await loader.prepare(shapes as unknown as OccShape[], { onStart: again });
        expect(again).not.toHaveBeenCalled();
    });

    test("does not report a wave end for a call that queues nothing", async () => {
        const settled = rs.fn(() => {});
        // A batch within the synchronous limit never starts a wave.
        const small = new OccMeshLoader(documentMock());
        await small.prepare([shapeMock([], []) as unknown as OccShape], { onSettled: settled });
        expect(settled).not.toHaveBeenCalled();

        // A second call while the wave is in flight finds everything queued and queues nothing; the
        // wave-end notice belongs to the call that started it alone.
        const shape = shapeMock([], []);
        workerMock.meshBatch.mockImplementationOnce(() => new Promise(() => {}));
        const loader = workerLoader();
        const wave = loader.prepare([shape as unknown as OccShape], { onSettled: settled });
        await loader.prepare([shape as unknown as OccShape], { onSettled: settled });
        expect(settled).not.toHaveBeenCalled();
        loader.dispose();
        void wave;
    });

    test("does not queue a shape twice while its request is in flight", async () => {
        const shape = shapeMock([], []);
        workerMock.meshBatch.mockImplementationOnce(() => new Promise(() => {}));
        const loader = workerLoader();

        const wave = loader.prepare([shape as unknown as OccShape]);
        expect(loader.isPending(shape as unknown as OccShape)).toBe(true);

        // A second frame while the Worker is still meshing must not post the same shape again.
        await loader.prepare([shape as unknown as OccShape]);
        expect(workerMock.meshBatch).toHaveBeenCalledOnce();

        loader.dispose();
        void wave;
    });

    test("disposes the worker pool", () => {
        const loader = new OccMeshLoader(documentMock());
        loader.dispose();
        expect(workerMock.dispose).toHaveBeenCalledOnce();
    });

    test("refuses ranges whose index is not their position", async () => {
        // Two equal-area faces cannot be told apart by the geometry check, so a reordered index would
        // transfer the same handle twice — a use-after-free the Release build cannot catch.
        const log: string[] = [];
        const shape = shapeMock([source("face", log), source("face", log)], []);
        const misordered = payload(2, 0);
        misordered.faces!.index = new Uint32Array([0, 1, 2, 0, 2, 1]);
        misordered.faces!.range = [
            { start: 0, count: 3, index: 1 },
            { start: 3, count: 3, index: 0 },
        ];
        workerMock.mesh.mockResolvedValue(misordered);
        const warn = rs.spyOn(Logger, "warn").mockImplementation(() => {});
        try {
            const loader = workerLoader();
            await expect(loader.prepare([shape as unknown as OccShape])).resolves.toBeUndefined();

            expect(shape.adoptMesh).not.toHaveBeenCalled();
            expect(wasmMock.subFaces).toHaveLength(0);
            // The measures are read without a wrapper per sub-shape, so nothing here owns a handle.
            expect(log).toEqual([]);
            expect(warn).toHaveBeenCalledOnce();
        } finally {
            warn.mockRestore();
        }
    });

    test("refuses a worker mesh whose meshed geometry does not match the sub-shape", async () => {
        const log: string[] = [];
        // The kernel reads 10 mm² where the transferred triangles measure 0.5 mm²: the range belongs
        // to another face (a reordered BREP round trip) even though every count checks out.
        const shape = shapeMock([source("face", log, 10)], []);
        const mismatched = payload(1, 0);
        mismatched.faces!.position = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
        mismatched.faces!.index = new Uint32Array([0, 1, 2]);
        workerMock.mesh.mockResolvedValue(mismatched);
        const loader = workerLoader();
        await loader.prepare([shape as unknown as OccShape]);

        expect(shape.adoptMesh).not.toHaveBeenCalled();
        expect(wasmMock.subFaces).toHaveLength(0);
        expect(log).toEqual([]);
    });

    test("refuses a worker mesh whose range count does not cover every face", async () => {
        // The kernel skips a face it could not triangulate, shifting every later range index onto the
        // wrong face; the loader must not map those nodes onto the shape.
        const log: string[] = [];
        const face0 = source("face", log);
        const face1 = source("face", log);
        const shape = shapeMock([face0, face1], []);
        workerMock.mesh.mockResolvedValue(payload(1, 0));
        const loader = workerLoader();

        await loader.prepare([shape as unknown as OccShape]);

        expect(shape.adoptMesh).not.toHaveBeenCalled();
        expect(log).toEqual([]);
        expect(wasmMock.subFaces).toHaveLength(0);

        // The refusal is remembered: a later rebuild must not queue the same request again.
        await loader.prepare([shape as unknown as OccShape]);
        expect(workerMock.mesh).toHaveBeenCalledOnce();
    });

    test("adopts a matching worker mesh and defers each range's sub-shape handle", async () => {
        const log: string[] = [];
        const face = source("face", log);
        const edge = source("edge", log);
        const shape = shapeMock([face], [edge]);
        workerMock.mesh.mockResolvedValue(payload(1, 1));
        const loader = workerLoader();

        await loader.prepare([shape as unknown as OccShape]);

        expect(shape.adoptMesh).toHaveBeenCalledOnce();
        const mesh = shape.adoptMesh.mock.calls[0][0] as {
            faces: { range: { shape: unknown }[] };
            edges: { range: { shape: unknown }[] };
        };
        expect(mesh.faces.range[0].shape).toBe(wasmMock.subFaces[0]);
        expect(mesh.edges.range[0].shape).toBe(wasmMock.subEdges[0]);
        // The range names its sub-shape by parent + index and resolves the kernel handle on first
        // use: no handle is transferred or read while the mesh is built.
        expect(wasmMock.subFaces[0].options).toMatchObject({ index: 0 });
        expect(wasmMock.subEdges[0].options).toMatchObject({ index: 0 });
        // No handle and no id: both are derived from the parent shape and the index on demand.
        expect(wasmMock.subFaces[0].options["shape"]).toBeUndefined();
        expect(wasmMock.subEdges[0].options["shape"]).toBeUndefined();
        expect(wasmMock.subFaces[0].options["id"]).toBeUndefined();
        expect(wasmMock.subEdges[0].options["id"]).toBeUndefined();
        // The measures came back as numbers, so there is no enumeration wrapper to release.
        expect(log).toEqual([]);
        expect(wasmMock.subFaces[0].disposed).toBe(false);
    });

    test("skips a shape disposed while the worker request was in flight", async () => {
        const log: string[] = [];
        const shape = shapeMock([source("face", log)], []);
        const convert = rs.fn((_shape: unknown) => ({ isOk: true, value: "brep" }));
        workerMock.mesh.mockImplementation(async () => {
            // Deleted by `ShapeNode.disposeInternal` while the Worker was meshing: no handle left to
            // enumerate, and handing the kernel a null shape would abort the module.
            (shape as unknown as { shape: unknown }).shape = null;
            return payload(1, 0);
        });
        const loader = workerLoader(convert);

        await loader.prepare([shape as unknown as OccShape]);

        // The converter ran while the handle was still alive; nothing ran after it was gone.
        expect(convert).toHaveBeenCalledOnce();
        expect(shape.findSubShapes).not.toHaveBeenCalled();
        expect(shape.subShapeMeasures).not.toHaveBeenCalled();
        expect(shape.adoptMesh).not.toHaveBeenCalled();
        expect(log).toEqual([]);
    });

    test("skips a shape disposed before its batch starts", async () => {
        const log: string[] = [];
        const shape = shapeMock([source("face", log)], []);
        (shape as unknown as { shape: unknown }).shape = null;
        const convert = rs.fn((_shape: unknown) => ({ isOk: true, value: "brep" }));
        workerMock.mesh.mockResolvedValue(payload(1, 0));
        const loader = workerLoader(convert);

        await loader.prepare([shape as unknown as OccShape]);

        expect(convert).not.toHaveBeenCalled();
        expect(workerMock.mesh).not.toHaveBeenCalled();
        expect(shape.adoptMesh).not.toHaveBeenCalled();
    });

    test("builds the mesh without reading a source handle", async () => {
        // The range resolves its handle from the shape on demand, so a source wrapper whose handle
        // is already gone (it throws on `.face`) can no longer fail the mapping.
        const log: string[] = [];
        const broken = {
            get face(): unknown {
                throw new Error("deleted handle");
            },
            area: rs.fn(() => 0),
            releaseShapeOwnership: rs.fn(() => log.push("release:face")),
            dispose: rs.fn(() => log.push("dispose:face")),
        };
        const shape = shapeMock([broken], []);
        workerMock.mesh.mockResolvedValue(payload(1, 0));
        const loader = workerLoader();

        await loader.prepare([shape as unknown as OccShape]);

        expect(shape.adoptMesh).toHaveBeenCalledOnce();
        expect(wasmMock.subFaces).toHaveLength(1);
        expect(wasmMock.subFaces[0].options).toMatchObject({ index: 0 });
        expect(log).toEqual([]);
    });

    test("disposes the worker mesh when the shape refuses to adopt it", async () => {
        const log: string[] = [];
        const shape = shapeMock([source("face", log)], []);
        shape.adoptMesh.mockReturnValue(false);
        workerMock.mesh.mockResolvedValue(payload(1, 0));
        const loader = workerLoader();

        await loader.prepare([shape as unknown as OccShape]);

        expect(shape.adoptMesh).toHaveBeenCalledOnce();
        expect(wasmMock.subFaces[0].disposed).toBe(true);
        expect(wasmMock.meshers[0].disposed).toBe(true);
    });

    test("keeps the frame alive when the worker fails, retries the next rebuild, and warns once", async () => {
        const log: string[] = [];
        const shape = shapeMock([source("face", log)], []);
        workerMock.mesh.mockRejectedValue(new Error("worker crashed"));
        const warn = rs.spyOn(Logger, "warn").mockImplementation(() => {});
        try {
            const loader = workerLoader();
            await expect(loader.prepare([shape as unknown as OccShape])).resolves.toBeUndefined();
            expect(shape.adoptMesh).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledOnce();

            // A crash or timeout is transient: the next rebuild tries again, without a second warning.
            await loader.prepare([shape as unknown as OccShape]);
            expect(workerMock.mesh).toHaveBeenCalledTimes(2);
            expect(warn).toHaveBeenCalledOnce();

            // A shape that keeps failing would hold a frame for the timeout on every edit; after the
            // budget it is meshed synchronously for the session.
            await loader.prepare([shape as unknown as OccShape]);
            expect(workerMock.mesh).toHaveBeenCalledTimes(2);
        } finally {
            warn.mockRestore();
        }
    });
});
