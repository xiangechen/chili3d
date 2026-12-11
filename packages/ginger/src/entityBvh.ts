// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { BoundingBox, type Ray, type XY, XYZ } from "@chili3d/core";
import type { GingerVisualEntity, GingerVisualObject } from "./visualObject";

export interface ScreenRect {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
}

export interface RectPlane {
    normal: XYZ;
    constant: number;
}

export interface BvhProjection {
    project(point: XYZ): XY;
    depth(point: XYZ): number;
    /// Signature of camera and viewport state. When provided, rectangle queries cache screen bounding boxes by
    /// it — during a rubber-band drag the camera is static and only the rectangle changes, so there's no need
    /// to re-project every corner on each pointer move.
    version?: string;
    frustum?(rect: ScreenRect): readonly RectPlane[];
}

interface BvhVolume {
    bounds: BoundingBox;
    center: XYZ;
    half: XYZ;
    diagonal: number;
}

interface BvhItem extends BvhVolume {
    entity: GingerVisualEntity;
    order: number;
}

interface BvhNode extends BvhVolume {
    items?: BvhItem[];
    left?: BvhNode;
    right?: BvhNode;
}

interface ScreenBounds {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
}

export class EntityBvh {
    private root?: BvhNode;
    private items: BvhItem[] = [];
    private revision = -1;
    /// Screen bounding boxes cached by camera signature; invalidated wholesale when the camera changes or the BVH rebuilds.
    private screenCache?: { version: string; bounds: Map<BoundingBox, ScreenBounds> };

    isCurrent(revision: number): boolean {
        return this.revision === revision;
    }

    sync(visuals: readonly GingerVisualObject[], revision: number): void {
        if (this.revision === revision) return;
        this.screenCache = undefined;
        let order = 0;
        const items = visuals.flatMap((visual) =>
            visual.entities.flatMap((entity) => {
                const bounds = entity.worldBoundingBox();
                return bounds ? [{ ...this.volume(bounds), entity, order: order++ }] : [];
            }),
        );
        this.items = items;
        this.root = items.length ? this.build(items) : undefined;
        this.revision = revision;
    }

    private volume(bounds: BoundingBox): BvhVolume {
        return {
            bounds,
            center: BoundingBox.center(bounds),
            half: new XYZ({
                x: (bounds.max.x - bounds.min.x) / 2,
                y: (bounds.max.y - bounds.min.y) / 2,
                z: (bounds.max.z - bounds.min.z) / 2,
            }),
            diagonal: BoundingBox.diagonal(bounds),
        };
    }

    ray(ray: Ray, snapDistance: number, worldPerPixel: (distance: number) => number): GingerVisualEntity[] {
        const hits: { item: BvhItem; distance: number }[] = [];
        const visit = (node: BvhNode) => {
            if (this.rayBounds(node, ray, snapDistance, worldPerPixel) === undefined) return;
            if (node.items) {
                for (const item of node.items) {
                    const distance = this.rayBounds(item, ray, snapDistance, worldPerPixel);
                    if (distance !== undefined) hits.push({ item, distance });
                }
                return;
            }
            if (node.left) visit(node.left);
            if (node.right) visit(node.right);
        };
        if (this.root) visit(this.root);
        return hits
            .sort((a, b) => a.distance - b.distance || a.item.order - b.item.order)
            .map((hit) => hit.item.entity);
    }

    rect(rect: ScreenRect, projection: BvhProjection): GingerVisualEntity[] {
        const result: BvhItem[] = [];
        const frustum = projection.frustum?.(rect);
        const cache = frustum ? undefined : this.screenCacheFor(projection);
        const intersects = (volume: BvhVolume) =>
            frustum
                ? this.boundsInFrustum(volume, frustum)
                : this.boundsInRect(volume.bounds, rect, projection, cache);
        const visit = (node: BvhNode) => {
            if (node.items) {
                for (const item of node.items) {
                    if (intersects(item)) result.push(item);
                }
                return;
            }
            if (node.left && intersects(node.left)) visit(node.left);
            if (node.right && intersects(node.right)) visit(node.right);
        };
        if (this.root && intersects(this.root)) visit(this.root);
        if (result.length > 64) {
            const hits = new Set(result);
            return this.items.filter((item) => hits.has(item)).map((item) => item.entity);
        }
        return result.sort((a, b) => a.order - b.order).map((item) => item.entity);
    }

    private boundsInFrustum(volume: BvhVolume, planes: readonly RectPlane[]): boolean {
        for (const { normal, constant } of planes) {
            const radius =
                Math.abs(normal.x) * volume.half.x +
                Math.abs(normal.y) * volume.half.y +
                Math.abs(normal.z) * volume.half.z;
            if (normal.dot(volume.center) + constant + radius < 0) return false;
        }
        return true;
    }

    private screenCacheFor(projection: BvhProjection): Map<BoundingBox, ScreenBounds> | undefined {
        if (projection.version === undefined) return undefined;
        if (this.screenCache?.version !== projection.version) {
            this.screenCache = { version: projection.version, bounds: new Map() };
        }
        return this.screenCache.bounds;
    }

    private build(items: BvhItem[]): BvhNode {
        const bounds =
            items.reduce<BoundingBox | undefined>(
                (combined, item) => BoundingBox.combine(combined, item.bounds),
                undefined,
            ) ?? items[0].bounds;
        if (items.length <= 4) return { ...this.volume(bounds), items };
        const axis = this.longestAxis(bounds);
        const ordered = [...items].sort((a, b) => a.center[axis] - b.center[axis] || a.order - b.order);
        const middle = Math.floor(ordered.length / 2);
        return {
            ...this.volume(bounds),
            left: this.build(ordered.slice(0, middle)),
            right: this.build(ordered.slice(middle)),
        };
    }

    private longestAxis(bounds: BoundingBox): "x" | "y" | "z" {
        const size = {
            x: bounds.max.x - bounds.min.x,
            y: bounds.max.y - bounds.min.y,
            z: bounds.max.z - bounds.min.z,
        };
        if (size.x >= size.y && size.x >= size.z) return "x";
        return size.y >= size.z ? "y" : "z";
    }

    private rayBounds(
        volume: BvhVolume,
        ray: Ray,
        snapDistance: number,
        worldPerPixel: (distance: number) => number,
    ): number | undefined {
        const padding =
            worldPerPixel(volume.center.distanceTo(ray.point) + volume.diagonal / 2) * snapDistance;
        const bounds = volume.bounds;
        let near = 0;
        let far = Number.POSITIVE_INFINITY;
        for (const axis of ["x", "y", "z"] as const) {
            const direction = ray.direction[axis];
            const min = bounds.min[axis] - padding;
            const max = bounds.max[axis] + padding;
            if (Math.abs(direction) < 1e-12) {
                if (ray.point[axis] < min || ray.point[axis] > max) return undefined;
                continue;
            }
            const first = (min - ray.point[axis]) / direction;
            const second = (max - ray.point[axis]) / direction;
            near = Math.max(near, Math.min(first, second));
            far = Math.min(far, Math.max(first, second));
            if (near > far) return undefined;
        }
        return far >= 0 ? near : undefined;
    }

    private boundsInRect(
        bounds: BoundingBox,
        rect: ScreenRect,
        projection: BvhProjection,
        cache?: Map<BoundingBox, ScreenBounds>,
    ): boolean {
        const cached = cache?.get(bounds);
        if (cached) return this.intersectsRect(cached, rect);
        let minX = Number.POSITIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;
        let behind = 0;
        for (let index = 0; index < 8; index++) {
            const corner = this.corner(bounds, index);
            if (projection.depth(corner) <= 0) {
                behind++;
                continue;
            }
            const screen = projection.project(corner);
            minX = Math.min(minX, screen.x);
            minY = Math.min(minY, screen.y);
            maxX = Math.max(maxX, screen.x);
            maxY = Math.max(maxY, screen.y);
        }
        if (behind === 8) return false;
        // Don't cache when any corner is behind the camera: the bounding box straddles the near plane and the
        // projection result depends on the camera rather than being a stable value.
        if (behind > 0) return true;
        const screen = { minX, minY, maxX, maxY };
        cache?.set(bounds, screen);
        return this.intersectsRect(screen, rect);
    }

    private intersectsRect(bounds: ScreenBounds, rect: ScreenRect): boolean {
        return (
            bounds.minX <= rect.maxX &&
            bounds.maxX >= rect.minX &&
            bounds.minY <= rect.maxY &&
            bounds.maxY >= rect.minY
        );
    }

    private corner(bounds: BoundingBox, index: number): XYZ {
        return new XYZ({
            x: index & 1 ? bounds.max.x : bounds.min.x,
            y: index & 2 ? bounds.max.y : bounds.min.y,
            z: index & 4 ? bounds.max.z : bounds.min.z,
        });
    }
}
