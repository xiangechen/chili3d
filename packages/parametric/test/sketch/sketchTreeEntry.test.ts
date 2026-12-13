// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    CAMERA_FLY_DURATION,
    Component,
    type ICameraController,
    type INode,
    Plane,
    PubSub,
    Result,
    XYZ,
} from "@chili3d/core";
import {
    createMockApplication,
    createMockView,
    createMockVisualWithDocument,
    TestDocument,
} from "@chili3d/core/test-utils";
import { rs } from "@rstest/core";
import "../../src/sketch/index"; // registers the nodeDoubleClicked subscription
import { SketchEditor } from "../../src/sketch/editor/sketchEditor";
import { SketchNode } from "../../src/sketch/sketchNode";
import "./setup";

function setup() {
    const camera = {
        cameraPosition: new XYZ({ x: 0, y: 0, z: 500 }),
        cameraTarget: XYZ.zero,
        cameraUp: XYZ.unitY,
        cameraType: "perspective" as "perspective" | "orthographic",
        lookAt: rs.fn(),
        fitContent: rs.fn(),
    };
    const app = createMockApplication();
    const doc = new TestDocument({ application: app, selection: { clearSelection: rs.fn() } as any });
    doc.visual = createMockVisualWithDocument(doc) as any;
    const view = createMockView({ document: doc, cameraController: camera as unknown as ICameraController });
    (app as any).activeView = view;

    const previous = Object.getOwnPropertyDescriptor(globalThis, "shapeFactory");
    Object.defineProperty(globalThis, "shapeFactory", {
        value: {
            line: () => Result.ok({ isEqual: () => false }),
            circle: () => Result.ok({ isEqual: () => false }),
            wire: () => Result.ok({ isEqual: () => false }),
            combine: () => Result.ok({ isEqual: () => false }),
        },
        writable: true,
        configurable: true,
    });
    const restoreFactory = () => {
        if (previous) {
            Object.defineProperty(globalThis, "shapeFactory", previous);
        } else {
            delete (globalThis as any).shapeFactory;
        }
    };
    return { doc, camera, restoreFactory };
}

describe("tree double-click entry", () => {
    test("double-clicking a sketch node enters editing; after exit, re-enters", () => {
        const { doc, restoreFactory } = setup();
        try {
            const node = new SketchNode({ document: doc, plane: Plane.XY });

            PubSub.default.pub("nodeDoubleClicked", node);
            const first = SketchEditor.getActive();
            expect(first?.node).toBe(node);

            first!.exit();
            expect(SketchEditor.getActive()).toBeUndefined();

            PubSub.default.pub("nodeDoubleClicked", node);
            const second = SketchEditor.getActive();
            expect(second?.node).toBe(node);
            second!.exit();
        } finally {
            restoreFactory();
        }
    });

    test("entering a sketch frames the sketch and names it for later fits", () => {
        const { doc, camera, restoreFactory } = setup();
        const seen: (readonly INode[] | undefined)[] = [];
        camera.fitContent.mockImplementation(() => {
            // The move reads the field, so the value at call time is what the camera frames.
            seen.push(doc.editingNodes);
        });
        try {
            const node = new SketchNode({ document: doc, plane: Plane.XY });

            SketchEditor.enter(node);

            // The session named the sketch before the camera move, so the move's "auto" fit
            // frames the sketch; leaving clears it, returning Fit to the viewport default.
            expect(camera.fitContent).toHaveBeenCalledWith({ duration: CAMERA_FLY_DURATION });
            expect(seen).toEqual([[node]]);
            expect(doc.editingNodes).toEqual([node]);

            SketchEditor.exit();
            expect(doc.editingNodes).toBeUndefined();
        } finally {
            if (SketchEditor.getActive()) SketchEditor.exit();
            restoreFactory();
        }
    });

    test("leaving a sketch hands the target back to a body edit underneath it", () => {
        const { doc, restoreFactory } = setup();
        try {
            const body = new SketchNode({ document: doc, plane: Plane.XY });
            doc.modelManager.addNode(body);
            doc.editingNodes = [body];

            const node = new SketchNode({ document: doc, plane: Plane.XY });
            SketchEditor.enter(node);
            expect(doc.editingNodes).toEqual([node]);

            SketchEditor.exit();
            expect(doc.editingNodes).toEqual([body]);
        } finally {
            if (SketchEditor.getActive()) SketchEditor.exit();
            restoreFactory();
        }
    });

    test("leaving a sketch restores a target a component owns outside the tree", () => {
        const { doc, restoreFactory } = setup();
        try {
            const source = new SketchNode({ document: doc, plane: Plane.XY });
            doc.modelManager.components.push(
                new Component({ name: "component", nodes: [source as never], origin: XYZ.zero }),
            );
            doc.editingNodes = [source];

            const node = new SketchNode({ document: doc, plane: Plane.XY });
            SketchEditor.enter(node);
            SketchEditor.exit();

            expect(doc.editingNodes).toEqual([source]);
        } finally {
            if (SketchEditor.getActive()) SketchEditor.exit();
            restoreFactory();
        }
    });

    test("leaving a sketch drops a target whose node was removed during the session", () => {
        const { doc, restoreFactory } = setup();
        try {
            const removed = new SketchNode({ document: doc, plane: Plane.XY });
            doc.modelManager.addNode(removed);
            doc.editingNodes = [removed];

            const node = new SketchNode({ document: doc, plane: Plane.XY });
            SketchEditor.enter(node);
            doc.modelManager.rootNode.remove(removed);
            SketchEditor.exit();

            expect(doc.editingNodes).toBeUndefined();
        } finally {
            if (SketchEditor.getActive()) SketchEditor.exit();
            restoreFactory();
        }
    });

    test("ignores non-sketch nodes and re-entry of the node being edited", () => {
        const { doc, restoreFactory } = setup();
        try {
            PubSub.default.pub("nodeDoubleClicked", {} as INode);
            expect(SketchEditor.getActive()).toBeUndefined();

            const node = new SketchNode({ document: doc, plane: Plane.XY });
            PubSub.default.pub("nodeDoubleClicked", node);
            const editor = SketchEditor.getActive();
            expect(editor).toBeDefined();
            const exitSpy = rs.spyOn(editor!, "exit");

            // double-clicking the node already being edited is a no-op
            PubSub.default.pub("nodeDoubleClicked", node);
            expect(exitSpy).not.toHaveBeenCalled();
            expect(SketchEditor.getActive()).toBe(editor);

            exitSpy.mockRestore();
            editor!.exit();
        } finally {
            restoreFactory();
        }
    });
});
