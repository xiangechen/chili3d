// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IDocument } from "../document";
import type { IDisposable, IPropertyChanged } from "../foundation";
import type { I18nKeys } from "../i18n";
import type { Plane, Ray, XY, XYLike, XYZ, XYZLike } from "../math";
import type { INode } from "../model";
import type { INodeFilter, IShapeFilter } from "../selectionFilter";
import type { ShapeType } from "../shape";
import type { ICameraController } from "./cameraController";
import type { VisualShapeData } from "./detectedData";
import type { IVisualObject } from "./visualObject";

export const ViewModes = ["solid", "wireframe", "solidAndWireframe"] as const;

export type ViewMode = (typeof ViewModes)[number];

export const ViewModeI18nKeys = {
    [ViewModes[0]]: "viewport.mode.solid",
    [ViewModes[1]]: "viewport.mode.wireframe",
    [ViewModes[2]]: "viewport.mode.solidAndWireframe",
} satisfies Record<
    ViewMode,
    Extract<I18nKeys, "viewport.mode.solid" | "viewport.mode.wireframe" | "viewport.mode.solidAndWireframe">
>;

export type HtmlTextOptions = {
    hideDelete?: boolean;
    className?: string;
    center?: XYLike;
    onDispose?: () => void;
    /** Re-enables pointer events (suppresses the noEvent class of hideDelete) and wires DOM handlers. */
    interactive?: boolean;
    onClick?: (event: MouseEvent) => void;
    onDoubleClick?: (event: MouseEvent) => void;
    onMouseEnter?: (event: MouseEvent) => void;
    onMouseLeave?: (event: MouseEvent) => void;
    onCreated?: (element: HTMLElement) => void;
};

export interface IHtmlText extends IDisposable {
    /** Updates the existing label and requests a render of its view. */
    update(text: string, point: XYZLike): void;
}

/** How `toImage` encodes the frame; with no options the full-size PNG is returned as before. */
export interface ToImageOptions {
    /** Cap on the long edge in pixels; a larger frame is downscaled to fit. */
    maxSize?: number;
    /** Encoded MIME type, e.g. "image/jpeg"; defaults to the canvas's PNG. */
    mimeType?: string;
    /** Encoder quality 0..1 for lossy types. */
    quality?: number;
    /**
     * Render at this pixel size instead of the viewport's, then restore the viewport. Two frames
     * taken at the same size can be compared, which a window-sized capture cannot promise.
     */
    width?: number;
    height?: number;
}

export interface IView extends IPropertyChanged, IDisposable {
    readonly document: IDocument;
    readonly cameraController: ICameraController;
    get isClosed(): boolean;
    get width(): number;
    get height(): number;
    get dom(): HTMLElement | undefined;
    mode: ViewMode;
    name: string;
    workplane: Plane;
    /** Active clipping planes; geometry on any plane's negative side is hidden. */
    readonly sectionPlanes: readonly Plane[];
    update(): void;
    /** Wait for the currently requested render to finish before reading renderer state or capturing pixels. */
    whenReady(): Promise<void>;
    up(): XYZ;
    toImage(options?: ToImageOptions): Promise<string>;
    /**
     * Resize the renderer for a batch of captures and return a function that restores it. A batch
     * (e.g. several standard views) should switch size once, not once per frame. Optional: a view
     * that cannot resize keeps the per-call `toImage({ width, height })` path.
     */
    beginImageCapture?(width: number, height: number): () => void;
    direction(): XYZ;
    rayAt(mx: number, my: number): Ray;
    screenToWorld(mx: number, my: number): XYZ;
    worldToScreen(point: XYZ): XY;
    isolate(nodes: INode[]): void;
    unisolate(): void;
    resize(width: number, heigth: number): void;
    setDom(element: HTMLElement): void;
    htmlText(text: string, point: XYZLike, options?: HtmlTextOptions): IHtmlText;
    close(): void;
    /** Picking guarantees CPU geometry availability, not submission of a GPU frame; use whenReady for that. */
    detectVisual(x: number, y: number, nodeFilter?: INodeFilter): Promise<IVisualObject[]>;
    detectVisualRect(
        x1: number,
        y1: number,
        x2: number,
        y2: number,
        nodeFilter?: INodeFilter,
    ): Promise<IVisualObject[]>;
    /**
     * `includeHiddenVisuals` ignores rendering visibility on the visual object itself;
     * `node.visible` and `node.parentVisible` still apply.
     */
    detectShapes(
        shapeType: ShapeType,
        x: number,
        y: number,
        shapeFilter?: IShapeFilter,
        nodeFilter?: INodeFilter,
        includeHiddenVisuals?: boolean,
    ): Promise<VisualShapeData[]>;
    detectShapesRect(
        shapeType: ShapeType,
        x1: number,
        y1: number,
        x2: number,
        y2: number,
        shapeFilter?: IShapeFilter,
        nodeFilter?: INodeFilter,
    ): Promise<VisualShapeData[]>;
}

export function screenDistance(view: IView, mx: number, my: number, point: XYZ) {
    const xy = view.worldToScreen(point);
    const dx = xy.x - mx;
    const dy = xy.y - my;
    return Math.sqrt(dx * dx + dy * dy);
}
