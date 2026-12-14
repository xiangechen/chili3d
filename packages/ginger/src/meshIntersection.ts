// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    BoundingBox,
    type Ray,
    type ShapeMeshRange,
    type ShapeType,
    ShapeTypes,
    ShapeTypeUtils,
    type XY,
    XYZ,
} from "@chili3d/core";
import type { ScreenRect } from "./entityBvh";
import type { GingerVisualEntity } from "./visualObject";

export type MeshHitKind = "face" | "edge" | "vertex";

export interface MeshIntersection {
    entity: GingerVisualEntity;
    kind: MeshHitKind;
    rangeIndex: number;
    point: XYZ;
    distance: number;
    /// Screen-space distance from the pointer. Face hits are exact ray hits and record 0; edge and
    /// vertex near misses record how far off the pointer they were.
    screenDistance?: number;
}

export interface MeshProjection {
    project(point: XYZ): XY;
    depth(point: XYZ): number;
}

export class EntityMeshIntersector {
    private readonly positions = new Map<MeshHitKind, Float32Array>();

    constructor(private readonly entity: GingerVisualEntity) {}

    ray(
        ray: Ray,
        shapeType: ShapeType,
        mx: number,
        my: number,
        snapDistance: number,
        includeLines: boolean,
        includeFaces: boolean,
        projection: MeshProjection,
    ): MeshIntersection[] {
        const result: MeshIntersection[] = [];
        const whole = ShapeTypeUtils.isWhole(shapeType) && shapeType !== ShapeTypes.vertex;
        if (
            includeFaces &&
            (whole ||
                ShapeTypeUtils.hasFace(shapeType) ||
                ShapeTypeUtils.hasSolid(shapeType) ||
                ShapeTypeUtils.hasShell(shapeType))
        ) {
            this.faceHits(ray, result);
        }
        if (
            includeLines &&
            (whole || ShapeTypeUtils.hasEdge(shapeType) || ShapeTypeUtils.hasWire(shapeType))
        ) {
            this.edgeHits(ray, mx, my, snapDistance, projection, result);
        }
        // A lone-vertex shape (a point node) has nothing else to answer a whole pick with; Three adds
        // its `Points` to the raycast set for the same reason (`subShapeVisual`'s `vertexOnly`).
        if (ShapeTypeUtils.hasVertex(shapeType) || (whole && this.pointOnly())) {
            this.vertexHits(ray, mx, my, snapDistance, projection, result);
        }
        return result;
    }

    rect(
        shapeType: ShapeType,
        includeLines: boolean,
        includeFaces: boolean,
        rect: ScreenRect,
        projection: MeshProjection,
    ): MeshIntersection[] {
        const result: MeshIntersection[] = [];
        const whole = ShapeTypeUtils.isWhole(shapeType) && shapeType !== ShapeTypes.vertex;
        if (whole) return this.wholeRectHit();
        if (
            includeFaces &&
            (ShapeTypeUtils.hasFace(shapeType) ||
                ShapeTypeUtils.hasSolid(shapeType) ||
                ShapeTypeUtils.hasShell(shapeType))
        ) {
            this.rangeHits("face", rect, projection, result);
        }
        if (includeLines && (ShapeTypeUtils.hasEdge(shapeType) || ShapeTypeUtils.hasWire(shapeType))) {
            this.rangeHits("edge", rect, projection, result);
        }
        if (ShapeTypeUtils.hasVertex(shapeType)) this.rangeHits("vertex", rect, projection, result);
        return result;
    }

    private faceHits(ray: Ray, result: MeshIntersection[]): void {
        const mesh = this.entity.mesh?.faces;
        if (!mesh) return;
        const positions = this.worldPositions("face");
        for (let index = 0; index < mesh.index.length; index += 3) {
            const point = this.triangleHit(
                ray,
                positions,
                mesh.index[index],
                mesh.index[index + 1],
                mesh.index[index + 2],
            );
            if (!point) continue;
            result.push({
                entity: this.entity,
                kind: "face",
                rangeIndex: rangeIndexAt(mesh.range, index, 3),
                point: point.point,
                distance: point.distance,
                screenDistance: 0,
            });
        }
    }

    private triangleHit(ray: Ray, positions: Float32Array, ia: number, ib: number, ic: number) {
        const ai = ia * 3;
        const bi = ib * 3;
        const ci = ic * 3;
        const ax = positions[ai];
        const ay = positions[ai + 1];
        const az = positions[ai + 2];
        const e1x = positions[bi] - ax;
        const e1y = positions[bi + 1] - ay;
        const e1z = positions[bi + 2] - az;
        const e2x = positions[ci] - ax;
        const e2y = positions[ci + 1] - ay;
        const e2z = positions[ci + 2] - az;
        const dx = ray.direction.x;
        const dy = ray.direction.y;
        const dz = ray.direction.z;
        const px = dy * e2z - dz * e2y;
        const py = dz * e2x - dx * e2z;
        const pz = dx * e2y - dy * e2x;
        const determinant = e1x * px + e1y * py + e1z * pz;
        if (Math.abs(determinant) < 1e-10) return undefined;
        const inverse = 1 / determinant;
        const tx = ray.point.x - ax;
        const ty = ray.point.y - ay;
        const tz = ray.point.z - az;
        const u = (tx * px + ty * py + tz * pz) * inverse;
        if (u < -1e-8 || u > 1 + 1e-8) return undefined;
        const qx = ty * e1z - tz * e1y;
        const qy = tz * e1x - tx * e1z;
        const qz = tx * e1y - ty * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * inverse;
        if (v < -1e-8 || u + v > 1 + 1e-8) return undefined;
        const distance = (e2x * qx + e2y * qy + e2z * qz) * inverse;
        if (distance <= 1e-6) return undefined;
        return {
            point: new XYZ({
                x: ray.point.x + dx * distance,
                y: ray.point.y + dy * distance,
                z: ray.point.z + dz * distance,
            }),
            distance,
        };
    }

    private edgeHits(
        ray: Ray,
        mx: number,
        my: number,
        snapDistance: number,
        projection: MeshProjection,
        result: MeshIntersection[],
    ): void {
        const mesh = this.entity.mesh?.edges;
        if (!mesh) return;
        const positions = this.worldPositions("edge");
        for (let index = 0; index + 1 < positions.length / 3; index += 2) {
            const hit = raySegment(ray, pointAt(positions, index), pointAt(positions, index + 1));
            if (!hit || hit.distance <= 1e-6 || projection.depth(hit.point) <= 0) continue;
            const screen = projection.project(hit.point);
            const screenDistance = Math.hypot(screen.x - mx, screen.y - my);
            if (screenDistance > snapDistance) continue;
            result.push({
                entity: this.entity,
                kind: "edge",
                rangeIndex: rangeIndexAt(mesh.range, index, 2),
                point: hit.point,
                distance: hit.distance,
                screenDistance,
            });
        }
    }

    private vertexHits(
        ray: Ray,
        mx: number,
        my: number,
        snapDistance: number,
        projection: MeshProjection,
        result: MeshIntersection[],
    ): void {
        const mesh = this.entity.mesh?.vertexs;
        if (!mesh) return;
        const positions = this.worldPositions("vertex");
        for (let index = 0; index < positions.length / 3; index++) {
            const point = pointAt(positions, index);
            const distance = point.sub(ray.point).dot(ray.direction);
            if (distance <= 1e-6 || projection.depth(point) <= 0) continue;
            const screen = projection.project(point);
            const screenDistance = Math.hypot(screen.x - mx, screen.y - my);
            if (screenDistance > snapDistance) continue;
            result.push({
                entity: this.entity,
                kind: "vertex",
                rangeIndex: rangeIndexAt(mesh.range, index, 1),
                point,
                distance,
                screenDistance,
            });
        }
    }

    private rangeHits(
        kind: MeshHitKind,
        rect: ScreenRect,
        projection: MeshProjection,
        result: MeshIntersection[],
    ): void {
        const mesh = this.entity.mesh?.[this.meshProperty(kind)];
        if (!mesh) return;
        const positions = this.worldPositions(kind);
        mesh.range.forEach((range, rangeIndex) => {
            const center = this.rangeCenter(kind, range, positions);
            if (!center || projection.depth(center) <= 0) return;
            const screen = projection.project(center);
            if (screen.x < rect.minX || screen.x > rect.maxX || screen.y < rect.minY || screen.y > rect.maxY)
                return;
            result.push({ entity: this.entity, kind, rangeIndex, point: center, distance: 0 });
        });
    }

    private wholeRectHit(): MeshIntersection[] {
        const bounds = this.entity.worldBoundingBox();
        if (!bounds) return [];
        return [
            {
                entity: this.entity,
                kind: "face",
                rangeIndex: -1,
                point: BoundingBox.center(bounds),
                distance: 0,
            },
        ];
    }

    private rangeCenter(kind: MeshHitKind, range: ShapeMeshRange, positions: Float32Array): XYZ | undefined {
        const points: XYZ[] = [];
        if (kind === "face") {
            const indices = this.entity.mesh?.faces?.index;
            if (!indices) return undefined;
            for (let index = range.start; index < range.start + range.count; index++) {
                points.push(pointAt(positions, indices[index]));
            }
        } else {
            for (let index = range.start; index < range.start + range.count; index++) {
                points.push(pointAt(positions, index));
            }
        }
        return points.length ? BoundingBox.center(BoundingBox.fromPoints(points)) : undefined;
    }

    private worldPositions(kind: MeshHitKind): Float32Array {
        const cached = this.positions.get(kind);
        if (cached) return cached;
        const mesh = this.entity.mesh?.[this.meshProperty(kind)];
        const positions = Float32Array.from(this.entity.worldTransform().ofPoints(mesh?.position ?? []));
        this.positions.set(kind, positions);
        return positions;
    }

    private meshProperty(kind: MeshHitKind): "faces" | "edges" | "vertexs" {
        return kind === "face" ? "faces" : kind === "edge" ? "edges" : "vertexs";
    }

    /// Whether the entity is a standalone point: points are all it has to draw and pick.
    private pointOnly(): boolean {
        const mesh = this.entity.mesh;
        if (!mesh) return false;
        return !mesh.faces?.index.length && !mesh.edges?.position.length && !!mesh.vertexs?.position.length;
    }
}

function pointAt(positions: Float32Array, index: number): XYZ {
    return new XYZ({ x: positions[index * 3], y: positions[index * 3 + 1], z: positions[index * 3 + 2] });
}

function rangeIndexAt(ranges: ShapeMeshRange[], start: number, count: number): number {
    let low = 0;
    let high = ranges.length - 1;
    while (low <= high) {
        const middle = (low + high) >> 1;
        const range = ranges[middle];
        if (start < range.start) high = middle - 1;
        else if (start >= range.start + range.count) low = middle + 1;
        else return start + count <= range.start + range.count ? middle : -1;
    }
    return -1;
}

function raySegment(ray: Ray, start: XYZ, end: XYZ): { point: XYZ; distance: number } | undefined {
    const sx = end.x - start.x;
    const sy = end.y - start.y;
    const sz = end.z - start.z;
    const rx = ray.point.x - start.x;
    const ry = ray.point.y - start.y;
    const rz = ray.point.z - start.z;
    const b = ray.direction.x * sx + ray.direction.y * sy + ray.direction.z * sz;
    const c = sx * sx + sy * sy + sz * sz;
    if (c < 1e-20) return undefined;
    const d = ray.direction.x * rx + ray.direction.y * ry + ray.direction.z * rz;
    const e = sx * rx + sy * ry + sz * rz;
    const denominator = c - b * b;
    let segmentRatio = Math.abs(denominator) < 1e-12 ? 0 : (e - b * d) / denominator;
    segmentRatio = Math.max(0, Math.min(1, segmentRatio));
    let distance = b * segmentRatio - d;
    if (distance < 0) {
        distance = 0;
        segmentRatio = Math.max(0, Math.min(1, e / c));
    }
    return {
        point: new XYZ({
            x: start.x + sx * segmentRatio,
            y: start.y + sy * segmentRatio,
            z: start.z + sz * segmentRatio,
        }),
        distance,
    };
}
