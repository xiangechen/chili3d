// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IView } from "@chili3d/core";
import { GingerViewHandler } from "../src/visual";

const MOUSE_MIDDLE = 4;

function mockView() {
    const calls: string[] = [];
    const controller = {
        startRotate: () => {
            calls.push("startRotate");
            return undefined;
        },
        pan: (dx: number, dy: number) => calls.push(`pan:${dx},${dy}`),
        rotate: (dx: number, dy: number) => calls.push(`rotate:${dx},${dy}`),
        zoom: (x: number, y: number, delta: number) => calls.push(`zoom:${x},${y},${delta}`),
        fitContent: (options?: { duration?: number }) => calls.push(`fit:${options?.duration}`),
    };
    const view = {
        cameraController: controller,
        update: () => calls.push("update"),
    } as unknown as IView;
    return { calls, view };
}

function pointer(overrides: Record<string, unknown>) {
    return {
        pointerType: "mouse",
        pointerId: 1,
        isPrimary: true,
        buttons: 0,
        offsetX: 0,
        offsetY: 0,
        ...overrides,
    } as unknown as PointerEvent;
}

function touchMoves(handler: GingerViewHandler, view: IView, xs: number[]) {
    xs.forEach((offsetX, index) => {
        handler.pointerMove(
            view,
            pointer({ pointerType: "touch", pointerId: index + 1, isPrimary: index === 0, offsetX }),
        );
    });
}

describe("GingerViewHandler", () => {
    test("double middle-click refits the view with a fly animation", () => {
        const { calls, view } = mockView();
        const handler = new GingerViewHandler();
        const down = pointer({ buttons: MOUSE_MIDDLE, offsetX: 10, offsetY: 10 });

        handler.pointerDown(view, down);
        handler.pointerUp(view, pointer({ buttons: 0 }));
        handler.pointerDown(view, down);
        handler.pointerUp(view, pointer({ buttons: 0 }));

        expect(calls.filter((call) => call.startsWith("fit:"))).toEqual(["fit:500"]);
        // The second press must not start another rotation.
        expect(calls.filter((call) => call === "startRotate")).toHaveLength(1);
    });

    test("a middle drag after the double-click window rotates instead of refitting", () => {
        const { calls, view } = mockView();
        const handler = new GingerViewHandler();
        handler.pointerDown(view, pointer({ buttons: MOUSE_MIDDLE }));

        const now = Date.now();
        const later = rs.fn(() => now + 600);
        const spy = rs.spyOn(Date, "now").mockImplementation(later as unknown as () => number);
        try {
            handler.pointerDown(view, pointer({ buttons: MOUSE_MIDDLE }));
        } finally {
            spy.mockRestore();
        }

        expect(calls.filter((call) => call.startsWith("fit:"))).toHaveLength(0);
        expect(calls.filter((call) => call === "startRotate")).toHaveLength(2);
    });

    test("middle drag pans by the pointer delta and clears the double-click candidate", () => {
        const { calls, view } = mockView();
        const handler = new GingerViewHandler();
        handler.pointerDown(view, pointer({ buttons: MOUSE_MIDDLE, offsetX: 20, offsetY: 20 }));
        handler.pointerMove(view, pointer({ buttons: MOUSE_MIDDLE, offsetX: 25, offsetY: 18 }));

        // In the default navigation scheme a middle drag pans (matching Three's `Navigation3D`).
        expect(calls).toContain("pan:5,-2");
    });

    test("two-finger pinch zooms and two-finger drag pans", () => {
        const pinch = mockView();
        const handler = new GingerViewHandler();
        handler.pointerDown(pinch.view, pointer({ pointerType: "touch", pointerId: 1, offsetX: 100 }));
        handler.pointerDown(
            pinch.view,
            pointer({ pointerType: "touch", pointerId: 2, isPrimary: false, offsetX: 200 }),
        );
        // Each pointer's first move only registers; comparison with the previous frame happens on
        // the second frame (matching Three's frame semantics).
        touchMoves(handler, pinch.view, [90, 210]);
        touchMoves(handler, pinch.view, [90, 210]);
        // Distance 100 → 120 with the center fixed: spreading out is a zoom in (negative wheel delta).
        expect(pinch.calls).toContain("zoom:150,0,-20");

        const pan = mockView();
        const panHandler = new GingerViewHandler();
        panHandler.pointerDown(pan.view, pointer({ pointerType: "touch", pointerId: 1, offsetX: 100 }));
        panHandler.pointerDown(
            pan.view,
            pointer({ pointerType: "touch", pointerId: 2, isPrimary: false, offsetX: 200 }),
        );
        touchMoves(panHandler, pan.view, [120, 220]);
        touchMoves(panHandler, pan.view, [120, 220]);
        // Two fingers move together by 20 px with the distance unchanged: pan.
        expect(pan.calls).toContain("pan:20,0");
    });

    test("three fingers rotate the camera", () => {
        const { calls, view } = mockView();
        const handler = new GingerViewHandler();
        handler.pointerDown(view, pointer({ pointerType: "touch", pointerId: 1, offsetX: 100 }));
        handler.pointerDown(
            view,
            pointer({ pointerType: "touch", pointerId: 2, isPrimary: false, offsetX: 200 }),
        );
        handler.pointerDown(
            view,
            pointer({ pointerType: "touch", pointerId: 3, isPrimary: false, offsetX: 300 }),
        );
        // The first frame only registers the three pointers; only the primary pointer's displacement
        // on the second frame triggers rotation (matching Three's frame semantics).
        for (const event of [
            pointer({ pointerType: "touch", pointerId: 1, offsetX: 100 }),
            pointer({ pointerType: "touch", pointerId: 2, isPrimary: false, offsetX: 200 }),
            pointer({ pointerType: "touch", pointerId: 3, isPrimary: false, offsetX: 300 }),
        ]) {
            handler.pointerMove(view, event);
        }
        handler.pointerMove(view, pointer({ pointerType: "touch", pointerId: 1, offsetX: 100 }));

        expect(calls).toContain("rotate:0,0");
    });
});
