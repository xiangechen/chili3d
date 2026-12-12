// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type Deletable, gc, type IDisposable } from "@chili3d/core";
import type { ShapeNode, TopLoc_Location } from "../lib/chili-wasm";
import { OccShape } from "./shape";

/// A part definition as the import hands it over: its geometry in its own coordinates, written once
/// however often the file places it.
export interface StepPartData {
    readonly brep: string;
    readonly bounds: number[];
}

/// One placement of a definition, and the colour the file gave that occurrence.
export interface StepInstanceData {
    readonly part: number;
    readonly matrix: readonly number[];
    readonly color: string;
}

/// A group of the file's component hierarchy, with what it contains.
export interface StepGroupNodeData {
    readonly name: string;
    readonly children: StepTreeNodeData[];
}

/// One placement in the hierarchy: which definition it draws, and where.
export interface StepLeafNodeData {
    readonly name: string;
    readonly color: string;
    readonly part: number;
    readonly matrix: readonly number[];
}

export type StepTreeNodeData = { readonly group: StepGroupNodeData } | { readonly leaf: StepLeafNodeData };

export interface StepAssemblyData {
    readonly name: string;
    readonly parts: StepPartData[];
    readonly instances: StepInstanceData[];
    /// The component hierarchy as the file writes it. A part can be placed from several groups while
    /// its one node hangs where the file first places it, so the tree is kept beside the flat
    /// instance list rather than derived from it.
    readonly tree: StepTreeNodeData[];
}

/// A failed Worker read, tagged with whose failure it was: the Worker's own (read the file here
/// instead) or the file's (refuse it here too, without a second frozen parse).
export class StepImportFailure extends Error {
    constructor(
        message: string,
        readonly retryable: boolean,
    ) {
        super(message);
        this.name = "StepImportFailure";
    }
}

/// What the Worker sends back (see `stepImportWorker.ts`), and what the caller sends in. Kept apart
/// from the Worker file so that importing the types does not load the Worker's own entry code.
export interface StepImportRequest {
    readonly step: Uint8Array;
}

export type StepImportResponse =
    | { readonly data: StepAssemblyData }
    /// `retryable`: the Worker could not start, which is the one failure worth reading the file again
    /// on the main thread for. A file the kernel refused, raised on, or ran out of memory reading is
    /// not: the same seconds would freeze the window to reach the same answer, and an aborted kernel
    /// is the one the app itself models with.
    | { readonly error: string; readonly retryable: boolean };

/// Reads the XDE tree an import produces as what a STEP file is: distinct parts, each placed by one
/// or more instances, in the file's own component hierarchy. The kernel hands every occurrence the
/// same TShape, so a repeat is recognised by `Shape.ptr` — no geometry is compared — and each part is
/// written out to BREP exactly once. Only strings and numbers come out of here, so the same reading
/// serves the main thread and a Worker (where the parse itself runs without blocking the window).
export function readStepAssembly(root: ShapeNode): StepAssemblyData {
    return gc((c) => {
        const name = root.name;
        const parts: StepPartData[] = [];
        const instances: StepInstanceData[] = [];
        const tree: StepTreeNodeData[] = [];
        const partByShape = new Map<number, number>();
        // Every occurrence wraps the shared TShape in its own location; a part definition is that
        // TShape's own geometry, so the part is taken with the location removed and its placement
        // carried by the instance instead.
        const identity = c(new wasm.TopLoc_Location(c(new wasm.gp_Trsf())));
        // `getChildren` hands back copies, which this call owns and frees; the root belongs to the
        // caller, and freeing it here too would delete it twice.
        const read = (node: ShapeNode, owned: boolean): StepTreeNodeData | undefined => {
            if (owned) c(node);
            const handle = node.shape;
            if (handle && !handle.isNull()) {
                // The identity must be read before the wrap: the `TopoDS::*` casts are bound with
                // `take_ownership`, and the cast owns the shape afterwards (`Shape.ptr` answers 0).
                const key = wasm.Shape.ptr(handle);
                const shape = c(OccShape.wrap(handle) as OccShape);
                let index = partByShape.get(key);
                if (index === undefined) {
                    index = parts.length;
                    partByShape.set(key, index);
                    parts.push(readPart(c, shape, identity));
                }
                const matrix = shape.matrix.toArray();
                const color = (node.color as string) || "";
                instances.push({ part: index, matrix, color });
                return { leaf: { name: node.name, color, part: index, matrix } };
            }
            const children: StepTreeNodeData[] = [];
            for (const child of node.getChildren()) {
                const item = read(child, true);
                if (item !== undefined) children.push(item);
            }
            // A group whose parts are all placed somewhere else first still has leaves, and each of
            // them was recorded as an instance above; what it lacks is a node to hang in the tree,
            // and an empty folder row would say less than leaving it out. Its placements are not
            // lost: they are instances of the part's node, wherever that node sits.
            return children.length === 0 ? undefined : { group: { name: node.name, children } };
        };

        for (const child of root.getChildren()) {
            const item = read(child, true);
            if (item !== undefined) tree.push(item);
        }
        return { name, parts, instances, tree };
    });
}

function readPart(
    collect: <T extends Deletable | IDisposable>(resource: T) => T,
    shape: OccShape,
    identity: TopLoc_Location,
): StepPartData {
    const local = collect(shape.shape.located(identity, false));
    const bounds = wasm.Shape.boundingBox(local, false);
    return {
        brep: wasm.Converter.convertToBrep(local),
        bounds: [bounds.min.x, bounds.min.y, bounds.min.z, bounds.max.x, bounds.max.y, bounds.max.z],
    };
}
