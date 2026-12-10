// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IDocument } from "../document";
import type { Plane, XYZ } from "../math";
import type { VisualNode } from "../model";
import type { IShapeFilter } from "../selectionFilter";
import type { ShapeMeshData } from "../shape";
import type { IView, VisualShapeData } from "../visual";
import type { SnapInput } from "./dimension";

export interface SnapData {
    preview?: (point: XYZ | undefined) => ShapeMeshData[];
    /**
     * Handed the function that draws the preview again, for a caller whose own state decides
     * what the preview is made of — the parameters of the command that wrote `preview`.
     *
     * A preview is otherwise drawn on pointer movement alone, which leaves an edit to what it
     * is made of showing nothing until the pointer happens to move: a line of text, a height.
     * What the caller does with the function is its own business — wire it to an observable,
     * to one property of its own, to a keystroke — which is why it is handed out rather than
     * the caller named: only the caller knows what the preview is made of.
     *
     * Let go of what was handed here from `afterExecute`, which runs once the step's handler
     * is done with — `ExtrudeDragStepData.onReady` is the same hook for a step of its own,
     * without a lifecycle of its own to hang the other half on.
     */
    onPreviewReady?: (redraw: () => void) => void;
    prompt?: (point: SnapResult) => string;
    filter?: IShapeFilter;
    validator?: (point: XYZ) => boolean;
    featurePoints?: {
        point: XYZ;
        prompt: string;
        when?: () => boolean;
    }[];
    beforeExecute?: () => void;
    /** Ignore visual rendering visibility, but still respect node.visible and node.parentVisible. */
    includeHiddenVisuals?: boolean;
    afterExecute?: () => void;
    onKeyDown?: (key: KeyboardEvent) => void;
}

export type SnapType =
    | "node"
    | "shape"
    | "vertex"
    | "center"
    | "end"
    | "perpendicular"
    | "intersection"
    | "tangent"
    | "nearCurve"
    | "trace"
    | "traceIntersect"
    | "onSurface"
    | "middle"
    | "axis"
    | "feature"
    | "input"
    | "angle";

export interface SnapResult {
    view: IView;
    type: SnapType;
    point?: XYZ;
    info?: string;
    distance?: number;
    refPoint?: XYZ;
    shapes: VisualShapeData[];
    nodes?: VisualNode[];
    plane?: Plane;
    /**
     * Set when the user typed this point instead of picking it, and left off otherwise —
     * which is the signal, rather than `type`: `"input"` is also what a drag or a plane
     * pick writes when it fabricates a result of its own.
     */
    input?: SnapInput;
}

export interface MouseAndDetected {
    view: IView;
    mx: number;
    my: number;
    shapes: VisualShapeData[];
    filter?: IShapeFilter;
    /** Ignore visual rendering visibility, but still respect node.visible and node.parentVisible. */
    includeHiddenVisuals?: boolean;
}

export interface ISnap {
    snap(data: MouseAndDetected): SnapResult | undefined | Promise<SnapResult | undefined>;
    readonly handleSnaped?: (document: IDocument, snaped?: SnapResult) => void;
    removeDynamicObject(): void;
    clear(): void;
}
