// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    AssemblyInstance,
    AssemblyNode,
    AssemblyPart,
    BodyInstanceNode,
    type Deletable,
    EditableShapeNode,
    errorText,
    FolderNode,
    GroupNode,
    gc,
    type IDisposable,
    type IDocument,
    Id,
    type INode,
    type IShape,
    type IShapeConverter,
    Material,
    Matrix4,
    Result,
    type StepImportOptions,
    type StlExportOptions,
} from "@chili3d/core";
import type { ShapeNode, TopoDS_Shape } from "../lib/chili-wasm";
import { OccShape } from "./shape";
import {
    readStepAssembly,
    type StepAssemblyData,
    StepImportFailure,
    type StepImportResponse,
    type StepTreeNodeData,
} from "./stepAssembly";
import { shapesToStl } from "./stlWriter";

/// The node an imported part was first built as, and where that occurrence sits. A STEP assembly
/// writes one definition and a placement per component, and the kernel hands every occurrence the
/// same TShape (`Shape.ptr`), so the repeats are recognisable without hashing geometry.
interface ImportedPart {
    readonly id: string;
    readonly placement: Matrix4;
}

/// The placement of a repeat relative to the occurrence its definition was built from: the
/// definition's mesh already sits at the definition's placement, so the repeat only has to close the
/// gap between the two — undo the definition's placement, then apply its own. `Matrix4.multiply`
/// applies its receiver first (see `MultiShapeMesh.addShape`), so the inverse goes on the left of the
/// call. Undefined when the kernel location is not invertible; the caller then builds the shape as
/// a definition of its own.
export function relativePlacement(definition: Matrix4, placement: Matrix4): Matrix4 | undefined {
    const inverse = definition.invert();
    return inverse === undefined ? undefined : inverse.multiply(placement);
}

export class OccShapeConverter implements IShapeConverter {
    private readonly addShapeNode = (
        collector: (d: Deletable | IDisposable) => any,
        folder: FolderNode,
        node: ShapeNode,
        children: ShapeNode[],
        getMaterialId: (color: string) => string,
        parts: Map<number, ImportedPart>,
    ) => {
        const handle = node.shape;
        if (handle && !handle.isNull()) {
            this.addLeafShape(folder, node, handle, getMaterialId, parts);
        }

        children.forEach((child) => {
            collector(child);
            const subChildren = child.getChildren();
            const childFolder =
                subChildren.length > 1
                    ? new GroupNode({ document: folder.document, name: child.name })
                    : folder;

            if (subChildren.length > 1) {
                folder.add(childFolder);
            }
            this.addShapeNode(collector, childFolder, child, subChildren, getMaterialId, parts);
        });
    };

    /// A repeated placement becomes a `BodyInstanceNode` over the first occurrence: it reads that
    /// node's shape and mesh instead of meshing the same TShape again — the kernel's tessellation is
    /// shared per TShape but the extraction into JS arrays is not, and in an assembly the repeats
    /// are the large parts (measured on a 1457-part STEP: 430 repeats held 61 % of the triangles and
    /// their extraction alone was 1.2 s of the import).
    private readonly addLeafShape = (
        folder: FolderNode,
        node: ShapeNode,
        handle: TopoDS_Shape,
        getMaterialId: (color: string) => string,
        parts: Map<number, ImportedPart>,
    ) => {
        const material = getMaterialId(node.color as string);
        // Read the part identity before the wrap: the `TopoDS::*` casts are bound with
        // `take_ownership`, and the shape handed to one is empty afterwards (`Shape.ptr` answers 0) —
        // the cast owns the TShape.
        const key = wasm.Shape.ptr(handle);
        const shape = OccShape.wrap(handle);
        const definition = parts.get(key);
        const placement = shape.matrix;
        const transform = definition && relativePlacement(definition.placement, placement);
        if (definition && transform) {
            // The instance reads the definition's mesh through its own transform, so this
            // occurrence's wrapper (and its handle) is not needed.
            shape.dispose();
            folder.add(
                new BodyInstanceNode({
                    document: folder.document,
                    sourceId: definition.id,
                    name: node.name,
                    materialId: material,
                    transform,
                }),
            );
            return;
        }

        const editable = new EditableShapeNode({
            document: folder.document,
            name: node.name,
            shape,
            materialId: material,
        });
        if (!definition) parts.set(key, { id: editable.id, placement });
        folder.add(editable);
    };

    convertToIGES(...shapes: IShape[]): Result<string> {
        const occShapes = shapes.map((shape) => {
            if (shape instanceof OccShape) {
                return shape.shape;
            }
            throw new Error("Shape is not an OccShape");
        });
        return Result.ok(wasm.Converter.convertToIges(occShapes));
    }

    convertFromIGES(document: IDocument, iges: Uint8Array): Result<FolderNode> {
        return this.converterFromData(document, iges, wasm.Converter.convertFromIges);
    }

    private readonly converterFromData = (
        document: IDocument,
        data: Uint8Array,
        converter: (data: Uint8Array) => ShapeNode | undefined,
    ) => {
        const getMaterialId = this.materialLookup(document);
        return gc((c) => {
            const node = converter(data);
            if (!node) {
                return Result.err("can not convert");
            }
            const folder = new GroupNode({ document, name: "undefined" });
            this.addShapeNode(c, folder, node, node.getChildren(), getMaterialId, new Map());
            c(node);
            return Result.ok(folder);
        });
    };

    /// One `Material` per colour of the import, shared by every node or instance that asks for it:
    /// a STEP assembly carries a handful of colours across hundreds of parts.
    private readonly materialLookup = (document: IDocument) => {
        const materialMap: Map<string, string> = new Map();
        return (color: string) => {
            // Provide default color for undefined, null, or empty color values
            const materialColor = color || "#808080"; // Default gray color
            const materialKey = materialColor;

            if (!materialMap.has(materialKey)) {
                const material = new Material({ document, name: materialKey, color: materialColor });
                document.modelManager.materials.push(material);
                materialMap.set(materialKey, material.id);
            }
            return materialMap.get(materialKey)!;
        };
    };

    convertFromSTEP(document: IDocument, step: Uint8Array, options?: StepImportOptions): Result<INode> {
        if (options?.assembly) {
            return this.convertFromSTEPAsAssembly(document, step);
        }
        return this.converterFromData(document, step, wasm.Converter.convertFromStep);
    }

    /// The same XDE tree the folder import walks, read as what a STEP assembly is: distinct parts,
    /// each placed by one or more instances. A part is written out to BREP once — the kernel hands
    /// every occurrence the same TShape — and a renderer with an instancing path meshes it in a
    /// worker on demand, sharing that mesh among its placements, instead of this thread meshing
    /// every placement as the folder import does.
    private convertFromSTEPAsAssembly(document: IDocument, step: Uint8Array): Result<INode> {
        return gc((c) => {
            const root = wasm.Converter.convertFromStep(step);
            if (!root) {
                return Result.err("can not convert");
            }
            c(root);
            return Result.ok(this.assemblyTree(document, readStepAssembly(root)));
        });
    }

    /// Reads the file in a Worker when the platform has one: the parse is seconds of kernel work,
    /// and on the main thread the window cannot paint or take input while it runs. Only definitions
    /// and placements cross back, so building the node here is cheap. A platform without a Worker
    /// (a test process) reads the file on this thread instead.
    async convertFromSTEPAsync(
        document: IDocument,
        step: Uint8Array,
        options?: StepImportOptions,
    ): Promise<Result<INode>> {
        if (!options?.assembly || typeof Worker === "undefined") {
            return this.readHere(document, step, options);
        }
        let data: StepAssemblyData;
        try {
            data = await this.readStepInWorker(step);
        } catch (error) {
            // A Worker that cannot start is not a reason to refuse the file; a file the kernel itself
            // refused is, and reading it again here would only freeze the window for the same seconds.
            if (error instanceof StepImportFailure && !error.retryable) {
                return Result.err(error.message);
            }
            return this.readHere(document, step, options);
        }
        // Building the tree is this thread's own work, and failing at it says nothing about the
        // file: it must not send the caller back through a second parse.
        try {
            return Result.ok(this.assemblyTree(document, data));
        } catch (error) {
            return Result.err(errorText(error));
        }
    }

    /// Reads the file on this thread. The kernel can raise on it — a refused read is an error, not
    /// an exception escaping a method that reports through `Result` (and with exceptions disabled
    /// in the module, an abort surfaces as a thrown `RuntimeError`).
    private readHere(document: IDocument, step: Uint8Array, options?: StepImportOptions): Result<INode> {
        try {
            return this.convertFromSTEP(document, step, options);
        } catch (error) {
            return Result.err(errorText(error));
        }
    }

    /// Reads the file in a Worker and hands back definitions and placements only. The bytes are
    /// copied rather than transferred, so a Worker that fails leaves the caller's buffer intact for
    /// the fallback read.
    private readStepInWorker(step: Uint8Array): Promise<StepAssemblyData> {
        return new Promise((resolve, reject) => {
            const worker = new Worker(new URL("./stepImportWorker.ts", import.meta.url), {
                type: "module",
            });
            const settle = (action: () => void) => {
                worker.terminate();
                action();
            };
            worker.onmessage = (event: MessageEvent<StepImportResponse>) => {
                const response = event.data;
                settle(() =>
                    "error" in response
                        ? reject(new StepImportFailure(response.error, response.retryable))
                        : resolve(response.data),
                );
            };
            worker.onerror = (event) =>
                settle(() => reject(new Error(event.message || "STEP import Worker crashed")));
            // A message this side cannot read is the Worker misbehaving, not the file: the caller
            // reads the file here rather than waiting for an answer that will never come.
            worker.onmessageerror = () =>
                settle(() => reject(new Error("STEP import Worker sent a message that could not be read")));
            worker.postMessage({ step });
        });
    }

    /// The import's result: the file's component hierarchy with one node per part definition. A
    /// group becomes a folder; a part becomes an `AssemblyNode` where the file first places it, and
    /// every placement of that part — wherever it sits in the hierarchy — is an instance of that
    /// node, so the geometry is meshed once while the tree still reads as the assembly's parts.
    private assemblyTree(document: IDocument, data: StepAssemblyData): INode {
        const getMaterialId = this.materialLookup(document);
        const parts = data.parts.map(
            (part) => new AssemblyPart({ id: Id.generate(), brep: part.brep, bounds: part.bounds }),
        );
        const instances = data.instances.map(
            (instance) =>
                new AssemblyInstance({
                    id: Id.generate(),
                    partId: parts[instance.part].id,
                    transform: Matrix4.fromArray(instance.matrix),
                    materialId: getMaterialId(instance.color),
                }),
        );
        const byPart = new Map<number, AssemblyInstance[]>();
        data.instances.forEach((instance, index) => {
            const list = byPart.get(instance.part);
            if (list) {
                list.push(instances[index]);
            } else {
                byPart.set(instance.part, [instances[index]]);
            }
        });

        const placed = new Set<number>();
        let unnamed = 0;
        const build = (items: StepTreeNodeData[]): INode[] => {
            const nodes: INode[] = [];
            for (const item of items) {
                if ("leaf" in item) {
                    // The part's node already hangs where the file first placed it.
                    if (placed.has(item.leaf.part)) continue;
                    placed.add(item.leaf.part);
                    nodes.push(
                        new AssemblyNode({
                            document,
                            name: item.leaf.name || `part ${++unnamed}`,
                            parts: [parts[item.leaf.part]],
                            instances: byPart.get(item.leaf.part) ?? [],
                        }),
                    );
                    continue;
                }
                const children = build(item.group.children);
                // Every part under this group was first placed somewhere else: it holds nothing.
                // Its placements are not lost — they belong to the node that was placed first.
                if (children.length === 0) continue;
                // A STEP label may carry no name at all: an unlabelled folder row would show nothing.
                const folder = new FolderNode({ document, name: item.group.name || `group ${++unnamed}` });
                for (const child of children) folder.add(child);
                nodes.push(folder);
            }
            return nodes;
        };

        const root = new FolderNode({ document, name: data.name });
        for (const node of build(data.tree)) root.add(node);
        return root;
    }

    convertToSTEP(...shapes: IShape[]): Result<string> {
        const occShapes = shapes.map((shape) => {
            if (shape instanceof OccShape) {
                return shape.shape;
            }
            throw new Error("Shape is not an OccShape");
        });
        return Result.ok(wasm.Converter.convertToStep(occShapes));
    }

    convertToBrep(shape: IShape): Result<string> {
        if (shape instanceof OccShape) {
            return Result.ok(wasm.Converter.convertToBrep(shape.shape));
        }
        return Result.err("Shape is not an OccShape");
    }

    convertFromBrep(brep: string): Result<IShape> {
        const shape = wasm.Converter.convertFromBrep(brep);
        if (shape.isNull()) {
            return Result.err("can not convert");
        }
        return Result.ok(OccShape.wrap(shape));
    }

    convertToSTL(shapes: IShape[], options?: StlExportOptions): Result<Uint8Array> {
        try {
            return Result.ok(shapesToStl(shapes, options));
        } catch (error) {
            return Result.err(String(error));
        }
    }

    convertFromSTL(document: IDocument, stl: Uint8Array): Result<FolderNode> {
        return this.converterFromData(document, stl, wasm.Converter.convertFromStl);
    }
}
