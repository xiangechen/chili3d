// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { INode, INodeVisual } from "../src";
import { MeshDataUtils, PreviewVisual, XYZ } from "../src";
import { createMockDocument } from "../test-utils";

describe("PreviewVisual", () => {
    test("asks for the depth tie when it is drawn beside a ghost", () => {
        const document = createMockDocument();
        const owner = { node: { visible: true, parentVisible: true } as INode } as INodeVisual;
        document.visual.context.displayMesh = rs.fn(() => 1);
        const preview = new PreviewVisual();
        const mesh = MeshDataUtils.createEdgeMesh(XYZ.zero, XYZ.unitX, 0xffffff, "solid");

        preview.show(document, [mesh], { ghost: [owner], opacity: 1 });
        expect(document.visual.context.displayMesh).toHaveBeenCalledWith([mesh], {
            meshOpacity: 1,
            onTop: undefined,
            push: true,
            materialId: undefined,
        });

        // No ghost, no coplanar original to beat: the preview is shown as it always was.
        preview.show(document, [mesh], { opacity: 1 });
        expect(document.visual.context.displayMesh).toHaveBeenLastCalledWith([mesh], {
            meshOpacity: 1,
            onTop: undefined,
            push: false,
            materialId: undefined,
        });
    });

    test("shows the result in the material of the body it stands in for", () => {
        const document = createMockDocument();
        document.visual.context.displayMesh = rs.fn(() => 1);
        const preview = new PreviewVisual();
        const mesh = MeshDataUtils.createEdgeMesh(XYZ.zero, XYZ.unitX, 0xffffff, "solid");

        preview.show(document, [mesh], { materialId: ["body", "face"] });
        expect(document.visual.context.displayMesh).toHaveBeenCalledWith([mesh], {
            meshOpacity: 0.5,
            onTop: undefined,
            push: false,
            materialId: ["body", "face"],
        });
    });

    test("keeps an unchanged stand-in hidden while replacing the preview mesh", () => {
        const document = createMockDocument();
        const node = { visible: true, parentVisible: true } as INode;
        const setVisible = rs.fn((_node: INode, _visible: boolean) => {});
        document.visual.context.setVisible = setVisible;
        document.visual.context.displayMesh = rs.fn(() => 1);
        document.visual.context.removeMesh = rs.fn(() => {});
        const preview = new PreviewVisual();
        const mesh = MeshDataUtils.createEdgeMesh(XYZ.zero, XYZ.unitX, 0xffffff, "solid");

        preview.show(document, [mesh], { standsInFor: [node] });
        preview.show(document, [mesh], { standsInFor: [node] });

        expect(setVisible.mock.calls).toEqual([[node, false]]);
        expect(document.visual.context.displayMesh).toHaveBeenCalledTimes(2);
        expect(document.visual.context.removeMesh).toHaveBeenCalledTimes(1);

        preview.show(document, [], { standsInFor: [node] });
        expect(setVisible.mock.calls).toEqual([
            [node, false],
            [node, true],
        ]);
        expect(document.visual.context.removeMesh).toHaveBeenCalledTimes(2);
    });

    test("restores replaced stand-ins and preserves an originally hidden node", () => {
        const document = createMockDocument();
        const visible = { visible: true, parentVisible: true } as INode;
        const hidden = { visible: false, parentVisible: true } as INode;
        const setVisible = rs.fn((_node: INode, _visible: boolean) => {});
        document.visual.context.setVisible = setVisible;
        document.visual.context.displayMesh = rs.fn(() => 1);
        const preview = new PreviewVisual();
        const mesh = MeshDataUtils.createEdgeMesh(XYZ.zero, XYZ.unitX, 0xffffff, "solid");

        preview.show(document, [mesh], { standsInFor: [visible] });
        preview.show(document, [mesh], { standsInFor: [hidden] });
        preview.hide(document);

        expect(setVisible.mock.calls).toEqual([
            [visible, false],
            [visible, true],
            [hidden, false],
            [hidden, false],
        ]);
    });
});
