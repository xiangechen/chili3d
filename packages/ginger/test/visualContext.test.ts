// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    AssemblyInstance,
    AssemblyNode,
    AssemblyPart,
    BoundingBox,
    DimensionAnnotation,
    defaultFontService,
    EditableShapeNode,
    GroupNode,
    type ISubShape,
    Material,
    Matrix4,
    Mesh,
    MeshDataUtils,
    MeshNode,
    Plane,
    SectionPlaneNode,
    ShapeTypes,
    TextAnnotation,
    VisualConfig,
    VisualStates,
    XYZ,
} from "@chili3d/core";
import { MockShape, TestDocument } from "@chili3d/core/test-utils";
import type { WebModel } from "../lib/ginger_web";
import { type AnnotationCamera, annotationDraws } from "../src/annotations";
import type { AssemblyMeshLoadResult, IAssemblyMeshLoader } from "../src/assemblyMeshLoader";
import { GingerHighlighter } from "../src/highlighter";
import { TRANSIENT_BASE_LAYER, TRANSIENT_OVERLAY_LAYER } from "../src/transientRenderer";
import type { GingerDocument } from "../src/types";
import { GingerVisualContext } from "../src/visualContext";
import { GHOST_FLAG, GingerVisualObject, HIDDEN_FLAG } from "../src/visualObject";

function addSolid(context: GingerVisualContext, document: TestDocument, referenceGeometry = false) {
    const solid = new MockShape({ id: "solid" });
    const face = Object.assign(new MockShape({ id: "face", shapeType: ShapeTypes.face }), {
        index: 0,
        parent: solid,
    }) as unknown as ISubShape;
    const edge = Object.assign(new MockShape({ id: "edge", shapeType: ShapeTypes.edge }), {
        index: 0,
        parent: solid,
    }) as unknown as ISubShape;
    Object.defineProperty(solid, "mesh", {
        value: {
            faces: {
                position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
                normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
                uv: new Float32Array([0, 0, 1, 0, 0, 1]),
                index: new Uint32Array([0, 1, 2]),
                range: [{ start: 0, count: 3, shape: face }],
                groups: [],
            },
            edges: {
                position: new Float32Array([0, 0, 0, 1, 0, 0]),
                range: [{ start: 0, count: 2, shape: edge }],
                lineType: "solid",
            },
            vertexs: undefined,
        },
    });
    const node = new EditableShapeNode({ document, name: "solid", shape: solid });
    if (referenceGeometry) Object.defineProperty(node, "isReferenceGeometry", { value: true });
    context.addNode([node]);
    return node;
}

/// A solid the Worker pool has not meshed yet: reading `mesh` would stand in for the synchronous
/// mesher here, so the test counts the reads instead of tessellating. `boundingBox` is the kernel's
/// answer, which the renderer is allowed to ask for at any time.
function addUnmeshedSolid(context: GingerVisualContext, document: TestDocument) {
    const solid = new MockShape({ id: "unmeshed" });
    const face = Object.assign(new MockShape({ id: "face", shapeType: ShapeTypes.face }), {
        index: 0,
        parent: solid,
    }) as unknown as ISubShape;
    const edge = Object.assign(new MockShape({ id: "edge", shapeType: ShapeTypes.edge }), {
        index: 0,
        parent: solid,
    }) as unknown as ISubShape;
    let meshReads = 0;
    Object.defineProperty(solid, "mesh", {
        configurable: true,
        get() {
            meshReads++;
            return {
                faces: {
                    position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
                    normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
                    uv: new Float32Array([0, 0, 1, 0, 0, 1]),
                    index: new Uint32Array([0, 1, 2]),
                    range: [{ start: 0, count: 3, shape: face }],
                    groups: [],
                },
                edges: {
                    position: new Float32Array([0, 0, 0, 1, 0, 0]),
                    range: [{ start: 0, count: 2, shape: edge }],
                    lineType: "solid" as const,
                },
                vertexs: undefined,
            };
        },
    });
    Object.defineProperty(solid, "hasMesh", { value: false, writable: true, configurable: true });
    Object.defineProperty(solid, "kernelBoundingBox", {
        value: () => new BoundingBox({ x: -2, y: -2, z: -2 }, { x: 2, y: 2, z: 2 }),
    });
    const node = new EditableShapeNode({ document, name: "unmeshed", shape: solid });
    context.addNode([node]);
    return {
        node,
        meshReads: () => meshReads,
        adoptMesh() {
            (solid as unknown as { hasMesh: boolean }).hasMesh = true;
        },
    };
}

describe("GingerVisualContext reference geometry", () => {
    beforeEach(() => {
        rs.spyOn(defaultFontService, "ensureLoaded").mockImplementation(() => {});
    });

    afterEach(() => {
        rs.restoreAllMocks();
    });

    test("renders a reference-geometry ShapeNode such as a datum plane", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        try {
            const node = addSolid(context, document, true);

            const visual = context.getVisual(node) as GingerVisualObject | undefined;
            expect(visual).toBeInstanceOf(GingerVisualObject);
            if (visual === undefined) throw new Error("reference geometry has no visual");
            expect(context.getNode(visual)).toBe(node);
            expect(context.shapeCount).toBe(1);
            const scene = context.buildScene();
            expect(scene.instances).toHaveLength(1);
            expect(scene.lineInstances).toHaveLength(1);
        } finally {
            context.dispose();
        }
    });

    test("still skips reference geometry without a display shape", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        try {
            const node = new SectionPlaneNode({ document, plane: Plane.XY });

            context.addNode([node]);

            expect(context.getVisual(node)).toBeUndefined();
            expect(context.shapeCount).toBe(0);
        } finally {
            context.dispose();
        }
    });
});

describe("GingerVisualContext incremental editing", () => {
    // Unit tests do not fetch fonts over the network: text appears only once the font arrives, so the
    // annotation tests only need geometry registration. Restored after every test, even a failing one.
    beforeEach(() => {
        rs.spyOn(defaultFontService, "ensureLoaded").mockImplementation(() => {});
    });

    afterEach(() => {
        rs.restoreAllMocks();
    });

    test("schedules an empty assembly without enumerating ordinary visuals", async () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        try {
            addSolid(context, document);
            const visuals = rs.spyOn(context, "visuals");
            const assembly = context as unknown as { assembly: { schedule(...args: unknown[]): void } };
            const schedule = rs.spyOn(assembly.assembly, "schedule");

            await context.updateAssembly({ isBoundsVisible: () => true });
            expect(visuals).not.toHaveBeenCalled();
            expect(schedule).toHaveBeenCalledOnce();
            expect(context.usesNativeAssemblyStreaming()).toBe(false);
        } finally {
            context.dispose();
        }
    });

    test("passes only assembly nodes to the residency schedule and none once they are removed", async () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        try {
            addSolid(context, document);
            const part = new AssemblyPart({ id: "part", brep: "brep", bounds: [0, 0, 0, 1, 1, 1] });
            const assembly = new AssemblyNode({
                document,
                name: "assembly",
                parts: [part],
                instances: [new AssemblyInstance({ id: "instance", partId: part.id })],
            });
            context.addNode([assembly]);
            const internals = context as unknown as {
                assembly: { schedule(nodes: unknown[], visible: unknown): void };
            };
            const schedule = rs.spyOn(internals.assembly, "schedule");

            await context.updateAssembly({ isBoundsVisible: () => true });
            expect(schedule.mock.calls[0][0]).toEqual([assembly]);

            context.removeNode([assembly]);
            await context.updateAssembly({ isBoundsVisible: () => true });
            expect(schedule.mock.calls[1][0]).toEqual([]);
        } finally {
            context.dispose();
        }
    });

    test("invalidates cached GPU candidate support when display flags change", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        try {
            const node = addSolid(context, document);
            expect(context.supportsGpuPickCandidates()).toBe(true);

            context.setNodeOnTop([node], true);
            expect(context.supportsGpuPickCandidates()).toBe(false);
            context.setNodeOnTop([node], false);
            expect(context.supportsGpuPickCandidates()).toBe(true);
        } finally {
            context.dispose();
        }
    });

    test("batches moves and visibility or lock flags without rebuilding geometry", async () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const node = addSolid(context, document);
        const initialBounds = context.getVisual(node)?.worldBoundingBox();
        expect([initialBounds?.max.x, initialBounds?.max.y, initialBounds?.max.z]).toEqual([1, 1, 0]);
        const initial = context.buildScene();
        const entityId = (context.getVisual(node) as GingerVisualObject).metadata!.entityId;
        context.applyInstanceMapping({ [entityId]: { surface: [0], line: [1] } });
        const revision = context.sceneRevision;
        const updateInstances = rs.fn(async (_json: string) => "Refitted");
        const renderer = { updateInstances } as unknown as WebModel;

        node.transform = Matrix4.fromTranslation(4, 5, 6);
        await context.syncIncremental(renderer);
        expect(context.sceneRevision).toBe(revision);
        expect(updateInstances).toHaveBeenCalledTimes(1);
        const moves = JSON.parse(updateInstances.mock.calls[0][0]);
        expect(moves).toHaveLength(2);
        expect(moves.every((change: { kind: string }) => change.kind === "transform")).toBe(true);
        expect(moves[0].transform.slice(12, 15)).toEqual([4, 5, 6]);
        expect(moves[0].worldAabb).toEqual([4, 5, 6, 5, 6, 6]);

        const visual = context.getVisual(node)!;
        visual.locked = true;
        context.setVisible(node, false);
        await context.syncIncremental(renderer);
        expect(context.sceneRevision).toBe(revision);
        expect(updateInstances).toHaveBeenCalledTimes(2);
        const flags = JSON.parse(updateInstances.mock.calls[1][0]);
        expect(flags).toHaveLength(2);
        expect(flags.every((change: { flags: number }) => change.flags === (1 << 4) + (1 << 5))).toBe(true);

        const rebuilt = context.buildScene();
        expect(rebuilt.instances[0].flags).toBe((1 << 4) + (1 << 5));
        expect(rebuilt.lineInstances[0].flags).toBe((1 << 4) + (1 << 5));
        expect(initial.meshes[0].key).toBe(rebuilt.meshes[0].key);
        context.dispose();
    });

    test("sends locked-only changes as one binary flag batch", async () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const node = addSolid(context, document);
        context.buildScene();
        const entityId = (context.getVisual(node) as GingerVisualObject).metadata!.entityId;
        context.applyInstanceMapping({ [entityId]: { surface: [0], line: [1] } });
        const updateInstances = rs.fn(async (_json: string) => "Refitted");
        const updateInstanceFlagsBinary = rs.fn(async (_payload: Uint8Array) => "Refitted");
        const renderer = { updateInstances, updateInstanceFlagsBinary } as unknown as WebModel;
        const transientRevision = context.transientRevision;

        // Locking is what an edit session does to every other visual. It changes the instance
        // flags the shader paints grey, so it still uploads — as fixed pairs, not JSON, and
        // without re-sending the transient layer.
        const visual = context.getVisual(node) as GingerVisualObject;
        visual.locked = true;
        await context.syncIncremental(renderer);

        expect(updateInstances).not.toHaveBeenCalled();
        expect(updateInstanceFlagsBinary).toHaveBeenCalledTimes(1);
        const payload = updateInstanceFlagsBinary.mock.calls[0][0];
        const words = new Uint32Array(payload.buffer, payload.byteOffset, payload.byteLength / 4);
        expect([...words]).toEqual([0, 1 << 5, 1, 1 << 5]);
        expect(context.transientRevision).toBe(transientRevision);
        expect(visual.flags).toBe(1 << 5);
        context.dispose();
    });

    test("binary flag batch keeps the wireframe and ghost bits on surfaces", async () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const node = addSolid(context, document);
        context.buildScene();
        const entityId = (context.getVisual(node) as GingerVisualObject).metadata!.entityId;
        context.applyInstanceMapping({ [entityId]: { surface: [0], line: [1] } });
        const updateInstances = rs.fn(async (_json: string) => "Refitted");
        const updateInstanceFlagsBinary = rs.fn(async (_payload: Uint8Array) => "Refitted");
        const renderer = { updateInstances, updateInstanceFlagsBinary } as unknown as WebModel;

        const visual = context.getVisual(node) as GingerVisualObject;
        visual.ghostFaces = true;
        visual.locked = true;
        context.setFacesVisible(false);
        await context.syncIncremental(renderer);

        expect(updateInstances).not.toHaveBeenCalled();
        const payload = updateInstanceFlagsBinary.mock.calls[0][0];
        const words = new Uint32Array(payload.buffer, payload.byteOffset, payload.byteLength / 4);
        expect(words[1]).toBe((1 << 5) | HIDDEN_FLAG | GHOST_FLAG);
        expect(words[3]).toBe(1 << 5);
        context.dispose();
    });

    test("re-queues transforms and flags when the binary flag upload fails", async () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const node = addSolid(context, document);
        context.buildScene();
        const entityId = (context.getVisual(node) as GingerVisualObject).metadata!.entityId;
        context.applyInstanceMapping({ [entityId]: { surface: [0], line: [1] } });
        let fail = true;
        const updateInstances = rs.fn(async (_json: string) => "Refitted");
        const updateInstanceFlagsBinary = rs.fn(async (_payload: Uint8Array) => {
            if (fail) throw new Error("flags failed");
            return "Refitted";
        });
        const renderer = { updateInstances, updateInstanceFlagsBinary } as unknown as WebModel;

        node.transform = Matrix4.fromTranslation(4, 5, 6);
        (context.getVisual(node) as GingerVisualObject).locked = true;
        await expect(context.syncIncremental(renderer)).rejects.toThrow("flags failed");

        fail = false;
        await context.syncIncremental(renderer);
        expect(updateInstances).toHaveBeenCalledTimes(2);
        expect(updateInstanceFlagsBinary).toHaveBeenCalledTimes(2);
        const retried = updateInstanceFlagsBinary.mock.calls[1][0];
        const words = new Uint32Array(retried.buffer, retried.byteOffset, retried.byteLength / 4);
        expect([...words]).toEqual([0, 1 << 5, 1, 1 << 5]);
        context.dispose();
    });

    test("marks a node on top through the instance flags", async () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const node = addSolid(context, document);
        context.buildScene();
        const entityId = (context.getVisual(node) as GingerVisualObject).metadata!.entityId;
        context.applyInstanceMapping({ [entityId]: { surface: [0], line: [1] } });
        const updateInstances = rs.fn(async (_json: string) => "Refitted");
        const renderer = { updateInstances } as unknown as WebModel;

        context.setNodeOnTop([node], true);
        await context.syncIncremental(renderer);
        const onTop = JSON.parse(updateInstances.mock.calls[0][0]);
        expect(onTop).toHaveLength(2);
        expect(onTop.every((change: { flags: number }) => change.flags === 1 << 6)).toBe(true);
        // After a full scene rebuild (material change, structural change), visual.flags carries
        // the flags again.
        const scene = context.buildScene();
        expect(scene.instances[0].flags).toBe(1 << 6);
        expect(scene.lineInstances[0].flags).toBe(1 << 6);
        // buildScene rebuilt the entity list, so the incremental path's slot mapping must
        // be backfilled again.
        context.applyInstanceMapping({ [entityId]: { surface: [0], line: [1] } });

        context.setNodeOnTop([node], false);
        await context.syncIncremental(renderer);
        const flags = JSON.parse(updateInstances.mock.calls[1][0]);
        expect(flags).toHaveLength(2);
        expect(flags.every((change: { flags: number }) => change.flags === 0)).toBe(true);
        expect((context.getVisual(node) as GingerVisualObject).flags).toBe(0);
        context.dispose();
    });

    test("hides surfaces and keeps edges in wireframe mode", async () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const node = addSolid(context, document);
        context.buildScene();
        const entityId = (context.getVisual(node) as GingerVisualObject).metadata!.entityId;
        context.applyInstanceMapping({ [entityId]: { surface: [0], line: [1] } });
        const revision = context.sceneRevision;
        const updateInstances = rs.fn(async (_json: string) => "Refitted");
        const renderer = { updateInstances } as unknown as WebModel;

        // Wireframe mode only pushes instance flags; it does not rebuild geometry.
        context.setFacesVisible(false);
        await context.syncIncremental(renderer);
        expect(context.sceneRevision).toBe(revision);
        const flags = JSON.parse(updateInstances.mock.calls[0][0]);
        expect(flags).toEqual([
            { kind: "flags", index: 0, flags: 1 << 4 },
            { kind: "flags", index: 1, flags: 0 },
        ]);
        // A later full rebuild must also honor the wireframe state: surfaces carry the hidden bit,
        // edges do not.
        const scene = context.buildScene();
        expect(scene.instances[0].flags).toBe(1 << 4);
        expect(scene.lineInstances[0].flags).toBe(0);

        context.applyInstanceMapping({ [entityId]: { surface: [0], line: [1] } });
        context.setFacesVisible(true);
        await context.syncIncremental(renderer);
        const restored = JSON.parse(updateInstances.mock.calls[1][0]);
        expect(restored.every((change: { flags: number }) => change.flags === 0)).toBe(true);
        context.dispose();
    });

    test("keeps structural changes and committed entities when patch preparation is not committed", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const node = addSolid(context, document);
        context.buildScene();
        const visual = context.getVisual(node) as GingerVisualObject;
        const entities = visual.entities;
        context.redrawNode([node]);

        const first = context.buildPatch();
        expect(first).toBeDefined();
        expect(visual.entities).toBe(entities);
        expect(visual.shapeDirty).toBe(true);
        const retry = context.buildPatch();
        expect(retry).toBeDefined();
        expect(retry?.changed).toEqual([visual]);
        expect(visual.entities).toBe(entities);
        context.dispose();
    });

    test("keeps edits that arrive while an incremental GPU update is pending", async () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const node = addSolid(context, document);
        context.buildScene();
        const entityId = (context.getVisual(node) as GingerVisualObject).metadata!.entityId;
        context.applyInstanceMapping({ [entityId]: { surface: [0], line: [1] } });
        let release = () => {};
        const pending = new Promise<void>((resolve) => (release = resolve));
        let calls = 0;
        const updateInstances = rs.fn(async (_json: string) => {
            if (++calls === 1) await pending;
            return "Refitted";
        });
        const renderer = { updateInstances } as unknown as WebModel;

        node.transform = Matrix4.fromTranslation(4, 0, 0);
        const first = context.syncIncremental(renderer);
        await Promise.resolve();
        node.transform = Matrix4.fromTranslation(8, 0, 0);
        release();
        await first;
        await context.syncIncremental(renderer);

        expect(updateInstances).toHaveBeenCalledTimes(2);
        const latest = JSON.parse(updateInstances.mock.calls[1][0]);
        expect(latest).toHaveLength(2);
        expect(latest[0].transform.slice(12, 15)).toEqual([8, 0, 0]);
        context.dispose();
    });

    test("backfills real renderer slots after a split mesh", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const node = addSolid(context, document);
        context.buildScene();
        const visual = context.getVisual(node) as GingerVisualObject;
        const entityId = visual.metadata!.entityId;
        expect(visual.instanceIndex).toBeUndefined();
        expect(visual.lineInstanceIndex).toBeUndefined();

        context.applyInstanceMapping({ [entityId]: { surface: [3, 4], line: [7] } });

        expect(visual.entities[0].surfaceInstanceIndexes).toEqual([3, 4]);
        expect(visual.instanceIndex).toBe(3);
        expect(visual.entities[0].lineInstanceIndexes).toEqual([7]);
        expect(visual.lineInstanceIndex).toBe(7);
        context.dispose();
    });

    test("falls back to a full rebuild when materials change during a structural edit", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const node = addSolid(context, document);
        context.buildScene();
        const material = new Material({ document, id: "painted", name: "painted", color: 0xff0000 });
        document.modelManager.materials.push(material);
        node.materialId = material.id;
        context.redrawNode([node]);
        material.color = 0x00ff00;

        expect(context.buildPatch()).toBeUndefined();
        const rebuilt = context.buildScene();
        expect(rebuilt.materials.some((item) => item.baseColor[0] === 0 && item.baseColor[1] === 1)).toBe(
            true,
        );
        context.dispose();
    });

    test("schedules a redraw when the material collection or a material property changes", () => {
        const document = new TestDocument();
        const update = rs.fn(() => {});
        document.visual.update = update;
        const context = new GingerVisualContext(document);
        addSolid(context, document);
        context.buildScene();

        const material = new Material({ document, id: "painted", name: "painted", color: 0xff0000 });
        document.modelManager.materials.push(material);
        // `markDirty` alone only bumps versions; without an update the viewport keeps the old colour
        // after a material edit (which happens inside a property Transaction).
        expect(update).toHaveBeenCalledTimes(1);

        material.color = 0x00ff00;
        expect(update).toHaveBeenCalledTimes(2);
        context.dispose();
    });

    test("propagates node moves into incremental transform updates", async () => {
        const document = new TestDocument();
        const update = rs.fn(() => {});
        document.visual.update = update;
        const context = new GingerVisualContext(document);
        const node = addSolid(context, document);
        context.buildScene();
        const visual = context.getVisual(node) as GingerVisualObject;
        const entityId = visual.metadata!.entityId;
        context.applyInstanceMapping({ [entityId]: { surface: [0], line: [1] } });
        document.modelManager.addNode(node);
        // Moving under a transformed GroupNode: the move branch must push the new world transform
        // to every slot.
        const parent = new GroupNode({ document, name: "group" });
        parent.transform = Matrix4.fromTranslation(10, 0, 0);
        document.modelManager.addNode(parent);
        node.parent!.move(node, parent);

        const updateInstances = rs.fn(async (_json: string) => "Refitted");
        await context.syncIncremental({ updateInstances } as unknown as WebModel);
        const changes = JSON.parse(updateInstances.mock.calls[0][0]);
        const transforms = changes.filter((change: { kind: string }) => change.kind === "transform");
        expect(transforms).toHaveLength(2);
        expect(transforms[0].transform.slice(12, 15)).toEqual([10, 0, 0]);
        expect(update).toHaveBeenCalled();
        context.dispose();
    });

    test("propagates non-visual parent transform changes", async () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const node = addSolid(context, document);
        context.buildScene();
        const visual = context.getVisual(node) as GingerVisualObject;
        const entityId = visual.metadata!.entityId;
        context.applyInstanceMapping({ [entityId]: { surface: [0], line: [1] } });
        document.modelManager.addNode(node);
        const parent = new GroupNode({ document, name: "group" });
        document.modelManager.addNode(parent);
        node.parent!.move(node, parent);
        const consume = rs.fn(async (_json: string) => "Refitted");
        await context.syncIncremental({ updateInstances: consume } as unknown as WebModel);

        // GroupNode is not in nodeMap, so a parent transform change must be pushed to the subtree by
        // the ancestor listener.
        parent.transform = Matrix4.fromTranslation(7, 0, 0);
        const updateInstances = rs.fn(async (_json: string) => "Refitted");
        await context.syncIncremental({ updateInstances } as unknown as WebModel);
        const changes = JSON.parse(updateInstances.mock.calls[0][0]);
        const transforms = changes.filter((change: { kind: string }) => change.kind === "transform");
        expect(transforms).toHaveLength(2);
        expect(transforms[0].transform.slice(12, 15)).toEqual([7, 0, 0]);
        context.dispose();
    });

    test("incremental cleanup drops unchanged entries but keeps edits made during the build", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const makeAssembly = (name: string) => {
            const part = new AssemblyPart({ id: `${name}-p`, brep: name, bounds: [0, 0, 0, 1, 1, 1] });
            const node = new AssemblyNode({
                document,
                name,
                parts: [part],
                instances: [new AssemblyInstance({ id: `${name}-i`, partId: part.id })],
            });
            context.addNode([node]);
            return { node, visual: context.getVisual(node) as GingerVisualObject };
        };
        const changing = makeAssembly("changing");
        const unchanged = makeAssembly("unchanged");
        const internals = context as unknown as {
            transformChanges: Set<GingerVisualObject>;
            flagChanges: Set<GingerVisualObject>;
            structuralChanges: Set<GingerVisualObject>;
            clearPendingAssemblyChanges(pending: unknown, snapshot: unknown): void;
        };
        const snapshotFor = (visuals: GingerVisualObject[]) => ({
            includeEdges: true,
            flagsByNode: new Map(visuals.map((visual) => [visual.node.id, visual.flags])),
            nodeWorldTransforms: new Map(
                visuals.map((visual) => [visual.node.id, visual.node.worldTransform().toArray()]),
            ),
            instanceTransforms: new Map(
                visuals.flatMap((visual) =>
                    (visual.node as AssemblyNode).instances.map((instance) => [
                        `${visual.node.id}:${instance.id}`,
                        instance.transform.toArray(),
                    ]),
                ),
            ),
            materials: [],
        });
        const visuals = [changing.visual, unchanged.visual];
        const snapshot = snapshotFor(visuals);
        for (const visual of visuals) {
            internals.transformChanges.add(visual);
            internals.flagChanges.add(visual);
        }
        const pending = {
            transforms: new Set(visuals),
            flags: new Set(visuals),
            structural: new Set(internals.structuralChanges),
            removed: new Set(),
            transientDirty: false,
        };

        // During the build: changing moves and hides; unchanged keeps its original values; and one more
        // part is added.
        changing.node.transform = Matrix4.fromTranslation(9, 0, 0);
        changing.visual.visible = false;
        const late = makeAssembly("late");

        internals.clearPendingAssemblyChanges(pending, snapshot);

        // Changed entries must be kept and handed to syncIncremental to apply.
        expect(internals.transformChanges.has(changing.visual)).toBe(true);
        expect(internals.flagChanges.has(changing.visual)).toBe(true);
        // Unchanged entries are already reflected in the directory and can be cleared.
        expect(internals.transformChanges.has(unchanged.visual)).toBe(false);
        expect(internals.flagChanges.has(unchanged.visual)).toBe(false);
        // Structural changes added during the build are kept; structural changes already queued at snapshot
        // time are cleared.
        expect(internals.structuralChanges.has(late.visual)).toBe(true);
        expect(internals.structuralChanges.has(changing.visual)).toBe(false);
        context.dispose();
    });

    test("strictly compares snapshot transforms so sub-tolerance moves stay queued", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const makeAssembly = (name: string) => {
            const part = new AssemblyPart({ id: `${name}-p`, brep: name, bounds: [0, 0, 0, 1, 1, 1] });
            const node = new AssemblyNode({
                document,
                name,
                parts: [part],
                instances: [new AssemblyInstance({ id: `${name}-i`, partId: part.id })],
            });
            context.addNode([node]);
            return { node, visual: context.getVisual(node) as GingerVisualObject };
        };
        const instanceChanged = makeAssembly("instance");
        const internals = context as unknown as {
            transformChanges: Set<GingerVisualObject>;
            clearPendingAssemblyChanges(pending: unknown, snapshot: unknown): void;
            matrixMatchesSnapshot(expected: readonly number[], actual: Matrix4): boolean;
        };
        // Matrix4.equals' 1e-6 tolerance treats 1e-7 as equal; the strict comparison must tell them apart.
        const identity = Matrix4.identity().toArray();
        expect(internals.matrixMatchesSnapshot(identity, Matrix4.identity())).toBe(true);
        expect(internals.matrixMatchesSnapshot(identity, Matrix4.fromTranslation(1e-7, 0, 0))).toBe(false);
        expect(internals.matrixMatchesSnapshot(identity, Matrix4.fromTranslation(2e-6, 0, 0))).toBe(false);

        const visual = instanceChanged.visual;
        const snapshot = {
            includeEdges: true,
            flagsByNode: new Map([[visual.node.id, visual.flags]]),
            nodeWorldTransforms: new Map([[visual.node.id, visual.node.worldTransform().toArray()]]),
            instanceTransforms: new Map(
                (visual.node as AssemblyNode).instances.map((instance) => [
                    `${visual.node.id}:${instance.id}`,
                    instance.transform.toArray(),
                ]),
            ),
            materials: [],
        };
        const pending = {
            transforms: new Set([visual]),
            flags: new Set<GingerVisualObject>(),
            structural: new Set<GingerVisualObject>(),
            removed: new Set<GingerVisualObject>(),
            transientDirty: false,
        };
        internals.transformChanges.add(visual);
        // The instance's local transform is a plain property that can take sub-tolerance moves; the sync
        // comparison must keep it queued.
        const instance = (visual.node as AssemblyNode).instances[0];
        (instance as unknown as { transform: Matrix4 }).transform = Matrix4.fromTranslation(0, 1e-7, 0);

        internals.clearPendingAssemblyChanges(pending, snapshot);

        expect(internals.transformChanges.has(visual)).toBe(true);
        context.dispose();
    });

    test("transient changes use the engine transient layer instead of forcing a rebuild", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const node = addSolid(context, document);
        context.buildScene();
        context.displayLineSegments({
            position: new Float32Array([0, 0, 0, 1, 0, 0]),
            range: [],
            color: 0xffffff,
            lineType: "solid",
        });
        context.redrawNode([node]);

        const setTransientScene = rs.fn(
            (
                _layer: number,
                _json: string,
                _v: Float32Array,
                _i: Uint32Array,
                _s: Float32Array,
                _p: Float32Array,
            ) => "ok",
        );
        const renderer = { setTransientScene } as unknown as WebModel;
        context.flushTransient(renderer);
        // Both layers are published: the base layer with the content, the overlay layer empty (which
        // is also how a stale on-top handle is cleared).
        expect(setTransientScene).toHaveBeenCalledTimes(2);
        const [baseLayer, json, , , segments, points] = setTransientScene.mock.calls[0];
        // The six-argument contract: layer index, geometry binary slices plus the screen-space point buffer.
        expect(setTransientScene.mock.calls[0]).toHaveLength(6);
        expect(baseLayer).toBe(TRANSIENT_BASE_LAYER);
        expect(setTransientScene.mock.calls[1][0]).toBe(TRANSIENT_OVERLAY_LAYER);
        // The three world origin axes come first, followed by the document transient visual's single line.
        expect(JSON.parse(json).lineRuns).toHaveLength(4);
        expect(segments.length).toBe(28);
        // No vertex markers were displayed here.
        expect(points.length).toBe(0);
        // When the content has not changed, nothing is republished.
        context.flushTransient(renderer);
        expect(setTransientScene).toHaveBeenCalledTimes(2);
        // The transient visual is no longer in the document scene, so structural changes can still go through
        // a partial patch.
        expect(context.buildPatch()).toBeDefined();
        context.dispose();
    });

    test("a preview that stands in for a body draws in the body's material colour", () => {
        const document = new TestDocument();
        document.modelManager.materials.push(
            new Material({ document, id: "painted", name: "painted", color: 0xff0000 }),
        );
        const context = new GingerVisualContext(document);
        const preview = {
            position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
            normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
            uv: new Float32Array([0, 0, 1, 0, 0, 1]),
            index: new Uint32Array([0, 1, 2]),
            range: [],
            groups: [],
            color: VisualConfig.defaultFaceColor,
        };
        context.displayMesh([preview], { meshOpacity: 1, materialId: "painted" });

        const setTransientScene = rs.fn(
            (
                _layer: number,
                _json: string,
                _v: Float32Array,
                _i: Uint32Array,
                _s: Float32Array,
                _p: Float32Array,
            ) => "ok",
        );
        context.flushTransient({ setTransientScene } as unknown as WebModel);
        const json = JSON.parse(setTransientScene.mock.calls[0][1]) as {
            faces: { color: number[] }[];
        };
        expect(json.faces).toHaveLength(1);
        expect(json.faces[0].color).toEqual([1, 0, 0, 1]);
        // The caller's mesh data keeps its colour; only the transient copy is recoloured.
        expect(preview.color).toBe(VisualConfig.defaultFaceColor);
        context.dispose();
    });

    test("annotations draw from the transient layer without rebuilding the scene", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        addSolid(context, document);
        // The font is stubbed for the whole file (see beforeEach): only geometry registration is verified,
        // and text appears only once the font arrives.
        const revision = context.sceneRevision;
        const annotation = new DimensionAnnotation({
            document,
            name: "dim",
            annotationType: "dimension",
            dimensionType: "linear",
            startPoint: new XYZ(0, 0, 0),
            endPoint: new XYZ(40, 0, 0),
            textPoint: new XYZ(20, -20, 0),
            textHeight: 5,
        });
        context.addNode([annotation]);
        // An annotation has no Shape: it is not registered as a scene visual and does not bump
        // the scene revision.
        expect(context.visuals()).toHaveLength(1);
        expect(context.sceneRevision).toBe(revision);

        const setTransientScene = rs.fn(
            (
                _layer: number,
                _json: string,
                _v: Float32Array,
                _i: Uint32Array,
                _s: Float32Array,
                _p: Float32Array,
            ) => "ok",
        );
        const renderer = { setTransientScene } as unknown as WebModel;
        context.flushTransient(renderer);
        expect(setTransientScene).toHaveBeenCalledTimes(2);
        expect(context.annotationStats()).toEqual({ annotations: 1, segments: 3, triangles: 2 });
        // The annotation geometry is published in the overlay layer, above any preview below it.
        expect(setTransientScene.mock.calls[1][0]).toBe(TRANSIENT_OVERLAY_LAYER);
        const overlayJson = JSON.parse(setTransientScene.mock.calls[1][1]) as {
            faces: unknown[];
            lineRuns: unknown[];
        };
        expect(overlayJson.faces).toHaveLength(1);
        expect(overlayJson.lineRuns.length).toBeGreaterThan(0);

        // The camera moves to the other side of the annotation plane: the transient layer is not dirty, but
        // the text mirror bit changed, so it still must be re-uploaded.
        const above: AnnotationCamera = {
            eye: new XYZ(20, 0, 100),
            forward: new XYZ(0, 0, -1),
            up: XYZ.unitZ,
        };
        const below: AnnotationCamera = {
            eye: new XYZ(20, 0, -100),
            forward: new XYZ(0, 0, -1),
            up: XYZ.unitZ,
        };
        context.flushTransient(renderer, above);
        expect(setTransientScene).toHaveBeenCalledTimes(4);
        context.flushTransient(renderer, below);
        expect(setTransientScene).toHaveBeenCalledTimes(6);
        context.flushTransient(renderer, below);
        expect(setTransientScene).toHaveBeenCalledTimes(6);

        // Removing the annotation likewise only re-uploads the transient layer.
        context.removeNode([annotation]);
        expect(context.sceneRevision).toBe(revision);
        context.flushTransient(renderer, below);
        expect(context.annotationStats()).toEqual({ annotations: 0, segments: 0, triangles: 0 });
        expect(setTransientScene).toHaveBeenCalledTimes(8);
        context.dispose();
    });

    test("per-segment edge colours draw as transient overlays without re-uploading on zoom", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const solid = new MockShape({ id: "colored" });
        const edge = Object.assign(new MockShape({ id: "edge", shapeType: ShapeTypes.edge }), {
            index: 1,
            parent: solid,
        }) as unknown as ISubShape;
        Object.defineProperty(solid, "mesh", {
            value: {
                faces: undefined,
                edges: {
                    position: new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 0, 2, 0, 0]),
                    range: [{ start: 0, count: 4, shape: edge }],
                    lineType: "solid",
                    // Two segments, blue and red (linear RGB): the shape of sketch constraint colouring.
                    color: [0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0],
                },
                vertexs: undefined,
            },
        });
        const node = new EditableShapeNode({ document, name: "colored", shape: solid });
        context.addNode([node]);
        context.buildScene();
        // Point markers are screen-space primitives sized in physical pixels; no per-pixel world size is
        // involved any more.
        context.displayMesh([MeshDataUtils.createVertexMesh(XYZ.zero, 6, 0x33ff33)]);

        const setTransientScene = rs.fn(
            (
                _layer: number,
                _json: string,
                _v: Float32Array,
                _i: Uint32Array,
                _s: Float32Array,
                _p: Float32Array,
            ) => "ok",
        );
        const renderer = { setTransientScene } as unknown as WebModel;
        context.flushTransient(renderer);
        expect(setTransientScene).toHaveBeenCalledTimes(2);
        const json = JSON.parse(setTransientScene.mock.calls[0][1]) as {
            lineRuns: { color: number[]; count: number; width?: number; flags: number }[];
        };
        // After the three world axes come two overlay segments whose colors are the per-segment colors.
        expect(json.lineRuns).toHaveLength(5);
        expect(json.lineRuns.slice(3).map((run) => run.color.slice(0, 3))).toEqual([
            [0, 0, 1],
            [1, 0, 0],
        ]);
        expect(json.lineRuns.slice(3).map((run) => run.count)).toEqual([1, 1]);
        // The overlay matches the document line's default width (`data.lineWidth ?? 1`).
        expect(json.lineRuns.slice(3).map((run) => run.width)).toEqual([1, 1]);
        // A plain node is not on-top, so neither is its overlay (UNLIT only).
        expect(json.lineRuns.slice(3).map((run) => run.flags)).toEqual([1, 1]);

        // The point goes out in the overlay layer's screen-space (5th argument) buffer with its
        // pixel diameter intact; vertex markers default to on-top.
        expect(setTransientScene.mock.calls[1][0]).toBe(TRANSIENT_OVERLAY_LAYER);
        expect(Array.from(setTransientScene.mock.calls[1][5])).toEqual([0, 0, 0, 6]);
        // Point size no longer depends on the camera scale: camera changes that only alter the
        // world units per pixel (a zoom) must not re-upload the transient layer.
        const zoomedIn: AnnotationCamera = {
            eye: new XYZ(0, 0, 50),
            forward: new XYZ(0, 0, -1),
            up: XYZ.unitZ,
        };
        context.flushTransient(renderer, zoomedIn);
        expect(setTransientScene).toHaveBeenCalledTimes(2);
        const zoomedOut: AnnotationCamera = {
            eye: new XYZ(0, 0, 5000),
            forward: new XYZ(0, 0, -1),
            up: XYZ.unitZ,
        };
        context.flushTransient(renderer, zoomedOut);
        expect(setTransientScene).toHaveBeenCalledTimes(2);

        // An explicit per-edge width is carried onto the overlay instead of the default.
        const edgeMesh = solid.mesh.edges;
        if (!edgeMesh) throw new Error("Test is missing the edge mesh");
        edgeMesh.lineWidth = 3;
        context.touchTransient();
        context.flushTransient(renderer);
        expect(setTransientScene).toHaveBeenCalledTimes(4);
        const explicit = JSON.parse(setTransientScene.mock.calls[2][1]) as {
            lineRuns: { width?: number }[];
        };
        expect(explicit.lineRuns.slice(3).map((run) => run.width)).toEqual([3, 3]);

        // A sketch being edited is on-top, and its document line is drawn at the near plane: an
        // overlay at the true depth loses to it, so the overlay carries the on-top flag as well.
        // On-top overlays move to the overlay engine layer, after the axes-free base layer.
        context.setNodeOnTop([node], true);
        context.flushTransient(renderer);
        expect(setTransientScene).toHaveBeenCalledTimes(6);
        const onTopBase = JSON.parse(setTransientScene.mock.calls[4][1]) as {
            lineRuns: unknown[];
        };
        expect(onTopBase.lineRuns).toHaveLength(3);
        const onTop = JSON.parse(setTransientScene.mock.calls[5][1]) as {
            lineRuns: { flags: number }[];
        };
        expect(setTransientScene.mock.calls[5][0]).toBe(TRANSIENT_OVERLAY_LAYER);
        expect(onTop.lineRuns.map((run) => run.flags)).toEqual([3, 3]);
        context.dispose();
    });

    test("re-uploads transient points when the pixel ratio changes, but not on zoom", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        context.displayMesh([MeshDataUtils.createVertexMesh(XYZ.zero, 5, 0x33ff33)]);

        const setTransientScene = rs.fn(
            (
                _layer: number,
                _json: string,
                _v: Float32Array,
                _i: Uint32Array,
                _s: Float32Array,
                _p: Float32Array,
            ) => "ok",
        );
        const renderer = { setTransientScene } as unknown as WebModel;
        context.flushTransient(renderer, undefined, 1);
        expect(setTransientScene).toHaveBeenCalledTimes(2);
        expect(setTransientScene.mock.calls[1][0]).toBe(TRANSIENT_OVERLAY_LAYER);
        expect(Array.from(setTransientScene.mock.calls[1][5])).toEqual([0, 0, 0, 5]);

        // The same ratio does not need another upload.
        context.flushTransient(renderer, undefined, 1);
        expect(setTransientScene).toHaveBeenCalledTimes(2);

        // Moving to a 2× display resizes the markers, so the cached upload is stale.
        context.flushTransient(renderer, undefined, 2);
        expect(setTransientScene).toHaveBeenCalledTimes(4);
        expect(Array.from(setTransientScene.mock.calls[3][5])).toEqual([0, 0, 0, 10]);

        // A camera-only change (a zoom) keeps the physical point size, so it must not re-upload.
        const zoomedIn: AnnotationCamera = {
            eye: new XYZ(0, 0, 50),
            forward: new XYZ(0, 0, -1),
            up: XYZ.unitZ,
        };
        context.flushTransient(renderer, zoomedIn, 2);
        expect(setTransientScene).toHaveBeenCalledTimes(4);
        context.dispose();
    });
});

function flushVisual(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitForVisual(condition: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (condition()) return;
        await flushVisual();
    }
    throw new Error("Timed out waiting for the visual context test condition");
}

function assemblyMeshResult(part: AssemblyPart): AssemblyMeshLoadResult {
    const face = { id: `${part.id}_f`, index: 0, shapeType: ShapeTypes.face } as unknown as ISubShape;
    return {
        mesh: {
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
        },
        payload: { version: 1, partId: part.id, revision: part.revision, byteLength: 8, workerMeshMs: 1 },
        source: "worker",
        loadMs: 1,
        hydrateMs: 1,
    };
}

describe("GingerVisualContext incremental directory snapshot", () => {
    test("uses the start snapshot mid-build and keeps changes made during the build queued", async () => {
        const document = new TestDocument();
        const parts = ["a", "b"].map((id) => new AssemblyPart({ id, brep: id, bounds: [0, 0, 0, 1, 1, 1] }));
        const node = new AssemblyNode({
            document,
            name: "assembly",
            parts,
            instances: parts.map((part, index) => new AssemblyInstance({ id: `i${index}`, partId: part.id })),
        });
        const context = new GingerVisualContext(document, {
            assemblyStreaming: "native",
            assemblyWriter: "incremental",
        });
        context.addNode([node]);
        const visual = context.getVisual(node) as GingerVisualObject;

        const internals = context as unknown as {
            adapter: {
                prepareAssemblyParts(
                    visuals: GingerVisualObject[],
                    includeEdges: boolean,
                    snapshot?: unknown,
                ): {
                    build(node: AssemblyNode, part: AssemblyPart): GingerDocument;
                    commit(): void;
                    abort?(): void;
                };
                assemblyGeometryKey(node: AssemblyNode, part: AssemblyPart, line: boolean): string;
            };
            assemblyStreaming: object;
            transformChanges: Set<GingerVisualObject>;
            flagChanges: Set<GingerVisualObject>;
        };
        const adapter = internals.adapter;

        // Record the per-part documents produced by the real SceneAdapter, to assert they come from
        // the start snapshot.
        const captured: GingerDocument[] = [];
        const originalPrepare = adapter.prepareAssemblyParts.bind(adapter);
        adapter.prepareAssemblyParts = (visuals, includeEdges, snapshot) => {
            const builder = originalPrepare(visuals, includeEdges, snapshot);
            return {
                build: (n, p) => {
                    const doc = builder.build(n, p);
                    captured.push(doc);
                    return doc;
                },
                commit: () => builder.commit(),
                abort: () => builder.abort?.(),
            };
        };

        // A pausable real loader: each mesh carries one triangle for GCAD encoding.
        const loads: { resolve(): void }[] = [];
        const loader = {
            workerPoolSize: 1,
            load: (part: AssemblyPart) =>
                new Promise<AssemblyMeshLoadResult>((resolve) => {
                    loads.push({ resolve: () => resolve(assemblyMeshResult(part)) });
                }),
            dispose: () => {},
        } as IAssemblyMeshLoader;
        let reserved = 0;
        const plan = {
            reserve: () => reserved++,
            partOrder: () => new Uint32Array([0, 1]),
            partCount: 2,
            free: () => {},
        };
        let appended = 0;
        const chunks = [
            { id: 0, byteLength: 1 },
            { id: 1, byteLength: 1 },
        ];
        const writer = {
            get instanceCount() {
                return appended;
            },
            get chunkCount() {
                return chunks.length;
            },
            peakRetainedChunkPayloadBytes: 0,
            peakRetainedChunkReservedBytes: 0,
            append: () => {
                appended++;
                return { chunks: [], ids: new Uint32Array(0) };
            },
            finish: () => {
                const meshEntries: Record<string, { geometry_ids: number[] }> = {};
                parts.forEach((part, index) => {
                    meshEntries[adapter.assemblyGeometryKey(node, part, false)] = { geometry_ids: [index] };
                });
                const manifest = new TextEncoder().encode(
                    JSON.stringify({
                        formatVersion: 3,
                        geometries: chunks.map((chunk) => ({ chunk_id: chunk.id })),
                        chunks,
                        meshEntries,
                        stats: { renderInstances: appended },
                    }),
                );
                return {
                    manifest,
                    chunks: [new Uint8Array([1]), new Uint8Array([2])],
                    ids: new Uint32Array([0, 1]),
                };
            },
            free: () => {},
        };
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
        Object.assign(internals.assemblyStreaming, {
            createPartsPlan: () => plan,
            createPartsWriter: () => writer,
            cache,
            loader,
        });

        const pending = context.createAssemblyStreamDirectory(undefined, 1024, 1);
        await waitForVisual(() => loads.length >= 2);
        loads.shift()?.resolve();
        await waitForVisual(() => captured.length === 1);

        // Move and hide the node mid-build: the second half of the directory must still use the start
        // snapshot, with the changes left queued.
        node.transform = Matrix4.fromTranslation(100, 0, 0);
        visual.visible = false;
        loads.shift()?.resolve();
        const directory = await pending;

        expect(directory.totalChunks).toBe(2);
        expect(captured).toHaveLength(2);
        for (const built of captured) {
            expect(built.instances).toHaveLength(1);
            expect(built.instances[0].transform.slice(12, 15)).toEqual([0, 0, 0]);
            expect(built.instances[0].flags).toBe(0);
        }
        // The live state really has changed, so the assertions above come from the snapshot rather
        // than live nodes.
        expect(node.worldTransform().toArray().slice(12, 15)).toEqual([100, 0, 0]);
        expect(visual.flags).toBe(1 << 4);
        // Changes made during the build are not in the start snapshot and must be kept for the
        // sync after activation.
        expect(internals.transformChanges.has(visual)).toBe(true);
        expect(internals.flagChanges.has(visual)).toBe(true);
        context.dispose();
    });

    test("backfills entity mappings for CPU picking after reusing a directory", async () => {
        const document = new TestDocument();
        const parts = ["a", "b"].map((id) => new AssemblyPart({ id, brep: id, bounds: [0, 0, 0, 1, 1, 1] }));
        const node = new AssemblyNode({
            document,
            name: "assembly",
            parts,
            instances: parts.map((part, index) => new AssemblyInstance({ id: `i${index}`, partId: part.id })),
        });
        const context = new GingerVisualContext(document, {
            assemblyStreaming: "native",
            assemblyWriter: "incremental",
        });
        context.addNode([node]);
        const visual = context.getVisual(node) as GingerVisualObject;
        expect(visual.entities).toHaveLength(0);
        const internals = context as unknown as {
            assemblyStreaming: { reuseDirectory: (...args: unknown[]) => Promise<unknown> };
        };
        internals.assemblyStreaming.reuseDirectory = async () => ({
            hash: "reused",
            manifest: new Uint8Array(),
            firstChunk: new Uint8Array(),
            totalChunks: 1,
            directoryBytes: 1,
            exportMs: 0,
            createMs: 0,
            parts: [],
            manifestMeshKeys: [],
            readChunk: async () => new Uint8Array(),
        });
        const directory = await context.reuseAssemblyStreamDirectory(1024, 1);
        expect(directory).toBeDefined();
        expect(visual.entities).toHaveLength(2);
        // The reuse happens before resident hydration: the entities exist, but their display mesh is still
        // the live getter's empty value.
        expect(visual.entities.every((entity) => entity.mesh === undefined)).toBe(true);
        node.setMesh(parts[0].id, assemblyMeshResult(parts[0]).mesh);
        const first = visual.entities.find((entity) => entity.partId === parts[0].id);
        expect(first?.mesh).toBeDefined();
        // Backfill the face/edge ranges after hydration so the selection highlight and the GPU pick's
        // source Face/Edge mapping are complete. Go through refreshAssemblyEntities rather than calling
        // the range methods directly, to keep the reuse path's real wiring covered.
        const adapter = (
            context as unknown as {
                adapter: {
                    refreshAssemblyEntities(visuals: readonly GingerVisualObject[]): void;
                };
            }
        ).adapter;
        adapter.refreshAssemblyEntities([visual]);
        const refreshed = visual.entities.find((entity) => entity.partId === parts[0].id);
        // This test mesh has faces but no explicit edges; the face range must be restored, and empty edges
        // are inherent to the input.
        expect(refreshed?.metadata?.faceSources.length).toBeGreaterThan(0);
        context.dispose();
    });

    test("a structural removal marks the transient layer but not the directory reuse as dirty", async () => {
        const document = new TestDocument();
        const parts = ["a", "b"].map((id) => new AssemblyPart({ id, brep: id, bounds: [0, 0, 0, 1, 1, 1] }));
        const node = new AssemblyNode({
            document,
            name: "assembly",
            parts,
            instances: parts.map((part, index) => new AssemblyInstance({ id: `i${index}`, partId: part.id })),
        });
        const context = new GingerVisualContext(document, {
            assemblyStreaming: "native",
            assemblyWriter: "incremental",
        });
        context.addNode([node]);
        const internals = context as unknown as {
            assemblyStreaming: { reuseDirectory: (...args: unknown[]) => Promise<unknown> };
            transientDirty: boolean;
        };
        const reuseDirectory = rs.fn(async () => ({
            hash: "reused",
            manifest: new Uint8Array(),
            firstChunk: new Uint8Array(),
            totalChunks: 1,
            directoryBytes: 1,
            exportMs: 0,
            createMs: 0,
            parts: [],
            manifestMeshKeys: [],
            readChunk: async () => new Uint8Array(),
        }));
        internals.assemblyStreaming.reuseDirectory = reuseDirectory;

        // An undo that removes and re-adds a node marks the transient layer dirty. That layer is
        // rebuilt from live state by every flushTransient, so it must not force the whole directory
        // to be streamed again.
        context.removeNode([node]);
        context.addNode([node]);
        expect(internals.transientDirty).toBe(true);

        const directory = await context.reuseAssemblyStreamDirectory(1024, 1);

        expect(directory).toBeDefined();
        expect(reuseDirectory).toHaveBeenCalledTimes(1);
        context.dispose();
    });

    test("keeps transforms and visibility changed while the directory lookup is in flight", async () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document, {
            assemblyStreaming: "native",
            assemblyWriter: "incremental",
        });
        const makeAssembly = (name: string) => {
            const part = new AssemblyPart({ id: `${name}-p`, brep: name, bounds: [0, 0, 0, 1, 1, 1] });
            const node = new AssemblyNode({
                document,
                name,
                parts: [part],
                instances: [new AssemblyInstance({ id: `${name}-i`, partId: part.id })],
            });
            context.addNode([node]);
            return { node, visual: context.getVisual(node) as GingerVisualObject };
        };
        const stable = makeAssembly("stable");
        const moving = makeAssembly("moving");
        const internals = context as unknown as {
            assemblyStreaming: { reuseDirectory: (...args: unknown[]) => Promise<unknown> };
            transformChanges: Set<GingerVisualObject>;
            flagChanges: Set<GingerVisualObject>;
        };
        // Waiting for the lookup to finish must not lose a change made meanwhile: the fingerprint taken
        // before the await does not contain it, so the directory cannot stand in for it.
        let release!: () => void;
        const lookup = new Promise<void>((resolve) => (release = resolve));
        internals.assemblyStreaming.reuseDirectory = async () => {
            await lookup;
            return {
                hash: "reused",
                manifest: new Uint8Array(),
                firstChunk: new Uint8Array(),
                totalChunks: 1,
                directoryBytes: 1,
                exportMs: 0,
                createMs: 0,
                parts: [],
                manifestMeshKeys: [],
                readChunk: async () => new Uint8Array(),
            };
        };
        // Queued before the lookup: part of the fingerprint, so the hit already carries it.
        stable.node.transform = Matrix4.fromTranslation(1, 0, 0);

        const pending = context.reuseAssemblyStreamDirectory(1024, 1);
        await Promise.resolve();
        // Queued while the lookup is in flight: it is not in the directory.
        moving.node.transform = Matrix4.fromTranslation(2, 0, 0);
        context.setVisible(moving.node, false);
        release();
        const directory = await pending;

        expect(directory).toBeDefined();
        expect(internals.transformChanges.has(stable.visual)).toBe(false);
        expect(internals.transformChanges.has(moving.visual)).toBe(true);
        expect(internals.flagChanges.has(moving.visual)).toBe(true);
        context.dispose();
    });

    test("section edge rebuild is not re-triggered by its own transient dirty", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        addSolid(context, document);
        const plane = new Plane({
            origin: new XYZ(0.5, 0, 0),
            normal: new XYZ(1, 0, 0),
            xvec: new XYZ(0, 1, 0),
        });
        context.updateSectionEdges([plane]);
        const first = context.sectionEdgeStats();
        expect(first.segments).toBeGreaterThan(0);
        // Re-updating with the same plane/geometry must not re-intersect or trigger a full rebuild;
        // transient only bumps the scene revision, not the geometry revision.
        context.updateSectionEdges([plane]);
        expect(context.sectionEdgeStats().builds).toBe(first.builds);
        // Transient (hover/preview) changes must not count as geometry changes.
        context.touchTransient();
        context.updateSectionEdges([plane]);
        expect(context.sectionEdgeStats().builds).toBe(first.builds);
        context.dispose();
    });

    test("bounds of a shape the Worker has not meshed come from the kernel, not the mesher", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        try {
            const solid = addUnmeshedSolid(context, document);

            const kernel = context.getVisual(solid.node)?.worldBoundingBox();
            expect([kernel?.min.x, kernel?.max.x]).toEqual([-2, 2]);
            expect(solid.meshReads()).toBe(0);

            // The Worker adopts the mesh: the reading goes back to it, so the node's extra display
            // edges are included again.
            solid.adoptMesh();
            const meshed = context.getVisual(solid.node)?.worldBoundingBox();
            expect([meshed?.min.x, meshed?.max.x]).toEqual([0, 1]);
            expect(solid.meshReads()).toBeGreaterThan(0);
        } finally {
            context.dispose();
        }
    });

    test("the section cut skips a shape without a Worker mesh and completes once it lands", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        try {
            const solid = addUnmeshedSolid(context, document);
            const plane = new Plane({
                origin: new XYZ(0.5, 0, 0),
                normal: new XYZ(1, 0, 0),
                xvec: new XYZ(0, 1, 0),
            });

            context.updateSectionEdges([plane]);
            const skipped = context.sectionEdgeStats();
            expect(skipped.segments).toBe(0);
            expect(solid.meshReads()).toBe(0);

            // The same planes and geometry, but the signature was left unstamped, so the pass that
            // follows the mesh preparation cuts the shape.
            solid.adoptMesh();
            context.updateSectionEdges([plane]);
            const cut = context.sectionEdgeStats();
            expect(cut.segments).toBeGreaterThan(0);
            expect(cut.builds).toBe(skipped.builds + 1);
        } finally {
            context.dispose();
        }
    });

    test("the scene build completes a section cut the pre-frame pass had to skip", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        try {
            const solid = addUnmeshedSolid(context, document);
            const plane = new Plane({
                origin: new XYZ(0.5, 0, 0),
                normal: new XYZ(1, 0, 0),
                xvec: new XYZ(0, 1, 0),
            });
            context.updateSectionEdges([plane]);
            expect(context.sectionEdgeStats().segments).toBe(0);

            // The Worker fills the shape in while the frame waits; the expansion then cuts it in the
            // same frame, without a further view update.
            solid.adoptMesh();
            context.buildScene();

            expect(context.sectionEdgeStats().segments).toBeGreaterThan(0);
        } finally {
            context.dispose();
        }
    });
});

describe("GingerVisualContext progressive mesh redraws", () => {
    /// The scheduler's state, driven directly: the Worker pool marks its arrivals through
    /// `scheduleMeshRedraw`, and what the duty cycle decides is what the flush does with them.
    interface Scheduler {
        meshNotifyOwners: Set<EditableShapeNode>;
        meshNotifyShapes: number;
        meshLastFlushAt: number;
        lastFlushByKind: Partial<Record<"patch" | "rebuild", { shapes: number; scene: number; ms: number }>>;
        flushMeshRedraw(force?: boolean): void;
    }

    function schedulerOf(context: GingerVisualContext): Scheduler {
        return context as unknown as Scheduler;
    }

    function lastFlush(context: GingerVisualContext) {
        const flushes = context.meshStats().flushes;
        return flushes[flushes.length - 1];
    }

    function markArrival(scheduler: Scheduler, node: EditableShapeNode, shapes = 1) {
        scheduler.meshNotifyOwners.add(node);
        scheduler.meshNotifyShapes = shapes;
    }

    test("keeps the patch path off after a bulk flush until a scene build runs", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        try {
            const node = addSolid(context, document);
            const scheduler = schedulerOf(context);
            const internals = context as unknown as { structuralChanges: Set<unknown> };
            markArrival(scheduler, node, 10_000);
            scheduler.flushMeshRedraw();

            expect(lastFlush(context).kind).toBe("rebuild");
            const visual = context.getVisual(node);
            expect(visual).toBeDefined();
            internals.structuralChanges.add(visual);

            // A structural change queued before the rebuild frame runs must not be patched alone:
            // that frame would draw it and leave the 10,000-shape batch out.
            expect(context.buildPatch()).toBeUndefined();

            context.buildScene();
            internals.structuralChanges.add(context.getVisual(node));
            expect(context.buildPatch()).toBeDefined();
        } finally {
            context.dispose();
        }
    });

    test("draws the first batch of a wave although no frame cost is known yet", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        try {
            const node = addSolid(context, document);
            const scheduler = schedulerOf(context);
            markArrival(scheduler, node);

            scheduler.flushMeshRedraw();

            expect(context.meshStats().redraws).toBe(1);
            expect(lastFlush(context).kind).toBe("patch");
            expect(scheduler.meshNotifyOwners.size).toBe(0);
        } finally {
            context.dispose();
        }
    });

    test("defers a batch the time since the last redraw cannot pay for, and draws it when told to", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        try {
            const node = addSolid(context, document);
            const scheduler = schedulerOf(context);
            scheduler.meshLastFlushAt = performance.now();
            scheduler.lastFlushByKind.patch = { shapes: 1, scene: 1, ms: 5_000 };
            markArrival(scheduler, node);

            scheduler.flushMeshRedraw();

            // Nothing was drawn, and the batch is kept: the final frame has to draw it anyway, so
            // spending the clock on a frame that is seen for a fraction of it buys nothing.
            expect(context.meshStats().redraws).toBe(0);
            expect(lastFlush(context).kind).toBe("deferred");
            expect(scheduler.meshNotifyOwners.size).toBe(1);

            // The wave's last flush is not subject to the budget.
            scheduler.flushMeshRedraw(true);
            expect(context.meshStats().redraws).toBe(1);
            expect(lastFlush(context).kind).toBe("patch");
            expect(scheduler.meshNotifyOwners.size).toBe(0);
        } finally {
            context.dispose();
        }
    });

    test("draws a deferred batch once enough clock has passed since the last redraw", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        try {
            const node = addSolid(context, document);
            const scheduler = schedulerOf(context);
            scheduler.meshLastFlushAt = performance.now();
            scheduler.lastFlushByKind.patch = { shapes: 1, scene: 1, ms: 5_000 };
            markArrival(scheduler, node);
            scheduler.flushMeshRedraw();
            expect(lastFlush(context).kind).toBe("deferred");

            // The same batch, after a lull long enough to pay for it.
            scheduler.meshLastFlushAt = performance.now() - 1_000_000;
            scheduler.flushMeshRedraw();

            expect(context.meshStats().redraws).toBe(1);
            expect(lastFlush(context).kind).toBe("patch");
            expect(lastFlush(context).shapes).toBe(1);
        } finally {
            context.dispose();
        }
    });
});

describe("GingerVisualContext isolation", () => {
    test("hides other visuals but keeps them pickable, and restores on unisolate", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const first = addSolid(context, document);
        const second = addSolid(context, document);
        const hidden = 1 << 4;

        context.isolate([first]);
        expect((context.getVisual(first) as GingerVisualObject).flags & hidden).toBe(0);
        expect((context.getVisual(second) as GingerVisualObject).flags & hidden).not.toBe(0);
        // Matching Three's camera construction layers: isolation only affects display, and the raycaster
        // can still hit.
        expect((context.getVisual(second) as GingerVisualObject).pickable()).toBe(true);

        context.unisolate();
        expect((context.getVisual(second) as GingerVisualObject).flags & hidden).toBe(0);
        context.dispose();
    });

    test("an isolated node contributes no edge overlays to the transient layer", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const solid = new MockShape({ id: "colored" });
        const edge = Object.assign(new MockShape({ id: "edge", shapeType: ShapeTypes.edge }), {
            index: 1,
            parent: solid,
        }) as unknown as ISubShape;
        Object.defineProperty(solid, "mesh", {
            value: {
                faces: undefined,
                edges: {
                    position: new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 0, 2, 0, 0]),
                    range: [{ start: 0, count: 4, shape: edge }],
                    lineType: "solid",
                    color: [0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0],
                },
                vertexs: undefined,
            },
        });
        const node = new EditableShapeNode({ document, name: "colored", shape: solid });
        context.addNode([node]);
        context.buildScene();
        const setTransientScene = rs.fn(
            (
                _layer: number,
                _json: string,
                _v: Float32Array,
                _i: Uint32Array,
                _s: Float32Array,
                _p: Float32Array,
            ) => "ok",
        );
        const renderer = { setTransientScene } as unknown as WebModel;
        context.flushTransient(renderer);
        // Both layers are uploaded per flush; the base layer comes first.
        const visible = JSON.parse(setTransientScene.mock.calls[0][1]) as { lineRuns: unknown[] };
        // Three world axes plus the two per-segment overlay lines.
        expect(visible.lineRuns).toHaveLength(5);

        // Isolation hides the node's scene content; its overlay is drawn on-top and would otherwise
        // keep floating over the rest of the scene.
        context.isolate([]);
        context.flushTransient(renderer);
        const isolated = JSON.parse(setTransientScene.mock.calls[2][1]) as { lineRuns: unknown[] };
        expect(isolated.lineRuns).toHaveLength(3);
        context.dispose();
    });

    test("isolating an empty list still hides everything, like Three's empty isolation layer", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const first = addSolid(context, document);
        const second = addSolid(context, document);
        const hidden = 1 << 4;

        context.isolate([]);

        expect((context.getVisual(first) as GingerVisualObject).flags & hidden).not.toBe(0);
        expect((context.getVisual(second) as GingerVisualObject).flags & hidden).not.toBe(0);
        context.unisolate();
        expect((context.getVisual(first) as GingerVisualObject).flags & hidden).toBe(0);
        context.dispose();
    });

    test("a node added during isolation starts hidden", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const first = addSolid(context, document);
        context.isolate([first]);
        const later = addSolid(context, document);
        expect((context.getVisual(later) as GingerVisualObject).flags & (1 << 4)).not.toBe(0);

        // The isolation set accumulates: isolating again does not cancel the previous one.
        context.isolate([later]);
        expect((context.getVisual(later) as GingerVisualObject).flags & (1 << 4)).toBe(0);
        context.unisolate();
        expect((context.getVisual(first) as GingerVisualObject).flags & (1 << 4)).toBe(0);
        context.dispose();
    });
});

describe("GingerVisualContext mesh nodes", () => {
    test("renders a MeshNode surface as one CAD entity without a B-rep shape", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const mesh = new Mesh({
            meshType: "surface",
            position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
            normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
            uv: new Float32Array([0, 0, 1, 0, 0, 1]),
            index: new Uint32Array([0, 1, 2]),
        });
        const node = new MeshNode({ document, name: "grid", mesh });
        context.addNode([node]);

        const scene = context.buildScene();
        expect(scene.meshes).toHaveLength(1);
        expect(scene.instances).toHaveLength(1);
        expect(scene.lineInstances).toHaveLength(0);

        const entity = (context.getVisual(node) as GingerVisualObject).entities[0];
        // A pure mesh node has no B-rep shape: face/edge picking mirrors Three's `ThreeMeshObject` and
        // returns no sub-shapes.
        expect(entity.shape.isOk).toBe(false);
        expect(entity.mesh?.faces?.index.length).toBe(3);
        context.dispose();
    });

    test("a MeshNode line mesh becomes a line entity", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const mesh = new Mesh({
            meshType: "linesegments",
            position: new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 0]),
        });
        const node = new MeshNode({ document, name: "wire", mesh });
        context.addNode([node]);

        const scene = context.buildScene();
        expect(scene.meshes).toHaveLength(0);
        expect(scene.lineInstances).toHaveLength(1);
        expect(scene.lineMeshes[0].segments).toHaveLength(12);
        context.dispose();
    });
});

describe("GingerVisualContext annotation picking", () => {
    test("exposes an annotation identity and recolours it on highlight", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const annotation = new DimensionAnnotation({
            document,
            name: "dim",
            annotationType: "dimension",
            dimensionType: "linear",
            startPoint: new XYZ(0, 0, 0),
            endPoint: new XYZ(40, 0, 0),
            textPoint: new XYZ(20, -20, 0),
            textHeight: 5,
        });
        context.addNode([annotation]);

        const visual = context.getVisual(annotation);
        expect(visual).toBeDefined();
        expect(context.getNode(visual!)).toBe(annotation);
        const targets = context.annotationTargets();
        expect(targets).toHaveLength(1);
        expect(targets[0].visual).toBe(visual);
        expect(targets[0].segments.length).toBeGreaterThan(0);

        // The annotation geometry is published in the overlay layer: calls[1] of each flush.
        const upload = rs.fn((_layer: number, _json: string) => "ok");
        const renderer = { setTransientScene: upload } as unknown as WebModel;
        context.flushTransient(renderer);
        expect(upload).toHaveBeenCalledTimes(2);
        const before = JSON.parse(upload.mock.calls[1][1]);

        context.setAnnotationState(annotation, VisualStates.edgeSelected);
        context.flushTransient(renderer);
        expect(upload).toHaveBeenCalledTimes(4);
        const after = JSON.parse(upload.mock.calls[3][1]);
        // Once selected, the dimension line switches to the selection color, which differs from the
        // annotation's own color.
        expect(after.lineRuns).not.toEqual(before.lineRuns);

        context.setAnnotationState(annotation, VisualStates.normal);
        context.flushTransient(renderer);
        const restored = JSON.parse(upload.mock.calls[5][1]);
        expect(restored.lineRuns).toEqual(before.lineRuns);
        context.dispose();
    });
});

describe("GingerVisualContext annotation pick camera", () => {
    afterEach(() => {
        rs.restoreAllMocks();
    });

    test("a note's pick glyphs use the same camera-facing frame as drawing", () => {
        rs.spyOn(defaultFontService, "ensureLoaded").mockImplementation(() => {});
        rs.spyOn(defaultFontService, "layout").mockReturnValue(new Float32Array([0, 0, 1, 0, 0, 1]));
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const position = new XYZ(0, -100, 100);
        const target = XYZ.zero;
        const up = new XYZ(0, 1, 0);
        const direction = target.sub(position).normalize() ?? XYZ.unitZ;
        (document.application.views as unknown as object[]).push({
            document,
            cameraController: {
                cameraType: "perspective",
                cameraPosition: position,
                cameraTarget: target,
                cameraUp: up,
            },
            direction: () => direction,
            up: () => up,
        });
        const note = new TextAnnotation({
            document,
            name: "note",
            annotationType: "text",
            content: "N",
            position: new XYZ(10, 10, 0),
            leaderPoint: new XYZ(0, 0, 0),
        });
        context.addNode([note]);

        const targets = context.annotationTargets();
        expect(targets).toHaveLength(1);
        const expected = annotationDraws([note], { eye: position, forward: direction, up })[0];
        expect(targets[0].triangles).toEqual(expected.triangles);
        // And not the planar fallback used when no camera is supplied.
        expect(targets[0].triangles).not.toEqual(annotationDraws([note])[0].triangles);
        context.dispose();
    });
});

describe("GingerVisualContext section plane label", () => {
    afterEach(() => {
        rs.restoreAllMocks();
    });

    test("requests the font even when the document has no annotations", () => {
        const ensureLoaded = rs.spyOn(defaultFontService, "ensureLoaded").mockImplementation(() => {});
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const node = new SectionPlaneNode({ document, name: "Section", plane: Plane.XY });

        context.updateSectionFrames([node]);

        expect(ensureLoaded).toHaveBeenCalledTimes(1);
        context.dispose();
    });

    test("rebuilds the cut edges with an offset toward the camera's side", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        addSolid(context, document);
        const plane = new Plane({
            origin: new XYZ(0.5, 0, 0),
            normal: new XYZ(1, 0, 0),
            xvec: new XYZ(0, 1, 0),
        });
        const views = document.application.views as unknown as {
            document: TestDocument;
            cameraController: { cameraPosition: XYZ };
        }[];
        views.push({ document, cameraController: { cameraPosition: new XYZ(-10, 0, 0) } });

        context.updateSectionEdges([plane]);
        const behind = context.sectionEdgeStats();
        expect(behind.segments).toBeGreaterThan(0);

        // The camera crosses to the kept side: the offset direction flips and the lines must move.
        views[0] = { document, cameraController: { cameraPosition: new XYZ(10, 0, 0) } };
        context.updateSectionEdges([plane]);
        const front = context.sectionEdgeStats();
        expect(front.builds).toBe(behind.builds + 1);
        expect(front.checksum).not.toBe(behind.checksum);
        context.dispose();
    });

    test("excludes reference geometry from section bounds and cuts", () => {
        rs.spyOn(defaultFontService, "ensureLoaded").mockImplementation(() => {});
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        try {
            addSolid(context, document, true);
            const node = new SectionPlaneNode({ document, name: "Section", plane: Plane.XY });

            context.updateSectionFrames([node]);
            const target = context.sectionFrameTargets().at(0);
            if (target === undefined) throw new Error("missing section frame target");
            const xs = target.segments.filter((_, index) => index % 3 === 0);
            // The fallback 100-wide frame, not a frame sized to the datum plane's tiny square.
            expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(100);

            const plane = new Plane({
                origin: new XYZ(0.5, 0, 0),
                normal: new XYZ(1, 0, 0),
                xvec: new XYZ(0, 1, 0),
            });
            context.updateSectionEdges([plane]);
            expect(context.sectionEdgeStats().segments).toBe(0);
            // The reference geometry must not keep the cut pending and trigger repeated rebuilds.
            context.updateSectionEdges([plane]);
            expect(context.sectionEdgeStats().builds).toBe(1);
        } finally {
            context.dispose();
        }
    });

    test("re-renders the label once the font arrives", () => {
        rs.spyOn(defaultFontService, "ensureLoaded").mockImplementation(() => {});
        const layout = rs.spyOn(defaultFontService, "layout").mockReturnValue(new Float32Array(0));
        let loaded: (() => void) | undefined;
        rs.spyOn(defaultFontService, "onLoaded").mockImplementation((listener: () => void) => {
            loaded = listener;
        });
        const document = new TestDocument();
        const refresh = rs.spyOn(document.visual, "update").mockImplementation(() => {});
        const context = new GingerVisualContext(document);
        const node = new SectionPlaneNode({ document, name: "Section", plane: Plane.XY });

        context.updateSectionFrames([node]);
        expect(context.sectionFrameStats().triangles).toBe(0);

        // The font arrives: the context must schedule a redraw (view.update re-runs the frame build).
        layout.mockReturnValue(new Float32Array([0, 0, 1, 0, 0, 1]));
        expect(loaded).toBeDefined();
        loaded?.();
        expect(refresh).toHaveBeenCalledTimes(1);

        context.updateSectionFrames([node]);
        expect(context.sectionFrameStats().triangles).toBe(1);
        context.dispose();
    });

    test("skips the scene-bounds scan and label layout when the frame inputs are unchanged", () => {
        rs.spyOn(defaultFontService, "ensureLoaded").mockImplementation(() => {});
        const layout = rs
            .spyOn(defaultFontService, "layout")
            .mockReturnValue(new Float32Array([0, 0, 1, 0, 0, 1]));
        const document = new TestDocument();
        const context = new GingerVisualContext(document);
        const node = new SectionPlaneNode({ document, name: "Section", plane: Plane.XY });

        context.updateSectionFrames([node]);
        expect(layout).toHaveBeenCalledTimes(1);

        // `update()` runs on every camera event; an unchanged plane/name/geometry must not rescan the
        // scene (O(all vertices)) or re-lay out the label.
        context.updateSectionFrames([node]);
        expect(layout).toHaveBeenCalledTimes(1);

        // A real input change still rebuilds.
        node.name = "Renamed";
        context.updateSectionFrames([node]);
        expect(layout).toHaveBeenCalledTimes(2);
        context.dispose();
    });
});

describe("GingerVisualContext native assembly streaming gate", () => {
    test("a transient vertex marker does not disable native assembly streaming", () => {
        const document = new TestDocument();
        const context = new GingerVisualContext(document, { assemblyStreaming: "native" });
        const highlighter = new GingerHighlighter(
            context.transient,
            () => {},
            () => context.visuals(),
        );
        (document.visual as unknown as { highlighter: GingerHighlighter }).highlighter = highlighter;

        const part = new AssemblyPart({ id: "p", brep: "p", bounds: [0, 0, 0, 1, 1, 1] });
        const node = new AssemblyNode({
            document,
            name: "assembly",
            parts: [part],
            instances: [new AssemblyInstance({ id: "i", partId: part.id })],
        });
        node.setMesh(part.id, {
            faces: undefined,
            edges: undefined,
            vertexs: {
                position: new Float32Array([0, 0, 0]),
                range: [{ start: 0, count: 1, shape: {} as ISubShape }],
                size: 3,
            },
        });
        context.addNode([node]);
        const internals = context as unknown as {
            adapter: { refreshAssemblyEntities(visuals: GingerVisualObject[]): void };
        };
        internals.adapter.refreshAssemblyEntities(context.visuals());
        expect(context.usesNativeAssemblyStreaming()).toBe(true);

        const visual = context.getVisual(node) as GingerVisualObject;
        const renderer = {
            setCadSelections: rs.fn((_json: string) => {}),
            setHighlightColors: rs.fn((_json: string) => {}),
        } as unknown as WebModel;
        highlighter.addState(visual, VisualStates.edgeHighlight, ShapeTypes.vertex, 0);
        highlighter.apply(renderer);

        // The marker is a transient entry but a highlight detail, not document content.
        expect(context.transient.count).toBe(1);
        expect(context.usesNativeAssemblyStreaming()).toBe(true);

        // Real transient content still forces the non-streaming path.
        const id = context.transient.displayLineSegments({
            position: new Float32Array([0, 0, 0, 1, 0, 0]),
            range: [],
            lineType: "solid",
        });
        expect(context.usesNativeAssemblyStreaming()).toBe(false);
        context.transient.removeMesh(id);
        expect(context.usesNativeAssemblyStreaming()).toBe(true);
        context.dispose();
    });
});

describe("GingerVisualContext renderer options", () => {
    const DEFAULT_BUDGET = 256 * 1024 * 1024;

    test("default construction keeps application residency and the batch writer", async () => {
        const context = new GingerVisualContext(new TestDocument());

        expect(context.assemblyBudgetBytes).toBe(DEFAULT_BUDGET);
        expect(context.assemblyStats().budgetBytes).toBe(DEFAULT_BUDGET);
        expect(context.usesIncrementalAssemblyWriter()).toBe(false);
        expect(context.usesNativeAssemblyStreaming()).toBe(false);
        await expect(context.prepareAssemblyStream()).rejects.toThrow("not enabled");
        context.dispose();
    });

    test("assemblyStreaming: native installs the streaming controller", async () => {
        const context = new GingerVisualContext(new TestDocument(), { assemblyStreaming: "native" });

        expect(context.usesNativeAssemblyStreaming()).toBe(true);
        await expect(context.prepareAssemblyStream()).resolves.toBeUndefined();
        context.dispose();
    });

    test.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 0])(
        "falls back to the default budget for an invalid assemblyBudgetBytes (%s)",
        (value) => {
            const context = new GingerVisualContext(new TestDocument(), { assemblyBudgetBytes: value });

            expect(context.assemblyStats().budgetBytes).toBe(DEFAULT_BUDGET);
            context.dispose();
        },
    );

    test("accepts a finite positive budget", () => {
        const context = new GingerVisualContext(new TestDocument(), { assemblyBudgetBytes: 1024 });

        expect(context.assemblyStats().budgetBytes).toBe(1024);
        context.dispose();
    });

    test("passes the directory cache limits to the streaming cache", () => {
        const context = new GingerVisualContext(new TestDocument(), {
            assemblyStreaming: "native",
            assemblyDirectoryCacheEntries: 3,
            assemblyDirectoryCacheBytes: 4096,
        });
        const cache = (
            context as unknown as {
                assemblyStreaming: { cache: { maxDirectories: number; maxBytes: number } };
            }
        ).assemblyStreaming.cache;

        expect(cache.maxDirectories).toBe(3);
        expect(cache.maxBytes).toBe(4096);
        context.dispose();
    });
});
