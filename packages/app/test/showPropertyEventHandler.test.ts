// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    ArrayRecord,
    DimensionAnnotation,
    type IDocument,
    type IHistoryRecord,
    type INode,
    type ISelection,
    type IView,
    type IVisualObject,
    type MouseAndDetected,
    type ObjectSnap,
    PubSub,
    type ShapeType,
    ShapeTypes,
    type Signal,
    type VisualShapeData,
    XYZ,
} from "@chili3d/core";
import { createMockDocument, createMockView } from "@chili3d/core/test-utils";
import { afterEach, beforeEach, describe, expect, rs, test } from "@rstest/core";
import { ShowPropertyEventHandler } from "../src/showPropertyEventHandler";

describe("ShowPropertyEventHandler", () => {
    let document: IDocument;
    let listeners: ((selected: INode[]) => void)[];
    let collectedEvents: { event: string; args: any[] }[];
    let handler: ShowPropertyEventHandler;

    beforeEach(() => {
        listeners = [];
        collectedEvents = [];

        // Collect events via subscription
        const cb = (...args: any[]) => {
            collectedEvents.push({ event: "showProperties", args });
        };
        PubSub.default.sub("showProperties", cb);

        const onNodeChangedSignal: Signal<(selected: INode[]) => void> = {
            sub: (listener: (selected: INode[]) => void) => {
                listeners.push(listener);
            },
            remove: (listener: (selected: INode[]) => void) => {
                listeners = listeners.filter((l) => l !== listener);
            },
            emit: (..._args: any[]) => {},
            dispose: () => {
                listeners = [];
            },
        } as unknown as Signal<(selected: INode[]) => void>;

        document = {
            id: "test-doc",
            name: "test",
            selection: {
                onNodeChanged: onNodeChangedSignal,
            } as unknown as ISelection,
            visual: {
                update: () => {},
                eventHandler: {
                    isEnabled: true,
                    pointerMove: () => {},
                    pointerDown: () => {},
                    pointerUp: () => {},
                    keyDown: () => {},
                    dispose: () => {},
                },
                context: {} as any,
                highlighter: {} as any,
                meshExporter: {} as any,
                viewHandler: {} as any,
                defaultEventHandler: {} as any,
                createView: () => ({}) as any,
                dispose: () => {},
                document: undefined as unknown as IDocument,
            },
        } as unknown as IDocument;

        (document.visual as any).document = document;

        handler = new ShowPropertyEventHandler(document);
    });

    afterEach(() => {
        handler.dispose();
        PubSub.default.removeAll("showProperties");
    });

    // ── constructor ───────────────────────────────────────────────

    describe("constructor", () => {
        test("should subscribe to selection.onNodeChanged", async () => {
            expect(listeners.length).toBe(1);
        });

        test("should be an instance of ShowPropertyEventHandler", async () => {
            expect(handler).toBeInstanceOf(ShowPropertyEventHandler);
        });
    });

    // ── handleSelectionChanged ────────────────────────────────────

    describe("handleSelectionChanged", () => {
        test("should publish showProperties event when selection changes", async () => {
            const selectedNodes: INode[] = [{ id: "node-1" } as INode];

            // Trigger the subscription callback
            listeners[0](selectedNodes);

            // We should have received at least 1 showProperties event
            const showPropsEvents = collectedEvents.filter((e) => e.event === "showProperties");
            expect(showPropsEvents.length).toBeGreaterThanOrEqual(1);

            // The latest event should have the right args
            const latest = showPropsEvents.at(-1)!;
            expect(latest.args[0]).toBe(document);
            expect(latest.args[1]).toBe(selectedNodes);
        });

        test("should publish showProperties with all selected nodes", async () => {
            const nodes: INode[] = [{ id: "a" } as INode, { id: "b" } as INode, { id: "c" } as INode];

            listeners[0](nodes);

            const showPropsEvents = collectedEvents.filter((e) => e.event === "showProperties");
            const latest = showPropsEvents.at(-1)!;
            expect(latest.args[1]).toEqual(nodes);
            expect(latest.args[1].length).toBe(3);
        });

        test("should handle empty selection", async () => {
            listeners[0]([]);

            const showPropsEvents = collectedEvents.filter((e) => e.event === "showProperties");
            const latest = showPropsEvents.at(-1)!;
            expect(latest.args[1]).toEqual([]);
        });

        test("should publish event each time selection changes", async () => {
            const before = collectedEvents.length;

            listeners[0]([{ id: "1" } as INode]);
            listeners[0]([{ id: "2" } as INode]);
            listeners[0]([{ id: "3" } as INode]);

            const newEvents = collectedEvents.length - before;
            expect(newEvents).toBe(3);
        });
    });

    // ── disposeInternal ───────────────────────────────────────────

    describe("disposeInternal", () => {
        test("should remove onNodeChanged listener on dispose", async () => {
            expect(listeners.length).toBe(1);

            handler.dispose();

            expect(listeners.length).toBe(0);
        });

        test("should not keep any listeners after dispose", async () => {
            handler.dispose();

            expect(listeners.length).toBe(0);
        });
    });
});

describe("ShowPropertyEventHandler dimension dragging", () => {
    // The mock view maps screen (mx,my) to world (mx-400, 300-my, 0) on the z=0 plane,
    // which is exactly the plane this annotation lies in.
    const start = new XYZ(0, 0, 0);
    const end = new XYZ(10, 0, 0);
    const text = new XYZ(5, 8, 0);
    const GRIP_START = { x: 400, y: 300 };

    let document: IDocument;
    let view: IView;
    let handler: ShowPropertyEventHandler;
    let node: DimensionAnnotation;
    let historyAdds: IHistoryRecord[];
    let updateCalls: number;
    let selectedNodes: INode[][];

    const pointer = (x: number, y: number) =>
        ({
            button: 0,
            isPrimary: true,
            offsetX: x,
            offsetY: y,
            pointerId: 1,
            preventDefault: () => {},
        }) as unknown as PointerEvent;

    beforeEach(() => {
        historyAdds = [];
        updateCalls = 0;
        selectedNodes = [];
        document = createMockDocument({
            history: { add: (record: IHistoryRecord) => void historyAdds.push(record) },
            selection: { setSelectedNodes: (nodes: INode[]) => selectedNodes.push(nodes) },
        });
        node = new DimensionAnnotation({
            document,
            annotationType: "dimension",
            name: "dim",
            startPoint: start,
            endPoint: end,
            textPoint: text,
        });
        const visualObj = {} as IVisualObject;
        document.visual.context.getNode = (v) => (v === visualObj ? node : undefined);
        view = createMockView({
            document,
            detectVisual: async () => [visualObj],
            update: () => updateCalls++,
        });
        handler = new ShowPropertyEventHandler(document);
    });

    afterEach(() => {
        handler.dispose();
    });

    test("drags the text point when the press misses both grips", async () => {
        await handler.pointerDown(view, pointer(500, 400));
        await handler.pointerMove(view, pointer(520, 380));
        await handler.pointerUp(view, pointer(520, 380));

        expect(node.textPoint).toEqual(new XYZ(120, -80, 0));
        expect(node.startPoint).toEqual(start);
        expect(updateCalls).toBeGreaterThan(0);
    });

    test("drags the start grip when the press lands on it", async () => {
        await handler.pointerDown(view, pointer(GRIP_START.x + 2, GRIP_START.y - 1));
        await handler.pointerMove(view, pointer(450, 350));
        await handler.pointerUp(view, pointer(450, 350));

        expect(node.startPoint).toEqual(new XYZ(50, -50, 0));
        expect(node.endPoint).toEqual(end);
        expect(node.textPoint).toEqual(text);
    });

    test("dragging one end of a bound linear dimension detaches only that end", async () => {
        node.association = {
            kind: "pointPair",
            start: { nodeId: "body", ref: {}, point: { x: 0, y: 0, z: 0 } },
            end: { nodeId: "body", ref: {}, point: { x: 10, y: 0, z: 0 } },
            placement: { along: 5, lateral: 8, normal: { x: 0, y: 0, z: 1 } },
        };

        await handler.pointerDown(view, pointer(GRIP_START.x + 2, GRIP_START.y - 1));
        await handler.pointerMove(view, pointer(450, 350));
        await handler.pointerUp(view, pointer(450, 350));

        const association = node.association;
        expect(association?.kind).toBe("pointPair");
        if (association?.kind !== "pointPair") return;
        expect(association.start.nodeId).toBeUndefined();
        expect(association.end.nodeId).toBe("body");
    });

    test("dragging an attachment point of a radial dimension drops the association", async () => {
        node.dimensionType = "radial";
        node.planeNormal = XYZ.unitZ;
        node.association = {
            kind: "circleEdge",
            nodeId: "body",
            edge: {},
            axis: { x: 0, y: 0, z: 1 },
            leader: { x: 1, y: 0, z: 0 },
            distance: 10,
        };

        await handler.pointerDown(view, pointer(GRIP_START.x + 2, GRIP_START.y - 1));
        await handler.pointerMove(view, pointer(450, 350));
        await handler.pointerUp(view, pointer(450, 350));

        expect(node.association).toBeUndefined();
    });

    test("a press without movement stays a plain click: no drag, no history", async () => {
        await handler.pointerDown(view, pointer(500, 400));
        await handler.pointerUp(view, pointer(500, 400));

        expect(node.textPoint).toEqual(text);
        expect(historyAdds).toHaveLength(0);
        // With no hover before the click, the latest pick is still completed first before
        // entering the normal selection path.
        expect(selectedNodes).toEqual([[node]]);
    });

    test("a drag commits as a single undo step that restores the original point", async () => {
        await handler.pointerDown(view, pointer(500, 400));
        await handler.pointerMove(view, pointer(520, 380));
        await handler.pointerMove(view, pointer(540, 360));
        await handler.pointerMove(view, pointer(560, 340));
        await handler.pointerUp(view, pointer(560, 340));

        expect(node.textPoint).toEqual(new XYZ(160, -40, 0));
        expect(historyAdds).toHaveLength(1);
        expect(historyAdds[0]).toBeInstanceOf(ArrayRecord);

        document.history.disabled = true;
        (historyAdds[0] as ArrayRecord).undo();
        document.history.disabled = false;
        expect(node.textPoint).toEqual(text);
    });

    test("Escape mid-drag rolls back and records nothing", async () => {
        await handler.pointerDown(view, pointer(500, 400));
        await handler.pointerMove(view, pointer(520, 380));
        expect(node.textPoint).not.toEqual(text);

        handler.keyDown(view, { key: "Escape" } as KeyboardEvent);
        await handler.pointerUp(view, pointer(520, 380));

        expect(node.textPoint).toEqual(text);
        expect(historyAdds).toHaveLength(0);
    });

    test("a degenerate dimension cannot be dragged and falls back to selection", async () => {
        const flat = new DimensionAnnotation({
            document,
            annotationType: "dimension",
            name: "flat",
            startPoint: XYZ.zero,
            endPoint: XYZ.zero,
            textPoint: XYZ.zero,
        });
        document.visual.context.getNode = () => flat;

        await handler.pointerDown(view, pointer(400, 300));
        await handler.pointerMove(view, pointer(450, 350));
        await handler.pointerUp(view, pointer(450, 350));

        expect(flat.startPoint).toEqual(XYZ.zero);
        expect(historyAdds).toHaveLength(0);
    });

    /**
     * A view whose detection only finishes once the test releases it — the ordering a
     * frame-awaiting backend (Ginger) produces whenever the pointer outruns a pick.
     */
    function gatedView(detected: IVisualObject[]) {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        // Gate only the pick from the press; the pick on release (which `pointerUp`
        // schedules itself) returns as usual, otherwise the test would stall on "release
        // waiting for press" and would no longer reproduce the real race ordering.
        let gated = true;
        const slow = createMockView({
            document,
            detectVisual: async () => {
                if (gated) {
                    gated = false;
                    await gate;
                }
                return detected;
            },
            update: () => updateCalls++,
        });
        return { slow, release };
    }

    test("a release that overtakes the async press does not leave a rubber band armed", async () => {
        const { slow, release } = gatedView([]);

        const press = handler.pointerDown(slow, pointer(500, 400));
        await handler.pointerUp(slow, pointer(500, 400));
        release();
        await press;

        expect((handler as any).mouse.isDown).toBe(false);
        expect((handler as any).rect).toBeUndefined();
    });

    test("a release that overtakes the async press does not resurrect a pending drag", async () => {
        const hit = {} as IVisualObject;
        document.visual.context.getNode = ((v: IVisualObject) => (v === hit ? node : undefined)) as never;
        const { slow, release } = gatedView([hit]);

        const press = handler.pointerDown(slow, pointer(500, 400));
        await handler.pointerUp(slow, pointer(500, 400));
        release();
        await press;
        await handler.pointerMove(slow, pointer(520, 380));

        expect(node.textPoint).toEqual(text);
        expect(historyAdds).toHaveLength(0);
        expect((handler as any)._pendingDrag).toBeUndefined();
    });

    test("dispose mid-drag rolls back", async () => {
        await handler.pointerDown(view, pointer(500, 400));
        await handler.pointerMove(view, pointer(520, 380));
        expect(node.textPoint).not.toEqual(text);

        handler.dispose();

        expect(node.textPoint).toEqual(text);
        expect(historyAdds).toHaveLength(0);
    });

    /** A handler whose object snap is a scripted stub: `point` is the snap it reports. */
    function handlerWithSnap(point: XYZ | undefined) {
        const clear = rs.fn();
        const snap = rs.fn(() => (point ? { view, point, shapes: [], type: "end" as const } : undefined));
        const stub = { snap, clear, removeDynamicObject: () => {} } as unknown as ObjectSnap;
        const h = new (class extends ShowPropertyEventHandler {
            protected override createObjectSnap(): ObjectSnap {
                return stub;
            }
        })(document);
        return { h, snap, clear };
    }

    test("an endpoint drag lands on the snapped feature point, not the plane", async () => {
        const snapPoint = new XYZ(99, 88, 7);
        const { h, snap, clear } = handlerWithSnap(snapPoint);

        await h.pointerDown(view, pointer(GRIP_START.x + 2, GRIP_START.y - 1));
        await h.pointerMove(view, pointer(450, 350));
        await h.pointerUp(view, pointer(450, 350));

        expect(snap).toHaveBeenCalled();
        expect(node.startPoint).toEqual(snapPoint);
        expect(clear).toHaveBeenCalledTimes(1);
        h.dispose();
    });

    test("an endpoint drag falls back to the drag plane when nothing is snapped", async () => {
        const { h } = handlerWithSnap(undefined);

        await h.pointerDown(view, pointer(GRIP_START.x + 2, GRIP_START.y - 1));
        await h.pointerMove(view, pointer(450, 350));
        await h.pointerUp(view, pointer(450, 350));

        expect(node.startPoint).toEqual(new XYZ(50, -50, 0));
        h.dispose();
    });

    test("a text drag never consults the object snap", async () => {
        const createSnap = rs.fn();
        const h = new (class extends ShowPropertyEventHandler {
            protected override createObjectSnap(): ObjectSnap {
                createSnap();
                return super.createObjectSnap();
            }
        })(document);

        await h.pointerDown(view, pointer(500, 400));
        await h.pointerMove(view, pointer(520, 380));
        await h.pointerUp(view, pointer(520, 380));

        expect(createSnap).not.toHaveBeenCalled();
        expect(node.textPoint).toEqual(new XYZ(120, -80, 0));
        h.dispose();
    });

    test("the object snap is cleared when a drag is cancelled", async () => {
        const { h, clear } = handlerWithSnap(undefined);

        await h.pointerDown(view, pointer(GRIP_START.x + 2, GRIP_START.y - 1));
        await h.pointerMove(view, pointer(450, 350));
        h.keyDown(view, { key: "Escape" } as KeyboardEvent);

        expect(clear).toHaveBeenCalledTimes(1);
        h.dispose();
    });

    test("detection includes faces for the occlusion filter, handed to the snap last", async () => {
        const snap = rs.fn((_data: MouseAndDetected) => undefined);
        const stub = { snap, clear: () => {}, removeDynamicObject: () => {} } as unknown as ObjectSnap;
        const h = new (class extends ShowPropertyEventHandler {
            protected override createObjectSnap(): ObjectSnap {
                return stub;
            }
        })(document);

        const face = { shape: { shapeType: ShapeTypes.face } } as VisualShapeData;
        const edge = { shape: { shapeType: ShapeTypes.edge } } as VisualShapeData;
        let seenMask: ShapeType | undefined;
        view.detectShapes = async (mask: ShapeType) => {
            seenMask = mask;
            return [face, edge];
        };

        await h.pointerDown(view, pointer(GRIP_START.x + 2, GRIP_START.y - 1));
        await h.pointerMove(view, pointer(450, 350));
        await h.pointerUp(view, pointer(450, 350));

        expect(seenMask).toBe((ShapeTypes.edge | ShapeTypes.vertex | ShapeTypes.face) as ShapeType);
        expect(snap).toHaveBeenCalledTimes(1);
        // snapOnShape reads feature points from the front shapes; a face has none, so it
        // must not shadow the edge there.
        expect(snap.mock.calls[0][0].shapes).toEqual([edge, face]);
        h.dispose();
    });
});
