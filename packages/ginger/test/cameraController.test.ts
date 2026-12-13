// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { XYZ } from "@chili3d/core";
import { GingerCameraController } from "../src/cameraController";

describe("GingerCameraController", () => {
    test("starts from the same pose as the Three camera controller", () => {
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
        );
        // Three's `CameraController` looks at the origin from (1500, 1500, 1500), and
        // `Camera.DEFAULT_UP` is set to +Z with FOV 50.
        expect(camera.cameraPosition.isEqualTo({ x: 1500, y: 1500, z: 1500 })).toBe(true);
        expect(camera.cameraTarget.isEqualTo(XYZ.zero)).toBe(true);
        expect(camera.cameraUp.isEqualTo(XYZ.unitZ)).toBe(true);
        expect(camera.fovDegrees).toBe(50);
    });

    test("uses Z-up for projection and center rays", () => {
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
        );
        camera.lookAt({ x: 0, y: -10, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.setAspect(1);

        expect(camera.worldToScreen(XYZ.unitX, 200, 100).x).toBeGreaterThan(100);
        expect(camera.worldToScreen(XYZ.unitZ, 200, 100).y).toBeLessThan(50);
        expect(camera.worldToScreen(XYZ.zero, 200, 100).x).toBeCloseTo(100);
        expect(camera.worldToScreen(XYZ.zero, 200, 100).y).toBeCloseTo(50);
        const ray = camera.rayAt(100, 50, 200, 100);
        expect(ray.direction.y).toBeCloseTo(1);
        expect(ray.direction.x).toBeCloseTo(0);
        expect(ray.direction.z).toBeCloseTo(0);
    });

    test("rejects a parallel up vector before changing the camera", () => {
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
        );
        camera.lookAt({ x: 0, y: -10, z: 0 }, XYZ.zero, XYZ.unitZ);
        const position = camera.cameraPosition;

        expect(() => camera.lookAt(XYZ.zero, { x: 0, y: 0, z: 10 }, XYZ.unitZ)).toThrow(
            "Camera up is parallel to the view direction",
        );
        expect(camera.cameraPosition.isEqualTo(position)).toBe(true);
        expect(camera.worldToScreen(XYZ.zero, 200, 100).x).toBeCloseTo(100);
        expect(camera.rayAt(100, 50, 200, 100).direction.y).toBeCloseTo(1);
    });

    test("projection and rays stay finite if up is parallel to the view", () => {
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
        );
        camera.lookAt({ x: 0, y: -10, z: 0 }, XYZ.zero, XYZ.unitZ);
        // White-box construction of a degenerate state: direct pose writes from external code
        // must neither throw nor produce NaN.
        const state = camera as unknown as { position: XYZ; target: XYZ; up: XYZ };
        state.position = new XYZ(0, 0, 10);
        state.target = XYZ.zero;
        state.up = XYZ.unitZ;
        camera.setAspect(1);

        const screen = camera.worldToScreen(XYZ.unitX, 200, 100);
        expect(Number.isFinite(screen.x)).toBe(true);
        expect(Number.isFinite(screen.y)).toBe(true);
        const ray = camera.rayAt(100, 50, 200, 100);
        expect(Number.isFinite(ray.direction.x)).toBe(true);
        expect(Number.isFinite(ray.direction.y)).toBe(true);
        expect(Number.isFinite(ray.direction.z)).toBe(true);
    });

    test("orthographic rays and projection share one scale", () => {
        const camera = new GingerCameraController(
            () => {},
            () => ({ center: XYZ.zero, radius: 2 }),
        );
        camera.lookAt({ x: 0, y: 0, z: 10 }, XYZ.zero, { x: 0, y: 1, z: 0 });
        camera.cameraType = "orthographic";
        camera.setAspect(1);
        camera.setViewportHeight(100);
        camera.fitContent();
        // Same as Three: framing distance = radius / sin(fov/2),
        // orthographic height = 2 × distance × tan(fov/2).
        const distance = 2 / Math.sin((25 * Math.PI) / 180);
        const height = 2 * distance * Math.tan((25 * Math.PI) / 180);
        expect(camera.cameraPosition.distanceTo(camera.cameraTarget)).toBeCloseTo(distance);
        expect(camera.orthographicWorldHeight).toBeCloseTo(height);

        const near = camera.worldToScreen(new XYZ(1, 0, 0), 200, 100);
        const far = camera.worldToScreen(new XYZ(1, 0, -5), 200, 100);
        expect(near.x).toBeCloseTo(far.x);
        expect(near.y).toBeCloseTo(far.y);
        const ray = camera.rayAt(50, 50, 200, 100);
        expect(ray.direction.isEqualTo(camera.direction())).toBe(true);
        const originScreen = camera.worldToScreen(ray.point, 200, 100);
        expect(originScreen.x).toBeCloseTo(50);
        expect(originScreen.y).toBeCloseTo(50);
        expect(camera.worldPerPixel(10)).toBeCloseTo(height / 100);

        const before = camera.orthographicWorldHeight;
        camera.zoom(50, 50, -5);
        // Same as Three: a view distance below MIN_CARME_TO_TARGET(50) is pinned to 50, and the
        // orthographic height is recomputed accordingly.
        expect(before).toBeLessThan(2 * 50 * Math.tan((25 * Math.PI) / 180));
        expect(camera.cameraPosition.distanceTo(camera.cameraTarget)).toBeCloseTo(50);
        expect(camera.orthographicWorldHeight).toBeCloseTo(2 * 50 * Math.tan((25 * Math.PI) / 180));
    });

    test("pan follows Three's per-pixel rate", () => {
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
        );
        camera.lookAt({ x: 0, y: -10, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.setViewportHeight(100);
        camera.pan(10, 0);
        // Three's pan: 0.002 × view distance per pixel, negated along the screen's right direction.
        expect(camera.cameraTarget.x).toBeCloseTo(-0.2);
        expect(camera.cameraTarget.y).toBeCloseTo(0);
        expect(camera.cameraPosition.x).toBeCloseTo(-0.2);
    });

    test("rotate orbits the picked center and tips the up vector", () => {
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
        );
        camera.lookAt({ x: 0, y: -10, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.setViewportHeight(100);
        camera.rotate(20, 10);
        // Once pitch takes part, up is no longer fixed to world Z, but it stays a unit vector
        // and the view distance is unchanged.
        expect(camera.cameraUp.isEqualTo(XYZ.unitZ)).toBe(false);
        expect(camera.cameraUp.length()).toBeCloseTo(1);
        expect(camera.cameraPosition.distanceTo(camera.cameraTarget)).toBeCloseTo(10);
    });

    test("rotate uses the selected center instead of the target", () => {
        const center = new XYZ(5, 0, 0);
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
            {
                visualCenter: () => undefined,
                selectionCenter: () => center,
            },
        );
        camera.lookAt({ x: 0, y: -10, z: 0 }, XYZ.zero, { x: 0, y: 0, z: 1 });
        camera.setViewportHeight(100);
        const distance = camera.cameraPosition.distanceTo(center);
        camera.startRotate(0, 0);
        camera.rotate(30, 0);
        expect(camera.cameraPosition.distanceTo(center)).toBeCloseTo(distance);
        expect(camera.cameraPosition.distanceTo(camera.cameraTarget)).toBeCloseTo(10);
    });

    test("zoom keeps the point under the cursor anchored", () => {
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
        );
        camera.lookAt({ x: 0, y: -200, z: 0 }, XYZ.zero, { x: 0, y: 0, z: 1 });
        camera.setAspect(2);
        camera.setViewportHeight(100);
        const [x, y] = [150, 40];
        const ray = camera.rayAt(x, y, 200, 100);
        const forward = camera.direction();
        const t = camera.cameraTarget.sub(ray.point).dot(forward) / ray.direction.dot(forward);
        const anchor = ray.point.add(ray.direction.multiply(t));
        camera.zoom(x, y, -5);
        const screen = camera.worldToScreen(anchor, 200, 100);
        expect(screen.x).toBeCloseTo(x, 6);
        expect(screen.y).toBeCloseTo(y, 6);
        expect(camera.cameraPosition.distanceTo(camera.cameraTarget)).toBeLessThan(200);
    });

    test("each wheel notch scales the distance by the same factor as Three", () => {
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
        );
        camera.lookAt({ x: 0, y: -200, z: 0 }, XYZ.zero, { x: 0, y: 0, z: 1 });
        camera.setViewportHeight(100);
        camera.setAspect(1);
        camera.zoom(50, 50, 5);
        // Three's measured behavior is a fixed 0.1 per notch (its hit-distance branch cannot see
        // objects inside a Group).
        expect(camera.cameraPosition.distanceTo(camera.cameraTarget)).toBeCloseTo(220);
        camera.zoom(50, 50, -5);
        expect(camera.cameraPosition.distanceTo(camera.cameraTarget)).toBeCloseTo(198);
    });

    test("eases a timed lookAt instead of jumping", () => {
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
        );
        camera.lookAt({ x: 0, y: -10, z: 0 }, XYZ.zero, XYZ.unitZ);
        camera.lookAt({ x: 10, y: 0, z: 0 }, XYZ.zero, { x: 0, y: 1, z: 0 }, { duration: 400 });
        // A call with duration only sets up the animation: the pose stays as-is until advanced.
        expect(camera.cameraPosition.isEqualTo({ x: 0, y: -10, z: 0 })).toBe(true);
        expect(camera.tick(0)).toBe(true);
        expect(camera.tick(100)).toBe(true);
        const mid = camera.cameraPosition;
        expect(mid.isEqualTo({ x: 0, y: -10, z: 0 })).toBe(false);
        expect(mid.isEqualTo({ x: 10, y: 0, z: 0 })).toBe(false);
        expect(camera.cameraUp.length()).toBeCloseTo(1);
        let moving = true;
        for (let frame = 0; frame < 20 && moving; frame++) moving = camera.tick(100);
        expect(camera.cameraPosition.isEqualTo({ x: 10, y: 0, z: 0 })).toBe(true);
        expect(camera.cameraUp.isEqualTo({ x: 0, y: 1, z: 0 })).toBe(true);
    });

    test("a flight from behind the target keeps the eye off it", () => {
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
        );
        camera.lookAt({ x: 0, y: -10, z: 0 }, XYZ.zero, XYZ.unitZ);
        // The sketch editor enters from behind the picked plane, so the eye has to cross to its far
        // side while the target stays put — the straight line between the two runs through it.
        camera.lookAt({ x: 0, y: 10, z: 0 }, XYZ.zero, XYZ.unitZ, { duration: 400 });
        const distances: number[] = [];
        let moving = true;
        for (let frame = 0; frame < 20 && moving; frame++) {
            moving = camera.tick(50);
            distances.push(camera.cameraPosition.distanceTo(camera.cameraTarget));
        }
        for (const distance of distances) expect(distance).toBeGreaterThan(1e-3);
        expect(camera.cameraPosition.isEqualTo({ x: 0, y: 10, z: 0 })).toBe(true);
        expect(camera.cameraUp.isEqualTo(XYZ.unitZ)).toBe(true);
    });

    test("a flight that flips both the view and the up keeps them perpendicular", () => {
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
        );
        // The gizmo's bottom view looks along +Z with up −Y; a sketch on the XY datum asks for the
        // opposite eye and up. Interpolated separately, up crosses the view direction at mid-flight
        // and the engine refuses the pose.
        camera.lookAt({ x: 0, y: 0, z: -10 }, XYZ.zero, { x: 0, y: -1, z: 0 });
        camera.lookAt({ x: 0, y: 0, z: 10 }, XYZ.zero, { x: 0, y: 1, z: 0 }, { duration: 400 });
        let moving = true;
        while (moving) {
            moving = camera.tick(50);
            const forward = camera.cameraTarget.sub(camera.cameraPosition).normalize();
            expect(forward).toBeDefined();
            if (!forward) return;
            expect(Math.abs(forward.dot(camera.cameraUp))).toBeLessThan(1e-6);
            expect(camera.cameraPosition.distanceTo(camera.cameraTarget)).toBeGreaterThan(1e-3);
        }
        expect(camera.cameraPosition.isEqualTo({ x: 0, y: 0, z: 10 })).toBe(true);
        expect(camera.cameraUp.isEqualTo({ x: 0, y: 1, z: 0 })).toBe(true);
    });

    test("settle lands on the destination and a gesture cancels the flight", () => {
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
        );
        camera.lookAt({ x: 0, y: -10, z: 0 }, XYZ.zero, XYZ.unitZ);
        camera.lookAt({ x: 10, y: 0, z: 0 }, XYZ.zero, XYZ.unitZ, { duration: 400 });
        camera.tick(100);
        camera.settle();
        expect(camera.cameraPosition.isEqualTo({ x: 10, y: 0, z: 0 })).toBe(true);
        expect(camera.tick(100)).toBe(false);

        camera.lookAt({ x: 0, y: -10, z: 0 }, XYZ.zero, XYZ.unitZ, { duration: 400 });
        camera.tick(100);
        camera.pan(1, 0);
        expect(camera.tick(100)).toBe(false);
    });

    test("an empty fit frames Three's empty size instead of landing on the target", () => {
        // Entering a new (still empty) sketch fits a zero-sized box; framing that at zero would put
        // the eye on the target, and the engine refuses a camera whose target and up degenerate.
        const camera = new GingerCameraController(
            () => {},
            () => ({ center: XYZ.zero, radius: 0 }),
        );
        camera.setAspect(1);
        camera.setViewportHeight(100);
        camera.lookAt({ x: 0, y: -500, z: 0 }, XYZ.zero, XYZ.unitZ);
        camera.fitContent();
        const distance = 800 / Math.sin((25 * Math.PI) / 180);
        expect(camera.cameraPosition.distanceTo(camera.cameraTarget)).toBeCloseTo(distance);
    });

    test("emits cameraPosition after zoom, pan, lookAt and fitContent", () => {
        const camera = new GingerCameraController(
            () => {},
            () => ({ center: XYZ.zero, radius: 10 }),
        );
        const events: string[] = [];
        camera.onPropertyChanged((property) => events.push(String(property)));
        camera.setAspect(1);
        camera.setViewportHeight(100);
        camera.lookAt({ x: 0, y: -200, z: 0 }, XYZ.zero, XYZ.unitZ);
        camera.zoom(50, 50, -5);
        camera.pan(10, 0);
        camera.fitContent();
        camera.lookAt({ x: 0, y: -10, z: 0 }, XYZ.zero, XYZ.unitZ);

        // Pixel-sized handles (`arrowHandle`, `valueArrowStep`) and sketch annotations only listen for
        // this event; without it they stay at the old scale/position.
        expect(events).toHaveLength(5);
        expect(events.every((property) => property === "cameraPosition")).toBe(true);
    });

    test("emits cameraType with the previous value, like Three's setter", () => {
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
        );
        const typeEvents: unknown[][] = [];
        camera.onPropertyChanged((property, _source, oldValue) => {
            if (property === "cameraType") typeEvents.push([oldValue]);
        });
        camera.setAspect(1);
        camera.setViewportHeight(100);

        camera.cameraType = "orthographic";
        expect(typeEvents).toEqual([["perspective"]]);
        // Setting the same type again emits nothing.
        camera.cameraType = "orthographic";
        expect(typeEvents).toHaveLength(1);
    });

    test("a timed flight requests a frame even when the caller never calls update()", () => {
        const requestFrame = rs.fn(() => {});
        const camera = new GingerCameraController(
            () => {},
            () => ({ center: XYZ.zero, radius: 10 }),
            undefined,
            requestFrame,
        );
        camera.setAspect(1);
        camera.setViewportHeight(100);
        camera.lookAt({ x: 0, y: -10, z: 0 }, XYZ.zero, XYZ.unitZ);
        requestFrame.mockClear();

        camera.lookAt({ x: 10, y: 0, z: 0 }, XYZ.zero, XYZ.unitZ, { duration: 400 });
        // Installing the transition changes no pose; only a frame advances `tick`.
        expect(requestFrame).toHaveBeenCalledTimes(1);
        camera.tick(100);
        expect(requestFrame).toHaveBeenCalledTimes(2);

        camera.fitContent({ duration: 400 });
        expect(requestFrame).toHaveBeenCalledTimes(3);
    });

    test.each(["perspective", "orthographic"] as const)(
        "%s rectangle frustum keeps its center and rejects side and behind-camera points",
        (cameraType) => {
            const camera = new GingerCameraController(
                () => {},
                () => undefined,
            );
            camera.lookAt({ x: 10, y: -20, z: 30 }, XYZ.zero, XYZ.unitZ);
            camera.cameraType = cameraType;
            camera.setAspect(2);
            const rect = { minX: 40, minY: 20, maxX: 160, maxY: 80 };
            const planes = camera.rectFrustum(rect, 200, 100);
            const at = (x: number, y: number, depth: number) => {
                const ray = camera.rayAt(x, y, 200, 100);
                return ray.point.add(ray.direction.multiply(depth));
            };
            const distances = (point: XYZ) => planes.map((plane) => plane.normal.dot(point) + plane.constant);

            expect(Math.min(...distances(at(100, 50, 20)))).toBeGreaterThanOrEqual(0);
            expect(distances(at(190, 90, 20)).some((distance) => distance < 0)).toBe(true);
            expect(distances(at(100, 50, -1))[0]).toBeLessThan(0);
        },
    );

    test("worldToScreen mirrors a point behind the camera, as Three's projection does", () => {
        const camera = new GingerCameraController(
            () => {},
            () => undefined,
        );
        camera.lookAt({ x: 0, y: 0, z: 10 }, XYZ.zero, { x: 0, y: 1, z: 0 });
        camera.setAspect(1);

        const inFront = camera.worldToScreen(new XYZ(1, 0, 9), 200, 100);
        const behind = camera.worldToScreen(new XYZ(1, 0, 20), 200, 100);
        // A negative view depth flips the projected x, exactly like `Vector3.project` (which divides by
        // the homogeneous w, negative behind the eye).
        expect(inFront.x).toBeGreaterThan(100);
        expect(behind.x).toBeLessThan(100);
        expect(inFront.y).toBeCloseTo(50);
        expect(behind.y).toBeCloseTo(50);
    });
});
