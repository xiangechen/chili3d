// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    Config,
    type INodeFilter,
    type IShapeFilter,
    type Plane,
    type Ray,
    type ShapeType,
    ShapeTypes,
    ShapeTypeUtils,
    type VisualShapeData,
    type XYZ,
} from "@chili3d/core";
import { type AnnotationPickTarget, pickAnnotation, rectAnnotations } from "./annotationPick";
import { type BvhProjection, EntityBvh, type ScreenRect } from "./entityBvh";
import { EntityMeshIntersector, type MeshIntersection, type MeshProjection } from "./meshIntersection";
import type { PickMapper } from "./pickMapper";
import type { GingerVisualEntity, GingerVisualObject } from "./visualObject";

export interface CpuPickProjection extends MeshProjection {
    worldPerPixel(distance: number): number;
}

const MAX_CACHED_INTERSECTORS = 512;

export interface CpuPickFilters {
    shapeFilter?: IShapeFilter;
    nodeFilter?: INodeFilter;
    includeHiddenVisuals?: boolean;
    includeLines?: boolean;
    includeFaces?: boolean;
    clipPlanes?: readonly Plane[];
    candidateEntityIds?: ReadonlySet<string>;
    candidateEntities?: readonly GingerVisualEntity[];
}

export class GingerCpuPicker {
    private readonly bvh = new EntityBvh();
    private readonly intersectors = new Map<GingerVisualEntity, EntityMeshIntersector>();
    private preparedRevision = -1;

    constructor(
        private readonly visuals: () => GingerVisualObject[],
        private readonly revision: () => number,
        private readonly mapper: PickMapper,
        /// Annotations (dimensions/text/reference lines) don't go through the document record stream; they take
        /// part in visual picking and rectangle selection separately.
        private readonly annotations?: () => AnnotationPickTarget[],
    ) {}

    get isReady(): boolean {
        return this.preparedRevision === this.revision();
    }

    prepare(): void {
        this.syncBvh();
        this.preparedRevision = this.revision();
    }

    rayCandidates(
        ray: Ray,
        snapDistance: number,
        worldPerPixel: (distance: number) => number,
    ): readonly GingerVisualEntity[] {
        this.syncBvh();
        return this.bvh.ray(ray, snapDistance, worldPerPixel);
    }

    private syncBvh(): void {
        const revision = this.revision();
        if (this.bvh.isCurrent(revision)) return;
        this.intersectors.clear();
        this.bvh.sync(this.visuals(), revision);
    }

    pick(
        ray: Ray,
        mx: number,
        my: number,
        shapeType: ShapeType,
        projection: CpuPickProjection,
        filters: CpuPickFilters = {},
    ): VisualShapeData[] {
        const result = this.point(ray, mx, my, shapeType, projection, filters);
        return ShapeTypeUtils.isWhole(shapeType) && shapeType !== ShapeTypes.vertex
            ? result.slice(0, 1)
            : result;
    }

    pickVisuals(
        ray: Ray,
        mx: number,
        my: number,
        projection: CpuPickProjection,
        nodeFilter?: INodeFilter,
        filters: CpuPickFilters = {},
    ): GingerVisualObject[] {
        const hits = nearestEntityHits(
            this.hits(ray, mx, my, ShapeTypes.shape, projection, { ...filters, nodeFilter }),
        );
        // A component/assembly visual owns one entity per member, so the nearest hit per entity can still
        // repeat an owner; callers expect each visual once, nearest first.
        const visuals = unique(hits.map((hit) => hit.entity.owner));
        const annotation = this.annotationVisual(ray, mx, my, projection, nodeFilter, hits[0]?.distance);
        return annotation ? [annotation, ...visuals] : visuals;
    }

    private annotationVisual(
        ray: Ray,
        mx: number,
        my: number,
        projection: CpuPickProjection,
        nodeFilter: INodeFilter | undefined,
        nearest: number | undefined,
    ): GingerVisualObject | undefined {
        const targets = this.annotations?.() ?? [];
        if (targets.length === 0) return undefined;
        const hit = pickAnnotation(targets, ray, mx, my, projection.project, projection.depth);
        if (!hit) return undefined;
        if (nearest !== undefined && hit.distance >= nearest) return undefined;
        const visual = hit.visual as GingerVisualObject;
        if (nodeFilter && !nodeFilter.allow(visual.node)) return undefined;
        return visual;
    }

    private point(
        ray: Ray,
        mx: number,
        my: number,
        shapeType: ShapeType,
        projection: CpuPickProjection,
        filters: CpuPickFilters,
    ): VisualShapeData[] {
        const whole = ShapeTypeUtils.isWhole(shapeType) && shapeType !== ShapeTypes.vertex;
        const hits = this.hits(ray, mx, my, shapeType, projection, filters);
        return this.map(whole ? nearestEntityHits(hits) : hits, shapeType, filters);
    }

    private hits(
        ray: Ray,
        mx: number,
        my: number,
        shapeType: ShapeType,
        projection: CpuPickProjection,
        filters: CpuPickFilters,
    ): MeshIntersection[] {
        this.syncBvh();
        const snapDistance = Config.instance.SnapDistance;
        const entities =
            filters.candidateEntities ?? this.bvh.ray(ray, snapDistance, projection.worldPerPixel);
        return this.intersections(
            entities,
            filters,
            (entity) =>
                this.intersector(entity).ray(
                    ray,
                    shapeType,
                    mx,
                    my,
                    snapDistance,
                    filters.includeLines !== false,
                    filters.includeFaces !== false,
                    projection,
                ),
            compareFor(shapeType),
        );
    }

    rect(
        rect: ScreenRect,
        shapeType: ShapeType,
        projection: BvhProjection,
        filters: CpuPickFilters = {},
    ): VisualShapeData[] {
        this.syncBvh();
        const entities = this.bvh.rect(rect, projection);
        // A rectangle visits each entity once, so caching its world positions here would only keep a
        // copy of the whole scene around until the next revision change.
        const hits = this.intersections(entities, filters, (entity) =>
            new EntityMeshIntersector(entity).rect(
                shapeType,
                filters.includeLines !== false,
                filters.includeFaces !== false,
                rect,
                projection,
            ),
        );
        return this.map(hits, shapeType, filters);
    }

    rectVisuals(rect: ScreenRect, projection: BvhProjection, nodeFilter?: INodeFilter): GingerVisualObject[] {
        this.syncBvh();
        const entities = this.bvh.rect(rect, projection);
        const visuals = unique(
            entities.filter((entity) => this.eligible(entity, { nodeFilter })).map((entity) => entity.owner),
        );
        const annotations = rectAnnotations(
            this.annotations?.() ?? [],
            rect,
            projection.project,
            projection.depth,
        ).filter((visual) => !nodeFilter || nodeFilter.allow((visual as GingerVisualObject).node));
        return [...(annotations as GingerVisualObject[]), ...visuals];
    }

    private intersections(
        entities: readonly GingerVisualEntity[],
        filters: CpuPickFilters,
        intersect: (entity: GingerVisualEntity) => MeshIntersection[],
        compare: (a: MeshIntersection, b: MeshIntersection) => number = compareHitsByDepth,
    ): MeshIntersection[] {
        const hits: MeshIntersection[] = [];
        for (const entity of entities) {
            if (!this.eligible(entity, filters)) continue;
            for (const hit of intersect(entity)) {
                if (!clipped(hit.point, filters.clipPlanes)) hits.push(hit);
            }
        }
        return hits.sort(compare);
    }

    private intersector(entity: GingerVisualEntity): EntityMeshIntersector {
        let intersector = this.intersectors.get(entity);
        if (!intersector) {
            // Hovering across a large scene would otherwise retain a world-position copy per entity
            // until the next revision change; drop the oldest batch instead of growing without bound.
            if (this.intersectors.size >= MAX_CACHED_INTERSECTORS) this.intersectors.clear();
            intersector = new EntityMeshIntersector(entity);
            this.intersectors.set(entity, intersector);
        }
        return intersector;
    }

    private eligible(entity: GingerVisualEntity, filters: CpuPickFilters): boolean {
        return (
            // Locked visuals stay pickable, as Three's `initIntersectableShapes` only filters
            // visibility: the lock is a display state, not a picking one.
            entity.owner.pickable(filters.includeHiddenVisuals) &&
            entity.mesh !== undefined &&
            (!filters.candidateEntityIds ||
                filters.candidateEntityIds.has(entity.metadata?.entityId ?? "")) &&
            (!filters.nodeFilter || filters.nodeFilter.allow(entity.owner.node))
        );
    }

    private map(hits: MeshIntersection[], shapeType: ShapeType, filters: CpuPickFilters): VisualShapeData[] {
        const result: VisualShapeData[] = [];
        const added = new Set<string>();
        for (const hit of hits) {
            for (const data of this.mapper.mapCpu(hit, shapeType, filters.shapeFilter, filters.nodeFilter)) {
                const entityId = hit.entity.metadata?.entityId ?? "";
                const key = `${entityId}:${data.shape.id}:${data.indexes.join(",")}`;
                if (added.has(key)) continue;
                added.add(key);
                result.push(data);
            }
        }
        return result;
    }
}

function clipped(point: XYZ | undefined, planes: readonly Plane[] | undefined): boolean {
    if (!point || !planes || planes.length === 0) return false;
    return planes.some((plane) => point.sub(plane.origin).dot(plane.normal) < 0);
}

/// A whole-shape pick answers the nearest entity, so its hits are ordered by depth. A pick that
/// tests faces keeps the same depth/priority order, so a face under the cursor cannot shadow an
/// edge lying on it in a face|edge pick. A line/point-only pick ranks near misses judged on
/// screen, where pointer proximity separates edges on the same depth layer.
function compareFor(shapeType: ShapeType) {
    if (ShapeTypeUtils.isWhole(shapeType) && shapeType !== ShapeTypes.vertex) {
        return compareHitsByDepth;
    }
    const testsFaces =
        ShapeTypeUtils.hasFace(shapeType) ||
        ShapeTypeUtils.hasSolid(shapeType) ||
        ShapeTypeUtils.hasShell(shapeType);
    return testsFaces ? compareHitsByDepth : compareHitsByScreen;
}

function compareHitsByDepth(a: MeshIntersection, b: MeshIntersection): number {
    const difference = a.distance - b.distance;
    if (Math.abs(difference) > 1e-7 * Math.max(1, Math.abs(a.distance), Math.abs(b.distance)))
        return difference;
    const priority = { vertex: 0, edge: 1, face: 2 };
    return priority[a.kind] - priority[b.kind];
}

/// Hits within one depth layer (2% of the ray distance) are treated as coplanar for ordering;
/// farther apart, depth wins so an occluded edge cannot beat a nearer visible one. Quantizing the
/// layer keeps the order transitive across all hits.
const DEPTH_LAYER_LOG = Math.log(1.02);

function depthLayer(distance: number): number {
    return Math.floor(Math.log(Math.max(distance, 1e-6)) / DEPTH_LAYER_LOG);
}

function compareHitsByScreen(a: MeshIntersection, b: MeshIntersection): number {
    const layerDifference = depthLayer(a.distance) - depthLayer(b.distance);
    if (layerDifference !== 0) return layerDifference;
    const screenDifference = (a.screenDistance ?? 0) - (b.screenDistance ?? 0);
    if (screenDifference !== 0) return screenDifference;
    return compareHitsByDepth(a, b);
}

function nearestEntityHits(hits: MeshIntersection[]): MeshIntersection[] {
    const nearest = new Map<GingerVisualEntity, MeshIntersection>();
    for (const hit of hits) {
        const previous = nearest.get(hit.entity);
        if (!previous || compareHitsByDepth(hit, previous) < 0) nearest.set(hit.entity, hit);
    }
    return [...nearest.values()].sort(compareHitsByDepth);
}

function unique<T>(items: T[]): T[] {
    return [...new Set(items)];
}
