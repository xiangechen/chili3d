// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IVisualObject, Ray, XY } from "@chili3d/core";
import { XYZ } from "@chili3d/core";
import type { ScreenRect } from "./entityBvh";

export interface AnnotationPickTarget {
    readonly visual: IVisualObject;
    /// World-space segment endpoints, 6 numbers per segment.
    readonly segments: readonly number[];
    /// World-space triangle vertices, 9 numbers per triangle.
    readonly triangles: readonly number[];
}

export interface AnnotationHit {
    readonly visual: IVisualObject;
    /// Distance of the hit point along the ray (the nearest point for a line segment), used to order it against entity hits.
    readonly distance: number;
}

/// Line-segment hit tolerance (screen pixels), on the same order as edge picking.
const LINE_TOLERANCE_PX = 6;

export function pickAnnotation(
    targets: Iterable<AnnotationPickTarget>,
    ray: Ray,
    mx: number,
    my: number,
    project: (point: XYZ) => XY,
    depth?: (point: XYZ) => number,
): AnnotationHit | undefined {
    let best: AnnotationHit | undefined;
    for (const target of targets) {
        const hit = targetHit(target, ray, mx, my, project, depth);
        if (!hit) continue;
        if (best === undefined || hit.distance < best.distance) best = hit;
    }
    return best;
}

function targetHit(
    target: AnnotationPickTarget,
    ray: Ray,
    mx: number,
    my: number,
    project: (point: XYZ) => XY,
    depth?: (point: XYZ) => number,
): AnnotationHit | undefined {
    let best: AnnotationHit | undefined;
    const segments = target.segments;
    for (let index = 0; index + 5 < segments.length; index += 6) {
        const middle = new XYZ({
            x: (segments[index] + segments[index + 3]) / 2,
            y: (segments[index + 1] + segments[index + 4]) / 2,
            z: (segments[index + 2] + segments[index + 5]) / 2,
        });
        // A point behind the eye projects through a negative perspective divide and its clamped ray
        // distance is 0, so without this it would win every pick at distance 0. Mesh edges/vertices
        // already guard the same way (`projection.depth(point) <= 0`).
        if (
            depth !== undefined &&
            (depth(middle) <= 0 ||
                depth(new XYZ(segments[index], segments[index + 1], segments[index + 2])) <= 0 ||
                depth(new XYZ(segments[index + 3], segments[index + 4], segments[index + 5])) <= 0)
        ) {
            continue;
        }
        const nearest = screenSegmentDistance(segments, index, mx, my, ray, project);
        if (nearest.distance > LINE_TOLERANCE_PX) continue;
        best = nearer(best, { visual: target.visual, distance: rayDistance(ray, nearest.point) });
    }
    const triangles = target.triangles;
    for (let index = 0; index + 8 < triangles.length; index += 9) {
        const distance = rayTriangleDistance(ray, triangles, index);
        if (distance === undefined) continue;
        best = nearer(best, { visual: target.visual, distance });
    }
    return best;
}

function nearer(previous: AnnotationHit | undefined, next: AnnotationHit): AnnotationHit {
    return previous === undefined || next.distance < previous.distance ? next : previous;
}

function rayDistance(ray: Ray, point: XYZ): number {
    return Math.max(0, point.sub(ray.point).dot(ray.direction));
}

function screenSegmentDistance(
    segments: readonly number[],
    offset: number,
    mx: number,
    my: number,
    ray: Ray,
    project: (point: XYZ) => XY,
): { distance: number; point: XYZ } {
    const start = new XYZ(segments[offset], segments[offset + 1], segments[offset + 2]);
    const end = new XYZ(segments[offset + 3], segments[offset + 4], segments[offset + 5]);
    const a = project(start);
    const b = project(end);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSquared = dx * dx + dy * dy;
    const t =
        lengthSquared === 0
            ? rayDistance(ray, start) <= rayDistance(ray, end)
                ? 0
                : 1
            : Math.min(1, Math.max(0, ((mx - a.x) * dx + (my - a.y) * dy) / lengthSquared));
    return {
        distance: Math.hypot(mx - (a.x + dx * t), my - (a.y + dy * t)),
        point: start.add(end.sub(start).multiply(t)),
    };
}

function rayTriangleDistance(ray: Ray, positions: readonly number[], offset: number): number | undefined {
    const a = new XYZ(positions[offset], positions[offset + 1], positions[offset + 2]);
    const edge1 = new XYZ(
        positions[offset + 3] - positions[offset],
        positions[offset + 4] - positions[offset + 1],
        positions[offset + 5] - positions[offset + 2],
    );
    const edge2 = new XYZ(
        positions[offset + 6] - positions[offset],
        positions[offset + 7] - positions[offset + 1],
        positions[offset + 8] - positions[offset + 2],
    );
    const direction = ray.direction;
    const pvec = direction.cross(edge2);
    const det = edge1.dot(pvec);
    if (Math.abs(det) < 1e-12) return undefined;
    const inverse = 1 / det;
    const tvec = ray.point.sub(a);
    const u = tvec.dot(pvec) * inverse;
    if (u < -1e-6 || u > 1 + 1e-6) return undefined;
    const qvec = tvec.cross(edge1);
    const v = direction.dot(qvec) * inverse;
    if (v < -1e-6 || u + v > 1 + 1e-6) return undefined;
    const distance = edge2.dot(qvec) * inverse;
    return distance > 0 ? distance : undefined;
}

export function rectAnnotations(
    targets: Iterable<AnnotationPickTarget>,
    rect: ScreenRect,
    project: (point: XYZ) => XY,
    depth?: (point: XYZ) => number,
): IVisualObject[] {
    const result: IVisualObject[] = [];
    for (const target of targets) {
        const bounds = projectedBounds(target, project, depth);
        if (!bounds) continue;
        if (bounds.maxX < rect.minX || bounds.minX > rect.maxX) continue;
        if (bounds.maxY < rect.minY || bounds.minY > rect.maxY) continue;
        result.push(target.visual);
    }
    return result;
}

function projectedBounds(
    target: AnnotationPickTarget,
    project: (point: XYZ) => XY,
    depth?: (point: XYZ) => number,
) {
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let count = 0;
    const visit = (positions: readonly number[]) => {
        for (let index = 0; index + 2 < positions.length; index += 3) {
            const point3d = new XYZ(positions[index], positions[index + 1], positions[index + 2]);
            // Geometry behind the eye cannot be selected; its projection is meaningless.
            if (depth !== undefined && depth(point3d) <= 0) continue;
            const point = project(point3d);
            minX = Math.min(minX, point.x);
            maxX = Math.max(maxX, point.x);
            minY = Math.min(minY, point.y);
            maxY = Math.max(maxY, point.y);
            count++;
        }
    };
    visit(target.segments);
    visit(target.triangles);
    return count === 0 ? undefined : { minX, maxX, minY, maxY };
}
