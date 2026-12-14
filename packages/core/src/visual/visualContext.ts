// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IDisposable } from "../foundation";
import type { BoundingBox, Matrix4 } from "../math";
import type { INode } from "../model";
import type { IShapeFilter } from "../selectionFilter";
import type { EdgeMeshData, MeshLike, ShapeMeshData } from "../shape";
import type { IVisualObject } from "./visualObject";

export type MeshOption = {
    meshOpacity?: number;
    lineOpacity?: number;
    vertexOpacity?: number;
    onTop?: boolean;
    /**
     * Draw the faces in their own colour instead of shading them. For flat overlay furniture whose
     * colour *is* the information — a dimension's tone, a marker's state — a lit face renders a
     * different colour from the unlit line drawn beside it, which is exactly what the colour was
     * there to say. Solids that should read as solids (`arrowHandle`'s handles, a datum plane
     * quad) leave this off.
     */
    unlit?: boolean;
    /**
     * Draw the faces slightly ahead of coplanar geometry. A preview that stands in for the whole
     * body overlaps the ghosted original on every face the operation keeps; without the bias the
     * two fight over that depth tie (or the ghost wins it and veils the result), so the preview
     * asks for it to read as the solid result — the ghost then shows only where the original
     * sticks out of the preview, which is the material the operation removes.
     */
    push?: boolean;
    /**
     * The document material of the node these faces stand in for. A preview that shows a body's
     * new shape reads in the body's own material instead of the neutral face colour, so the
     * picture is the result rather than a stand-in for it. A renderer whose overlay layer has no
     * material model (Ginger's transient layer) approximates it with the material's base colour;
     * a body with per-face materials previews in its primary one.
     */
    materialId?: string | string[];
};

export interface IVisualContext extends IDisposable {
    get shapeCount(): number;
    /**
     * Whether the renderer draws an `AssemblyNode` — a part definition placed by many instances. A
     * STEP import is an assembly in its own right, and one part is meshed once no matter how often it
     * is placed, but only a renderer with an instancing path profits; everywhere else the same file
     * still imports as a folder of shape nodes.
     */
    readonly supportsAssemblyNode: boolean;
    addVisualObject(object: IVisualObject): void;
    boundingBoxIntersectFilter(boundingBox: BoundingBox, filter?: IShapeFilter): IVisualObject[];
    removeVisualObject(object: IVisualObject): void;
    addNode(nodes: INode[]): void;
    removeNode(nodes: INode[]): void;
    getVisual(node: INode): IVisualObject | undefined;
    getNode(visual: IVisualObject): INode | undefined;
    redrawNode(nodes: INode[]): void;
    setVisible(node: INode, visible: boolean): void;
    /** Renders the nodes above everything else (no depth test) — e.g. the sketch being edited. */
    setNodeOnTop(nodes: INode[], onTop: boolean): void;
    visuals(): IVisualObject[];
    displayMesh(datas: ShapeMeshData[], meshOption?: MeshOption): number;
    setMeshColor(id: number, color: number): void;
    setMeshOpacity(id: number, opacity: number): void;
    removeMesh(id: number): void;
    displayInstancedMesh(data: MeshLike, matrixs: Matrix4[], meshOption?: MeshOption): number;
    displayLineSegments(data: EdgeMeshData): number;
    setPosition(id: number, position: Float32Array): void;
    setInstanceMatrix(id: number, matrixs: Matrix4[]): void;
}
