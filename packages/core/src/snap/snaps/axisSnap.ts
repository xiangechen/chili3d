// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { VisualConfig } from "../../config";
import { Plane, type XYZ } from "../../math";
import { MeshDataUtils } from "../../shape";
import { type IView, ViewUtils } from "../../visual";
import type { ISnap, MouseAndDetected, SnapResult } from "../snap";

export class AxisSnap implements ISnap {
    private _tempLines?: [IView, number];

    constructor(
        readonly point: XYZ,
        readonly direction: XYZ,
    ) {}

    snap(data: MouseAndDetected): SnapResult | undefined {
        const up = data.view.up();
        const right = up.cross(data.view.direction()).normalize();
        // The plane must contain the axis. Screen right × axis gives one whenever the two
        // differ, but the front view's X axis lies exactly along the screen right vector and
        // the cross product collapses — up (perpendicular to that right) carries the plane
        // instead. The axis itself is a valid in-plane x direction either way.
        const normal =
            right?.cross(this.direction).normalize() ??
            up.cross(this.direction).normalize() ??
            data.view.direction().cross(this.direction).normalize();
        if (!normal) return undefined;

        const plane = new Plane({ origin: this.point, normal, xvec: this.direction });
        const ray = data.view.rayAt(data.mx, data.my);
        const intersect = plane.intersectRay(ray);
        if (!intersect) return undefined;

        const vector = intersect.sub(this.point);
        const dot = vector.dot(this.direction);
        const point = this.point.add(this.direction.multiply(dot));
        this.showTempLine(data.view, dot);

        return {
            view: data.view,
            point,
            distance: Math.abs(dot),
            shapes: [],
            type: "axis",
        };
    }

    private showTempLine(view: IView, dot: number) {
        const pixelSize = ViewUtils.viewPixelSize(view, this.point) ?? 1;
        const reach = Math.max(pixelSize * Math.hypot(view.width, view.height) * 2, Math.abs(dot) * 2);
        const direction = dot < 0 ? this.direction.reverse() : this.direction;
        const lineDats = MeshDataUtils.createEdgeMesh(
            this.point,
            this.point.add(direction.multiply(reach)),
            VisualConfig.temporaryEdgeColor,
            "dash",
        );
        const id = view.document.visual.context.displayMesh([lineDats]);
        this._tempLines = [view, id];
    }

    removeDynamicObject(): void {
        this._tempLines?.[0].document.visual.context.removeMesh(this._tempLines[1]);
    }

    clear(): void {
        this.removeDynamicObject();
    }
}
