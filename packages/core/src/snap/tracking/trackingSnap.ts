// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { Config, VisualConfig } from "../../config";
import type { IDocument } from "../../document";
import { Precision } from "../../foundation";
import { I18n } from "../../i18n";
import { type Line, MathUtils, XY, type XYZ } from "../../math";
import { type ISubEdgeShape, MeshDataUtils, ShapeTypes } from "../../shape";
import { type IView, screenDistance, ViewUtils } from "../../visual";
import type { ISnap, MouseAndDetected, SnapResult, SnapType } from "../";
import type { Axis } from "./axis";
import { AxisTracking } from "./axisTracking";
import { ObjectTracking } from "./objectTracking";

export interface TrackingData {
    axis: Axis;
    point: XYZ;
    isObjectTracking: boolean;
    distance: number;
    info: string;
    snapType: SnapType;
}

export class TrackingSnap implements ISnap {
    private readonly _axisTracking: AxisTracking;
    private readonly _objectTracking: ObjectTracking;
    private readonly _tempLines: Map<IView, number[]> = new Map();

    constructor(
        readonly referencePoint: (() => XYZ) | undefined,
        trackingAxisZ: boolean,
    ) {
        this._axisTracking = new AxisTracking(trackingAxisZ);
        this._objectTracking = new ObjectTracking(trackingAxisZ);
        Config.instance.onPropertyChanged(this.onSnapTypeChanged);
    }

    readonly handleSnaped = (document: IDocument, snaped?: SnapResult) => {
        if (Config.instance.enableSnapTracking) {
            this._objectTracking.showTrackingAtTimeout(document, snaped);
        }
    };

    snap(data: MouseAndDetected): SnapResult | undefined {
        if (!Config.instance.enableSnapTracking) return undefined;

        const trackingDatas = this.detectTracking(data.view, data.mx, data.my);
        if (trackingDatas.length === 0) return undefined;
        trackingDatas.sort((x) => x.distance);
        const snaped = this.shapeIntersectTracking(data, trackingDatas);
        if (snaped !== undefined) return snaped;
        if (trackingDatas.length === 1) {
            return this.getSnapedAndShowTracking(data.view, trackingDatas[0].point, [trackingDatas[0]]);
        }
        return (
            this.trackingIntersectTracking(data.view, trackingDatas) ??
            this.getSnapedAndShowTracking(data.view, trackingDatas[0].point, [trackingDatas[0]])
        );
    }

    private trackingIntersectTracking(view: IView, trackingDatas: TrackingData[]) {
        const point = trackingDatas[0].axis.intersect(trackingDatas[1].axis);
        return point
            ? this.getSnapedAndShowTracking(view, point, [trackingDatas[0], trackingDatas[1]])
            : undefined;
    }

    private getSnapedAndShowTracking(
        view: IView,
        point: XYZ,
        trackingDatas: TrackingData[],
    ): SnapResult | undefined {
        if (trackingDatas.length === 0) return undefined;

        const lines: number[] = trackingDatas
            .map((x) => this.showTrackingLine(view, x.axis, point))
            .filter((id) => id !== undefined);
        this.addTempLine(view, lines);

        let info: string | undefined;
        const distance = point.distanceTo(trackingDatas[0].axis.point);
        if (MathUtils.almostEqual(distance, 0)) return undefined;

        if (trackingDatas.length === 1) {
            info = trackingDatas[0].axis.name;
        } else if (trackingDatas.length === 2) {
            if (MathUtils.almostEqual(point.distanceTo(trackingDatas[1].axis.point), 0)) {
                return undefined;
            }

            info = I18n.translate("snap.intersection");
        }
        const refPoint = trackingDatas[0].axis.point;
        return { view, point, info, shapes: [], refPoint, distance, type: "trace" };
    }

    private showTrackingLine(view: IView, axis: Axis, point: XYZ): number | undefined {
        const direction = point.sub(axis.point).normalize();
        if (!direction) return undefined;
        const pixelSize = ViewUtils.viewPixelSize(view, axis.point) ?? 1;
        const reach = Math.max(
            pixelSize * Math.hypot(view.width, view.height) * 2,
            point.distanceTo(axis.point) * 2,
        );
        const line = MeshDataUtils.createEdgeMesh(
            axis.point,
            axis.point.add(direction.multiply(reach)),
            VisualConfig.temporaryEdgeColor,
            "dash",
        );
        return view.document.visual.context.displayMesh([line]);
    }

    private showTempLine(view: IView, start: XYZ, end: XYZ): number | undefined {
        const vector = end.sub(start);
        const direction = vector.normalize();
        if (!direction) return undefined;
        const pixelSize = ViewUtils.viewPixelSize(view, start) ?? 1;
        const reach = Math.max(vector.length() * 2, pixelSize * Math.hypot(view.width, view.height) * 2);
        const lineDats = MeshDataUtils.createEdgeMesh(
            start,
            start.add(direction.multiply(reach)),
            VisualConfig.temporaryEdgeColor,
            "dash",
        );
        return view.document.visual.context.displayMesh([lineDats]);
    }

    private shapeIntersectTracking(
        data: MouseAndDetected,
        trackingDatas: TrackingData[],
    ): SnapResult | undefined {
        if (data.shapes.length === 0 || data.shapes[0].shape.shapeType !== ShapeTypes.edge) return undefined;
        const point = this.findIntersection(data, trackingDatas);
        if (!point) return undefined;
        const id = this.showTempLine(data.view, point.location, point.intersect);
        if (id === undefined) return undefined;
        this.addTempLine(data.view, [id]);

        return {
            view: data.view,
            point: point.intersect,
            info: I18n.translate("snap.intersection"),
            shapes: [data.shapes[0]],
            type: "traceIntersect",
        };
    }

    private addTempLine(view: IView, ids: number[]) {
        const existingIds = this._tempLines.get(view) ?? [];
        this._tempLines.set(view, existingIds.concat(ids));
    }

    private findIntersection(data: MouseAndDetected, trackingDatas: TrackingData[]) {
        const edge = data.shapes[0].shape as ISubEdgeShape;
        const points: { intersect: XYZ; location: XYZ }[] = [];
        trackingDatas.forEach((x) => {
            edge.intersect(x.axis).forEach((p) => {
                points.push({ intersect: p.point, location: x.axis.point });
            });
        });
        points.sort((p) => screenDistance(data.view, data.mx, data.my, p.intersect));
        return points.at(0);
    }

    private detectTracking(view: IView, x: number, y: number) {
        const data: TrackingData[] = [];
        if (this.referencePoint) {
            const axies = this._axisTracking.getAxes(view, this.referencePoint());
            data.push(...this.getSnapedFromAxes(axies, view, x, y, "axis"));
        }
        const objectTrackingRays = this._objectTracking.getTrackingRays(view);
        objectTrackingRays.forEach((a) => {
            data.push(...this.getSnapedFromAxes(a.axes, view, x, y, a.snapType, a.objectName));
        });
        return data;
    }

    private getSnapedFromAxes(
        axes: Axis[],
        view: IView,
        x: number,
        y: number,
        snapType: SnapType,
        snapedName?: string,
    ) {
        const result: TrackingData[] = [];
        for (const axis of axes) {
            const distance = this.rayDistanceAtScreen(view, x, y, axis);
            if (distance < Config.instance.SnapDistance) {
                const ray = view.rayAt(x, y);
                const point = axis.nearestTo(ray.toLine());
                if (point.sub(axis.point).dot(axis.direction) < 0) continue;
                result.push({
                    axis,
                    distance,
                    point,
                    info: snapedName ?? axis.name,
                    isObjectTracking: snapedName !== undefined,
                    snapType,
                });
            }
        }
        return result;
    }

    private rayDistanceAtScreen(view: IView, x: number, y: number, axis: Line): number {
        const start = view.worldToScreen(axis.point);
        const vector = new XY({ x: x - start.x, y: y - start.y });
        if (vector.isEqualTo(XY.zero)) return 0;
        const end = view.worldToScreen(axis.point.add(axis.direction.multiply(100000)));
        if (start.distanceTo(end) < Precision.Float) return vector.length();
        const dir = end.sub(start).normalize()!;
        const dot = vector.dot(dir);
        return Math.sqrt(vector.lengthSq() - dot * dot);
    }

    removeDynamicObject(): void {
        this._tempLines.forEach((v, k) => {
            v.forEach((id) => {
                k.document.visual.context.removeMesh(id);
            });
        });
        this._tempLines.clear();
    }

    private readonly onSnapTypeChanged = (property: keyof Config): void => {
        if (property === "snapType" || property === "enableSnapTracking" || property === "enableSnap") {
            this.removeDynamicObject();
            this._objectTracking.clear();
            this._axisTracking.clear();
        }
    };

    clear(): void {
        this.removeDynamicObject();
        this._axisTracking.clear();
        this._objectTracking.clear();
        Config.instance.removePropertyChanged(this.onSnapTypeChanged);
    }
}
