// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    type INodeFilter,
    type IShape,
    type IShapeFilter,
    type ShapeMeshRange,
    type ShapeType,
    ShapeTypes,
    ShapeTypeUtils,
    type VisualShapeData,
    XYZ,
} from "@chili3d/core";
import type { MeshIntersection } from "./meshIntersection";
import type { GingerPickResult } from "./types";
import type { GingerVisualEntity, GingerVisualObject } from "./visualObject";

export class PickMapper {
    constructor(private readonly visuals: () => GingerVisualObject[]) {}

    map(
        hit: GingerPickResult | null,
        shapeType: ShapeType,
        shapeFilter?: IShapeFilter,
        nodeFilter?: INodeFilter,
    ): VisualShapeData[] {
        if (!hit?.entityId) return [];
        const visual = this.visuals().find((item) => item.entity(hit.entityId));
        const entity = visual?.entity(hit.entityId);
        if (!visual || !entity?.shape.isOk) return [];
        if (nodeFilter && !nodeFilter.allow(visual.node)) return [];
        const worldTransform = entity.worldTransform();
        if (!shapeFilter) return this.unfiltered(visual, entity, hit, shapeType, worldTransform);
        const result = this.unfiltered(visual, entity, hit, shapeType, worldTransform);
        return result.filter((item) => shapeFilter.allow(item.shape, worldTransform));
    }

    mapCpu(
        hit: MeshIntersection,
        shapeType: ShapeType,
        shapeFilter?: IShapeFilter,
        nodeFilter?: INodeFilter,
    ): VisualShapeData[] {
        const { entity } = hit;
        const visual = entity.owner;
        if (!entity.shape.isOk || (nodeFilter && !nodeFilter.allow(visual.node))) return [];
        const transform = entity.worldTransform();
        if (ShapeTypeUtils.isWhole(shapeType) && shapeType !== ShapeTypes.vertex) {
            const result = [
                { ...this.base(visual, hit.point, transform), shape: entity.shape.value, indexes: [] },
            ];
            return shapeFilter && !shapeFilter.allow(result[0].shape, transform) ? [] : result;
        }
        const ranges = entity.mesh?.[this.meshProperty(hit.kind)]?.range;
        if (!ranges || hit.rangeIndex < 0) return [];
        const result = this.fromRange(
            visual,
            entity,
            hit.point,
            ranges,
            hit.rangeIndex,
            this.rangeOffset(entity, hit.kind),
            shapeType,
            transform,
        );
        return shapeFilter ? result.filter((item) => shapeFilter.allow(item.shape, transform)) : result;
    }

    private meshProperty(kind: MeshIntersection["kind"]): "faces" | "edges" | "vertexs" {
        return kind === "face" ? "faces" : kind === "edge" ? "edges" : "vertexs";
    }

    private rangeOffset(entity: GingerVisualEntity, kind: MeshIntersection["kind"]): number {
        const metadata = entity.metadata;
        if (!metadata) return 0;
        if (kind === "face") return metadata.faceRangeOffset;
        if (kind === "edge") return metadata.edgeRangeOffset;
        if (metadata.vertexRangeOffset !== undefined) return metadata.vertexRangeOffset;
        let offset = 0;
        for (const candidate of entity.owner.entities) {
            if (candidate === entity) break;
            offset += candidate.mesh?.vertexs?.range.length ?? 0;
        }
        metadata.vertexRangeOffset = offset;
        return offset;
    }

    private unfiltered(
        visual: GingerVisualObject,
        entity: GingerVisualEntity,
        hit: GingerPickResult,
        shapeType: ShapeType,
        transform: VisualShapeData["transform"],
    ): VisualShapeData[] {
        const shape = entity.shape;
        if (!shape.isOk) return [];
        if (ShapeTypeUtils.isWhole(shapeType) && shapeType !== ShapeTypes.vertex) {
            return [
                {
                    ...this.base(visual, hit.point ? XYZ.fromArray(hit.point) : undefined, transform),
                    shape: shape.value,
                    indexes: [],
                },
            ];
        }
        if (ShapeTypeUtils.hasFace(shapeType) && hit.sourceFaceId) {
            return this.subShape(
                visual,
                entity,
                hit,
                entity.mesh?.faces?.range,
                hit.sourceFaceId,
                shapeType,
                transform,
            );
        }
        if (ShapeTypeUtils.hasEdge(shapeType) && hit.sourceEdgeId) {
            return this.subShape(
                visual,
                entity,
                hit,
                entity.mesh?.edges?.range,
                hit.sourceEdgeId,
                shapeType,
                transform,
            );
        }
        return [];
    }

    private subShape(
        visual: GingerVisualObject,
        entity: GingerVisualEntity,
        hit: GingerPickResult,
        ranges: ShapeMeshRange[] | undefined,
        sourceId: string,
        shapeType: ShapeType,
        transform: VisualShapeData["transform"],
    ): VisualShapeData[] {
        const metadata = entity.metadata;
        if (!ranges || !metadata) return [];
        const face = sourceId === hit.sourceFaceId;
        // The ID of every range, in range order: the hit names one sub-shape, and a scan finds the
        // range(s) it covers (one per face, a few for an edge split across ranges). This used to be a
        // per-entity `Map<ID, range indexes>` — one array and one table slot per sub-shape, 900k of
        // them for a 50k-body document — for a lookup that only ever runs on a pick.
        const sources = face ? metadata.faceSources : metadata.edgeSources;
        const offset = face ? metadata.faceRangeOffset : metadata.edgeRangeOffset;
        return this.fromRange(
            visual,
            entity,
            hit.point ? XYZ.fromArray(hit.point) : undefined,
            ranges,
            sources.indexOf(sourceId),
            offset,
            shapeType,
            transform,
        );
    }

    private fromRange(
        visual: GingerVisualObject,
        entity: GingerVisualEntity,
        point: XYZ | undefined,
        ranges: ShapeMeshRange[],
        rangeIndex: number,
        offset: number,
        shapeType: ShapeType,
        transform: VisualShapeData["transform"],
    ): VisualShapeData[] {
        const range = ranges[rangeIndex];
        if (!range) return [];
        entity.resolveRange(range);
        if (typeof range.shape.findAncestor !== "function") return [];
        const indexes = [rangeIndex + offset];
        const ancestorType = this.ancestorType(shapeType, range.shape.shapeType);
        if (ancestorType === undefined) {
            return [{ ...this.base(visual, point, transform), shape: range.shape, indexes }];
        }
        const shape = entity.shape;
        if (!shape.isOk) return [];
        const ancestor = range.shape.findAncestor(ancestorType, shape.value).at(0);
        if (!ancestor) return [];
        const ancestorIndexes = this.ancestorIndexes(ranges, ancestor, range.shape.shapeType, offset);
        return [{ ...this.base(visual, point, transform), shape: ancestor, indexes: ancestorIndexes }];
    }

    private ancestorType(shapeType: ShapeType, subType: ShapeType): ShapeType | undefined {
        if (subType === ShapeTypes.face) {
            if (ShapeTypeUtils.hasSolid(shapeType)) return ShapeTypes.solid;
            if (ShapeTypeUtils.hasShell(shapeType)) return ShapeTypes.shell;
        }
        if (subType === ShapeTypes.edge && ShapeTypeUtils.hasWire(shapeType)) return ShapeTypes.wire;
        return undefined;
    }

    private ancestorIndexes(
        ranges: ShapeMeshRange[],
        ancestor: IShape,
        subType: ShapeType,
        offset: number,
    ): number[] {
        const indexes: number[] = [];
        const shapes = ancestor.findSubShapes(subType);
        ranges.forEach((range, index) => {
            if (shapes.some((shape) => shape.isEqual(range.shape))) indexes.push(index + offset);
        });
        return indexes;
    }

    private base(
        visual: GingerVisualObject,
        point: XYZ | undefined,
        transform: VisualShapeData["transform"],
    ) {
        return { owner: visual, transform, point };
    }
}
