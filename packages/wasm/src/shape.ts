// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    BoundingBox,
    type Continuity,
    type EdgeMeshData,
    type FaceMeshData,
    gc,
    type ICompound,
    type ICompoundSolid,
    type ICurve,
    type IDisposable,
    Id,
    type IEdge,
    type IFace,
    type IShape,
    type IShapeMeshData,
    type IShell,
    type ISolid,
    type ISubEdgeShape,
    type ISubFaceShape,
    type ISubVertexShape,
    type ISurface,
    type ITrimmedCurve,
    type IVertex,
    type IWire,
    isDisposable,
    type JoinType,
    Line,
    Logger,
    MathUtils,
    type Matrix4,
    MeshUtils,
    type Orientation,
    type OrientedBoundingBox,
    Plane,
    Result,
    type Serialized,
    type SerializedData,
    type ShapeMeshRange,
    type ShapeType,
    ShapeTypes,
    ShapeTypeUtils,
    serializable,
    type VertexMeshData,
    VisualConfig,
    type XYZ,
    type XYZLike,
} from "@chili3d/core";
import type {
    EdgeMeshData as OccEdgeMeshData,
    FaceMeshData as OccFaceMeshData,
    TopoDS_Compound,
    TopoDS_CompSolid,
    TopoDS_Edge,
    TopoDS_Face,
    TopoDS_Shape,
    TopoDS_Shell,
    TopoDS_Solid,
    TopoDS_Vertex,
    TopoDS_Wire,
} from "../lib/chili-wasm";
import { OccCurve, OccTrimmedCurve } from "./curve";
import {
    convertFromMatrix,
    convertToContinuity,
    convertToMatrix,
    getJoinType,
    getOrientation,
    getShapeEnum,
    getShapeType,
    toDir,
    toPnt,
    toXYZ,
} from "./helper";
import { own, release } from "./ownedHandles";
import { OccSurface } from "./surface";

export interface OccShapeOptions {
    shape: TopoDS_Shape;
    id?: string;
}

/**
 * Options for a wrapper that holds no kernel handle until `shape` is first read.
 *
 * A mesh range is built for every face and edge of every body — 50k bodies carry ~900k sub-shapes —
 * and all but the ones a pick lands on are never touched. An eager wrapper keeps a registered wasm
 * proxy and its JS registration alive for each of them (measured ~300 MB of a 785 MB heap at 50k).
 * The deferred wrapper keeps only the parent and the index; reading `shape` (or any member that
 * needs it) resolves the handle then.
 */
export interface OccDeferredShapeOptions {
    deferred: { shapeType: ShapeType; resolve?: () => TopoDS_Shape };
    id?: string;
}

function occShapeSerialize(target: OccShape): SerializedData {
    return {
        shape: wasm.Converter.convertToBrep(target.shape),
        id: target.id,
    };
}

function occShapeDeserialize(properties: Serialized) {
    return OccShape.wrap(
        wasm.Converter.convertFromBrep(properties["shape"] as string),
        properties["id"],
    ) as OccShape;
}

/**
 * Rebuild `shape` through an affine matrix `gp_Trsf` cannot carry (a non-uniform scale, a
 * shear): OCCT's GTransform rebuilds the geometry, turning a circle into its ellipse. The
 * matrix is column-major, so a row of the affine map is every fourth entry.
 */
function transformGeneral(shape: TopoDS_Shape, matrix: Matrix4): TopoDS_Shape {
    const m = matrix.toArray();
    // one row of the 3×4 affine map per line: x, y, z, translation
    const rows = [m[0], m[4], m[8], m[12], m[1], m[5], m[9], m[13], m[2], m[6], m[10], m[14]] as const;
    const result = wasm.Shape.transformedGeneral(shape, ...rows);
    if (result.isNull()) {
        throw new Error("Shape transform: the affine matrix produced no shape (singular?)");
    }
    return result;
}

@serializable({
    deserialize: occShapeDeserialize,
    serialize: occShapeSerialize,
})
export class OccShape implements IShape {
    private _boundingBox: BoundingBox | undefined;
    private _orientedBoundingBox: OrientedBoundingBox | undefined;

    readonly shapeType: ShapeType;
    protected _mesh: IShapeMeshData | undefined;
    get mesh(): IShapeMeshData {
        this._mesh ??= new Mesher(this);
        return this._mesh;
    }

    get isDisposed(): boolean {
        return this.#isDisposed;
    }

    get hasMesh(): boolean {
        // `disposeInternal` clears the field to null, which must read as "no mesh" like undefined.
        return !this.#isDisposed && this._mesh !== undefined && this._mesh !== null;
    }

    adoptMesh(mesh: IShapeMeshData & IDisposable): boolean {
        // A disposed wrapper has already run its cleanup; installing a mesh on it would never be freed.
        if (this.#isDisposed || this._mesh !== undefined) return false;
        this._mesh = mesh;
        return true;
    }

    protected _shape: TopoDS_Shape | undefined;
    private _deferredShape: (() => TopoDS_Shape) | undefined;
    get shape(): TopoDS_Shape {
        return this.resolvedShape();
    }

    /// Materializes a deferred handle on first use; an eager wrapper answers its field unchanged.
    protected resolvedShape(): TopoDS_Shape {
        if (this._shape === undefined) {
            const resolve = this._deferredShape;
            this._deferredShape = undefined;
            if (resolve === undefined) throw new Error("Shape handle is unavailable");
            this._shape = resolve();
            this._ownsShape = own(this, this._shape);
        }
        return this._shape as TopoDS_Shape;
    }

    private _id: string | undefined;

    /// The stable id. A deferred sub-shape computes it from its parent and index instead of keeping
    /// one: a document holds one per face and edge (~900k at 50k bodies) and every stored string
    /// stays alive for the life of the document.
    get id(): string {
        if (this._id === undefined) this._id = this.computeId();
        return this._id;
    }

    protected computeId(): string {
        return Id.generate();
    }

    get matrix(): Matrix4 {
        return gc((c) => {
            return convertToMatrix(c(c(this.shape.getLocation()).transformation()));
        });
    }

    set matrix(matrix: Matrix4) {
        gc((c) => {
            const location = c(new wasm.TopLoc_Location(c(convertFromMatrix(matrix))));
            this.shape.setLocation(location, false);

            if (this._boundingBox) {
                this._boundingBox = BoundingBox.transformed(this._boundingBox, matrix);
            }
            if (this._orientedBoundingBox) {
                this._orientedBoundingBox = {
                    center: {
                        location: matrix.ofPoint(this._orientedBoundingBox.center.location),
                        xDirection: matrix.ofVector(this._orientedBoundingBox.center.xDirection),
                        direction: matrix.ofVector(this._orientedBoundingBox.center.direction),
                    },
                    size: this._orientedBoundingBox.size,
                };
            }

            this.onTransformChanged();
        });
    }

    /** Whether `_shape` is this wrapper's to delete — false for a borrowed handle (see `own`). */
    protected _ownsShape: boolean;

    constructor(options: OccShapeOptions | OccDeferredShapeOptions) {
        this._id = options.id;
        if ("deferred" in options) {
            this._deferredShape = options.deferred.resolve;
            this._ownsShape = false;
            this.shapeType = options.deferred.shapeType;
        } else {
            this._shape = options.shape;
            this._ownsShape = own(this, options.shape);
            this.shapeType = getShapeType(options.shape);
        }
    }

    releaseShapeOwnership(): void {
        // A disposed wrapper has already handed its handle to `disposeInternal` (which nulls the field);
        // releasing a null handle would reach `FinalizationRegistry.unregister(null)`. A deferred
        // wrapper that never resolved has none to hand over.
        const shape = this._shape;
        if (!this._ownsShape || !shape) return;
        release(shape);
        this._ownsShape = false;
    }

    static wrap(shape: TopoDS_Shape, id?: string): IShape {
        switch (shape.shapeType()) {
            case wasm.TopAbs_ShapeEnum.TopAbs_COMPOUND:
                return new OccCompound({ shape: wasm.TopoDS.compound(shape), id });
            case wasm.TopAbs_ShapeEnum.TopAbs_COMPSOLID:
                return new OccCompSolid({ shape: wasm.TopoDS.compsolid(shape), id });
            case wasm.TopAbs_ShapeEnum.TopAbs_SOLID:
                return new OccSolid({ shape: wasm.TopoDS.solid(shape), id });
            case wasm.TopAbs_ShapeEnum.TopAbs_SHELL:
                return new OccShell({ shape: wasm.TopoDS.shell(shape), id });
            case wasm.TopAbs_ShapeEnum.TopAbs_FACE:
                return new OccFace({ shape: wasm.TopoDS.face(shape), id });
            case wasm.TopAbs_ShapeEnum.TopAbs_WIRE:
                return new OccWire({ shape: wasm.TopoDS.wire(shape), id });
            case wasm.TopAbs_ShapeEnum.TopAbs_EDGE:
                return new OccEdge({ shape: wasm.TopoDS.edge(shape), id });
            case wasm.TopAbs_ShapeEnum.TopAbs_VERTEX:
                return new OccVertex({ shape: wasm.TopoDS.vertex(shape), id });
            default:
                return new OccShape({ shape, id });
        }
    }

    /**
     * Every kind the kernel has a class for overrides this with its own reading (see
     * `IShape.containsPoint`). What is left here is the wrapper for a shape kind without one: it
     * encloses no point, and saying so is better than leaving the member undefined on it.
     */
    containsPoint(_point: XYZLike, _containsBoundary = true, _tolerance = 0.001): boolean {
        return false;
    }

    boundingBox(): BoundingBox {
        if (!this._boundingBox) {
            const points =
                this.mesh.faces?.position ?? this.mesh.edges?.position ?? this.mesh.vertexs?.position ?? [];
            if (points.length > 0) {
                this._boundingBox = BoundingBox.fromNumbers(points);
            } else {
                this._boundingBox = wasm.Shape.boundingBox(this.shape, this._mesh !== undefined);
            }
        }
        return this._boundingBox;
    }

    /// The tight box from the kernel alone, without building the mesh. `boundingBox` reads the
    /// tessellation when the shape has one, which means asking it before the Worker pool has filled
    /// the shape in tessellates on the spot; readers that must not (`fit`, selection bounds, the
    /// section offset) use this instead. It goes through `AddOptimal`, not `Add`: the latter reads a
    /// b-spline surface by its poles, which lie outside it (a transformed circle's poles reach twice
    /// its radius).
    kernelBoundingBox(): BoundingBox {
        return wasm.Shape.optimalBoundingBox(this.shape);
    }

    orientedBoundingBox(): OrientedBoundingBox {
        if (!this._orientedBoundingBox) {
            this._orientedBoundingBox = wasm.Shape.orientedBoundingBox(this.shape, this._mesh !== undefined);
        }
        return this._orientedBoundingBox;
    }

    transformed(matrix: Matrix4): IShape {
        return gc((c) => {
            // A non-similarity matrix cannot be a location; rebuild the geometry instead.
            if (!matrix.isSimilarity()) {
                return OccShape.wrap(transformGeneral(this.shape, matrix));
            }
            const location = c(new wasm.TopLoc_Location(c(convertFromMatrix(matrix))));
            const shape = this.shape.located(location, false); // TODO: check if this is correct
            return OccShape.wrap(shape);
        });
    }

    transformedMul(matrix: Matrix4): IShape {
        return gc((c) => {
            if (!matrix.isSimilarity()) {
                return OccShape.wrap(transformGeneral(this.shape, matrix));
            }
            return OccShape.wrap(wasm.Shape.transformed(this.shape, c(convertFromMatrix(matrix))));
        });
    }

    protected onTransformChanged(): void {
        if (this._mesh) {
            Logger.warn("Shape matrix changed, mesh will be recreated");
            this._mesh = undefined;
        }
    }

    edgesMeshPosition(): EdgeMeshData {
        const occMesher = new wasm.Mesher(this.shape, 0.005, true);
        const position = occMesher.edgesMeshPosition();
        occMesher.delete();
        return {
            lineType: "solid",
            position: new Float32Array(position),
            range: [],
            color: VisualConfig.defaultEdgeColor,
        };
    }

    extremaDistance(other: IShape): number {
        if (other instanceof OccShape) {
            return wasm.Shape.extremaDistance(this.shape, other.shape);
        }
        throw new Error("Invalid shape type");
    }

    clone(): IShape {
        return OccShape.wrap(wasm.Shape.clone(this.shape));
    }

    isClosed(): boolean {
        return wasm.Shape.isClosed(this.shape);
    }

    isNull(): boolean {
        return this.shape.isNull();
    }

    isEqual(other: IShape): boolean {
        if (other instanceof OccShape) {
            return this.shape.isEqual(other.shape);
        }
        return false;
    }

    isSame(other: IShape): boolean {
        if (other instanceof OccShape) {
            return this.shape.isSame(other.shape);
        }
        return false;
    }

    isPartner(other: IShape): boolean {
        if (other instanceof OccShape) {
            return this.shape.isPartner(other.shape);
        }
        return false;
    }

    orientation(): Orientation {
        return getOrientation(this.shape);
    }

    findAncestor(ancestorType: ShapeType, fromShape: IShape): IShape[] {
        if (fromShape instanceof OccShape) {
            return wasm.Shape.findAncestor(fromShape.shape, this.shape, getShapeEnum(ancestorType)).map((x) =>
                OccShape.wrap(x),
            );
        }
        return [];
    }

    findSubShapes(subshapeType: ShapeType): IShape[] {
        return wasm.Shape.findSubShapes(this.shape, getShapeEnum(subshapeType)).map((x) => OccShape.wrap(x));
    }

    /// The kernel's reading for every sub-shape of `type` — face area, edge length — in
    /// `findSubShapes` order, but without a wrapper per sub-shape: one boundary crossing for the
    /// whole set. A caller that only compares the numbers (the Worker-path mesh check) reads them
    /// this way; one that needs the sub-shapes themselves uses `findSubShapes`.
    subShapeMeasures(type: ShapeType): Float64Array {
        return Float64Array.from(wasm.Shape.subShapeMeasures(this.shape, getShapeEnum(type)));
    }

    directSubShapes(): IShape[] {
        let subShape = wasm.Shape.getDirectSubShapes(this.shape);
        if (subShape.length === 1 && subShape[0].shapeType() === this.shape.shapeType()) {
            subShape = wasm.Shape.getDirectSubShapes(subShape[0]);
        }
        return subShape.map((x) => OccShape.wrap(x));
    }

    volume(): number {
        return wasm.Shape.volume(this.shape);
    }

    section(shape: IShape | Plane): IShape {
        if (shape instanceof OccShape) {
            const section = wasm.Shape.sectionSS(this.shape, shape.shape);
            return OccShape.wrap(section);
        }
        if (shape instanceof Plane) {
            const section = wasm.Shape.sectionSP(this.shape, {
                location: shape.origin,
                direction: shape.normal,
                xDirection: shape.xvec,
            });
            return OccShape.wrap(section);
        }

        throw new Error("Unsupported type");
    }

    fixShape(tolerance: number): IShape {
        return OccShape.wrap(wasm.ShapeFactory.fixShape(this.shape, tolerance).shape);
    }

    fixSmallFace(tolerance: number): IShape {
        return OccShape.wrap(wasm.ShapeFactory.fixSmallFace(this.shape, tolerance).shape);
    }

    fixSolid(tolerance: number): IShape {
        return OccShape.wrap(wasm.ShapeFactory.fixSolid(this.shape, tolerance).shape);
    }

    split(shapes: IShape[], tolerance: number = 1e-5): IShape {
        const occShapes = shapes.map((x) => {
            if (x instanceof OccShape) {
                return x.shape;
            }
            throw new Error("Unsupported type");
        });
        return OccShape.wrap(wasm.Shape.splitShapes([this.shape], occShapes, tolerance));
    }

    reserve(): void {
        this.shape.reverse();
    }

    setTolerance(tolerance: number): void {
        wasm.Shape.setTolerance(this.shape, tolerance);
    }

    hlr(position: XYZLike, direction: XYZLike, xDir: XYZLike): IShape {
        return gc((c) => {
            const shape = wasm.Shape.hlr(this.shape, c(toPnt(position)), c(toDir(direction)), c(toDir(xDir)));
            return OccShape.wrap(shape);
        });
    }

    shellSewing(tolerance: number) {
        return OccShape.wrap(wasm.Shape.shellSewing(this.shape, tolerance));
    }

    checkShape(): boolean {
        return wasm.Shape.check(this.shape);
    }

    checkFaces(): { index: number; isValid: boolean; status: string[] }[] {
        const vec = wasm.Shape.checkFaces(this.shape);
        const results: { index: number; isValid: boolean; status: string[] }[] = [];
        for (let i = 0; i < vec.size(); i++) {
            const item = vec.get(i);
            if (!item) continue;
            results.push({
                index: item.index,
                isValid: item.isValid,
                status: item.status ? (item.status as string).split(", ") : [],
            });
        }
        return results;
    }

    #isDisposed = false;
    readonly dispose = () => {
        if (!this.#isDisposed) {
            this.#isDisposed = true;
            this.disposeInternal();
        }
    };

    protected disposeInternal(): void {
        // A deferred wrapper may never have resolved: freeing a handle it does not hold would mean
        // materializing one just to delete it, so the deferred resolver is dropped instead.
        const shape = this._shape;
        if (shape && this._ownsShape) {
            release(shape);
            shape.nullify();
            shape.delete();
        }
        this._shape = null as any;
        this._deferredShape = undefined;

        if (this._mesh && isDisposable(this._mesh)) {
            this._mesh.dispose();
            this._mesh = null as any;
        }
    }
}

export interface OccVertexOptions {
    shape: TopoDS_Vertex;
    id?: string;
}

@serializable({
    deserialize: occShapeDeserialize,
    serialize: occShapeSerialize,
})
export class OccVertex extends OccShape implements IVertex {
    readonly vertex: TopoDS_Vertex;

    constructor(options: OccVertexOptions) {
        super(options);
        this.vertex = options.shape;
    }

    point(): XYZ {
        return toXYZ(wasm.Vertex.point(this.vertex));
    }

    override containsPoint(point: XYZLike, containsBoundary = true, tolerance = 0.001): boolean {
        // A vertex has no interior, so only the boundary reading can be true, and it is the point
        // itself: this is "is that where the vertex is".
        return containsBoundary && this.point().distanceTo(point) <= tolerance;
    }
}

export interface OccEdgeOptions {
    shape: TopoDS_Edge;
    id?: string;
}

@serializable({
    deserialize: occShapeDeserialize,
    serialize: occShapeSerialize,
})
export class OccEdge extends OccShape implements IEdge {
    get edge(): TopoDS_Edge {
        return this.shape as TopoDS_Edge;
    }

    constructor(options: OccEdgeOptions | OccDeferredShapeOptions) {
        super(options);
    }

    update(curve: ICurve): void {
        if (!(curve instanceof OccCurve)) {
            throw new Error("Invalid curve");
        }
        this._shape = wasm.Edge.fromCurve(curve.curve);
        this._mesh = undefined;
    }

    intersect(other: IEdge | Line): { parameter: number; point: XYZ }[] {
        return gc((c) => {
            let edge: TopoDS_Edge | undefined;
            if (other instanceof OccEdge) {
                edge = other.edge;
            }
            if (other instanceof Line) {
                const line = c(wasm.Curve.makeLine(other.point, other.direction));
                edge = c(wasm.Edge.fromCurve(line.get()));
            }
            if (edge === undefined) {
                throw new Error("Unsupported type");
            }
            return wasm.Edge.intersect(this.edge, edge).map((x) => ({
                parameter: x.parameter,
                point: toXYZ(x.point),
            }));
        });
    }

    length(): number {
        return wasm.Edge.curveLength(this.edge);
    }

    override containsPoint(point: XYZLike, containsBoundary = true, tolerance = 0.001): boolean {
        // An edge is its curve between two parameters, so the boundary reading is the point landing
        // on that stretch: `parameter` answers only within `tolerance` of the curve, and the window
        // is what keeps a point on the curve's continuation from counting as on the edge.
        if (!containsBoundary) return false;
        const parameter = this.curve.parameter(point, tolerance);
        return (
            parameter !== undefined && parameter >= this.firstParameter() && parameter <= this.lastParameter()
        );
    }

    firstParameter(): number {
        return wasm.Edge.firstParameter(this.edge);
    }

    lastParameter(): number {
        return wasm.Edge.lastParameter(this.edge);
    }

    pointAt(parameter: number): XYZ {
        return toXYZ(wasm.Edge.pointAt(this.edge, parameter));
    }

    startPoint(): XYZ {
        return toXYZ(wasm.Edge.startPoint(this.edge));
    }

    endPoint(): XYZ {
        return toXYZ(wasm.Edge.endPoint(this.edge));
    }

    ends(): [start: XYZ, end: XYZ] {
        const points = wasm.Edge.ends(this.edge);
        return [toXYZ(points[0]), toXYZ(points[1])];
    }

    private _curve: ITrimmedCurve | undefined;
    get curve(): ITrimmedCurve {
        this._curve ??= gc((c) => {
            const curve = c(wasm.Edge.curve(this.edge));
            return new OccTrimmedCurve(curve.get()!);
        });
        return this._curve as ITrimmedCurve;
    }

    protected override onTransformChanged(): void {
        super.onTransformChanged();
        if (this._curve) {
            this._curve.dispose();
            this._curve = undefined;
        }
    }

    offset(distance: number, dir: XYZ): Result<IEdge> {
        return gc((c) => {
            const occDir = c(toDir(dir));
            if (MathUtils.anyEqualZero(distance)) {
                return Result.err("Invalid distance");
            }
            const edge = wasm.Edge.offset(this.edge, occDir, distance);
            if (edge.isNull()) {
                return Result.err("Offset failed");
            }
            return Result.ok(OccShape.wrap(edge));
        });
    }

    trim(start: number, end: number): IEdge | undefined {
        const newEdge = wasm.Edge.trim(this.edge, start, end);
        // Edge::trim returns a null edge for an empty (within tolerance) parameter
        // window instead of raising — surface that as undefined rather than
        // wrapping a null shape, like OccCurve.trim does for a null handle.
        if (newEdge.isNull()) return undefined;
        return new OccEdge({ shape: newEdge });
    }

    hasContinuity(face1: IFace, face2: IFace): boolean {
        if (face1 instanceof OccFace && face2 instanceof OccFace) {
            return wasm.BrepHelps.hasContinue(this.edge, face1.face, face2.face);
        }
        throw new Error("Invalid face types");
    }

    continuity(face1: IFace, face2: IFace): Continuity {
        if (face1 instanceof OccFace && face2 instanceof OccFace) {
            return convertToContinuity(wasm.BrepHelps.continuity(this.edge, face1.face, face2.face));
        }
        throw new Error("Invalid face types");
    }

    protected override disposeInternal(): void {
        super.disposeInternal();
        if (this._curve && isDisposable(this._curve)) {
            this._curve.dispose();
            this._curve = null as any;
        }
    }
}

export interface OccWireOptions {
    shape: TopoDS_Wire;
    id?: string;
}

@serializable({
    deserialize: occShapeDeserialize,
    serialize: occShapeSerialize,
})
export class OccWire extends OccShape implements IWire {
    readonly wire: TopoDS_Wire;

    constructor(options: OccWireOptions) {
        super(options);
        this.wire = options.shape;
    }

    edgeLoop(): IEdge[] {
        return wasm.Wire.edgeLoop(this.wire).map((x) => OccShape.wrap(x)) as IEdge[];
    }

    override containsPoint(point: XYZLike, containsBoundary = true, tolerance = 0.001): boolean {
        // A wire is its edges, so a point counts only when it lands on one of them.
        return (
            containsBoundary &&
            this.findSubShapes(ShapeTypes.edge).some((edge) => edge.containsPoint(point, true, tolerance))
        );
    }

    toFace(): Result<IFace> {
        const face = wasm.Wire.makeFace(this.wire);
        if (face.isNull()) {
            return Result.err("To face failed");
        }
        return Result.ok(new OccFace({ shape: face }));
    }

    offset(distance: number, joinType: JoinType): Result<IShape> {
        if (MathUtils.anyEqualZero(distance)) {
            return Result.err("Invalid distance");
        }
        const offseted = wasm.Wire.offset(this.wire, distance, getJoinType(joinType));
        if (offseted.isNull()) {
            return Result.err("Offset failed");
        }
        return Result.ok(OccShape.wrap(offseted));
    }
}

export interface OccFaceOptions {
    shape: TopoDS_Face;
    id?: string;
}

@serializable({
    deserialize: occShapeDeserialize,
    serialize: occShapeSerialize,
})
export class OccFace extends OccShape implements IFace {
    get face(): TopoDS_Face {
        return this.shape as TopoDS_Face;
    }

    constructor(options: OccFaceOptions | OccDeferredShapeOptions) {
        super(options);
    }

    area(): number {
        return wasm.Face.area(this.face);
    }

    normal(u: number, v: number): [point: XYZ, normal: XYZ] {
        return gc((c) => {
            const pnt = c(new wasm.gp_Pnt(0, 0, 0));
            const normal = c(new wasm.gp_Vec(0, 0, 0));
            wasm.Face.normal(this.shape, u, v, pnt, normal);
            return [toXYZ(pnt), toXYZ(normal)];
        });
    }

    intersectLine(point: XYZLike, direction: XYZLike, tolerance: number = 0.001): XYZ | undefined {
        const int = wasm.Face.intersectLine(this.face, point, direction, tolerance);
        if (!int) return undefined;

        return toXYZ(int);
    }
    outerWire(): IWire {
        const wire = wasm.Face.outerWire(this.face);
        if (wire.isNull()) {
            throw new Error("Face.outerWire: face has no outer wire");
        }
        return new OccWire({ shape: wire });
    }
    surface(): ISurface {
        return gc((c) => {
            const handleSurface = c(wasm.Face.surface(this.face));
            const surface = handleSurface.get();
            if (surface === null) {
                throw new Error("Face.surface: face has no geometric surface");
            }
            return OccSurface.wrap(surface);
        });
    }
    segmentsOfEdgeOnFace(edge: IEdge): undefined | { start: number; end: number } {
        if (edge instanceof OccEdge) {
            const domain = wasm.Face.curveOnSurface(this.face, edge.edge);
            if (MathUtils.allEqualZero(domain.start, domain.end)) {
                return undefined;
            }
            return domain;
        }
        return undefined;
    }
    override containsPoint(point: XYZLike, containsBoundary = true, tolerance = 0.001): boolean {
        // A face's own region, with its edges counting when the boundary is asked for — the kernel
        // classifies in the plane's uv space (see `Face::containsPoint`).
        return wasm.Face.containsPoint(this.face, point, containsBoundary, tolerance);
    }
}

export interface OccShellOptions {
    shape: TopoDS_Shell;
    id?: string;
}

@serializable({
    deserialize: occShapeDeserialize,
    serialize: occShapeSerialize,
})
export class OccShell extends OccShape implements IShell {
    constructor(options: OccShellOptions) {
        super(options);
    }

    override containsPoint(point: XYZLike, containsBoundary = true, tolerance = 0.001): boolean {
        // A shell is the faces it is sewn from and encloses nothing itself, so a point counts only
        // when it lands on one of them — an edge of a face included, since that edge is on the shell.
        return (
            containsBoundary &&
            this.findSubShapes(ShapeTypes.face).some((face) => face.containsPoint(point, true, tolerance))
        );
    }
}

export interface OccSolidOptions {
    shape: TopoDS_Solid;
    id?: string;
}

@serializable({
    deserialize: occShapeDeserialize,
    serialize: occShapeSerialize,
})
export class OccSolid extends OccShape implements ISolid {
    readonly solid: TopoDS_Solid;

    constructor(options: OccSolidOptions) {
        super(options);
        this.solid = options.shape;
    }

    override containsPoint(point: XYZLike, containsBoundary = true, tolerance = 0.001): boolean {
        return wasm.Solid.containsPoint(this.solid, point, containsBoundary, tolerance);
    }
}

export interface OccCompSolidOptions {
    shape: TopoDS_CompSolid;
    id?: string;
}

@serializable({
    deserialize: occShapeDeserialize,
    serialize: occShapeSerialize,
})
export class OccCompSolid extends OccShape implements ICompoundSolid {
    constructor(options: OccCompSolidOptions) {
        super(options);
    }

    override containsPoint(point: XYZLike, containsBoundary = true, tolerance = 0.001): boolean {
        // The classifier reads a compound as the region its solids enclose: a point inside any of
        // them is inside, and one inside none is outside — the reading `IShape.containsPoint` gives
        // a whole part (packages/wasm/test/shape.test.ts pins it over two disjoint boxes).
        return wasm.Solid.containsPoint(this.shape, point, containsBoundary, tolerance);
    }
}

export interface OccCompoundOptions {
    shape: TopoDS_Compound;
    id?: string;
}

@serializable({
    deserialize: occShapeDeserialize,
    serialize: occShapeSerialize,
})
export class OccCompound extends OccShape implements ICompound {
    constructor(options: OccCompoundOptions) {
        super(options);
    }

    override containsPoint(point: XYZLike, containsBoundary = true, tolerance = 0.001): boolean {
        // See `OccCompound.containsPoint`: a compound solid answers through the solids it holds.
        return wasm.Solid.containsPoint(this.shape, point, containsBoundary, tolerance);
    }
}

export interface OccSubVertexShapeOptions {
    parent: IShape;
    shape: TopoDS_Vertex;
    index: number;
    id?: string;
}

export class OccSubVertexShape extends OccVertex implements ISubVertexShape {
    override get mesh(): IShapeMeshData {
        this._mesh ??= {
            faces: undefined,
            vertexs: {
                position: new Float32Array(
                    this.parent.mesh.vertexs!.position.subarray(this.index * 3, (this.index + 1) * 3),
                ),
                size: this.parent.mesh.vertexs?.size ?? 1,
                range: [],
            },
            edges: undefined,
        };
        return this._mesh;
    }

    readonly parent: IShape;
    readonly index: number;

    constructor(options: OccSubVertexShapeOptions) {
        super(options);
        this.parent = options.parent;
        this.index = options.index;
    }
}

export interface OccSubEdgeShapeOptions {
    parent: IShape;
    shape: TopoDS_Edge;
    index: number;
    id?: string;
}

/// A sub-shape wrapper that resolves its kernel handle from the parent on first use (see
/// `OccDeferredShapeOptions`). The mesh ranges of a document are built with this form: only the
/// sub-shape a pick lands on ever needs a handle.
export interface OccDeferredSubShapeOptions {
    parent: IShape;
    index: number;
    id?: string;
}

/**
 * The kernel handle of `parent`'s sub-shape at `index`, resolved through the same enumeration the
 * ranges are indexed by (`AssemblyNode.resolveRange` reads a range back the same way). The borrowed
 * wrapper hands its handle over: left registered, its finalizer would delete the handle under the
 * sub-shape that now owns it.
 */
function subShapeHandle(parent: IShape, type: ShapeType, index: number): TopoDS_Shape {
    // A disposed wrapper no longer holds a handle, and enumerating it would hand the kernel a null
    // shape (an abort the Release build cannot catch): answer with an error the caller can report.
    if ((parent as { isDisposed?: boolean }).isDisposed === true) {
        throw new Error(`Shape has no ${ShapeTypeUtils.stringValue(type)} at index ${index}: owner disposed`);
    }
    const source = parent.findSubShapes(type)[index] as OccShape | undefined;
    if (source === undefined) {
        throw new Error(`Shape has no ${ShapeTypeUtils.stringValue(type)} at index ${index}`);
    }
    const handle = source.shape;
    source.releaseShapeOwnership();
    return handle;
}

export class OccSubEdgeShape extends OccEdge implements ISubEdgeShape {
    override get mesh(): IShapeMeshData {
        this._mesh ??= {
            faces: undefined,
            vertexs: undefined,
            edges: {
                position: MeshUtils.subEdge(this.parent.mesh.edges!, this.index)!,
                lineType: this.parent.mesh.edges!.lineType,
                range: [],
            },
        };
        return this._mesh;
    }

    readonly parent: IShape;
    readonly index: number;

    constructor(options: OccSubEdgeShapeOptions | OccDeferredSubShapeOptions) {
        // A deferred sub-shape stores only parent + index; its handle is resolved on first use, so
        // the resolver stays out of the instance (a closure per range would be ~1M of them).
        super("shape" in options ? options : { deferred: { shapeType: ShapeTypes.edge } });
        this.parent = options.parent;
        this.index = options.index;
    }

    protected override resolvedShape(): TopoDS_Shape {
        if (this._shape === undefined) {
            this._shape = subShapeHandle(this.parent, ShapeTypes.edge, this.index);
            this._ownsShape = own(this, this._shape);
        }
        return this._shape as TopoDS_Shape;
    }

    protected override computeId(): string {
        return `${this.parent.id}_e${this.index.toString().padStart(4, "0")}`;
    }
}

export interface OccSubFaceShapeOptions {
    parent: IShape;
    shape: TopoDS_Face;
    index: number;
    id?: string;
}

export class OccSubFaceShape extends OccFace implements ISubFaceShape {
    override get mesh(): IShapeMeshData {
        this._mesh ??= {
            faces: MeshUtils.subFace(this.parent.mesh.faces!, this.index),
            vertexs: undefined,
            edges: undefined,
        };
        return this._mesh;
    }

    readonly parent: IShape;
    readonly index: number;

    constructor(options: OccSubFaceShapeOptions | OccDeferredSubShapeOptions) {
        super("shape" in options ? options : { deferred: { shapeType: ShapeTypes.face } });
        this.parent = options.parent;
        this.index = options.index;
    }

    protected override resolvedShape(): TopoDS_Shape {
        if (this._shape === undefined) {
            this._shape = subShapeHandle(this.parent, ShapeTypes.face, this.index);
            this._ownsShape = own(this, this._shape);
        }
        return this._shape as TopoDS_Shape;
    }

    protected override computeId(): string {
        return `${this.parent.id}_f${this.index.toString().padStart(4, "0")}`;
    }
}

export class Mesher implements IShapeMeshData, IDisposable {
    private _isMeshed = false;
    private _lines?: EdgeMeshData;
    private _faces?: FaceMeshData;
    private _points?: VertexMeshData;
    private _isVertexsBuilt = false;
    /** Vertex wrappers the point ranges borrow their handles from (see `buildVertexMesh`). */
    private _vertexShapes?: OccVertex[];

    get edges(): EdgeMeshData | undefined {
        if (this._lines === undefined) {
            this.mesh();
        }
        return this._lines;
    }
    set edges(value: EdgeMeshData | undefined) {
        this._lines = value;
    }

    get faces(): FaceMeshData | undefined {
        if (this._faces === undefined) {
            this.mesh();
        }
        return this._faces;
    }
    set faces(value: FaceMeshData | undefined) {
        this._faces = value;
    }

    get vertexs(): VertexMeshData | undefined {
        if (!this._isVertexsBuilt) {
            this._isVertexsBuilt = true;
            this._points = this.buildVertexMesh();
        }
        return this._points;
    }
    set vertexs(value: VertexMeshData | undefined) {
        this._isVertexsBuilt = true;
        this._points = value;
    }

    /**
     * The pickable points of the shape: every vertex, not just a lone one. The wrappers are
     * kept because the range shapes borrow their handles — let the wrapper go and the
     * finalizer frees the handle under the sub-shape (see ownedHandles.ts).
     */
    private buildVertexMesh(): VertexMeshData | undefined {
        if (this.shape instanceof OccVertex) {
            const point = this.shape.point();
            return {
                position: new Float32Array(point.toArray()),
                color: VisualConfig.defaultEdgeColor,
                range: [
                    {
                        start: 0,
                        count: 1,
                        shape: new OccSubVertexShape({
                            parent: this.shape,
                            shape: this.shape.shape,
                            index: 0,
                        }),
                    },
                ],
                size: 3,
            };
        }
        const vertices = this.shape.findSubShapes(ShapeTypes.vertex) as OccVertex[];
        if (vertices.length === 0) return undefined;
        this._vertexShapes = vertices;
        const position = new Float32Array(vertices.length * 3);
        const range: ShapeMeshRange[] = [];
        for (const [index, vertex] of vertices.entries()) {
            position.set(vertex.point().toArray(), index * 3);
            range.push({
                start: index,
                count: 1,
                shape: new OccSubVertexShape({
                    parent: this.shape,
                    shape: vertex.vertex,
                    index,
                }),
            });
        }
        return { position, color: VisualConfig.defaultEdgeColor, range, size: 3 };
    }

    constructor(private shape: OccShape) {}

    private mesh() {
        if (this._isMeshed) {
            return;
        }
        this._isMeshed = true;

        gc((c) => {
            const occMesher = c(new wasm.Mesher(this.shape.shape, 0.005, true));
            const meshData = c(occMesher.mesh());
            const faceMeshData = c(meshData.faceMeshData);
            const edgeMeshData = c(meshData.edgeMeshData);

            this._faces = this.parseFaceMeshData(faceMeshData);
            this._lines = this.parseEdgeMeshData(edgeMeshData);
        });
    }

    private parseFaceMeshData(faceMeshData: OccFaceMeshData): FaceMeshData {
        return {
            position: new Float32Array(faceMeshData.position),
            normal: new Float32Array(faceMeshData.normal),
            uv: new Float32Array(faceMeshData.uv),
            index: new Uint32Array(faceMeshData.index),
            range: this.getFaceRanges(faceMeshData),
            color: VisualConfig.defaultFaceColor,
            groups: [],
        };
    }

    private parseEdgeMeshData(edgeMeshData: OccEdgeMeshData): EdgeMeshData {
        return {
            lineType: "solid",
            position: new Float32Array(edgeMeshData.position),
            range: this.getEdgeRanges(edgeMeshData),
            color: VisualConfig.defaultEdgeColor,
        };
    }

    dispose(): void {
        this._faces?.range.forEach((g) => g.shape.dispose());
        this._lines?.range.forEach((g) => g.shape.dispose());
        // The point ranges only borrow their handles (see `buildVertexMesh`), so the
        // wrappers go last — they are what actually frees the vertex handles.
        this._points?.range.forEach((g) => g.shape.dispose());
        this._vertexShapes?.forEach((vertex) => vertex.dispose());

        this.shape = null as any;
        this._faces = null as any;
        this._lines = null as any;
        this._points = null as any;
        this._vertexShapes = undefined;
        // A getter reached after dispose must answer null, not read the shape it nulled.
        this._isVertexsBuilt = true;
    }

    private getEdgeRanges(data: OccEdgeMeshData): ShapeMeshRange[] {
        // Read each vector property exactly once: embind converts a `std::vector<T>` into a fresh
        // JS array per access and registers every element in its global table, which keeps them
        // alive until `delete()`. `data.edges.length` inside a loop condition re-converted the
        // whole vector on every iteration (measured: this alone held hundreds of MB).
        const edges = data.edges;
        const group = data.group;
        const result: ShapeMeshRange[] = [];
        for (let i = 0; i < edges.length; i++) {
            result.push({
                start: group[2 * i],
                count: group[2 * i + 1],
                // Deferred: the range keeps parent + index, not a handle (see `OccDeferredShapeOptions`).
                shape: new OccSubEdgeShape({ parent: this.shape, index: i }),
            });
        }
        // Nothing wraps these handles any more, and a plain class handle gets no finalizer of its
        // own (`ownedHandles.ts`): the mesher's copies would never be freed.
        for (const edge of edges) edge.delete();
        return result;
    }

    private getFaceRanges(data: OccFaceMeshData): ShapeMeshRange[] {
        // One read per vector property (see `getEdgeRanges`): a per-access conversion re-registers
        // every element handle, and the registry keeps them alive until they are deleted.
        const faces = data.faces;
        const group = data.group;
        const result: ShapeMeshRange[] = [];
        for (let i = 0; i < faces.length; i++) {
            result.push({
                start: group[2 * i],
                count: group[2 * i + 1],
                // Deferred: the range keeps parent + index, not a handle (see `OccDeferredShapeOptions`).
                shape: new OccSubFaceShape({ parent: this.shape, index: i }),
            });
        }
        for (const face of faces) face.delete();
        return result;
    }
}
