// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IDisposable, Result } from "../foundation";
import type { BoundingBox, Line, Matrix4, OrientedBoundingBox, Plane, XYZ, XYZLike } from "../math";
import type { Continuity, ICurve, ITrimmedCurve } from "./curve";
import type { EdgeMeshData, IShapeMeshData } from "./meshData";
import type { ShapeType } from "./shapeType";
import type { ISurface } from "./surface";

export type Orientation = "forward" | "reversed" | "internal" | "external";

export interface IShape extends IDisposable {
    readonly shapeType: ShapeType;
    get id(): string;
    get mesh(): IShapeMeshData;
    /**
     * Whether a mesh is already installed, so reading `mesh` will not tessellate. `undefined` on a
     * shape that does not track it — readers must treat that as "unknown", never as "missing".
     */
    readonly hasMesh?: boolean;
    transformed(matrix: Matrix4): IShape;
    transformedMul(matrix: Matrix4): IShape;
    edgesMeshPosition(): EdgeMeshData;
    matrix: Matrix4;
    isClosed(): boolean;
    isNull(): boolean;
    /**
     * they share the same TShape with the same Locations and Orientations.
     */
    isEqual(other: IShape): boolean;
    /**
     * they share the same TShape with the same Locations, Orientations may differ.
     */
    isSame(other: IShape): boolean;
    /**
     * they share the same TShape. Locations and Orientations may differ.
     */
    isPartner(other: IShape): boolean;
    orientation(): Orientation;
    findAncestor(ancestorType: ShapeType, fromShape: IShape): IShape[];
    findSubShapes(subshapeType: ShapeType): IShape[];
    directSubShapes(): IShape[];
    section(shape: IShape | Plane): IShape;
    split(shapes: IShape[], tolerance?: number): IShape;
    reserve(): void;
    clone(): IShape;
    hlr(position: XYZLike, direction: XYZLike, xDir: XYZLike): IShape;
    boundingBox(): BoundingBox;
    /**
     * The tight box computable without tessellating, for readers that run before a Worker-meshed
     * shape has its mesh (`fit`, selection bounds, the section offset) — `boundingBox` may build
     * one. `undefined` on a shape that cannot answer without its mesh.
     */
    kernelBoundingBox?(): BoundingBox;
    orientedBoundingBox(): OrientedBoundingBox;
    extremaDistance(other: IShape): number;
    /**
     * Whether `point` lies in this shape: inside it, or on it when `containsBoundary` is set. The
     * reading follows the shape's own dimension — a solid's volume (a compound's: any of its solids),
     * a face's region, an edge's curve within its parameter window, a wire's edges, a shell's faces,
     * a vertex's own point. A kind with no interior answers the boundary reading only, so
     * `containsBoundary` false is false for it.
     *
     * `containsBoundary` defaults to true (a point on the boundary counts) and `tolerance` to
     * 0.001 mm, the same point tolerance the other classifier-style queries use.
     */
    containsPoint(point: XYZLike, containsBoundary?: boolean, tolerance?: number): boolean;
    checkShape(): boolean;
    checkFaces(): { index: number; isValid: boolean; status: string[] }[];
    fixShape(tolerance: number): IShape;
    fixSmallFace(tolerance: number): IShape;
    fixSolid(tolerance: number): IShape;
    shellSewing(tolerance: number): IShape;
    setTolerance(tolerance: number): void;
    volume(): number;
}

export interface ISubShape extends IShape {
    index: number;
    parent: IShape;
}

export interface ISubVertexShape extends ISubShape, IVertex {}

export interface ISubEdgeShape extends ISubShape, IEdge {}

export interface ISubFaceShape extends ISubShape, IFace {}

export interface IVertex extends IShape {
    point(): XYZ;
}

export interface IEdge extends IShape {
    update(curve: ICurve): void;
    intersect(other: IEdge | Line): { parameter: number; point: XYZ }[];
    length(): number;
    get curve(): ITrimmedCurve;
    firstParameter(): number;
    lastParameter(): number;
    pointAt(parameter: number): XYZ;
    startPoint(): XYZ;
    endPoint(): XYZ;
    ends(): [start: XYZ, end: XYZ];
    offset(distance: number, dir: XYZ): Result<IEdge>;
    /**
     * Trims the edge to the parameter window [start, end]. Returns `undefined`
     * when the window is empty within tolerance — the kernel reports that as a
     * null edge instead of raising.
     */
    trim(start: number, end: number): IEdge | undefined;
    hasContinuity(face1: IFace, face2: IFace): boolean;
    continuity(face1: IFace, face2: IFace): Continuity;
}

/** The values `JoinType` may hold, as the runtime list a caller validates against (cf. `Continuities`). */
export const JoinTypes = ["arc", "tangent", "intersection"] as const;

export type JoinType = (typeof JoinTypes)[number];

export type OffsetMode = "skin" | "pipe" | "rectoVerso";

/**
 * How a sweep orients its profile along the path: `frenet` rotates the profile with the
 * path's Frenet frame, `correctedFrenet` additionally smooths frame discontinuities,
 * `fixed` keeps the profile plane's normal fixed as the binormal (no twist).
 */
export const SweepProfileModes = ["frenet", "correctedFrenet", "fixed"] as const;

export type SweepProfileMode = (typeof SweepProfileModes)[number];

export interface IWire extends IShape {
    toFace(): Result<IFace>;
    edgeLoop(): IEdge[];
    offset(distance: number, joinType: JoinType): Result<IShape>;
}

export interface IFace extends IShape {
    area(): number;
    normal(u: number, v: number): [point: XYZ, normal: XYZ];
    outerWire(): IWire;
    surface(): ISurface;
    intersectLine(point: XYZLike, direction: XYZLike, tolerance?: number): XYZ | undefined;
    segmentsOfEdgeOnFace(edge: IEdge):
        | undefined
        | {
              start: number;
              end: number;
          };
}

export interface IShell extends IShape {}

export interface ISolid extends IShape {}

export interface ICompound extends IShape {}

export interface ICompoundSolid extends IShape {}
