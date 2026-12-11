// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { BoundingBox, Ray, XY, XYZ } from "@chili3d/core";
import { EntityBvh } from "../src/entityBvh";
import type { GingerVisualEntity, GingerVisualObject } from "../src/visualObject";

/// Unit bounding boxes in world coordinates (each entity is spread out so the BVH has layers).
function bounds(index: number): BoundingBox {
    return BoundingBox.fromPoints([
        new XYZ({ x: index * 10, y: 0, z: 0 }),
        new XYZ({ x: index * 10 + 1, y: 1, z: 1 }),
    ]);
}

function visuals(count: number): GingerVisualObject[] {
    return Array.from({ length: count }, (_, index) => {
        const visual = { node: { index } };
        const entity = { worldBoundingBox: () => bounds(index), owner: visual };
        return {
            ...visual,
            entities: [entity as unknown as GingerVisualEntity],
        } as unknown as GingerVisualObject;
    });
}

/// Orthographic projection: world x/y are the screen coordinates directly, and depth stays positive.
function projection(version?: string) {
    return {
        project: rs.fn((point: XYZ) => new XY({ x: point.x, y: point.y })),
        depth: rs.fn((_point: XYZ) => 1),
        version,
    };
}

describe("EntityBvh rectangle picking", () => {
    test("reuses screen bounding boxes for the same camera signature and recomputes after a signature change", () => {
        const bvh = new EntityBvh();
        const entities = visuals(6);
        bvh.sync(entities, 1);
        const view = projection("camera-1");
        const rect = { minX: -100, minY: -100, maxX: 1000, maxY: 1000 };

        const first = bvh.rect(rect, view);
        expect(first).toHaveLength(6);
        const calls = view.project.mock.calls.length;
        expect(calls).toBeGreaterThan(0);

        // Same camera signature: the same hits, but no reprojection.
        const second = bvh.rect(rect, view);
        expect(second).toEqual(first);
        expect(view.project.mock.calls.length).toBe(calls);

        // Camera signature changed: the cache is invalidated and everything reprojects.
        const moved = projection("camera-2");
        const third = bvh.rect(rect, moved);
        expect(third).toHaveLength(6);
        expect(moved.project.mock.calls.length).toBeGreaterThan(0);
    });

    test("filters by screen bounding box when the rectangle covers only some entities", () => {
        const bvh = new EntityBvh();
        const entities = visuals(6);
        bvh.sync(entities, 1);
        const view = projection("camera-1");
        const rect = { minX: -5, minY: -5, maxX: 11, maxY: 5 };
        const hits = bvh.rect(rect, view);
        // Entity 0 occupies x∈[0,1] and entity 1 occupies x∈[10,11]; the rest are outside the rectangle.
        expect(hits.map((hit) => (hit.owner.node as unknown as { index: number }).index)).toEqual([0, 1]);
    });

    test("reprojects every time when there is no version", () => {
        const bvh = new EntityBvh();
        bvh.sync(visuals(6), 1);
        const view = projection();
        const rect = { minX: -100, minY: -100, maxX: 1000, maxY: 1000 };
        bvh.rect(rect, view);
        const calls = view.project.mock.calls.length;
        bvh.rect(rect, view);
        expect(view.project.mock.calls.length).toBeGreaterThan(calls);
    });

    test("keeps original entity order for large hit sets without sorting them", () => {
        const bvh = new EntityBvh();
        bvh.sync(visuals(80), 1);
        const hits = bvh.rect({ minX: -100, minY: -100, maxX: 1000, maxY: 1000 }, projection("camera-1"));

        expect(hits.map((hit) => (hit.owner.node as unknown as { index: number }).index)).toEqual(
            Array.from({ length: 80 }, (_, index) => index),
        );
    });

    test("uses world-space frustum planes without projecting every bounding-box corner", () => {
        const bvh = new EntityBvh();
        bvh.sync(visuals(6), 1);
        const view = {
            ...projection("camera-1"),
            frustum: rs.fn(() => [
                { normal: XYZ.unitX, constant: 5 },
                { normal: XYZ.unitX.reverse(), constant: 11 },
            ]),
        };
        const rect = { minX: -5, minY: -5, maxX: 11, maxY: 5 };

        const hits = bvh.rect(rect, view);

        expect(hits.map((hit) => (hit.owner.node as unknown as { index: number }).index)).toEqual([0, 1]);
        expect(view.frustum).toHaveBeenCalledWith(rect);
        expect(view.project).not.toHaveBeenCalled();
        expect(view.depth).not.toHaveBeenCalled();
    });
});

describe("EntityBvh ray picking", () => {
    test("walks a split tree and returns only the entity the ray hits", () => {
        const bvh = new EntityBvh();
        // Six entities make `build` split twice (> 4 items), so the ray has to descend internal nodes.
        const entities = visuals(6);
        bvh.sync(entities, 1);
        const ray = new Ray({
            point: new XYZ({ x: 30.5, y: 0.5, z: 10 }),
            direction: new XYZ({ x: 0, y: 0, z: -1 }),
        });

        const hits = bvh.ray(ray, 0, () => 0);
        expect(hits.map((hit) => (hit.owner.node as unknown as { index: number }).index)).toEqual([3]);
    });

    test("sorts hits nearest first through the padding-expanded bounds", () => {
        const bvh = new EntityBvh();
        const make = (box: BoundingBox) => {
            const visual = { node: {} } as GingerVisualObject;
            const entity = { worldBoundingBox: () => box, owner: visual } as unknown as GingerVisualEntity;
            (visual as unknown as { entities: GingerVisualEntity[] }).entities = [entity];
            return { visual, entity };
        };
        const near = make(BoundingBox.fromPoints([new XYZ(0, 0, 5), new XYZ(1, 1, 6)]));
        const far = make(BoundingBox.fromPoints([new XYZ(0, 0, 0), new XYZ(1, 1, 1)]));
        bvh.sync([near.visual, far.visual], 1);
        const ray = new Ray({
            point: new XYZ({ x: 0.5, y: 0.5, z: 10 }),
            direction: new XYZ({ x: 0, y: 0, z: -1 }),
        });

        expect(bvh.ray(ray, 0, () => 0)).toEqual([near.entity, far.entity]);
    });
});
