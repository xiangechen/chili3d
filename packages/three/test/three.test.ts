// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    type IVisualGeometry,
    Material,
    NodeSelectionHandler,
    type ShapeNode,
    ShapeTypes,
    XY,
    XYZ,
} from "@chili3d/core";
import { TestDocument } from "@chili3d/core/test-utils";
import { ThreeVisual } from "../src/threeVisual";
import { TestNode } from "./testEdge";
import { TestView } from "./testView";

describe("three test", () => {
    const doc = new TestDocument();
    const visual = new ThreeVisual(doc, new NodeSelectionHandler(doc, true));
    doc.visual = visual;
    doc.modelManager.materials.push(new Material({ document: doc, name: "test", color: 0x00ff00 }));
    const view = new TestView(doc, visual.context);

    test("should convert coordinates between screen and world", async () => {
        expect(view.screenToCameraRect(0, 0)).toEqual(new XY({ x: -1, y: 1 }));
        expect(view.screenToCameraRect(100, 100)).toEqual(new XY({ x: 1, y: -1 }));
        const world = view.screenToWorld(50, 50);
        expect(view.worldToScreen(world)).toEqual(new XY({ x: 50, y: 50 }));
    });

    test("should add node to context and detect its shape", async () => {
        const context = doc.visual.context;
        const model = new TestNode(doc, XYZ.zero, new XYZ({ x: 100, y: 0, z: 0 }));
        context.addNode([model]);
        expect(context.getVisual(model)).not.toBeNull();
        const mouse = view.worldToScreen(new XYZ({ x: 50, y: 0, z: 0 }));
        const shapes = await view.detectShapes(ShapeTypes.shape, mouse.x, mouse.y);
        expect(shapes.length).toEqual(1);
        expect(shapes[0].shape.shapeType).toBe(ShapeTypes.edge);

        const shape = context.getVisual(model) as IVisualGeometry;
        const geometryNode = shape?.geometryNode as ShapeNode | undefined;
        expect(shapes.at(0)?.shape).toEqual(geometryNode?.shape.value);
        expect(context.getNode(shape)).toEqual(model);

        context.removeNode([model]);
        expect((await view.detectShapes(ShapeTypes.shape, mouse.x, mouse.y)).length).toEqual(0);
    });
});
