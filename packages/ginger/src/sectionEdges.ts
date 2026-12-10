// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type Plane, XYZ } from "@chili3d/core";

export interface SectionMeshInput {
    position: ArrayLike<number>;
    index?: ArrayLike<number>;
    /** Transforms a local point to world coordinates. */
    toWorld(point: XYZ): XYZ;
}

const EPSILON = 1e-7;
const KEY_PRECISION = 1e5;

function squaredDistance(a: XYZ, b: XYZ): number {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const dz = a.z - b.z;
    return dx * dx + dy * dy + dz * dz;
}

function keyOf(point: XYZ): string {
    return `${Math.round(point.x * KEY_PRECISION)},${Math.round(point.y * KEY_PRECISION)},${Math.round(
        point.z * KEY_PRECISION,
    )}`;
}

function segmentKey(a: XYZ, b: XYZ): string {
    const first = keyOf(a);
    const second = keyOf(b);
    return first < second ? `${first}|${second}` : `${second}|${first}`;
}

function pushUnique(points: XYZ[], point: XYZ): void {
    if (!points.some((existing) => squaredDistance(existing, point) < EPSILON * EPSILON)) {
        points.push(point);
    }
}

function lerp(a: XYZ, b: XYZ, amount: number): XYZ {
    return new XYZ({
        x: a.x + (b.x - a.x) * amount,
        y: a.y + (b.y - a.y) * amount,
        z: a.z + (b.z - a.z) * amount,
    });
}

/** The farthest pair among the three points; returns undefined when there are fewer than two. */
function farthestPair(points: XYZ[]): [XYZ, XYZ] | undefined {
    if (points.length < 2) return undefined;
    let result: [XYZ, XYZ] = [points[0], points[1]];
    let longest = squaredDistance(points[0], points[1]);
    for (let i = 0; i < points.length - 1; i++) {
        for (let j = i + 1; j < points.length; j++) {
            const distance = squaredDistance(points[i], points[j]);
            if (distance > longest) {
                longest = distance;
                result = [points[i], points[j]];
            }
        }
    }
    return result;
}

/** Signed distance from the point to the plane; the positive side is the kept side, consistent with Ginger's `dot(n,p) - d >= 0`. */
function planeDistance(plane: Plane, point: XYZ): number {
    return (
        plane.normal.x * (point.x - plane.origin.x) +
        plane.normal.y * (point.y - plane.origin.y) +
        plane.normal.z * (point.z - plane.origin.z)
    );
}

/**
 * The line segment where a single triangle intersects the plane.
 *
 */
export function triangleSectionSegment(a: XYZ, b: XYZ, c: XYZ, plane: Plane): [XYZ, XYZ] | undefined {
    const triangle = [a, b, c];
    const distances = triangle.map((point) => planeDistance(plane, point));
    if (distances.every((distance) => Math.abs(distance) <= EPSILON)) return undefined;
    const points: XYZ[] = [];
    for (let i = 0; i < 3; i++) {
        const next = (i + 1) % 3;
        const startDistance = distances[i];
        const endDistance = distances[next];
        if (Math.abs(startDistance) <= EPSILON) pushUnique(points, triangle[i]);
        const crosses =
            (startDistance < -EPSILON && endDistance > EPSILON) ||
            (startDistance > EPSILON && endDistance < -EPSILON);
        if (!crosses) continue;
        const amount = startDistance / (startDistance - endDistance);
        pushUnique(points, lerp(triangle[i], triangle[next], amount));
    }
    const pair = farthestPair(points);
    if (!pair || squaredDistance(pair[0], pair[1]) < EPSILON * EPSILON) return undefined;
    return pair;
}

/** Converts a core plane into Ginger's `[nx, ny, nz, d]` world plane, with the kept side being `dot(n,p) - d >= 0`. */
export function sectionPlaneTuples(planes: readonly Plane[]): [number, number, number, number][] {
    return planes.map((plane) => [
        plane.normal.x,
        plane.normal.y,
        plane.normal.z,
        plane.normal.x * plane.origin.x + plane.normal.y * plane.origin.y + plane.normal.z * plane.origin.z,
    ]);
}

/** A stable plane signature, used to avoid rebuilding section edges for the same planes every frame. */
export function sectionPlaneSignature(planes: readonly Plane[]): string {
    return JSON.stringify(sectionPlaneTuples(planes));
}

function localPoint(position: ArrayLike<number>, index: number): XYZ {
    return new XYZ({
        x: position[index * 3] ?? 0,
        y: position[index * 3 + 1] ?? 0,
        z: position[index * 3 + 2] ?? 0,
    });
}

/**
 * Three's `offsetDirection`: the cut edges are pushed to the camera's side of the plane so the cap drawn
 * by the stencil pass does not hide them. The camera may sit on either side, so the sign follows it.
 */
export function sectionOffsetDirection(plane: Plane, cameraPosition: XYZ | undefined): number {
    if (cameraPosition === undefined) return 1;
    return cameraPosition.sub(plane.origin).dot(plane.normal) < 0 ? -1 : 1;
}

/// Three's `Math.max(size * 1e-6, 1e-4) * offsetDirection`.
export function sectionNormalOffset(size: number, direction: number): number {
    return Math.max(size * 1e-6, 1e-4) * direction;
}

/**
 * Computes world-coordinate intersection segments between a set of meshes and each section plane.
 *
 * Deduplication is done independently per plane; returns a position array (6 f32 per segment) that can be
 * fed directly to Ginger's standalone line object. `normalOffset` shifts the intersection lines along the
 * plane normal, used to avoid being coplanar with the cap. A function lets each plane use its own
 * camera-facing sign.
 */
export function sectionEdgePositions(
    meshes: readonly SectionMeshInput[],
    planes: readonly Plane[],
    normalOffset: number | ((plane: Plane, planeIndex: number) => number) = 0,
): Float32Array {
    const positions: number[] = [];
    for (let planeIndex = 0; planeIndex < planes.length; planeIndex++) {
        const plane = planes[planeIndex];
        const added = new Set<string>();
        const amount = typeof normalOffset === "function" ? normalOffset(plane, planeIndex) : normalOffset;
        const offset =
            amount === 0
                ? undefined
                : new XYZ({
                      x: plane.normal.x * amount,
                      y: plane.normal.y * amount,
                      z: plane.normal.z * amount,
                  });
        for (const mesh of meshes) {
            const index = mesh.index;
            const count = index ? index.length : Math.floor(mesh.position.length / 3);
            for (let base = 0; base + 2 < count; base += 3) {
                const a = mesh.toWorld(localPoint(mesh.position, index ? index[base] : base));
                const b = mesh.toWorld(localPoint(mesh.position, index ? index[base + 1] : base + 1));
                const c = mesh.toWorld(localPoint(mesh.position, index ? index[base + 2] : base + 2));
                const pair = triangleSectionSegment(a, b, c, plane);
                if (!pair) continue;
                const key = segmentKey(pair[0], pair[1]);
                if (added.has(key)) continue;
                added.add(key);
                const start = offset
                    ? new XYZ({ x: pair[0].x + offset.x, y: pair[0].y + offset.y, z: pair[0].z + offset.z })
                    : pair[0];
                const end = offset
                    ? new XYZ({ x: pair[1].x + offset.x, y: pair[1].y + offset.y, z: pair[1].z + offset.z })
                    : pair[1];
                positions.push(start.x, start.y, start.z, end.x, end.y, end.z);
            }
        }
    }
    return new Float32Array(positions);
}
