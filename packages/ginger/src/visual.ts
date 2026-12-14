// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    CAMERA_FLY_DURATION,
    Config,
    type IDocument,
    type IEventHandler,
    type IMeshExporter,
    type IView,
    type IVisual,
    type IVisualFactory,
    Navigation3D,
    type Plane,
    Result,
    type VisualNode,
} from "@chili3d/core";
import { GingerHighlighter } from "./highlighter";
import { GingerSharedContext } from "./sharedContext";
import { GingerView } from "./view";
import { GingerVisualContext } from "./visualContext";

class GingerMeshExporter implements IMeshExporter {
    exportToStl(_node: VisualNode[], _asciiMode: boolean) {
        return Result.err("Ginger M1a does not support STL export");
    }

    exportToPly(_node: VisualNode[], _asciiMode: boolean) {
        return Result.err("Ginger M1a does not support PLY export");
    }

    exportToObj(_node: VisualNode[]) {
        return Result.err("Ginger M1a does not support OBJ export");
    }
}

/// Renderer configuration handed in by the host application (previously read from URL query
/// parameters). Every field is optional; an absent or invalid value keeps the documented default.
export interface GingerRendererOptions {
    /// `"native"` selects the native v3 chunk-streaming path; absent means application residency.
    assemblyStreaming?: "native";
    /// Residency budget in bytes (finite, > 0); absent means 256 MiB.
    assemblyBudgetBytes?: number;
    /// `"incremental"` builds the v3 directory per part; absent means the batch writer.
    assemblyWriter?: "incremental";
    /// Mesh worker pool size (positive integer, clamped to the existing MAX_WORKER_POOL). Each of the
    /// two pools — assembly parts and OCC body pre-meshing — is created with this size, so the value
    /// bounds both pools rather than their sum.
    assemblyWorkers?: number;
    /// Directory cache entry/byte limits (positive integers); absent means the existing defaults.
    assemblyDirectoryCacheEntries?: number;
    assemblyDirectoryCacheBytes?: number;
    /// Draw each body as soon as the Worker pool has meshed it, instead of holding the first frame
    /// until every shape is done. Absent or `true` enables it; `false` restores the old blocking
    /// behaviour (the first frame waits for the whole batch).
    progressiveMesh?: boolean;
}

/// The middle-button bit of `PointerEvent.buttons`, matching Three's `MOUSE_MIDDLE`.
const MOUSE_MIDDLE = 4;
const DOUBLE_CLICK_MS = 500;

interface TouchPoint {
    x: number;
    y: number;
    primary: boolean;
}

function touchPoint(event: PointerEvent): TouchPoint {
    return { x: event.offsetX, y: event.offsetY, primary: event.isPrimary };
}

export class GingerViewHandler implements IEventHandler {
    private previous?: { x: number; y: number };
    private rotateReady?: Promise<void>;
    private lastDown?: number;
    private clearDownTimer?: ReturnType<typeof setTimeout>;
    private lastTouch = new Map<number, TouchPoint>();
    private currentTouch = new Map<number, TouchPoint>();
    /// Sketch and similar sessions turn off orbiting, matching Three's same-named switch.
    canRotate = true;
    isEnabled = true;

    pointerDown(view: IView, event: PointerEvent): void {
        if (event.pointerType !== "mouse") {
            this.lastTouch.set(event.pointerId, touchPoint(event));
            return;
        }
        if (event.buttons !== MOUSE_MIDDLE) return;
        this.clearTimer();
        if (this.lastDown !== undefined && this.lastDown + DOUBLE_CLICK_MS > Date.now()) {
            // Middle-button double-click: reframe on what Fit frames — the editing session's target, else the selection, else everything — same as Three.
            this.lastDown = undefined;
            view.cameraController.fitContent({ duration: CAMERA_FLY_DURATION });
            view.update();
            return;
        }
        const started = view.cameraController.startRotate(event.offsetX, event.offsetY);
        this.rotateReady = started ? Promise.resolve(started).catch(() => {}) : undefined;
        this.previous = { x: event.offsetX, y: event.offsetY };
        this.lastDown = Date.now();
    }

    pointerMove(view: IView, event: PointerEvent): void | Promise<void> {
        if (event.pointerType !== "mouse") {
            this.handleTouchMove(view, event);
            return;
        }
        if (!this.previous || event.buttons !== MOUSE_MIDDLE) return;
        const dx = event.offsetX - this.previous.x;
        const dy = event.offsetY - this.previous.y;
        this.previous = { x: event.offsetX, y: event.offsetY };
        // Any movement means this isn't the second click of a double-click.
        if (dx !== 0 || dy !== 0) this.lastDown = undefined;
        const key = Navigation3D.getKey(event);
        if (Navigation3D.navigationKeyMap().pan === key) {
            view.cameraController.pan(dx, dy);
        } else if (Navigation3D.navigationKeyMap().rotate === key && this.canRotate) {
            // The rotation center has to wait for picking to finish; like Three, chain this segment of the drag onto the same Promise.
            if (this.rotateReady) {
                return this.rotateReady
                    .then(() => {
                        view.cameraController.rotate(dx, dy);
                        view.update();
                    })
                    .catch(() => {});
            }
            view.cameraController.rotate(dx, dy);
        }
        view.update();
    }

    pointerUp(_view: IView, event: PointerEvent): void {
        if (event.pointerType === "mouse") {
            if (event.buttons === MOUSE_MIDDLE && this.lastDown !== undefined) {
                // Keep it for 500 ms after release so a second press can be recognized as a double-click.
                this.clearTimer();
                this.clearDownTimer = globalThis.setTimeout(() => {
                    this.lastDown = undefined;
                    this.clearDownTimer = undefined;
                }, DOUBLE_CLICK_MS);
            }
            this.clearGesture();
            return;
        }
        this.lastTouch.delete(event.pointerId);
        this.currentTouch.delete(event.pointerId);
    }

    pointerOut(_view: IView, event: PointerEvent): void {
        if (event.pointerType === "mouse") this.clearGesture();
        this.lastTouch.delete(event.pointerId);
        this.currentTouch.delete(event.pointerId);
    }

    pointerCancel(view: IView, event: PointerEvent): void {
        this.pointerOut(view, event);
    }

    mouseWheel(view: IView, event: WheelEvent): void {
        // Consistent with ThreeViewHandler: the Solidworks/Creo navigation styles reverse the wheel direction.
        const navigation = Config.instance.navigation3D;
        const delta = navigation === "Solidworks" || navigation === "Creo" ? -event.deltaY : event.deltaY;
        view.cameraController.zoom(event.offsetX, event.offsetY, delta);
        view.update();
    }

    keyDown(): void {}

    dispose(): void {
        this.clearTimer();
        this.clearGesture();
        this.lastTouch.clear();
        this.currentTouch.clear();
    }

    /// Touch gestures are the same as Three: when the two-finger center moves more than half the distance
    /// change, pan; otherwise zoom; three fingers rotate by the primary pointer's displacement. `currentTouch`
    /// keeps only the pointers that arrived this frame, and is swapped in after comparing against `lastTouch`
    /// on the next frame.
    private handleTouchMove(view: IView, event: PointerEvent): void {
        if (!this.currentTouch.has(event.pointerId)) {
            this.currentTouch.set(event.pointerId, touchPoint(event));
            return;
        }

        if (this.currentTouch.size === 3 && this.lastTouch.size === 3) {
            const offset = this.primaryTouchOffset();
            if (offset) view.cameraController.rotate(offset.dx, offset.dy);
        } else if (this.currentTouch.size === 2 && this.lastTouch.size === 2) {
            const last = this.centerAndDistance(this.lastTouch);
            const current = this.centerAndDistance(this.currentTouch);
            if (last && current) {
                const dcx = current.center.x - last.center.x;
                const dcy = current.center.y - last.center.y;
                const centerShift = Math.hypot(dcx, dcy);
                const distanceDelta = current.distance - last.distance;
                if (centerShift > Math.abs(distanceDelta) * 0.5) {
                    view.cameraController.pan(dcx, dcy);
                } else {
                    view.cameraController.zoom(current.center.x, current.center.y, -distanceDelta);
                }
            }
        }

        this.lastTouch = this.currentTouch;
        this.currentTouch = new Map();
        view.update();
    }

    private primaryTouchOffset(): { dx: number; dy: number } | undefined {
        let last: TouchPoint | undefined;
        let current: TouchPoint | undefined;
        for (const point of this.lastTouch.values()) {
            if (point.primary) last = point;
        }
        for (const point of this.currentTouch.values()) {
            if (point.primary) current = point;
        }
        if (!last || !current) return undefined;
        return { dx: current.x - last.x, dy: current.y - last.y };
    }

    private centerAndDistance(points: Map<number, TouchPoint>) {
        const values = points.values();
        const first = values.next().value;
        const second = values.next().value;
        if (!first || !second) return undefined;
        return {
            center: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
            distance: Math.hypot(first.x - second.x, first.y - second.y),
        };
    }

    /// Clears only the mouse gesture; touch out/cancel must not clear an in-progress double-click detection.
    private clearGesture(): void {
        this.previous = undefined;
        this.rotateReady = undefined;
    }

    private clearTimer(): void {
        if (this.clearDownTimer === undefined) return;
        globalThis.clearTimeout(this.clearDownTimer);
        this.clearDownTimer = undefined;
    }
}

export class GingerVisual implements IVisual {
    readonly context: GingerVisualContext;
    readonly highlighter: GingerHighlighter;
    readonly meshExporter = new GingerMeshExporter();
    readonly viewHandler = new GingerViewHandler();
    eventHandler: IEventHandler;
    private readonly shared: GingerSharedContext;

    constructor(
        readonly document: IDocument,
        readonly defaultEventHandler: IEventHandler,
        options: GingerRendererOptions = {},
    ) {
        this.context = new GingerVisualContext(document, options);
        this.highlighter = new GingerHighlighter(
            this.context.transient,
            () => this.context.touchTransient(),
            () => this.context.visuals(),
            (node, state) => this.context.setAnnotationState(node, state),
        );
        this.shared = new GingerSharedContext(this.context, this.highlighter);
        this.eventHandler = defaultEventHandler;
    }

    createView(name: string, workplane: Plane): IView {
        return new GingerView(this.document, name, workplane, this.context, this.shared);
    }

    update(): void {
        this.document.application.views.forEach((view) => {
            if (view.document === this.document) view.update();
        });
    }

    dispose(): void {
        this.shared.dispose();
        this.context.dispose();
        this.defaultEventHandler.dispose();
        this.eventHandler.dispose();
        this.viewHandler.dispose();
    }
}

export class GingerVisualFactory implements IVisualFactory {
    readonly kernelName = "ginger";

    constructor(
        readonly createEventHandler: (document: IDocument) => IEventHandler,
        private readonly options: GingerRendererOptions = {},
    ) {}

    create(document: IDocument): IVisual {
        return new GingerVisual(document, this.createEventHandler(document), this.options);
    }
}
