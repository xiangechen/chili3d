// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type AssemblyPart, Logger, ShapeTypes } from "@chili3d/core";
import type { OccShape } from "@chili3d/wasm";
import type { AssemblyMeshPayload } from "../src/assemblyProtocol";

const workerMock = rs.hoisted(() => ({
    mesh: rs.fn(
        async (_part: Pick<AssemblyPart, "id" | "revision" | "brep">): Promise<AssemblyMeshPayload> => {
            throw new Error("no payload configured");
        },
    ),
    dispose: rs.fn(() => {}),
}));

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
        dispose = workerMock.dispose;
    },
    workerSizeOption: (value: number | undefined) => value,
}));

import { OccMeshLoader } from "../src/occMeshLoader";

function documentMock(convertToBrep = (_shape: unknown) => ({ isOk: true, value: "brep" })) {
    return {
        application: {
            shapeProvider: {
                converter: { convertToBrep },
            },
        },
    } as never;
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
            const loader = new OccMeshLoader(documentMock());
            await expect(loader.prepare([shape as unknown as OccShape])).resolves.toBeUndefined();

            expect(shape.adoptMesh).not.toHaveBeenCalled();
            expect(wasmMock.subFaces).toHaveLength(0);
            expect(log.filter((entry) => entry === "dispose:face")).toHaveLength(2);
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
        const loader = new OccMeshLoader(documentMock());
        await loader.prepare([shape as unknown as OccShape]);

        expect(shape.adoptMesh).not.toHaveBeenCalled();
        expect(wasmMock.subFaces).toHaveLength(0);
        expect(log).toEqual(["dispose:face"]);
    });

    test("refuses a worker mesh whose range count does not cover every face", async () => {
        // The kernel skips a face it could not triangulate, shifting every later range index onto the
        // wrong face; the loader must not map those nodes onto the shape.
        const log: string[] = [];
        const face0 = source("face", log);
        const face1 = source("face", log);
        const shape = shapeMock([face0, face1], []);
        workerMock.mesh.mockResolvedValue(payload(1, 0));
        const loader = new OccMeshLoader(documentMock());

        await loader.prepare([shape as unknown as OccShape]);

        expect(shape.adoptMesh).not.toHaveBeenCalled();
        expect(log).toEqual(["dispose:face", "dispose:face"]);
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
        const loader = new OccMeshLoader(documentMock());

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
        // The enumeration wrappers go last; their handles were never handed to a range.
        expect(log).toEqual(["dispose:face", "dispose:edge"]);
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
        const loader = new OccMeshLoader(documentMock(convert));

        await loader.prepare([shape as unknown as OccShape]);

        // The converter ran while the handle was still alive; nothing ran after it was gone.
        expect(convert).toHaveBeenCalledOnce();
        expect(shape.findSubShapes).not.toHaveBeenCalled();
        expect(shape.adoptMesh).not.toHaveBeenCalled();
        expect(log).toEqual([]);
    });

    test("skips a shape disposed before its batch starts", async () => {
        const log: string[] = [];
        const shape = shapeMock([source("face", log)], []);
        (shape as unknown as { shape: unknown }).shape = null;
        const convert = rs.fn((_shape: unknown) => ({ isOk: true, value: "brep" }));
        workerMock.mesh.mockResolvedValue(payload(1, 0));
        const loader = new OccMeshLoader(documentMock(convert));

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
        const loader = new OccMeshLoader(documentMock());

        await loader.prepare([shape as unknown as OccShape]);

        expect(shape.adoptMesh).toHaveBeenCalledOnce();
        expect(wasmMock.subFaces).toHaveLength(1);
        expect(wasmMock.subFaces[0].options).toMatchObject({ index: 0 });
        expect(log).toEqual(["dispose:face"]);
    });

    test("disposes the worker mesh when the shape refuses to adopt it", async () => {
        const log: string[] = [];
        const shape = shapeMock([source("face", log)], []);
        shape.adoptMesh.mockReturnValue(false);
        workerMock.mesh.mockResolvedValue(payload(1, 0));
        const loader = new OccMeshLoader(documentMock());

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
            const loader = new OccMeshLoader(documentMock());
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
