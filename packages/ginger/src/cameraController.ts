// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    type CameraTransitionOptions,
    type CameraType,
    Config,
    type ICameraController,
    Observable,
    Ray,
    XY,
    XYZ,
    type XYZLike,
} from "@chili3d/core";
import type { RectPlane, ScreenRect } from "./entityBvh";
import { unsupported } from "./types";

const ZOOM_SPEED_FACTOR = 0.1;
const ROTATE_SPEED_FACTOR = 0.5;
const PAN_SPEED_FACTOR = 0.002;
const MIN_CARME_TO_TARGET = 50;
const MAX_TRANSITION_STEP_MS = 100;
/// The radius Three frames when there is nothing to fit (its `SHAPE_EMPTY_SIZE`). A sketch's empty
/// content reaches `fitContent` as a zero-sized box until its visual has been expanded (afterwards
/// it reports no bounds at all and the fit leaves the camera where it is), and framing that box at
/// zero would put the eye on the target — a pose the engine refuses.
const SHAPE_EMPTY_SIZE = 800;

interface GingerCameraPose {
    position: XYZ;
    target: XYZ;
    up: XYZ;
}

interface GingerCameraTransition {
    readonly from: GingerCameraPose;
    readonly to: GingerCameraPose;
    /// Shortest-arc rotation turning the eye direction (target → eye) of `from` into `to`'s. The up
    /// vector turns with it, so the camera keeps its orientation relative to the scene.
    readonly orbitAxis?: XYZ;
    readonly orbitAngle: number;
    /// What is left of the up change once the orbit has turned it — a roll about the view axis.
    readonly rollAngle: number;
    elapsed: number;
    readonly duration: number;
}

function easeInOutCubic(t: number): number {
    return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

function lerp(from: XYZ, to: XYZ, k: number): XYZ {
    return from.add(to.sub(from).multiply(k));
}

function upRotation(from: XYZ, to: XYZ): { axis?: XYZ; angle: number } {
    const dot = Math.max(-1, Math.min(1, from.dot(to)));
    const angle = Math.acos(dot);
    if (angle < 1e-9) return { axis: undefined, angle: 0 };
    const axis = from.cross(to).normalize();
    if (axis) return { axis, angle };
    const fallback = Math.abs(from.x) < 0.9 ? XYZ.unitX : XYZ.unitY;
    return { axis: from.cross(fallback).normalize(), angle };
}

/**
 * Unit eye direction (target → eye) of a pose. A zero offset means the caller's pose was already
 * degenerate; +Z keeps the interpolation going rather than producing a zero vector.
 */
function eyeDirection(pose: GingerCameraPose): XYZ {
    return pose.position.sub(pose.target).normalize() ?? XYZ.unitZ;
}

/** Signed angle about `axis` turning `from` into `to`, both perpendicular to `axis`. */
function signedAngle(axis: XYZ, from: XYZ, to: XYZ): number {
    return Math.atan2(axis.dot(from.cross(to)), from.dot(to));
}

export interface GingerCameraProbe {
    visualCenter(x: number, y: number): XYZ | undefined;
    selectionCenter(): XYZ | undefined;
}

export class GingerCameraController extends Observable implements ICameraController {
    private position = new XYZ(1500, 1500, 1500);
    private target = XYZ.zero;
    private up = XYZ.unitZ;
    private rotateCenter?: XYZ;
    private aspect = 1;
    private _cameraType: CameraType = "perspective";
    private orthographicHeight = 100;
    private transition?: GingerCameraTransition;

    fovDegrees = 50;
    near = 0.01;

    constructor(
        private readonly onChange: () => void,
        private readonly fitBounds: (
            options?: CameraTransitionOptions,
        ) => { center: XYZ; radius: number } | undefined,
        private readonly probe?: GingerCameraProbe,
        /// Asks the view for a redraw. The controller has no view reference (that would be a cycle), yet
        /// every pose change — and the start of a timed flight — must schedule a frame: `tick` only advances
        /// while the view's render loop keeps calling it.
        private readonly requestFrame?: () => void,
    ) {
        super();
    }

    get cameraType(): CameraType {
        return this._cameraType;
    }

    set cameraType(value: CameraType) {
        if (this._cameraType === value) return;
        // Same contract as Three's setter: the type change itself is announced first, then the derived
        // camera quantities (`cameraPosition`/`near`/ortho height) are re-emitted through
        // `updateCameraPosionTarget`.
        const previous = this._cameraType;
        this._cameraType = value;
        this.emitPropertyChanged("cameraType", previous);
        this.updateCameraPosionTarget();
    }

    get orthographicWorldHeight(): number {
        return this.orthographicHeight;
    }

    get cameraPosition(): XYZ {
        return this.position;
    }

    get cameraTarget(): XYZ {
        return this.target;
    }

    get cameraUp(): XYZ {
        return this.up;
    }

    get isTransitioning(): boolean {
        return this.transition !== undefined;
    }

    fitContent(options?: CameraTransitionOptions): void {
        const bounds = this.fitBounds(options);
        if (!bounds) return;
        const center = bounds.center;
        const radius = bounds.radius > 0 ? bounds.radius : SHAPE_EMPTY_SIZE;
        let halfFov = this.fovDegrees / 2;
        const aspect = options?.aspect ?? this.aspect;
        if (aspect < 1) halfFov *= aspect;
        const distance = radius / Math.sin((halfFov * Math.PI) / 180);
        const base = this.settledPose();
        const direction = base.target.sub(base.position).normalize() ?? XYZ.unitZ.reverse();
        this.beginTransition(
            {
                // `direction` is the view direction (target − position); the camera must sit on the far side of the
                // framing center, consistent with Three's fitContent, otherwise it frames from the other side of the
                // target and inverts the viewing direction.
                position: center.sub(direction.multiply(distance)),
                target: center,
                up: base.up,
            },
            options?.duration,
        );
    }

    lookAt(eye: XYZLike, target: XYZLike, up: XYZLike, options?: CameraTransitionOptions): void {
        const position = new XYZ(eye);
        const targetPoint = new XYZ(target);
        const normalizedUp = new XYZ(up).normalize() ?? XYZ.unitZ;
        const forward = targetPoint.sub(position).normalize() ?? XYZ.unitZ.reverse();
        if (!forward.cross(normalizedUp).normalize())
            unsupported("Camera up is parallel to the view direction");
        this.beginTransition({ position, target: targetPoint, up: normalizedUp }, options?.duration);
    }

    /// Snap immediately to the flight target: callers needing a stable pose, such as screenshots, call it first.
    settle(): void {
        const pose = this.settledPose();
        this.transition = undefined;
        this.commitPose(pose);
    }

    /// Advances one frame of the flight animation; returns whether it is still moving, which the caller uses to keep scheduling frames.
    tick(deltaMs: number): boolean {
        const transition = this.transition;
        if (!transition) return false;
        transition.elapsed += Math.min(Math.max(deltaMs, 0), MAX_TRANSITION_STEP_MS);
        const t = Math.min(1, transition.elapsed / transition.duration);
        const k = easeInOutCubic(t);
        const from = transition.from;
        // The eye orbits the (also interpolated) target at the interpolated distance instead of
        // sliding along the straight line between the two eyes: that line runs through the target
        // whenever the flight crosses the plane the camera was looking at, and a camera whose eye
        // coincides with the target is one the engine refuses.
        const fromOffset = from.position.sub(from.target);
        const toOffset = transition.to.position.sub(transition.to.target);
        const distance = fromOffset.length() + (toOffset.length() - fromOffset.length()) * k;
        const fromDirection = eyeDirection(from);
        const direction = transition.orbitAxis
            ? (fromDirection.rotate(transition.orbitAxis, transition.orbitAngle * k) ?? fromDirection)
            : fromDirection;
        this.target = lerp(from.target, transition.to.target, k);
        this.position = this.target.add(direction.multiply(distance));
        // The up vector turns with the eye direction and only then rolls about the view axis — up
        // and view stay perpendicular every frame. Interpolating up on its own lets it cross the
        // view direction when both flip 180° (bottom view → sketch on XY), which the engine refuses.
        const orbitedUp = transition.orbitAxis
            ? (from.up.rotate(transition.orbitAxis, transition.orbitAngle * k) ?? from.up)
            : from.up;
        this.up =
            transition.rollAngle === 0
                ? orbitedUp
                : (orbitedUp.rotate(direction, transition.rollAngle * k) ?? orbitedUp);
        if (t >= 1) {
            this.up = transition.to.up;
            this.transition = undefined;
        }
        this.updateCameraPosionTarget();
        return true;
    }

    private beginTransition(to: GingerCameraPose, duration?: number): void {
        if (duration === undefined || duration <= 0) {
            this.transition = undefined;
            this.commitPose(to);
            return;
        }
        const from = this.currentPose();
        const toDirection = eyeDirection(to);
        const orbit = upRotation(eyeDirection(from), toDirection);
        const orbitedUp = orbit.axis ? (from.up.rotate(orbit.axis, orbit.angle) ?? from.up) : from.up;
        this.transition = {
            from,
            to,
            orbitAxis: orbit.axis,
            orbitAngle: orbit.angle,
            rollAngle: signedAngle(toDirection, orbitedUp, to.up),
            elapsed: 0,
            duration,
        };
        // Installing the transition changes no pose yet; without a frame there is no `tick` to advance it.
        this.requestFrame?.();
    }

    private commitPose(pose: GingerCameraPose): void {
        this.position = pose.position;
        this.target = pose.target;
        this.up = pose.up;
        this.updateCameraPosionTarget();
    }

    private currentPose(): GingerCameraPose {
        return { position: this.position, target: this.target, up: this.up };
    }

    private settledPose(): GingerCameraPose {
        return this.transition?.to ?? this.currentPose();
    }

    pan(dx: number, dy: number): void {
        this.transition = undefined;
        const forward = this.direction();
        const right = forward.cross(this.up).normalize();
        if (!right) return;
        const up = right.cross(forward).normalize();
        if (!up) return;
        const ratio = PAN_SPEED_FACTOR * this.distance();
        const offset = right.multiply(-dx * ratio).add(up.multiply(dy * ratio));
        this.position = this.position.add(offset);
        this.target = this.target.add(offset);
        this.updateCameraPosionTarget();
    }

    async startRotate(x: number, y: number): Promise<void> {
        this.rotateCenter = this.probe?.selectionCenter();
        if (this.rotateCenter) return;
        this.rotateCenter = this.probe?.visualCenter(x, y);
    }

    setRotateCenterToSelected(): void {
        this.rotateCenter = this.probe?.selectionCenter();
    }

    rotate(dx: number, dy: number): void {
        this.transition = undefined;
        const center = this.rotateCenter ?? this.target;
        const right = this.basis().right;
        this.orbit(right, (-dy * (ROTATE_SPEED_FACTOR * Math.PI)) / 180, center);
        const yawAxis = Config.instance.orbitMode === "trackball" ? this.up : XYZ.unitZ;
        this.orbit(yawAxis, (-dx * (ROTATE_SPEED_FACTOR * Math.PI)) / 180, center);
        this.updateCameraPosionTarget();
    }

    private orbit(axis: XYZ, angle: number, center: XYZ): void {
        if (angle === 0) return;
        const position = this.position.sub(center).rotate(axis, angle);
        const target = this.target.sub(center).rotate(axis, angle);
        const up = this.up.rotate(axis, angle);
        if (!position || !target || !up) return;
        this.position = center.add(position);
        this.target = center.add(target);
        this.up = up;
    }

    zoom(x: number, y: number, delta: number): void {
        if (!Number.isFinite(delta)) return;
        this.transition = undefined;
        const vector = this.target.sub(this.position);
        const distance = vector.length();
        if (!(distance > 1e-9)) return;
        const scale = delta > 0 ? ZOOM_SPEED_FACTOR : -ZOOM_SPEED_FACTOR;
        const anchor = this.cursorOnTargetPlane(x, y);
        const target = this.target.add(this.target.sub(anchor).multiply(scale));
        const position = target.sub(vector.multiply(1 + scale));
        this.target = target;
        this.position = position;
        if (distance < MIN_CARME_TO_TARGET) {
            this.target = this.position.add(vector.normalize()!.multiply(MIN_CARME_TO_TARGET));
        }
        this.updateCameraPosionTarget();
    }

    private cursorOnTargetPlane(x: number, y: number): XYZ {
        const width = Math.max(this.viewportHeight * this.aspect, 1);
        const ray = this.rayAt(x, y, width, this.viewportHeight);
        const forward = this.direction();
        const denominator = ray.direction.dot(forward);
        if (Math.abs(denominator) < 1e-9) return this.target;
        const t = this.target.sub(ray.point).dot(forward) / denominator;
        return ray.point.add(ray.direction.multiply(t));
    }

    updateCameraPosionTarget(): void {
        // Same event Three emits after every zoom/pan/rotate; pixel-sized handles (`arrowHandle`,
        // `valueArrowStep`) and the viewport's perspective/orthographic button listen for it.
        const oldValue = this.cameraPosition;
        const distance = this.distance();
        this.near = Math.max(0.01, Math.min(distance / 1000, distance / 10));
        this.orthographicHeight = 2 * Math.max(distance, 1e-6) * this.tanHalfFov();
        this.onChange();
        this.emitPropertyChanged("cameraPosition", oldValue);
        this.requestFrame?.();
    }

    setAspect(aspect: number): void {
        if (Number.isFinite(aspect) && aspect > 0) this.aspect = aspect;
    }

    setViewportHeight(height: number): void {
        this.viewportHeight = height;
    }

    private viewportHeight = 1;

    rayAt(mx: number, my: number, width: number, height: number): Ray {
        const { forward, right, up } = this.basis();
        if (this.cameraType === "orthographic") {
            const x = ((mx / width) * 2 - 1) * this.aspect * this.orthographicHeight * 0.5;
            const y = (1 - (my / height) * 2) * this.orthographicHeight * 0.5;
            return new Ray({
                point: this.position.add(right.multiply(x)).add(up.multiply(y)),
                direction: forward,
            });
        }
        const x = ((mx / width) * 2 - 1) * this.aspect * this.tanHalfFov();
        const y = (1 - (my / height) * 2) * this.tanHalfFov();
        const direction = forward.add(right.multiply(x)).add(up.multiply(y));
        return new Ray({ point: this.position, direction });
    }

    rectFrustum(rect: ScreenRect, width: number, height: number): RectPlane[] {
        const { forward, right, up } = this.basis();
        const planes: RectPlane[] = [{ normal: forward, constant: -forward.dot(this.position) }];
        if (this.cameraType === "orthographic") {
            const halfHeight = this.orthographicHeight * 0.5;
            const halfWidth = this.aspect * halfHeight;
            const left = ((rect.minX / width) * 2 - 1) * halfWidth;
            const rightEdge = ((rect.maxX / width) * 2 - 1) * halfWidth;
            const top = (1 - (rect.minY / height) * 2) * halfHeight;
            const bottom = (1 - (rect.maxY / height) * 2) * halfHeight;
            planes.push(
                { normal: right, constant: -right.dot(this.position) - left },
                { normal: right.reverse(), constant: right.dot(this.position) + rightEdge },
                { normal: up, constant: -up.dot(this.position) - bottom },
                { normal: up.reverse(), constant: up.dot(this.position) + top },
            );
            return planes;
        }
        const horizontal = this.aspect * this.tanHalfFov();
        const vertical = this.tanHalfFov();
        const left = ((rect.minX / width) * 2 - 1) * horizontal;
        const rightEdge = ((rect.maxX / width) * 2 - 1) * horizontal;
        const top = (1 - (rect.minY / height) * 2) * vertical;
        const bottom = (1 - (rect.maxY / height) * 2) * vertical;
        for (const normal of [
            right.sub(forward.multiply(left)),
            forward.multiply(rightEdge).sub(right),
            up.sub(forward.multiply(bottom)),
            forward.multiply(top).sub(up),
        ]) {
            planes.push({ normal, constant: -normal.dot(this.position) });
        }
        return planes;
    }

    worldToScreen(point: XYZ, width: number, height: number): XY {
        const relative = point.sub(this.position);
        const { forward, right, up } = this.basis();
        if (this.cameraType === "orthographic") {
            const x = relative.dot(right) / (this.aspect * this.orthographicHeight * 0.5);
            const y = relative.dot(up) / (this.orthographicHeight * 0.5);
            return new XY({ x: ((x + 1) * width) / 2, y: ((1 - y) * height) / 2 });
        }
        const depth = relative.dot(forward);
        const x = relative.dot(right) / (depth * this.aspect * this.tanHalfFov());
        const y = relative.dot(up) / (depth * this.tanHalfFov());
        return new XY({ x: ((x + 1) * width) / 2, y: ((1 - y) * height) / 2 });
    }

    private basis(): { forward: XYZ; right: XYZ; up: XYZ } {
        const forward = this.direction();
        const fallback = Math.abs(forward.x) < 0.9 ? XYZ.unitX : XYZ.unitY;
        const right = forward.cross(this.up).normalize() ?? forward.cross(fallback).normalize() ?? XYZ.unitZ;
        const up = right.cross(forward).normalize() ?? fallback;
        return { forward, right, up };
    }

    direction(): XYZ {
        return this.target.sub(this.position).normalize() ?? XYZ.unitZ.reverse();
    }

    worldPerPixel(distance: number): number {
        if (this.cameraType === "orthographic") {
            return this.orthographicHeight / Math.max(this.viewportHeight, 1);
        }
        return (2 * Math.max(distance, 1e-6) * this.tanHalfFov()) / Math.max(this.viewportHeight, 1);
    }

    private tanHalfFov(): number {
        return Math.tan((this.fovDegrees * Math.PI) / 360);
    }

    private distance(): number {
        return this.position.distanceTo(this.target);
    }
}
