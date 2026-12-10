// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { defaultFontService, Plane, SectionPlaneNode, XYZ } from "@chili3d/core";
import { TestDocument } from "@chili3d/core/test-utils";
import { sectionFrameDraws } from "../src/sectionFrame";

const XY_PLANE = new Plane({ origin: XYZ.zero, normal: XYZ.unitZ, xvec: XYZ.unitX });

function sectionNode(document: TestDocument, plane: Plane, name: string) {
    return new SectionPlaneNode({ document, name, plane });
}

describe("section frame identity", () => {
    beforeEach(() => {
        // Three glyphs, so every name yields the same triangle count; the cache key must not rely on it.
        rs.spyOn(defaultFontService, "layout").mockReturnValue(new Float32Array([0, 0, 1, 0, 0, 1]));
    });

    afterEach(() => {
        rs.restoreAllMocks();
    });

    test("draws the label triangles once the font provides glyphs", () => {
        const draw = sectionFrameDraws([sectionNode(new TestDocument(), XY_PLANE, "AB")])[0];
        expect(draw.triangles.length / 9).toBe(1);
        expect(draw.segments.length / 6).toBe(4);
    });

    test("a drag along the plane normal changes the key and moves the frame", () => {
        const document = new TestDocument();
        const node = sectionNode(document, XY_PLANE, "AB");
        const before = sectionFrameDraws([node])[0];

        node.plane = XY_PLANE.offsetAlongNormal(10);
        const after = sectionFrameDraws([node])[0];

        // Both frames have the same size and label triangle count, so only the pose distinguishes them.
        expect(after.viewKey).not.toBe(before.viewKey);
        expect(before.segments[2]).toBeCloseTo(0, 6);
        expect(after.segments[2]).toBeCloseTo(10, 6);
    });

    test("a symmetric rotation changes the key", () => {
        const document = new TestDocument();
        const node = sectionNode(document, XY_PLANE, "AB");
        const before = sectionFrameDraws([node])[0];

        node.plane = new Plane({ origin: XYZ.zero, normal: XYZ.unitX, xvec: XYZ.unitY });
        const after = sectionFrameDraws([node])[0];

        expect(after.viewKey).not.toBe(before.viewKey);
    });

    test("renaming to a same-glyph-count name changes the key", () => {
        const document = new TestDocument();
        const node = sectionNode(document, XY_PLANE, "AB");
        const before = sectionFrameDraws([node])[0];

        node.name = "CD";
        const after = sectionFrameDraws([node])[0];

        expect(after.triangles.length).toBe(before.triangles.length);
        expect(after.viewKey).not.toBe(before.viewKey);
    });

    test("two independent builds with equal inputs produce the same key", () => {
        // The key must not depend on node or document identity: a section plane is rebuilt from the
        // same inputs and must keep its transient geometry instead of being resent every frame.
        const first = sectionNode(new TestDocument(), XY_PLANE, "AB");
        const second = sectionNode(new TestDocument(), XY_PLANE, "AB");
        expect(sectionFrameDraws([second])[0].viewKey).toBe(sectionFrameDraws([first])[0].viewKey);
    });
});
