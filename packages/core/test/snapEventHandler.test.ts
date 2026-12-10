// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { rs } from "@rstest/core";
import {
    AsyncController,
    Config,
    type ObjectSnapType,
    ObjectSnapTypes,
    Observable,
    PubSub,
    ShapeTypes,
    XYZ,
} from "../src";
import { Plane, Ray } from "../src/math";
import type { ISnap, PointSnapData } from "../src/snap";
import { PointSnapEventHandler } from "../src/snap";
import { createHandlerMockView, createMockVisual, createPointerEvent, TestDocument } from "../test-utils";

// ============================================================================
// SnapEventHandler base class logic (tested via PointSnapEventHandler)
// ============================================================================

describe("SnapEventHandler — base class behaviour", () => {
    let document: TestDocument;
    let controller: AsyncController;

    beforeEach(() => {
        document = new TestDocument();
        controller = new AsyncController();
    });

    afterEach(() => {
        controller.dispose();
    });

    // --------------------------------------------------------------------------
    // State machine
    // --------------------------------------------------------------------------

    describe("state machine", () => {
        test("should start in idle state", async () => {
            const handler = new PointSnapEventHandler(document, controller, {});
            expect(handler.state).toBe("idle");
        });

        test("should transition to snapping on pointerMove", async () => {
            const handler = new PointSnapEventHandler(document, controller, {});
            const view = createHandlerMockView();
            await handler.pointerMove(view, createPointerEvent());
            expect(handler.state).toBe("snapping");
        });

        test("passes shape filter and includeHiddenVisuals to every shape detection", async () => {
            const detectShapes = rs.fn((..._args: unknown[]) => []);
            const filter = { allow: () => true };
            const handler = new PointSnapEventHandler(document, controller, {
                filter,
                includeHiddenVisuals: true,
            });

            await handler.pointerMove(createHandlerMockView({ detectShapes } as any), createPointerEvent());

            expect(detectShapes).toHaveBeenCalled();
            expect(detectShapes.mock.calls.every((call) => call[3] === filter)).toBe(true);
            expect(detectShapes.mock.calls.every((call) => call[5] === true)).toBe(true);
        });

        test("requests vertices only when vertex snapping is enabled", async () => {
            const previous = Config.instance.snapType;
            try {
                Config.instance.snapType = ObjectSnapTypes.endPoint;
                const withoutVertex = rs.fn((_shapeType: number) => []);
                await new PointSnapEventHandler(document, controller, {}).pointerMove(
                    createHandlerMockView({ detectShapes: withoutVertex } as any),
                    createPointerEvent(),
                );

                Config.instance.snapType = (ObjectSnapTypes.endPoint |
                    ObjectSnapTypes.vertex) as ObjectSnapType;
                const withVertex = rs.fn((_shapeType: number) => []);
                await new PointSnapEventHandler(document, controller, {}).pointerMove(
                    createHandlerMockView({ detectShapes: withVertex } as any),
                    createPointerEvent(),
                );

                // Reading a body's points builds its whole point mesh; a session that
                // cannot snap to a vertex must not pay for that.
                const withoutMask = withoutVertex.mock.calls[0][0] as number;
                expect(withoutMask & ShapeTypes.vertex).toBe(0);
                expect(withoutMask & ShapeTypes.edge).not.toBe(0);
                const withMask = withVertex.mock.calls[0][0] as number;
                expect(withMask & ShapeTypes.vertex).not.toBe(0);
            } finally {
                Config.instance.snapType = previous;
            }
        });

        test("should transition to completed on pointerDown with snapped point", async () => {
            const pointData: PointSnapData = {
                featurePoints: [
                    {
                        point: new XYZ({ x: -300, y: -100, z: 0 }),
                        prompt: "test",
                    },
                ],
            };
            const handler = new PointSnapEventHandler(document, controller, pointData);
            const view = createHandlerMockView();
            await handler.pointerMove(view, createPointerEvent());
            await handler.pointerDown(view, createPointerEvent({ button: 0 }));
            expect(handler.state).toBe("completed");
        });

        test("a press commits the snap under the press, not one a move made while its pick was pending", async () => {
            const handler = new PointSnapEventHandler(document, controller, {});
            const pointAtCursor: ISnap = {
                snap: (data) => ({
                    view: data.view,
                    type: "vertex",
                    point: new XYZ({ x: data.mx, y: data.my, z: 0 }),
                    shapes: [],
                }),
                removeDynamicObject: () => {},
                clear: () => {},
            };
            handler.snaps.length = 0;
            handler.snaps.push(pointAtCursor);

            let resolvePress!: (shapes: unknown[]) => void;
            let rounds = 0;
            const view = createHandlerMockView();
            (view as any).detectShapes = () => {
                rounds++;
                return rounds === 1
                    ? new Promise((resolve) => (resolvePress = resolve))
                    : Promise.resolve([]);
            };

            const down = handler.pointerDown(
                view,
                createPointerEvent({ button: 0, offsetX: 100, offsetY: 200 }),
            );
            // the pointer moves while the press's own snap round is still in the air
            await handler.pointerMove(view, createPointerEvent({ offsetX: 300, offsetY: 200 }));
            resolvePress([]);
            await down;

            expect(handler.snaped?.point?.x).toBeCloseTo(100, 5);
            expect(handler.snaped?.point?.y).toBeCloseTo(200, 5);
        });

        test("a superseded press does not keep re-running the snap round", async () => {
            const handler = new PointSnapEventHandler(document, controller, {});
            const pointAtCursor: ISnap = {
                snap: (data) => ({
                    view: data.view,
                    type: "vertex",
                    point: new XYZ({ x: data.mx, y: data.my, z: 0 }),
                    shapes: [],
                }),
                removeDynamicObject: () => {},
                clear: () => {},
            };
            handler.snaps.length = 0;
            handler.snaps.push(pointAtCursor);

            let rounds = 0;
            let resolveFirstPress!: (shapes: unknown[]) => void;
            const detectShapes = rs.fn((..._args: unknown[]) => {
                rounds++;
                return rounds === 1
                    ? new Promise((resolve) => (resolveFirstPress = resolve))
                    : Promise.resolve([]);
            });
            const view = createHandlerMockView({ detectShapes } as any);

            const toasts: string[] = [];
            const onToast = (message: string) => toasts.push(message);
            PubSub.default.sub("showToast", onToast);
            try {
                const first = handler.pointerDown(
                    view,
                    createPointerEvent({ button: 0, offsetX: 100, offsetY: 200 }),
                );
                // a second press begins while the first press's round is still in the air
                const second = handler.pointerDown(
                    view,
                    createPointerEvent({ button: 0, offsetX: 300, offsetY: 200 }),
                );
                resolveFirstPress([]);
                await Promise.all([first, second]);

                // Only the newer press may retry; the superseded one neither picks again nor
                // reports a miss, and the newer press owns the committed point.
                expect(detectShapes).toHaveBeenCalledTimes(2);
                expect(toasts).toHaveLength(0);
                expect(handler.snaped?.point?.x).toBeCloseTo(300, 5);
                expect(handler.state).toBe("completed");
            } finally {
                PubSub.default.remove("showToast", onToast);
            }
        });

        test("should transition to cancelled on Escape", async () => {
            const handler = new PointSnapEventHandler(document, controller, {});
            const view = createHandlerMockView();
            handler.keyDown(view, { key: "Escape" } as KeyboardEvent);
            expect(handler.state).toBe("cancelled");
        });

        test("should not re-trigger success when already completed", async () => {
            let successCount = 0;
            controller.onCompleted(() => {
                successCount++;
            });

            const pointData: PointSnapData = {
                featurePoints: [{ point: new XYZ({ x: -300, y: -100, z: 0 }), prompt: "test" }],
            };
            const handler = new PointSnapEventHandler(document, controller, pointData);
            const view = createHandlerMockView();
            await handler.pointerMove(view, createPointerEvent());
            await handler.pointerDown(view, createPointerEvent({ button: 0 }));
            // Second pointerDown should not re-trigger success
            await handler.pointerDown(view, createPointerEvent({ button: 0 }));
            expect(successCount).toBe(1);
        });

        test("should not re-trigger cancel when already cancelled", async () => {
            let cancelCount = 0;
            controller.onCancelled(() => {
                cancelCount++;
            });

            const handler = new PointSnapEventHandler(document, controller, {});
            const view = createHandlerMockView();
            handler.keyDown(view, { key: "Escape" } as KeyboardEvent);
            handler.keyDown(view, { key: "Escape" } as KeyboardEvent);
            expect(cancelCount).toBe(1);
        });

        test("dispose should set state to completed", async () => {
            const handler = new PointSnapEventHandler(document, controller, {});
            handler.dispose();
            expect(handler.state).toBe("completed");
        });

        test("should be cancelled when constructed with an already-cancelled controller", async () => {
            controller.cancel();
            const handler = new PointSnapEventHandler(document, controller, {});
            expect(handler.state).toBe("cancelled");
        });

        test("should stay cancelled without re-notifying when constructed after cancel", async () => {
            controller.cancel();
            let cancelCount = 0;
            controller.onCancelled(() => {
                cancelCount++;
            });
            new PointSnapEventHandler(document, controller, {});
            expect(cancelCount).toBe(1);
            expect(controller.result?.status).toBe("cancel");
        });
    });

    // --------------------------------------------------------------------------
    // Cancel via Enter/Space
    // --------------------------------------------------------------------------

    describe("keyDown cancel", () => {
        test("should cancel on Enter key", async () => {
            let cancelled = false;
            controller.onCancelled(() => {
                cancelled = true;
            });
            const handler = new PointSnapEventHandler(document, controller, {});
            const view = createHandlerMockView();
            handler.keyDown(view, {
                key: "Enter",
                preventDefault: () => {},
                stopImmediatePropagation: () => {},
            } as unknown as KeyboardEvent);
            expect(cancelled).toBe(true);
        });

        test("should cancel on Space key", async () => {
            let cancelled = false;
            controller.onCancelled(() => {
                cancelled = true;
            });
            const handler = new PointSnapEventHandler(document, controller, {});
            const view = createHandlerMockView();
            handler.keyDown(view, {
                key: " ",
                preventDefault: () => {},
                stopImmediatePropagation: () => {},
            } as unknown as KeyboardEvent);
            expect(cancelled).toBe(true);
        });
    });

    // --------------------------------------------------------------------------
    // Numeric input
    // --------------------------------------------------------------------------

    describe("numeric input", () => {
        test("should enter inputing state on digit key", async () => {
            const handler = new PointSnapEventHandler(document, controller, {
                dimension: 0b111,
                refPoint: () => XYZ.zero,
            });
            const view = createHandlerMockView();
            handler.keyDown(view, { key: "5" } as KeyboardEvent);
            expect(handler.state).toBe("inputing");
        });

        test("should enter inputing state on hash key", async () => {
            const handler = new PointSnapEventHandler(document, controller, {
                dimension: 0b111,
                refPoint: () => XYZ.zero,
            });
            const view = createHandlerMockView();
            handler.keyDown(view, { key: "#" } as KeyboardEvent);
            expect(handler.state).toBe("inputing");
        });

        test("should enter inputing state on minus key", async () => {
            const handler = new PointSnapEventHandler(document, controller, {
                dimension: 0b111,
                refPoint: () => XYZ.zero,
            });
            const view = createHandlerMockView();
            handler.keyDown(view, { key: "-" } as KeyboardEvent);
            expect(handler.state).toBe("inputing");
        });

        test("should not enter inputing state on letter key", async () => {
            const handler = new PointSnapEventHandler(document, controller, {
                dimension: 0b111,
                refPoint: () => XYZ.zero,
            });
            const view = createHandlerMockView();
            handler.keyDown(view, { key: "a" } as KeyboardEvent);
            expect(handler.state).toBe("idle");
        });
    });

    // --------------------------------------------------------------------------
    // Pointer events
    // --------------------------------------------------------------------------

    describe("pointer events", () => {
        test("should call showToast when pointerDown without snapped point", async () => {
            let toastMsg = "";
            PubSub.default.sub("showToast", (msg: string) => {
                toastMsg = msg;
            });

            const handler = new PointSnapEventHandler(document, controller, {});
            const view = createHandlerMockView({
                rayAt: () => new Ray({ point: new XYZ(1, 2, 3), direction: XYZ.unitX }),
            });
            await handler.pointerDown(view, createPointerEvent({ button: 0 }));
            expect(handler.snaped).toBeUndefined();
            expect(toastMsg).toBe("toast.snap.notFoundValidPoint");
        });

        test("should not trigger success on right button pointerDown", async () => {
            let succeeded = false;
            controller.onCompleted(() => {
                succeeded = true;
            });

            const handler = new PointSnapEventHandler(document, controller, {});
            const view = createHandlerMockView();
            await handler.pointerDown(view, createPointerEvent({ button: 2 }));
            expect(succeeded).toBe(false);
        });

        test("should trigger success on touch pointerUp", async () => {
            let succeeded = false;
            controller.onCompleted(() => {
                succeeded = true;
            });

            const pointData: PointSnapData = {
                featurePoints: [{ point: new XYZ({ x: -300, y: -100, z: 0 }), prompt: "test" }],
            };
            const handler = new PointSnapEventHandler(document, controller, pointData);
            const view = createHandlerMockView();
            await handler.pointerMove(view, createPointerEvent());
            await handler.pointerUp(view, createPointerEvent({ pointerType: "touch", isPrimary: true }));
            expect(succeeded).toBe(true);
        });

        test("pointerOut should clear snapped", async () => {
            const pointData: PointSnapData = {
                featurePoints: [{ point: new XYZ({ x: -300, y: -100, z: 0 }), prompt: "test" }],
            };
            const handler = new PointSnapEventHandler(document, controller, pointData);
            const view = createHandlerMockView();
            await handler.pointerMove(view, createPointerEvent());
            expect(handler.snaped).not.toBeNull();
            await handler.pointerOut(view, createPointerEvent());
            expect(handler.snaped).toBeUndefined();
        });

        test("mouseWheel should call view.update", async () => {
            let updated = false;
            const handler = new PointSnapEventHandler(document, controller, {});
            const view = createHandlerMockView({
                update: () => {
                    updated = true;
                },
            });
            handler.mouseWheel(view, { deltaY: 120 } as WheelEvent);
            expect(updated).toBe(true);
        });
    });

    // --------------------------------------------------------------------------
    // Feature point filtering
    // --------------------------------------------------------------------------

    describe("feature point filtering", () => {
        test("should skip feature points when when() returns false", async () => {
            // Point A with when: false, Point B with when: undefined → only B matches
            const pointData: PointSnapData = {
                featurePoints: [
                    {
                        point: new XYZ({ x: 100, y: 0, z: 0 }),
                        prompt: "skipped",
                        when: () => false,
                    },
                    {
                        point: new XYZ({ x: -300, y: -100, z: 0 }),
                        prompt: "selected",
                    },
                ],
            };

            const handler = new PointSnapEventHandler(document, controller, pointData);
            const view = createHandlerMockView();
            await handler.pointerMove(view, createPointerEvent());

            const snaped = handler.snaped;
            expect(snaped).not.toBeNull();
            expect(snaped!.info).toBe("selected");
        });

        test("should include feature points when when() returns true", async () => {
            const pointData: PointSnapData = {
                featurePoints: [
                    {
                        point: new XYZ({ x: -300, y: -100, z: 0 }),
                        prompt: "included",
                        when: () => true,
                    },
                ],
            };

            const handler = new PointSnapEventHandler(document, controller, pointData);
            const view = createHandlerMockView();
            await handler.pointerMove(view, createPointerEvent());

            expect(handler.snaped).not.toBeNull();
            expect(handler.snaped!.info).toBe("included");
        });
    });

    // --------------------------------------------------------------------------
    // onKeyDown callback
    // --------------------------------------------------------------------------

    describe("onKeyDown callback", () => {
        test("should call data.onKeyDown on key press", async () => {
            let callbackCalled = false;
            const pointData: PointSnapData = {
                onKeyDown: () => {
                    callbackCalled = true;
                },
            };
            const handler = new PointSnapEventHandler(document, controller, pointData);
            const view = createHandlerMockView();
            handler.keyDown(view, { key: "Tab" } as KeyboardEvent);
            expect(callbackCalled).toBe(true);
        });
    });

    // --------------------------------------------------------------------------
    // The preview following what it is made of
    // --------------------------------------------------------------------------

    describe("onPreviewReady", () => {
        const corner = { point: new XYZ({ x: -300, y: -100, z: 0 }), prompt: "corner" };

        /** What the preview is made of, as a command would be. */
        class Params extends Observable {
            private _text = "A";
            get text() {
                return this._text;
            }
            set text(value: string) {
                this.setProperty("text", value);
            }
        }

        /** What a command wires up: draw the preview again whenever its parameters change. */
        const following = (params: Params) => ({
            onPreviewReady: (redraw: () => void) => params.onPropertyChanged(redraw),
        });

        test("should draw the preview again at the point the pointer snapped to", async () => {
            const preview = rs.fn((_point: XYZ | undefined) => []);
            const params = new Params();
            const handler = new PointSnapEventHandler(document, controller, {
                featurePoints: [corner],
                preview,
                ...following(params),
            });
            await handler.pointerMove(createHandlerMockView({ document }), createPointerEvent());
            const snapped = preview.mock.calls.at(-1)?.[0];
            expect(snapped).not.toBeUndefined();

            const drawn = preview.mock.calls.length;
            params.text = "B";

            // The same point, drawn once more: what the preview is made of changed while the
            // pointer stood still.
            expect(preview.mock.calls.length).toBe(drawn + 1);
            expect(preview.mock.calls.at(-1)?.[0]).toBe(snapped);

            handler.dispose();
        });

        test("should redraw the viewport, not only ask for the preview", async () => {
            const update = rs.fn();
            const visual = createMockVisual();
            visual.update = update;
            const params = new Params();
            const handler = new PointSnapEventHandler(new TestDocument({ visual }), controller, {
                featurePoints: [corner],
                preview: () => [],
                ...following(params),
            });
            await handler.pointerMove(createHandlerMockView(), createPointerEvent());
            update.mockClear();

            params.text = "B";

            // Taking the old temp shapes away redraws as well; what matters is that the
            // viewport is redrawn at all, or the new preview is never seen.
            expect(update.mock.calls.length).toBeGreaterThan(0);

            handler.dispose();
        });

        test("should draw nothing once the step is over, even by a caller that kept it", async () => {
            const preview = rs.fn((_point: XYZ | undefined) => []);
            let kept: (() => void) | undefined;
            const handler = new PointSnapEventHandler(document, controller, {
                preview,
                onPreviewReady: (redraw) => {
                    kept = redraw;
                },
            });
            await handler.pointerMove(createHandlerMockView({ document }), createPointerEvent());
            const drawn = preview.mock.calls.length;
            handler.dispose();

            kept?.();

            // Drawing now would leave a temp shape in the viewport that the cleanup the step
            // already ran will not take away again.
            expect(preview.mock.calls.length).toBe(drawn);
        });
    });

    // --------------------------------------------------------------------------
    // Snap prompt formatting
    // --------------------------------------------------------------------------

    describe("snap prompt formatting", () => {
        test("should format prompt from data.prompt callback", async () => {
            const pointData: PointSnapData = {
                prompt: () => "custom prompt",
            };
            const handler = new PointSnapEventHandler(document, controller, pointData);
            const view = createHandlerMockView();

            const result = handler["formatSnapPrompt"]({
                view,
                point: XYZ.zero,
                shapes: [],
                type: "vertex",
                info: "test info",
            });

            expect(result).not.toBeNull();
            expect(typeof result).toBe("object");
            expect(result).toHaveProperty("msg");
            expect((result as { msg: string }).msg).toContain("custom prompt");
        });

        test("should include distance in prompt when no custom prompt", async () => {
            const handler = new PointSnapEventHandler(document, controller, {});
            const view = createHandlerMockView();

            const result = handler["formatSnapPrompt"]({
                view,
                point: XYZ.zero,
                shapes: [],
                type: "vertex",
                info: "test info",
                distance: 42.5,
            });

            expect(result).not.toBeNull();
            expect(typeof result).toBe("object");
            expect(result).toHaveProperty("msg");
            expect((result as { msg: string }).msg).toContain("42.50");
        });
    });

    // --------------------------------------------------------------------------
    // isEnabled
    // --------------------------------------------------------------------------

    describe("isEnabled", () => {
        test("should be enabled by default", async () => {
            const handler = new PointSnapEventHandler(document, controller, {});
            expect(handler.isEnabled).toBe(true);
        });
    });
});
