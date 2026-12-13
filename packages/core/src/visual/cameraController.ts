// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IDisposable, IPropertyChanged } from "../foundation";
import type { XYZ, XYZLike } from "../math";
import type { INode } from "../model";

export type CameraType = "perspective" | "orthographic";

/** The duration a view-changing fly-to takes, in milliseconds. */
export const CAMERA_FLY_DURATION = 500;

export interface CameraTransitionOptions {
    /** Milliseconds to reach the pose; 0 or omitted puts the camera there at once. */
    duration?: number;
    /**
     * Nodes to frame instead of what `scope` would pick. A caller that knows its target
     * passes it here — a card that reveals the node it names, a capture that must be
     * comparable. A non-empty list wins under every scope; otherwise "auto" consults the
     * document's `editingNodes` and then the selection, while "all" and "selection" want
     * exactly what they say. An empty list names no target and is treated as not specified.
     * Only `fitContent` reads it.
     */
    nodes?: readonly INode[];
    /**
     * What `fitContent` frames. "auto" (default) frames the editing session's nodes (the
     * document's `editingNodes`) or the selection when there is one and the whole scene
     * otherwise; "all" ignores both; "selection" frames only the selection, falling back to
     * everything when nothing is selected.
     */
    scope?: "auto" | "all" | "selection";
    /**
     * Width/height ratio to fit for, when the frame about to be captured is not the viewport's
     * shape. Without it, a portrait capture taken from a landscape viewport is cropped.
     */
    aspect?: number;
}

export interface ICameraController extends IPropertyChanged, IDisposable {
    readonly cameraPosition: XYZ;
    readonly cameraTarget: XYZ;
    readonly cameraUp: XYZ;

    cameraType: CameraType;
    fitContent(options?: CameraTransitionOptions): void;
    lookAt(eye: XYZLike, target: XYZLike, up: XYZLike, options?: CameraTransitionOptions): void;
    /**
     * Finish any fly-to immediately, landing on the pose it was heading to. A capture has to
     * restore a settled pose; the transition's intermediate pose is not one the user asked for.
     */
    settle?(): void;
    pan(dx: number, dy: number): void;
    startRotate(x: number, y: number): void | Promise<void>;
    rotate(dx: number, dy: number): void;
    zoom(x: number, y: number, delta: number): void;
    updateCameraPosionTarget(): void;
}
