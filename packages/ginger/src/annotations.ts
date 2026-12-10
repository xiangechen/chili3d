// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    type Annotation,
    DimensionAnnotation,
    type DimensionLayout,
    defaultFontService,
    dimensionLayoutFor,
    dimensionLayoutScale,
    type Matrix4,
    RefInfiniteLineAnnotation,
    RefSegmentAnnotation,
    TextAnnotation,
    XYZ,
} from "@chili3d/core";

export interface AnnotationCamera {
    readonly eye: XYZ | undefined;
    readonly forward: XYZ;
    readonly up: XYZ;
}

export interface AnnotationDraw {
    readonly node: Annotation;
    /// World-space segment endpoints, 6 numbers per segment.
    readonly segments: number[];
    /// World-space triangle vertices, 9 numbers per triangle.
    readonly triangles: number[];
    readonly color: number;
    /// Camera-dependent parts (mirror/flip/orientation); when they change, the transient layer needs a resend.
    readonly viewKey: string;
}

const LEADER_GAP_EM = 0.25;

const PLANAR_FRAME = { x: XYZ.unitX, y: XYZ.unitY };

export function annotationDraws(
    nodes: Iterable<Annotation>,
    camera?: AnnotationCamera,
    colorOf?: (node: Annotation) => number | undefined,
): AnnotationDraw[] {
    const draws: AnnotationDraw[] = [];
    for (const node of nodes) {
        if (!node.visible || !node.parentVisible) continue;
        const draw = annotationDraw(node, camera, colorOf);
        if (draw !== undefined) draws.push(draw);
    }
    return draws;
}

function annotationDraw(
    node: Annotation,
    camera?: AnnotationCamera,
    colorOf?: (node: Annotation) => number | undefined,
): AnnotationDraw | undefined {
    if (node instanceof DimensionAnnotation) return dimensionDraw(node, camera, colorOf);
    if (node instanceof TextAnnotation) return textDraw(node, camera, colorOf);
    if (node instanceof RefSegmentAnnotation) return segmentDraw(node, colorOf);
    if (node instanceof RefInfiniteLineAnnotation) return undefined;
    return undefined;
}

function dimensionDraw(
    annotation: DimensionAnnotation,
    camera?: AnnotationCamera,
    colorOf?: (node: Annotation) => number | undefined,
): AnnotationDraw | undefined {
    const layout = dimensionLayoutFor(
        annotation.dimensionType,
        annotation.startPoint,
        annotation.endPoint,
        annotation.textPoint,
        dimensionLayoutScale(annotation.textHeight),
        annotation.centerPoint,
        annotation.planeNormal,
    );
    if (layout === undefined) return undefined;
    const world = annotation.worldTransform();
    const segments: number[] = [];
    pushPoints(segments, layout.segments, world);
    const triangles: number[] = [];
    pushPoints(triangles, layout.triangles, world);
    const state = dimensionViewState(layout, world, camera);
    appendGlyphs(
        triangles,
        defaultFontService.layout(annotation.formattedValue()),
        world.ofPoint(layout.textPosition),
        world.ofVector(layout.direction),
        world.ofVector(layout.side),
        annotation.textHeight,
        state.mirrored,
        state.turned,
    );
    return {
        node: annotation,
        segments,
        triangles,
        color: colorOf?.(annotation) ?? annotation.color,
        viewKey: `${state.mirrored ? 1 : 0}${state.turned ? 1 : 0}`,
    };
}

function dimensionViewState(
    layout: DimensionLayout,
    world: Matrix4,
    camera?: AnnotationCamera,
): { mirrored: boolean; turned: boolean } {
    if (camera === undefined) return { mirrored: false, turned: false };
    const normal = world.ofVector(layout.normal);
    const side = world.ofVector(layout.side);
    const anchor = world.ofPoint(layout.textPosition);
    return {
        mirrored: normal.dot(towardsCamera(camera, anchor)) < 0,
        turned: side.dot(camera.up) < 0,
    };
}

function textDraw(
    annotation: TextAnnotation,
    camera?: AnnotationCamera,
    colorOf?: (node: Annotation) => number | undefined,
): AnnotationDraw {
    const world = annotation.worldTransform();
    const position = world.ofPoint(annotation.position);
    const segments: number[] = [];
    const leader = annotation.leaderPoint;
    if (leader !== undefined) {
        const start = world.ofPoint(leader);
        const direction = position.sub(start).normalize();
        if (direction !== undefined) {
            // The leader stops just before the text, with the text's left edge landing at `position`, matching Three.
            const end = position.sub(direction.multiply(annotation.textHeight * LEADER_GAP_EM));
            segments.push(start.x, start.y, start.z, end.x, end.y, end.z);
        }
    }
    const frame = billboardFrame(camera);
    const laid = defaultFontService.layout(annotation.content);
    const triangles: number[] = [];
    let left = Number.POSITIVE_INFINITY;
    for (let index = 0; index < laid.length; index += 2) left = Math.min(left, laid[index]);
    const shift = Number.isFinite(left) ? -left : 0;
    for (let index = 0; index + 1 < laid.length; index += 2) {
        const point = position
            .add(frame.x.multiply((laid[index] + shift) * annotation.textHeight))
            .add(frame.y.multiply(laid[index + 1] * annotation.textHeight));
        triangles.push(point.x, point.y, point.z);
    }
    return {
        node: annotation,
        segments,
        triangles,
        color: colorOf?.(annotation) ?? annotation.color,
        viewKey: `${frameKey(frame.x)};${frameKey(frame.y)}`,
    };
}

function segmentDraw(
    annotation: RefSegmentAnnotation,
    colorOf?: (node: Annotation) => number | undefined,
): AnnotationDraw {
    const world = annotation.worldTransform();
    const segments: number[] = [];
    const { startPoint, endPoint } = annotation;
    pushPoints(
        segments,
        [startPoint.x, startPoint.y, startPoint.z, endPoint.x, endPoint.y, endPoint.z],
        world,
    );
    return {
        node: annotation,
        segments,
        triangles: [],
        color: colorOf?.(annotation) ?? annotation.color,
        viewKey: "0",
    };
}

function billboardFrame(camera?: AnnotationCamera): { x: XYZ; y: XYZ } {
    if (camera === undefined) return PLANAR_FRAME;
    const normal = camera.forward.reverse().normalize();
    if (normal === undefined) return PLANAR_FRAME;
    const up = camera.up.sub(normal.multiply(camera.up.dot(normal))).normalize();
    if (up === undefined) return PLANAR_FRAME;
    return { x: up.cross(normal).normalize() ?? PLANAR_FRAME.x, y: up };
}

function frameKey(axis: XYZ): string {
    return `${axis.x.toFixed(2)},${axis.y.toFixed(2)},${axis.z.toFixed(2)}`;
}

function towardsCamera(camera: AnnotationCamera, point: XYZ): XYZ {
    if (camera.eye === undefined) return camera.forward.reverse();
    return camera.eye.sub(point);
}

function pushPoints(target: number[], local: readonly number[], world: Matrix4): void {
    for (let index = 0; index + 2 < local.length; index += 3) {
        const point = world.ofPoint(new XYZ(local[index], local[index + 1], local[index + 2]));
        target.push(point.x, point.y, point.z);
    }
}

function appendGlyphs(
    target: number[],
    laid: Float32Array,
    anchor: XYZ,
    direction: XYZ,
    side: XYZ,
    em: number,
    mirrored: boolean,
    turned: boolean,
): void {
    if (laid.length === 0) return;
    const flip = mirrored ? -1 : 1;
    const turn = turned ? -1 : 1;
    for (let index = 0; index + 1 < laid.length; index += 2) {
        const point = anchor
            .add(direction.multiply(laid[index] * em * flip * turn))
            .add(side.multiply(laid[index + 1] * em * turn));
        target.push(point.x, point.y, point.z);
    }
}
