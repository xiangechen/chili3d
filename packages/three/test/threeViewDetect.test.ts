// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    BoundingBox,
    DimensionAnnotation,
    type EdgeMeshData,
    type I18nKeys,
    type IDocument,
    type IShape,
    type IShapeMeshData,
    type ISubShape,
    Material,
    Matrix4,
    NodeSelectionHandler,
    type Orientation,
    type OrientedBoundingBox,
    ParameterShapeNode,
    type Plane,
    Result,
    type ShapeType,
    ShapeTypes,
    XYZ,
    type XYZLike,
} from "@chili3d/core";
import { TestDocument } from "@chili3d/core/test-utils";
import { rs } from "@rstest/core";
import { type Object3D, Raycaster } from "three";
import type { ThreeAnnotation } from "../src/threeAnnotation";
import { ThreeVisual } from "../src/threeVisual";
import { TestView } from "./testView";

/**
 * A single-triangle face used as the sub shape of {@link TestPanel}.
 * Only the members exercised by the detect* code paths are implemented.
 */
class TestPanelFace implements ISubShape {
    readonly shapeType = ShapeTypes.face;
    readonly index = 0;
    matrix: Matrix4 = Matrix4.identity();
    volume(): number {
        return 0;
    }

    constructor(
        readonly id: string,
        readonly parent: IShape,
        readonly points: [XYZLike, XYZLike, XYZLike],
    ) {}

    boundingBox(): BoundingBox {
        const xs = this.points.map((p) => p.x);
        const ys = this.points.map((p) => p.y);
        const zs = this.points.map((p) => p.z);
        return new BoundingBox(
            { x: Math.min(...xs), y: Math.min(...ys), z: Math.min(...zs) },
            { x: Math.max(...xs), y: Math.max(...ys), z: Math.max(...zs) },
        );
    }

    isEqual(other: IShape): boolean {
        return other === this;
    }
    isSame(other: IShape): boolean {
        return other === this;
    }
    isPartner(other: IShape): boolean {
        return other === this;
    }
    orientation(): Orientation {
        return "forward";
    }
    dispose(): void {}

    transformed(matrix: Matrix4): IShape {
        throw new Error("Method not implemented.");
    }
    transformedMul(matrix: Matrix4): IShape {
        throw new Error("Method not implemented.");
    }
    edgesMeshPosition(): EdgeMeshData {
        throw new Error("Method not implemented.");
    }
    isClosed(): boolean {
        throw new Error("Method not implemented.");
    }
    isNull(): boolean {
        throw new Error("Method not implemented.");
    }
    findAncestor(ancestorType: ShapeType, fromShape: IShape): IShape[] {
        throw new Error("Method not implemented.");
    }
    findSubShapes(subshapeType: ShapeType): IShape[] {
        throw new Error("Method not implemented.");
    }
    directSubShapes(): IShape[] {
        throw new Error("Method not implemented.");
    }
    section(shape: IShape | Plane): IShape {
        throw new Error("Method not implemented.");
    }
    split(shapes: IShape[], tolerance?: number): IShape {
        throw new Error("Method not implemented.");
    }
    reserve(): void {
        throw new Error("Method not implemented.");
    }
    clone(): IShape {
        throw new Error("Method not implemented.");
    }
    hlr(position: XYZLike, direction: XYZLike, xDir: XYZLike): IShape {
        throw new Error("Method not implemented.");
    }
    orientedBoundingBox(): OrientedBoundingBox {
        throw new Error("Method not implemented.");
    }
    extremaDistance(other: IShape): number {
        throw new Error("Method not implemented.");
    }

    containsPoint(_point: XYZLike, _containsBoundary = true, _tolerance = 0.001): boolean {
        throw new Error("Method not implemented.");
    }
    checkShape(): boolean {
        throw new Error("Method not implemented.");
    }
    checkFaces(): { index: number; isValid: boolean; status: string[] }[] {
        throw new Error("Method not implemented.");
    }
    fixShape(tolerance: number): IShape {
        throw new Error("Method not implemented.");
    }
    fixSmallFace(tolerance: number): IShape {
        throw new Error("Method not implemented.");
    }
    fixSolid(tolerance: number): IShape {
        throw new Error("Method not implemented.");
    }
    shellSewing(tolerance: number): IShape {
        throw new Error("Method not implemented.");
    }
    setTolerance(tolerance: number): void {
        throw new Error("Method not implemented.");
    }
    get mesh(): IShapeMeshData {
        throw new Error("Method not implemented.");
    }
}

/** A corner of {@link TestPanel}, as the point range of its mesh reports it. */
class TestPanelVertex {
    readonly shapeType = ShapeTypes.vertex;
    matrix: Matrix4 = Matrix4.identity();

    constructor(
        readonly id: string,
        readonly parent: IShape,
        readonly position: XYZLike,
    ) {}

    point(): XYZ {
        return new XYZ(this.position);
    }
    boundingBox(): BoundingBox {
        return new BoundingBox(this.position, this.position);
    }
    isEqual(): boolean {
        return false;
    }
    findAncestor(): IShape[] {
        return [];
    }
    findSubShapes(): IShape[] {
        return [];
    }
    dispose(): void {}
}

/**
 * A solid-like root shape whose face mesh is a single triangle, so each
 * raycast produces exactly one intersection per node. Its three corners are
 * pickable points, the way a real solid's vertices are.
 */
class TestPanel implements IShape {
    readonly shapeType = ShapeTypes.solid;
    readonly face: TestPanelFace;
    readonly vertices: TestPanelVertex[];
    /** How often the point mesh was asked for — a rect pick of faces/edges must not. */
    readonly meshReads = { vertexs: 0 };
    matrix: Matrix4 = Matrix4.identity();
    volume(): number {
        return 0;
    }

    constructor(
        readonly id: string,
        readonly points: [XYZLike, XYZLike, XYZLike],
    ) {
        this.face = new TestPanelFace(`${id}-face`, this, points);
        this.vertices = points.map(
            (position, index) => new TestPanelVertex(`${id}-v${index}`, this, position),
        );
    }

    get mesh(): IShapeMeshData {
        const [a, b, c] = this.points;
        const self = this;
        return {
            edges: undefined,
            // A real `Mesher` builds its point mesh on first read; count the reads here.
            get vertexs() {
                self.meshReads.vertexs++;
                return {
                    position: new Float32Array([a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z]),
                    range: self.vertices.map((shape, index) => ({ start: index, count: 1, shape }) as any),
                    size: 3,
                    color: 0x0000ff,
                };
            },
            faces: {
                position: new Float32Array([a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z]),
                normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
                uv: new Float32Array([0, 0, 1, 0, 0.5, 1]),
                index: new Uint32Array([0, 1, 2]),
                groups: [],
                range: [{ start: 0, count: 3, shape: this.face }],
                color: 0x00ff00,
            },
        };
    }

    boundingBox(): BoundingBox {
        return this.face.boundingBox();
    }

    isEqual(other: IShape): boolean {
        return other === this;
    }
    isSame(other: IShape): boolean {
        return other === this;
    }
    isPartner(other: IShape): boolean {
        return other === this;
    }
    orientation(): Orientation {
        return "forward";
    }
    dispose(): void {}

    transformed(matrix: Matrix4): IShape {
        throw new Error("Method not implemented.");
    }
    transformedMul(matrix: Matrix4): IShape {
        throw new Error("Method not implemented.");
    }
    edgesMeshPosition(): EdgeMeshData {
        throw new Error("Method not implemented.");
    }
    isClosed(): boolean {
        throw new Error("Method not implemented.");
    }
    isNull(): boolean {
        throw new Error("Method not implemented.");
    }
    findAncestor(ancestorType: ShapeType, fromShape: IShape): IShape[] {
        throw new Error("Method not implemented.");
    }
    findSubShapes(subshapeType: ShapeType): IShape[] {
        throw new Error("Method not implemented.");
    }
    directSubShapes(): IShape[] {
        throw new Error("Method not implemented.");
    }
    section(shape: IShape | Plane): IShape {
        throw new Error("Method not implemented.");
    }
    split(shapes: IShape[], tolerance?: number): IShape {
        throw new Error("Method not implemented.");
    }
    reserve(): void {
        throw new Error("Method not implemented.");
    }
    clone(): IShape {
        throw new Error("Method not implemented.");
    }
    hlr(position: XYZLike, direction: XYZLike, xDir: XYZLike): IShape {
        throw new Error("Method not implemented.");
    }
    orientedBoundingBox(): OrientedBoundingBox {
        throw new Error("Method not implemented.");
    }
    extremaDistance(other: IShape): number {
        throw new Error("Method not implemented.");
    }

    containsPoint(_point: XYZLike, _containsBoundary = true, _tolerance = 0.001): boolean {
        throw new Error("Method not implemented.");
    }
    checkShape(): boolean {
        throw new Error("Method not implemented.");
    }
    checkFaces(): { index: number; isValid: boolean; status: string[] }[] {
        throw new Error("Method not implemented.");
    }
    fixShape(tolerance: number): IShape {
        throw new Error("Method not implemented.");
    }
    fixSmallFace(tolerance: number): IShape {
        throw new Error("Method not implemented.");
    }
    fixSolid(tolerance: number): IShape {
        throw new Error("Method not implemented.");
    }
    shellSewing(tolerance: number): IShape {
        throw new Error("Method not implemented.");
    }
    setTolerance(tolerance: number): void {
        throw new Error("Method not implemented.");
    }
}

class TestPanelNode extends ParameterShapeNode {
    constructor(
        document: IDocument,
        readonly panelId: string,
        readonly points: [XYZLike, XYZLike, XYZLike],
    ) {
        super({ document });
    }

    override display(): I18nKeys {
        return "body.editableShape";
    }

    generateShape(): Result<IShape> {
        return Result.ok(new TestPanel(this.panelId, this.points));
    }

    get panel(): TestPanel {
        return this.shape.value as TestPanel;
    }
}

const NEAR_POINTS: [XYZLike, XYZLike, XYZLike] = [
    { x: -8, y: -6, z: 10 },
    { x: 8, y: -6, z: 10 },
    { x: 0, y: 9, z: 10 },
];
const FAR_POINTS: [XYZLike, XYZLike, XYZLike] = [
    { x: -8, y: -6, z: -10 },
    { x: 8, y: -6, z: -10 },
    { x: 0, y: 9, z: -10 },
];
const SIDE_POINTS: [XYZLike, XYZLike, XYZLike] = [
    { x: 22, y: -6, z: 0 },
    { x: 38, y: -6, z: 0 },
    { x: 30, y: 9, z: 0 },
];

function createSceneWithPanels() {
    const doc = new TestDocument();
    const visual = new ThreeVisual(doc, new NodeSelectionHandler(doc, true));
    doc.visual = visual;
    doc.modelManager.materials.push(new Material({ document: doc, name: "test", color: 0x00ff00 }));
    const view = new TestView(doc, visual.context);
    // The camera matrices are stale until the first render/update; sync them so
    // worldToScreen, raycasting and SelectionBox all use the same camera pose.
    view.camera.updateProjectionMatrix();
    view.camera.updateMatrixWorld(true);
    visual.context.scene.updateMatrixWorld(true);

    const near = new TestPanelNode(doc, "near", NEAR_POINTS);
    const far = new TestPanelNode(doc, "far", FAR_POINTS);
    const side = new TestPanelNode(doc, "side", SIDE_POINTS);
    visual.context.addNode([near, far, side]);

    const center = view.worldToScreen(XYZ.zero);
    const sideCenter = view.worldToScreen(new XYZ({ x: 30, y: 1.5, z: 0 }));
    const empty = view.worldToScreen(new XYZ({ x: -40, y: 40, z: 0 }));

    return { doc, visual, view, near, far, side, center, sideCenter, empty };
}

describe("ThreeView detect — positive hits with real geometry", () => {
    test("detectShapes hits the nearest panel and returns its shape identity", async () => {
        const { view, near, center } = createSceneWithPanels();

        const shapes = await view.detectShapes(ShapeTypes.shape, center.x, center.y);

        expect(shapes.length).toBe(1);
        expect(shapes[0].shape).toBe(near.panel);
        expect(shapes[0].point?.z).toBeCloseTo(10, 5);
    });

    test("detectShapes returns sub faces of all hit panels ordered near-to-far", async () => {
        const { view, near, far, center } = createSceneWithPanels();

        const subs = await view.detectShapes(ShapeTypes.face, center.x, center.y);

        expect(subs.length).toBe(2);
        expect(subs[0].shape).toBe(near.panel.face);
        expect(subs[1].shape).toBe(far.panel.face);
        expect(subs[0].point!.z).toBeGreaterThan(subs[1].point!.z);
    });

    test("detectShapes skips a visual hidden without hiding its model node", async () => {
        const { view, visual, near, far, center } = createSceneWithPanels();
        const nearVisual = visual.context.getVisual(near)!;
        nearVisual.visible = false;

        const subs = await view.detectShapes(ShapeTypes.face, center.x, center.y);

        expect(subs.length).toBe(1);
        expect(subs[0].shape).toBe(far.panel.face);
    });

    test("includeHiddenVisuals detects preview-hidden geometry but not model-hidden nodes", async () => {
        const { view, visual, near, far, center } = createSceneWithPanels();
        const nearVisual = visual.context.getVisual(near)!;
        nearVisual.visible = false;

        const included = await view.detectShapes(
            ShapeTypes.face,
            center.x,
            center.y,
            undefined,
            undefined,
            true,
        );
        expect(included.length).toBe(2);
        expect(included[0].shape).toBe(near.panel.face);

        near.visible = false;
        const modelHidden = await view.detectShapes(
            ShapeTypes.face,
            center.x,
            center.y,
            undefined,
            undefined,
            true,
        );
        expect(modelHidden.length).toBe(1);
        expect(modelHidden[0].shape).toBe(far.panel.face);
    });

    test("detectShapes returns empty when the ray hits nothing", async () => {
        const { view, empty } = createSceneWithPanels();

        expect((await view.detectShapes(ShapeTypes.shape, empty.x, empty.y)).length).toBe(0);
        expect((await view.detectShapes(ShapeTypes.face, empty.x, empty.y)).length).toBe(0);
    });

    test("detectShapes hits the side panel at its own screen position", async () => {
        const { view, side, sideCenter } = createSceneWithPanels();

        const shapes = await view.detectShapes(ShapeTypes.shape, sideCenter.x, sideCenter.y);

        expect(shapes.length).toBe(1);
        expect(shapes[0].shape).toBe(side.panel);
    });

    test("a vertex pick returns the vertex sub-shape, not the body it belongs to", async () => {
        const { view, near } = createSceneWithPanels();
        const corner = view.worldToScreen(new XYZ(NEAR_POINTS[0]));

        const shapes = await view.detectShapes(ShapeTypes.vertex, corner.x, corner.y);

        // An orthographic view lines the near and far corners up on one pixel; the
        // nearest one is what a pick reports.
        expect(shapes.length).toBeGreaterThan(0);
        expect(shapes[0].shape).toBe(near.panel.vertices[0]);
        expect(shapes[0].shape.shapeType).toBe(ShapeTypes.vertex);
        expect(shapes[0].owner.node).toBe(near);
        // The index is the vertex's own place in the point range.
        expect(shapes[0].indexes).toEqual([0]);
    });

    test("a pick that did not ask for vertices does not land on one", async () => {
        const { view } = createSceneWithPanels();
        const corner = view.worldToScreen(new XYZ(NEAR_POINTS[0]));

        // The corner is right there, but an edge pick may not keep it.
        expect((await view.detectShapes(ShapeTypes.edge, corner.x, corner.y)).length).toBe(0);
    });

    test("a pick that also allows vertices still lands on the face away from its corners", async () => {
        const { view, near } = createSceneWithPanels();
        // Zoom in until the corners sit farther than SnapDistance pixels from the
        // pointer while still inside the world-space radius the point mesh raycasts
        // with — the state a small body is in at the default framing.
        view.camera.position.set(0, 0, 30);
        view.camera.lookAt(0, 0, 0);
        view.camera.updateProjectionMatrix();
        view.camera.updateMatrixWorld(true);
        const center = view.worldToScreen(XYZ.zero);
        const mask = (ShapeTypes.vertex | ShapeTypes.edge | ShapeTypes.face) as ShapeType;

        const subs = await view.detectShapes(mask, center.x, center.y);

        expect(subs.length).toBeGreaterThan(0);
        expect(subs[0].shape).toBe(near.panel.face);
    });

    test("a pick that allows vertices keeps one the pointer is on", async () => {
        const { view, near } = createSceneWithPanels();
        const corner = view.worldToScreen(new XYZ(NEAR_POINTS[0]));
        const mask = (ShapeTypes.vertex | ShapeTypes.edge | ShapeTypes.face) as ShapeType;

        const subs = await view.detectShapes(mask, corner.x, corner.y);

        expect(subs.length).toBeGreaterThan(0);
        expect(subs[0].shape).toBe(near.panel.vertices[0]);
    });

    test("the points of a body are built on first vertex pick and stay undrawn", async () => {
        const { view, visual, near } = createSceneWithPanels();
        const geometry = visual.context.getVisual(near) as unknown as {
            vertexs(): Object3D | undefined;
            subShapeVisual(type: ShapeType): Object3D[];
        };

        // Not built with every body: the wrappers and kernel handles would grow with the
        // topology whether or not anyone ever picks a vertex.
        expect(geometry.vertexs()).toBeUndefined();
        expect(geometry.subShapeVisual(ShapeTypes.vertex)).toContain(geometry.vertexs());

        const points = geometry.vertexs();
        expect(points).toBeDefined();
        expect(points!.visible).toBe(false);
        // Hidden only from the eye: a whole-shape pick still reports the body it hit,
        // whether the ray grazed a corner or the face.
        const center = view.worldToScreen(new XYZ({ x: 0, y: 0, z: 10 }));
        expect((await view.detectShapes(ShapeTypes.shape, center.x, center.y))[0].shape).toBe(near.panel);
    });
});

describe("ThreeView detect — shapeFilter and nodeFilter actually apply", () => {
    test("shapeFilter excludes the rejected shape on the sub-shape path", async () => {
        const { view, near, far, center } = createSceneWithPanels();

        const filtered = await view.detectShapes(ShapeTypes.face, center.x, center.y, {
            allow: (shape) => shape !== near.panel.face,
        });
        expect(filtered.length).toBe(1);
        expect(filtered[0].shape).toBe(far.panel.face);

        const allowed = await view.detectShapes(ShapeTypes.face, center.x, center.y, { allow: () => true });
        expect(allowed.length).toBe(2);

        const denied = await view.detectShapes(ShapeTypes.face, center.x, center.y, { allow: () => false });
        expect(denied.length).toBe(0);
    });

    test("shapeFilter skips the nearest panel on the whole-shape path", async () => {
        const { view, near, far, center } = createSceneWithPanels();

        const shapes = await view.detectShapes(ShapeTypes.shape, center.x, center.y, {
            allow: (shape) => shape !== near.panel,
        });

        expect(shapes.length).toBe(1);
        expect(shapes[0].shape).toBe(far.panel);
    });

    test("nodeFilter excludes the rejected node on whole-shape and sub-shape paths", async () => {
        const { view, near, far, center } = createSceneWithPanels();
        const nodeFilter = { allow: (node: unknown) => node !== near };

        const shapes = await view.detectShapes(ShapeTypes.shape, center.x, center.y, undefined, nodeFilter);
        expect(shapes.length).toBe(1);
        expect(shapes[0].shape).toBe(far.panel);

        const subs = await view.detectShapes(ShapeTypes.face, center.x, center.y, undefined, nodeFilter);
        expect(subs.length).toBe(1);
        expect(subs[0].shape).toBe(far.panel.face);
    });

    test("detectVisual applies nodeFilter", async () => {
        const { view, visual, near, far, center } = createSceneWithPanels();

        const all = await view.detectVisual(center.x, center.y);
        expect(all.length).toBe(2);
        expect(all[0]).toBe(visual.context.getVisual(near));
        expect(all[1]).toBe(visual.context.getVisual(far));

        const filtered = await view.detectVisual(center.x, center.y, { allow: (node) => node !== near });
        expect(filtered.length).toBe(1);
        expect(filtered[0]).toBe(visual.context.getVisual(far));
    });
});

describe("ThreeView detect — annotations through the batch", () => {
    const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

    function createSceneWithAnnotation() {
        const setup = createSceneWithPanels();
        const anno = new DimensionAnnotation({
            document: setup.doc,
            annotationType: "dimension",
            name: "dim",
            startPoint: new XYZ({ x: -5, y: 20, z: 0 }),
            endPoint: new XYZ({ x: -15, y: 20, z: 0 }),
            textPoint: new XYZ({ x: -10, y: 25, z: 0 }),
        });
        setup.visual.context.addNode([anno]);
        const annotationVisual = setup.visual.context.getVisual(anno) as unknown as ThreeAnnotation;
        expect(annotationVisual).toBeDefined();
        return { ...setup, anno, annotationVisual };
    }

    test("the raycast set holds the batch's visible objects, not the hidden grip dots", async () => {
        const { view, annotationVisual } = createSceneWithAnnotation();
        await flush();
        const [lines] = annotationVisual.batch!.pickObjects();

        const spy = rs.spyOn(Raycaster.prototype, "intersectObjects");
        try {
            const p = view.worldToScreen(new XYZ({ x: -10, y: 22, z: 0 }));
            await view.detectVisual(p.x, p.y);

            expect(spy).toHaveBeenCalled();
            const objects = spy.mock.calls.flatMap((call) => call[0] as Object3D[]);
            const candidates = new Set(objects);
            // the annotation's dimension lines are raycast once through the batch …
            expect(candidates.has(lines)).toBe(true);
            // … but not the grip dots: invisible while unselected, they must stay
            // out of every hover raycast
            const handles = annotationVisual.wholeVisual()[0];
            expect(handles.visible).toBe(false);
            expect(candidates.has(handles)).toBe(false);
            expect(objects.length).toBeGreaterThan(0);
            expect(objects.every((o) => o.visible)).toBe(true);
        } finally {
            spy.mockRestore();
        }
    });

    test("a hit on a batched dimension line resolves to the annotation", async () => {
        const { view, annotationVisual } = createSceneWithAnnotation();
        await flush();

        // the dimension line runs from (-5,25,0) to (-15,25,0)
        const p = view.worldToScreen(new XYZ({ x: -10, y: 25, z: 0 }));
        const detected = await view.detectVisual(p.x, p.y);

        expect(detected).toContain(annotationVisual);
    });

    test("a hidden annotation is neither raycast nor resolved", async () => {
        const { view, anno, annotationVisual } = createSceneWithAnnotation();
        await flush();
        anno.visible = false;
        await flush();

        const p = view.worldToScreen(new XYZ({ x: -10, y: 25, z: 0 }));
        const detected = await view.detectVisual(p.x, p.y);

        expect(annotationVisual.visible).toBe(false);
        expect(detected).not.toContain(annotationVisual);
    });

    test("rectangle selection finds the annotation by its own bounds", async () => {
        const { view, annotationVisual } = createSceneWithAnnotation();
        await flush();

        const corner1 = view.worldToScreen(new XYZ({ x: -18, y: 28, z: 0 }));
        const corner2 = view.worldToScreen(new XYZ({ x: -2, y: 18, z: 0 }));
        const detected = await view.detectVisualRect(corner1.x, corner1.y, corner2.x, corner2.y);

        expect(detected).toContain(annotationVisual);

        const far1 = view.worldToScreen(new XYZ({ x: 40, y: 40, z: 0 }));
        const far2 = view.worldToScreen(new XYZ({ x: 50, y: 50, z: 0 }));
        expect(await view.detectVisualRect(far1.x, far1.y, far2.x, far2.y)).not.toContain(annotationVisual);
    });

    // Without the EPSILON guard SelectionBox keeps, a degenerate rect builds zero-normal
    // planes — and a zero-normal plane "intersects" every box, selecting every annotation.
    describe("degenerate rectangles select nothing", () => {
        test("a zero-area rect away from everything hits nothing", async () => {
            const { view, annotationVisual, empty } = createSceneWithAnnotation();
            await flush();

            const detected = await view.detectVisualRect(empty.x, empty.y, empty.x, empty.y);

            expect(detected.length).toBe(0);
            expect(detected).not.toContain(annotationVisual);
        });

        test("a zero-width rect across the annotation's height still misses it", async () => {
            const { view, annotationVisual, empty } = createSceneWithAnnotation();
            await flush();

            const annoPos = view.worldToScreen(new XYZ({ x: -10, y: 25, z: 0 }));
            const detected = await view.detectVisualRect(empty.x, annoPos.y - 20, empty.x, annoPos.y + 20);

            expect(detected.length).toBe(0);
            expect(detected).not.toContain(annotationVisual);
        });

        test("a zero-height rect across the annotation's width still misses it", async () => {
            const { view, annotationVisual, empty } = createSceneWithAnnotation();
            await flush();

            const annoPos = view.worldToScreen(new XYZ({ x: -10, y: 25, z: 0 }));
            const detected = await view.detectVisualRect(annoPos.x - 20, empty.y, annoPos.x + 20, empty.y);

            expect(detected.length).toBe(0);
            expect(detected).not.toContain(annotationVisual);
        });
    });
});

describe("ThreeView detect — rectangle selection", () => {
    test("detectVisualRect hits panels inside the rect and applies nodeFilter", async () => {
        const { view, visual, near, far, side, center, sideCenter, empty } = createSceneWithPanels();

        const atCenter = await view.detectVisualRect(
            center.x - 10,
            center.y - 10,
            center.x + 10,
            center.y + 10,
        );
        expect(atCenter.length).toBe(2);
        expect(atCenter).toContain(visual.context.getVisual(near));
        expect(atCenter).toContain(visual.context.getVisual(far));

        const atSide = await view.detectVisualRect(
            sideCenter.x - 8,
            sideCenter.y - 8,
            sideCenter.x + 8,
            sideCenter.y + 8,
        );
        expect(atSide.length).toBe(1);
        expect(atSide[0]).toBe(visual.context.getVisual(side));

        const atEmpty = await view.detectVisualRect(empty.x - 5, empty.y - 5, empty.x + 5, empty.y + 5);
        expect(atEmpty.length).toBe(0);

        const filtered = await view.detectVisualRect(
            center.x - 10,
            center.y - 10,
            center.x + 10,
            center.y + 10,
            {
                allow: (node) => node !== near,
            },
        );
        expect(filtered.length).toBe(1);
        expect(filtered[0]).toBe(visual.context.getVisual(far));
    });

    test("detectShapesRect returns whole shapes of panels inside the rect", async () => {
        const { view, near, far, center, empty } = createSceneWithPanels();

        const shapes = await view.detectShapesRect(
            ShapeTypes.shape,
            center.x - 10,
            center.y - 10,
            center.x + 10,
            center.y + 10,
        );
        expect(shapes.length).toBe(2);
        expect(shapes.map((x) => x.shape)).toContain(near.panel);
        expect(shapes.map((x) => x.shape)).toContain(far.panel);

        const atEmpty = await view.detectShapesRect(
            ShapeTypes.shape,
            empty.x - 5,
            empty.y - 5,
            empty.x + 5,
            empty.y + 5,
        );
        expect(atEmpty.length).toBe(0);
    });

    test("detectShapesRect applies shapeFilter and nodeFilter on the whole-shape path", async () => {
        const { view, near, far, center } = createSceneWithPanels();
        const rect = [center.x - 10, center.y - 10, center.x + 10, center.y + 10] as const;

        const shapeFiltered = await view.detectShapesRect(ShapeTypes.shape, ...rect, {
            allow: (shape) => shape !== near.panel,
        });
        expect(shapeFiltered.length).toBe(1);
        expect(shapeFiltered[0].shape).toBe(far.panel);

        const nodeFiltered = await view.detectShapesRect(ShapeTypes.shape, ...rect, undefined, {
            allow: (node) => node !== near,
        });
        expect(nodeFiltered.length).toBe(1);
        expect(nodeFiltered[0].shape).toBe(far.panel);
    });

    test("detectShapesRect returns the sub face whose center is inside the rect", async () => {
        const { view, near, far, side, center, sideCenter, empty } = createSceneWithPanels();

        const atSide = await view.detectShapesRect(
            ShapeTypes.face,
            sideCenter.x - 8,
            sideCenter.y - 8,
            sideCenter.x + 8,
            sideCenter.y + 8,
        );
        expect(atSide.length).toBe(1);
        expect(atSide[0].shape).toBe(side.panel.face);

        const atCenter = await view.detectShapesRect(
            ShapeTypes.face,
            center.x - 10,
            center.y - 10,
            center.x + 10,
            center.y + 10,
        );
        expect(atCenter.length).toBe(2);
        expect(atCenter.map((x) => x.shape)).toContain(near.panel.face);
        expect(atCenter.map((x) => x.shape)).toContain(far.panel.face);

        const atEmpty = await view.detectShapesRect(
            ShapeTypes.face,
            empty.x - 5,
            empty.y - 5,
            empty.x + 5,
            empty.y + 5,
        );
        expect(atEmpty.length).toBe(0);
    });

    test("a rect vertex pick returns the vertices it covers, not whole bodies", async () => {
        const { view, near } = createSceneWithPanels();
        const corner = view.worldToScreen(new XYZ(NEAR_POINTS[0]));

        const shapes = await view.detectShapesRect(
            ShapeTypes.vertex,
            corner.x - 4,
            corner.y - 4,
            corner.x + 4,
            corner.y + 4,
        );

        const picked = shapes.map((x) => x.shape);
        expect(picked).toContain(near.panel.vertices[0]);
        expect(picked).not.toContain(near.panel);
    });

    test("a face rect pick never builds a body's point mesh", async () => {
        const { view, near, far, center } = createSceneWithPanels();

        await view.detectShapesRect(
            ShapeTypes.face,
            center.x - 10,
            center.y - 10,
            center.x + 10,
            center.y + 10,
        );

        // Reading `mesh.vertexs` builds every vertex wrapper; a face pick has no use for it.
        expect(near.panel.meshReads.vertexs).toBe(0);
        expect(far.panel.meshReads.vertexs).toBe(0);
    });
});
