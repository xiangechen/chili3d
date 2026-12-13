// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { XYZ } from "../math";
import { CAMERA_FLY_DURATION, type ICameraController } from "./cameraController";

export interface IViewGizmo {
    update(): void;
    setDom(dom: HTMLElement): void;
    dispose(): void;
}

/**
 * What the gizmo drives: the camera controller it orbits and the view it asks to redraw.
 * Both backends implement this shape, so the gizmo itself stays renderer-agnostic — it only
 * needs a camera pose, never a `Three` or `Ginger` camera object.
 */
export interface ViewGizmoView {
    readonly cameraController: ICameraController;
    update(): void;
}

const MOUSE_LEFT = 1;

const options = {
    size: 200,
    padding: 16,
    bubbleSizePrimary: 18,
    bubbleSizeSeconday: 10,
    showSecondary: true,
    lineWidth: 2,
    fontSize: "24px",
    fontFamily: "arial",
    fontColor: "#151515",
    fontYAdjust: 0,
    colors: {
        x: ["#f73c3c", "#942424"],
        y: ["#6ccb26", "#417a17"],
        z: ["#178cf0", "#0e5490"],
    },
};

export interface Axis {
    axis: string;
    direction: XYZ;
    size: number;
    position: XYZ;
    color: string[];
    lineWidth?: number;
    label?: string;
}

/** The camera frame the world axes are projected into: screen right, screen up, and back. */
interface CameraBasis {
    right: XYZ;
    up: XYZ;
    backward: XYZ;
}

/**
 * The orientation cube in the viewport corner: six world axes drawn as bubbles, click one to
 * fly the camera onto it. Lives in `@chili3d/core` so the `Three` and `Ginger` views share one
 * implementation instead of each re-implementing the interaction.
 *
 * A plain class owning a root element rather than a custom element: a custom element tag has
 * to be registered before it can be constructed, which couples the two backends to a global
 * registry and is easy to double-register. `element` is what `setDom` hangs into the viewport.
 */
export class ViewGizmo implements IViewGizmo {
    readonly element: HTMLElement;
    private readonly _axes: Axis[];
    private readonly _center: XYZ;
    private readonly _canvas: HTMLCanvasElement;
    private readonly _context: CanvasRenderingContext2D;
    readonly cameraController: ICameraController;
    private _canClick: boolean = true;
    private _selectedAxis?: Axis;
    private _mouse?: XYZ;

    constructor(readonly view: ViewGizmoView) {
        this.cameraController = view.cameraController;
        this.element = document.createElement("div");
        this._initStyle();
        this._axes = this._initAxes();
        this._center = new XYZ(options.size * 0.5, options.size * 0.5, 0);
        this._canvas = this._initCanvas();
        this._context = this._canvas.getContext("2d")!;
        this._addListeners();
    }

    setDom(dom: HTMLElement): void {
        this.element.remove();
        dom.appendChild(this.element);
    }

    dispose(): void {
        this._removeListeners();
        this.element.remove();
    }

    private _initStyle() {
        this.element.style.zIndex = "999";
        this.element.style.position = "absolute";
        this.element.style.top = "20px";
        this.element.style.right = "20px";
        this.element.style.borderRadius = "100%";
        this.element.style.cursor = "pointer";
        this.element.style.userSelect = "none";
        this.element.style.webkitUserSelect = "none";
    }

    private _initCanvas() {
        const canvas = document.createElement("canvas");
        canvas.width = options.size;
        canvas.height = options.size;
        canvas.style.width = `${options.size * 0.5}px`;
        canvas.style.height = `${options.size * 0.5}px`;
        this.element.append(canvas);
        return canvas;
    }

    private _initAxes() {
        return [
            {
                axis: "x",
                direction: XYZ.unitX,
                position: XYZ.zero,
                size: options.bubbleSizePrimary,
                color: options.colors.x,
                lineWidth: options.lineWidth,
                label: "X",
            },
            {
                axis: "y",
                direction: XYZ.unitY,
                position: XYZ.zero,
                size: options.bubbleSizePrimary,
                color: options.colors.y,
                lineWidth: options.lineWidth,
                label: "Y",
            },
            {
                axis: "z",
                direction: XYZ.unitZ,
                position: XYZ.zero,
                size: options.bubbleSizePrimary,
                color: options.colors.z,
                lineWidth: options.lineWidth,
                label: "Z",
            },
            {
                axis: "-x",
                direction: XYZ.unitNX,
                position: XYZ.zero,
                size: options.bubbleSizeSeconday,
                color: options.colors.x,
            },
            {
                axis: "-y",
                direction: XYZ.unitNY,
                position: XYZ.zero,
                size: options.bubbleSizeSeconday,
                color: options.colors.y,
            },
            {
                axis: "-z",
                direction: XYZ.unitNZ,
                position: XYZ.zero,
                size: options.bubbleSizeSeconday,
                color: options.colors.z,
            },
        ];
    }

    private _addListeners() {
        this._canvas.addEventListener("pointermove", this._onPointerMove);
        this._canvas.addEventListener("pointerenter", this._onPointerEnter);
        this._canvas.addEventListener("pointerout", this._onPointerOut);
        this._canvas.addEventListener("click", this._onClick);
        this._canvas.addEventListener("pointerdown", this._onPointerDown);
        this._canvas.addEventListener("pointerup", this._onPointerUp);
    }

    private _removeListeners() {
        this._canvas.removeEventListener("pointermove", this._onPointerMove);
        this._canvas.removeEventListener("pointerenter", this._onPointerEnter);
        this._canvas.removeEventListener("pointerout", this._onPointerOut);
        this._canvas.removeEventListener("click", this._onClick);
        this._canvas.removeEventListener("pointerdown", this._onPointerDown);
        this._canvas.removeEventListener("pointerup", this._onPointerUp);
    }

    private readonly _onPointerMove = (e: PointerEvent) => {
        e.stopPropagation();
        this.trackMouse(e);
        if (e.buttons === MOUSE_LEFT && !(e.movementX === 0 && e.movementY === 0)) {
            this.cameraController.rotate(e.movementX * 4, e.movementY * 4);
            this._canClick = false;
            // Only an orbit changes the viewport; a bare hover leaves the scene untouched.
            this.view.update();
        }
        // The gizmo is drawn to its own canvas, so its highlight must not ride on the view's
        // redraw: a view that deduplicates frames (Ginger skips the frame when the scene, the
        // camera and the highlights are all unchanged) would never recompute the hovered axis,
        // leaving every bubble dead to the pointer.
        this.update();
    };

    /// The pointer in canvas units — the element's CSS box is half the drawing size.
    private trackMouse(e: PointerEvent): void {
        const rect = this._canvas.getBoundingClientRect();
        this._mouse = new XYZ(e.clientX - rect.left, e.clientY - rect.top, 0).multiply(2);
    }

    private readonly _onPointerDown = (e: PointerEvent) => {
        e.stopPropagation();
        this._canvas.setPointerCapture(e.pointerId);
        // Selection-aware rotation center is an optional capability: provided by the Three
        // controller; when unimplemented, rotation uses the default target.
        (this.cameraController as { setRotateCenterToSelected?(): void }).setRotateCenterToSelected?.();
    };

    private readonly _onPointerUp = (e: PointerEvent) => {
        e.stopPropagation();
        this._canvas.releasePointerCapture(e.pointerId);
    };

    private readonly _onPointerOut = (e: PointerEvent) => {
        e.stopPropagation();
        this._mouse = undefined;
        this.element.style.backgroundColor = "transparent";
        // Drop the highlight now: no frame is guaranteed to come by and repaint it.
        this.update();
    };

    private readonly _onPointerEnter = (e: PointerEvent) => {
        e.stopPropagation();
        this.element.style.backgroundColor = "rgba(66, 66, 66, .9)";
        // Entering without moving must still be able to pick an axis.
        this.trackMouse(e);
        this.update();
    };

    private readonly _onClick = (e: MouseEvent) => {
        e.stopPropagation();
        if (!this._canClick) {
            this._canClick = true;
            return;
        }
        if (this._selectedAxis) {
            const controller = this.cameraController;
            const distance = controller.cameraPosition.distanceTo(controller.cameraTarget);
            const position = this._selectedAxis.direction.multiply(distance).add(controller.cameraTarget);
            let up = XYZ.unitZ;
            if (this._selectedAxis.axis === "z") up = XYZ.unitY;
            else if (this._selectedAxis.axis === "-z") up = XYZ.unitNY;
            controller.lookAt(position, controller.cameraTarget, up, {
                duration: CAMERA_FLY_DURATION,
            });
            this.view.update();
        }
    };

    clear() {
        this._context.clearRect(0, 0, this._canvas.width, this._canvas.height);
    }

    update() {
        // Silently skip when there is no 2D context (e.g. the happy-dom test environment);
        // the view itself is unaffected.
        if (!this._context) return;
        this.clear();
        const basis = this.cameraBasis();
        this._axes.forEach((axis) => {
            axis.position = this.getBubblePosition(this.toCameraSpace(axis.direction, basis));
        });
        this._axes.sort((a, b) => a.position.z - b.position.z);
        this.setSelectedAxis(this._axes);
        this.drawAxes(this._axes);
    }

    /**
     * Screen right/up and the camera's backward axis, rebuilt from the controller's pose.
     * `backward` is what a world direction's camera-space z reads against (the camera looks
     * down its local -z), matching the rotation matrix a Three camera would expose.
     */
    private cameraBasis(): CameraBasis {
        const controller = this.cameraController;
        const forward = controller.cameraTarget.sub(controller.cameraPosition).normalize() ?? XYZ.unitNZ;
        let right = forward.cross(controller.cameraUp).normalize();
        if (!right) {
            // Looking straight along the up axis: fall back to a stable perpendicular.
            const fallback = Math.abs(forward.x) < 0.9 ? XYZ.unitX : XYZ.unitY;
            right = forward.cross(fallback).normalize() ?? XYZ.unitX;
        }
        const up = right.cross(forward).normalize() ?? XYZ.unitY;
        return { right, up, backward: forward.reverse() };
    }

    private toCameraSpace(direction: XYZ, basis: CameraBasis): XYZ {
        return new XYZ({
            x: direction.dot(basis.right),
            y: direction.dot(basis.up),
            z: direction.dot(basis.backward),
        });
    }

    private setSelectedAxis(axes: Axis[]) {
        this._selectedAxis = undefined;
        if (this._mouse && this._canClick) {
            let closestDist = Infinity;
            for (const axis of axes) {
                const distance = this._mouse.distanceTo(axis.position);
                if (distance < closestDist && distance < axis.size) {
                    closestDist = distance;
                    this._selectedAxis = axis;
                }
            }
        }
    }

    drawAxes(axes: Axis[]) {
        for (const axis of axes) {
            const color = this.getAxisColor(axis);
            this.drawCircle(axis.position, axis.size, color);
            this.drawLine(this._center, axis.position, color, axis.lineWidth);
            this.drawLabel(axis);
        }
    }

    private getAxisColor(axis: Axis) {
        let color;
        if (this._selectedAxis === axis) {
            color = "#FFFFFF";
        } else if (axis.position.z >= -0.01) {
            color = axis.color[0];
        } else {
            color = axis.color[1];
        }
        return color;
    }

    private drawCircle(p: XYZ, radius = 10, color = "#FF0000") {
        this._context.beginPath();
        this._context.arc(p.x, p.y, radius, 0, 2 * Math.PI, false);
        this._context.fillStyle = color;
        this._context.fill();
        this._context.closePath();
    }

    private drawLine(p1: XYZ, p2: XYZ, color: string, width?: number) {
        if (width) {
            this._context.beginPath();
            this._context.moveTo(p1.x, p1.y);
            this._context.lineTo(p2.x, p2.y);
            this._context.lineWidth = width;
            this._context.strokeStyle = color;
            this._context.stroke();
            this._context.closePath();
        }
    }

    private drawLabel(axis: Axis) {
        if (axis.label) {
            this._context.font = [options.fontSize, options.fontFamily].join(" ");
            this._context.fillStyle = options.fontColor;
            this._context.textBaseline = "middle";
            this._context.textAlign = "center";
            this._context.fillText(axis.label, axis.position.x, axis.position.y + options.fontYAdjust);
        }
    }

    private getBubblePosition(vector: XYZ) {
        return new XYZ(
            vector.x * (this._center.x - options.bubbleSizePrimary / 2 - options.padding) + this._center.x,
            this._center.y - vector.y * (this._center.y - options.bubbleSizePrimary / 2 - options.padding),
            vector.z,
        );
    }
}
