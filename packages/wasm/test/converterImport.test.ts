// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    AssemblyNode,
    EditableShapeNode,
    FolderNode,
    GroupNode,
    type INode,
    type INodeLinkedList,
    type ISolid,
    Matrix4,
    Plane,
    Result,
    ShapeTypes,
    XYZ,
} from "@chili3d/core";
import { createMockDocument, MockShape } from "@chili3d/core/test-utils";
import { type OccShapeConverter, relativePlacement } from "../src/converter";
import type { ShapeFactory } from "../src/factory";
import { createBox, createTestConverter, createTestFactory } from "./helpers";
import "./setup";

let factory: ShapeFactory;
let converter: OccShapeConverter;

beforeEach(() => {
    factory = createTestFactory();
    converter = createTestConverter();
});

describe("STEP import", () => {
    test("should convert box to STEP and import back as a solid node", () => {
        const box = createBox(factory, 10, 20, 30);
        const stepStr = converter.convertToSTEP(box).value;
        expect(stepStr).toContain("ISO-10303-21");

        const stepBytes = new TextEncoder().encode(stepStr);
        const doc = createMockDocument();
        const result = converter.convertFromSTEP(doc, stepBytes);
        expect(result.isOk).toBe(true);
        const folder = result.value;
        expect(folder).toBeInstanceOf(GroupNode);
        const node = (folder as GroupNode).firstChild;
        expect(node).toBeInstanceOf(EditableShapeNode);
        const shape = (node as EditableShapeNode).shape;
        expect(shape.isOk).toBe(true);
        expect(shape.value.shapeType).toBe(ShapeTypes.solid);
    });

    test("should return error for invalid STEP data", () => {
        const invalidData = new TextEncoder().encode("not a valid step file");
        const doc = createMockDocument();
        const result = converter.convertFromSTEP(doc, invalidData);
        expect(result.isOk).toBe(false);
    });

    test("should import STEP containing a comment longer than the OCCT lexer buffer", () => {
        const box = createBox(factory, 10, 20, 30);
        const stepStr = converter.convertToSTEP(box).value;
        // OCCT's STEP lexer cannot match tokens longer than its 16KB input buffer,
        // so a long comment line must be stripped before reading
        const longComment = `/*${"x".repeat(32 * 1024)}*/`;
        const stepWithComment = stepStr.replace("ISO-10303-21;", `ISO-10303-21;\n${longComment}`);

        const stepBytes = new TextEncoder().encode(stepWithComment);
        const doc = createMockDocument();
        const result = converter.convertFromSTEP(doc, stepBytes);
        expect(result.isOk).toBe(true);
        expect(result.value).toBeInstanceOf(GroupNode);
        expect((result.value as GroupNode).firstChild).toBeInstanceOf(EditableShapeNode);
    });

    test("should handle cylinder STEP import", () => {
        const cyl = factory.cylinder(XYZ.unitZ, XYZ.zero, 5, 20).value;
        const stepStr = converter.convertToSTEP(cyl).value;

        const stepBytes = new TextEncoder().encode(stepStr);
        const doc = createMockDocument();
        const result = converter.convertFromSTEP(doc, stepBytes);
        expect(result.isOk).toBe(true);
        expect(result.value).toBeInstanceOf(GroupNode);
        const node = (result.value as GroupNode).firstChild;
        expect(node).toBeInstanceOf(EditableShapeNode);
        const shape = (node as EditableShapeNode).shape;
        expect(shape.isOk).toBe(true);
        expect(shape.value.shapeType).toBe(ShapeTypes.solid);
    });
});

describe("IGES import", () => {
    test("should convert box to IGES and import back as face nodes", () => {
        const box = createBox(factory, 10, 20, 30);
        const igesStr = converter.convertToIGES(box).value;
        expect(igesStr.length).toBeGreaterThan(0);

        const igesBytes = new TextEncoder().encode(igesStr);
        const doc = createMockDocument();
        const result = converter.convertFromIGES(doc, igesBytes);
        expect(result.isOk).toBe(true);
        const folder = result.value;
        // IGES stores each face as its own entity, grouped under a compound node
        const group = folder.firstChild;
        expect(group).toBeDefined();
        const faceNode = (group as INodeLinkedList).firstChild;
        expect(faceNode).toBeInstanceOf(EditableShapeNode);
        const shape = (faceNode as EditableShapeNode).shape;
        expect(shape.isOk).toBe(true);
        expect(shape.value.shapeType).toBe(ShapeTypes.face);
    });

    test("should return error for invalid IGES data", () => {
        const invalidData = new TextEncoder().encode("invalid iges");
        const doc = createMockDocument();
        const result = converter.convertFromIGES(doc, invalidData);
        expect(result.isOk).toBe(false);
    });
});

describe("STL import", () => {
    test("should convert box to STL and import back as a shape node", () => {
        const box = createBox(factory, 10, 20, 30);
        const stlResult = converter.convertToSTL([box], { binary: true });
        expect(stlResult.isOk).toBe(true);

        const doc = createMockDocument();
        const importResult = converter.convertFromSTL(doc, stlResult.value);
        expect(importResult.isOk).toBe(true);
        const node = importResult.value.firstChild;
        expect(node).toBeInstanceOf(EditableShapeNode);
        const shape = (node as EditableShapeNode).shape;
        expect(shape.isOk).toBe(true);
        expect(shape.value.shapeType).toBe(ShapeTypes.compound);
    });

    test("should return error for invalid STL data", () => {
        const invalidData = new Uint8Array([0, 0, 0, 0]);
        const doc = createMockDocument();
        const result = converter.convertFromSTL(doc, invalidData);
        expect(result.isOk).toBe(false);
    });
});

describe("STL conversion edge cases", () => {
    test("multiple boxes to STL", () => {
        const box1 = createBox(factory, 10, 10, 10);
        const box2 = createBox(factory, 10, 20, 30);
        const result = converter.convertToSTL([box1, box2], { binary: true });
        expect(result.isOk).toBe(true);
        expect(result.value.length).toBeGreaterThan(84);
    });

    test("STL conversion returns error when a shape cannot provide mesh data", () => {
        const fakeShape = new MockShape({ shapeType: ShapeTypes.solid });
        // Simulate a shape whose tessellation is unavailable
        Object.defineProperty(fakeShape, "mesh", {
            get: () => {
                throw new Error("mesh unavailable");
            },
        });
        const result = converter.convertToSTL([fakeShape], { binary: true });
        expect(result.isOk).toBe(false);
    });
});

describe("imported part instances", () => {
    // A STEP assembly writes one definition and a placement per component, and the import makes
    // every repeat a `BodyInstanceNode` over the first occurrence. The instance draws the
    // definition's mesh — which sits where that first occurrence was — through this placement, so
    // it has to put a point of the part where the repeat's own occurrence puts it. The order
    // matters: reversing it still matches whenever both placements are pure translations, which is
    // why the mistake only showed on the few rotated components of a real assembly.
    test("places the definition's geometry where the repeat's own occurrence sits", () => {
        const definition = Matrix4.fromAxisRad(XYZ.zero, XYZ.unitZ, Math.PI / 2).multiply(
            Matrix4.fromTranslation(10, 20, 30),
        );
        const repeat = Matrix4.fromAxisRad(XYZ.zero, XYZ.unitX, Math.PI / 3).multiply(
            Matrix4.fromTranslation(-5, 40, 7),
        );

        const relative = relativePlacement(definition, repeat);
        expect(relative).toBeDefined();

        const local = new XYZ({ x: 1, y: 2, z: 3 });
        // The point as the definition's mesh draws it today.
        const drawn = definition.ofPoint(local);
        // The point as the repeat's own placement puts it.
        const wanted = repeat.ofPoint(local);
        const placed = relative!.ofPoint(drawn);

        expect(placed.x).toBeCloseTo(wanted.x, 6);
        expect(placed.y).toBeCloseTo(wanted.y, 6);
        expect(placed.z).toBeCloseTo(wanted.z, 6);
    });
});

function collectAssemblies(root: INode): AssemblyNode[] {
    const result: AssemblyNode[] = [];
    const walk = (node: INode) => {
        if (node instanceof AssemblyNode) result.push(node);
        if (node instanceof FolderNode) node.children().forEach(walk);
    };
    walk(root);
    return result;
}

describe("STEP assembly import", () => {
    // A STEP file is an assembly by construction: a definition written once, placed by its
    // instances. With `assembly` the import keeps that shape of the file — one node whose parts are
    // meshed once by the renderer and shared among their placements — so this checks the parts are
    // the file's definitions (location removed, placement on the instance) rather than the import
    // having merely renamed the folder.
    test("should import a solid as one part placed once under the file's own tree", () => {
        const box = createBox(factory, 10, 20, 30);
        const stepStr = converter.convertToSTEP(box).value;
        const doc = createMockDocument();

        const result = converter.convertFromSTEP(doc, new TextEncoder().encode(stepStr), { assembly: true });

        expect(result.isOk).toBe(true);
        // The result is the file's component hierarchy, not the parts list itself: a group of the
        // file is a folder, and a part is an assembly node hanging under it.
        expect(result.value).toBeInstanceOf(FolderNode);
        const assemblies = collectAssemblies(result.value);
        expect(assemblies).toHaveLength(1);
        const assembly = assemblies[0];
        expect(assembly.parts).toHaveLength(1);
        expect(assembly.instances).toHaveLength(1);
        const part = assembly.parts[0];
        expect(assembly.instances[0].partId).toBe(part.id);
        expect(assembly.instances[0].materialId).toBeDefined();
        // The part is the definition itself: the box is 10 x 20 x 30 in its own coordinates.
        expect(part.bounds[3] - part.bounds[0]).toBeCloseTo(10, 6);
        expect(part.bounds[4] - part.bounds[1]).toBeCloseTo(20, 6);
        expect(part.bounds[5] - part.bounds[2]).toBeCloseTo(30, 6);
        // The renderer materializes a part from this BREP, so it has to read back as the solid.
        const materialized = converter.convertFromBrep(part.brep);
        expect(materialized.isOk).toBe(true);
        expect(materialized.value.shapeType).toBe(ShapeTypes.solid);
    });

    test("should keep two solids as two parts and place each by its instance", () => {
        const first = createBox(factory, 10, 10, 10);
        const second = factory.box(Plane.XY, 20, 5, 5).value as ISolid;
        second.matrix = Matrix4.fromTranslation(40, 0, 0);
        const stepStr = converter.convertToSTEP(first, second).value;
        const doc = createMockDocument();

        const result = converter.convertFromSTEP(doc, new TextEncoder().encode(stepStr), { assembly: true });

        expect(result.isOk).toBe(true);
        const assemblies = collectAssemblies(result.value);
        expect(assemblies).toHaveLength(2);
        // Each part is its own node; the span check below reads through both.
        const assembly = assemblies[0];
        expect(assembly.parts).toHaveLength(1);
        const instances = assemblies.flatMap((node) => node.instances);
        expect(instances).toHaveLength(2);
        const partOf = (instance: (typeof instances)[number]) =>
            assemblies.map((node) => node.part(instance.partId)).find((part) => part !== undefined);
        // Where a part lands is the part's own box carried through its instance's placement; the two
        // boxes must land at x 0..10 and 40..60 whichever of the two the file makes a definition.
        const spans = instances.map((instance) => {
            const part = partOf(instance);
            expect(part).toBeDefined();
            const left = instance.transform.ofPoint(new XYZ({ x: part!.bounds[0], y: 0, z: 0 }));
            const right = instance.transform.ofPoint(new XYZ({ x: part!.bounds[3], y: 0, z: 0 }));
            return [Math.min(left.x, right.x), Math.max(left.x, right.x)].map(
                (x) => Math.round(x * 1e6) / 1e6,
            );
        });
        spans.sort((a, b) => a[0] - b[0]);
        expect(spans[0][0]).toBeCloseTo(0, 6);
        expect(spans[0][1]).toBeCloseTo(10, 6);
        expect(spans[1][0]).toBeCloseTo(40, 6);
        expect(spans[1][1]).toBeCloseTo(60, 6);
    });

    test("should read repeated placements of one shape as one part placed twice", () => {
        const box = createBox(factory, 10, 10, 10);
        // The second placement is the same TShape with a location on it: the kernel sees one
        // definition, and the file writes one product with two occurrences.
        // The moved occurrence comes FIRST on purpose: the part is read at the file's first
        // placement, so a definition that kept that placement's location would come back at x=40
        // and the assertions below would catch it.
        const moved = box.transformed(Matrix4.fromTranslation(40, 0, 0));
        const combined = factory.combine([moved, box]);
        expect(combined.isOk).toBe(true);
        const stepStr = converter.convertToSTEP(combined.value).value;
        const doc = createMockDocument();

        const result = converter.convertFromSTEP(doc, new TextEncoder().encode(stepStr), { assembly: true });

        expect(result.isOk).toBe(true);
        const assemblies = collectAssemblies(result.value);
        expect(assemblies).toHaveLength(1);
        const assembly = assemblies[0];
        // One definition, however often the file places it — that is what makes the renderer mesh
        // it once.
        expect(assembly.parts).toHaveLength(1);
        expect(assembly.instances).toHaveLength(2);
        expect(assembly.instances.every((instance) => instance.partId === assembly.parts[0].id)).toBe(true);
        // The placement is the instance's, not the part's: the definition keeps its own coordinates
        // and each instance carries where it stands.
        const part = assembly.parts[0];
        // The definition's own origin, not the moved occurrence's: bounds are local to the part.
        expect(part.bounds[0]).toBeCloseTo(0, 6);
        expect(part.bounds[3] - part.bounds[0]).toBeCloseTo(10, 6);
        const at = assembly.instances
            .map((instance) => instance.transform.ofPoint(XYZ.zero).x)
            .sort((left, right) => left - right);
        expect(at[0]).toBeCloseTo(0, 6);
        expect(at[1]).toBeCloseTo(40, 6);
    });

    test("should keep every placement of a shape the file repeats where it stands", () => {
        const box = createBox(factory, 10, 10, 10);
        const combined = factory.combine([box, box]);
        expect(combined.isOk).toBe(true);
        const stepStr = converter.convertToSTEP(combined.value).value;
        const doc = createMockDocument();

        const result = converter.convertFromSTEP(doc, new TextEncoder().encode(stepStr), { assembly: true });

        expect(result.isOk).toBe(true);
        const assemblies = collectAssemblies(result.value);
        expect(assemblies).toHaveLength(1);
        expect(assemblies[0].parts).toHaveLength(1);
        expect(assemblies[0].instances).toHaveLength(2);
    });

    // The browser reads the file in a Worker so the window keeps painting; a test process has no
    // Worker, and the async entry point must then read on the calling thread instead of failing.
    test("should import through the async entry point", async () => {
        const box = createBox(factory, 10, 20, 30);
        const stepStr = converter.convertToSTEP(box).value;
        const doc = createMockDocument();
        const result = await converter.convertFromSTEPAsync(doc, new TextEncoder().encode(stepStr), {
            assembly: true,
        });
        expect(result.isOk).toBe(true);
        expect(result.value).toBeInstanceOf(FolderNode);
        const assemblies = collectAssemblies(result.value);
        expect(assemblies).toHaveLength(1);
        expect(assemblies[0].instances).toHaveLength(1);
    });
});

/// Stands in for the browser's Worker: records what the import sends it and answers when a test
/// says (happy-dom has no Worker, so the protocol has no other way to be exercised).
class FakeWorker {
    static last: FakeWorker | undefined;
    onmessage: ((event: { data: unknown }) => void) | undefined;
    onerror: ((event: { message?: string }) => void) | undefined;
    onmessageerror: (() => void) | undefined;
    readonly posted: unknown[] = [];
    terminated = false;

    constructor(_url: URL, _options?: { type: string }) {
        FakeWorker.last = this;
    }

    postMessage(message: unknown): void {
        this.posted.push(message);
    }

    terminate(): void {
        this.terminated = true;
    }

    respond(response: unknown): void {
        queueMicrotask(() => this.onmessage?.({ data: response }));
    }

    crash(): void {
        queueMicrotask(() => this.onerror?.({ message: "Worker crashed" }));
    }

    failMessage(): void {
        queueMicrotask(() => this.onmessageerror?.());
    }
}

describe("STEP import through a Worker", () => {
    const startedWorker = async (): Promise<FakeWorker> => {
        const worker = FakeWorker.last;
        if (!worker) throw new Error("the import did not start a Worker");
        return worker;
    };

    afterEach(() => {
        rs.unstubAllGlobals();
        FakeWorker.last = undefined;
    });

    test("should build the tree from what the Worker read", async () => {
        rs.stubGlobal("Worker", FakeWorker);
        const doc = createMockDocument();
        const pending = converter.convertFromSTEPAsync(doc, new Uint8Array([1, 2, 3]), { assembly: true });
        const worker = await startedWorker();

        worker.respond({ data: { name: "file", parts: [], instances: [], tree: [] } });

        const result = await pending;
        expect(result.isOk).toBe(true);
        expect(result.value).toBeInstanceOf(FolderNode);
        expect(worker.posted).toHaveLength(1);
        expect(worker.terminated).toBe(true);
    });

    test("should not read a file again here when the Worker's kernel refused it", async () => {
        rs.stubGlobal("Worker", FakeWorker);
        const fallback = rs.spyOn(converter, "convertFromSTEP");
        try {
            const pending = converter.convertFromSTEPAsync(createMockDocument(), new Uint8Array(), {
                assembly: true,
            });
            const worker = await startedWorker();

            worker.respond({ error: "can not convert", retryable: false });

            const result = await pending;
            expect(result.isOk).toBe(false);
            // The second read would freeze the window for the same seconds to reach the same answer.
            expect(fallback).not.toHaveBeenCalled();
            expect(worker.terminated).toBe(true);
        } finally {
            fallback.mockRestore();
        }
    });

    test.each(["crash", "failMessage"] as const)(
        "should read the file here when the Worker %s",
        async (failure) => {
            rs.stubGlobal("Worker", FakeWorker);
            const doc = createMockDocument();
            const here = new FolderNode({ document: doc, name: "read here" });
            const fallback = rs.spyOn(converter, "convertFromSTEP").mockReturnValue(Result.ok(here));
            try {
                const pending = converter.convertFromSTEPAsync(doc, new Uint8Array([1, 2, 3]), {
                    assembly: true,
                });
                const worker = await startedWorker();

                worker[failure]();

                const result = await pending;
                expect(result.isOk).toBe(true);
                expect(result.value).toBe(here);
                expect(worker.terminated).toBe(true);
            } finally {
                fallback.mockRestore();
            }
        },
    );

    test("should not read the file again when building the tree here fails", async () => {
        rs.stubGlobal("Worker", FakeWorker);
        const fallback = rs.spyOn(converter, "convertFromSTEP");
        try {
            const pending = converter.convertFromSTEPAsync(createMockDocument(), new Uint8Array([1, 2, 3]), {
                assembly: true,
            });
            const worker = await startedWorker();

            // A part the tree builder refuses (two numbers are no bounds): the failure is this
            // thread's, and a second parse of the file would not change it.
            worker.respond({
                data: {
                    name: "file",
                    parts: [{ brep: "brep", bounds: [0, 0] }],
                    instances: [],
                    tree: [],
                },
            });

            const result = await pending;
            expect(result.isOk).toBe(false);
            expect(fallback).not.toHaveBeenCalled();
        } finally {
            fallback.mockRestore();
        }
    });

    test("should report the kernel raising on the file rather than rejecting", async () => {
        rs.stubGlobal("Worker", FakeWorker);
        const fallback = rs.spyOn(converter, "convertFromSTEP").mockImplementation(() => {
            throw new Error("kernel aborted");
        });
        try {
            const pending = converter.convertFromSTEPAsync(createMockDocument(), new Uint8Array([1, 2, 3]), {
                assembly: true,
            });
            const worker = await startedWorker();

            worker.respond({ error: "Worker could not start", retryable: true });

            const result = await pending;
            // The method reports through `Result`; a kernel raise inside the fallback is a failure
            // of this read, not an exception escaping the caller's await.
            expect(result.isOk).toBe(false);
            expect(result.isOk ? "" : result.error).toContain("kernel aborted");
        } finally {
            fallback.mockRestore();
        }
    });

    test("should name a group and a part the file left unnamed", async () => {
        rs.stubGlobal("Worker", FakeWorker);
        const doc = createMockDocument();
        const pending = converter.convertFromSTEPAsync(doc, new Uint8Array([1, 2, 3]), { assembly: true });
        const worker = await startedWorker();
        const matrix = Matrix4.identity().toArray();

        worker.respond({
            data: {
                name: "file",
                parts: [{ brep: "brep", bounds: [0, 0, 0, 1, 1, 1] }],
                instances: [{ part: 0, matrix, color: "" }],
                tree: [
                    { group: { name: "", children: [{ leaf: { name: "", color: "", part: 0, matrix } }] } },
                ],
            },
        });

        const result = await pending;
        expect(result.isOk).toBe(true);
        const folders = (result.value as FolderNode).children();
        expect(folders).toHaveLength(1);
        // An unlabelled STEP product would otherwise be a row with no text at all.
        expect(folders[0].name).toMatch(/^group \d+$/);
        expect((folders[0] as FolderNode).children()[0].name).toMatch(/^part \d+$/);
    });

    test("should read the file here when the Worker could not start", async () => {
        rs.stubGlobal("Worker", FakeWorker);
        const doc = createMockDocument();
        const here = new FolderNode({ document: doc, name: "read here" });
        const fallback = rs.spyOn(converter, "convertFromSTEP").mockReturnValue(Result.ok(here));
        try {
            const pending = converter.convertFromSTEPAsync(doc, new Uint8Array([1, 2, 3]), {
                assembly: true,
            });
            const worker = await startedWorker();

            worker.respond({ error: "Worker could not start", retryable: true });

            const result = await pending;
            expect(fallback).toHaveBeenCalledTimes(1);
            expect(result.isOk).toBe(true);
            expect(result.value).toBe(here);
        } finally {
            fallback.mockRestore();
        }
    });
});
