// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    DimensionAnnotation,
    defaultFontService,
    Matrix4,
    RefInfiniteLineAnnotation,
    RefSegmentAnnotation,
    TextAnnotation,
    XYZ,
} from "@chili3d/core";
import { TestDocument } from "@chili3d/core/test-utils";
import { type AnnotationCamera, annotationDraws } from "../src/annotations";

function dimension(document: TestDocument, start = new XYZ(0, 0, 0)) {
    return new DimensionAnnotation({
        document,
        name: "dim",
        annotationType: "dimension",
        dimensionType: "linear",
        startPoint: start,
        endPoint: start.add(new XYZ(40, 0, 0)),
        textPoint: start.add(new XYZ(20, -20, 0)),
        textHeight: 5,
    });
}

/// The annotation plane is z = 0 with the text on the -Y side: the normal is -Z and up is -Y.
function camera(eye: XYZ | undefined, up: XYZ = XYZ.unitZ): AnnotationCamera {
    return { eye, forward: new XYZ(0, 0, -1), up };
}

describe("annotation geometry", () => {
    test("a linear dimension becomes three world-space segments and two arrows", () => {
        const document = new TestDocument();
        const draws = annotationDraws([dimension(document)]);
        expect(draws).toHaveLength(1);
        // Two extension lines + one dimension line
        expect(draws[0].segments.length / 6).toBe(3);
        // Two arrows, one triangle each
        expect(draws[0].triangles.length / 9).toBe(2);
        expect(draws[0].color).toBe(0xffff00);
    });

    test("the node transform is baked into the geometry", () => {
        const document = new TestDocument();
        const moved = dimension(document);
        moved.transform = Matrix4.fromTranslation(100, 0, 0);
        const [base] = annotationDraws([dimension(document)]);
        const [shifted] = annotationDraws([moved]);
        expect(shifted.segments.length).toBe(base.segments.length);
        for (let index = 0; index < base.segments.length; index += 3) {
            expect(shifted.segments[index]).toBeCloseTo(base.segments[index] + 100, 6);
            expect(shifted.segments[index + 1]).toBeCloseTo(base.segments[index + 1], 6);
        }
    });

    test("the text mirrors on the far side of the dimension plane", () => {
        const document = new TestDocument();
        const [above] = annotationDraws([dimension(document)], camera(new XYZ(0, 0, 100)));
        const [below] = annotationDraws([dimension(document)], camera(new XYZ(0, 0, -100)));
        // The first digit of viewKey is the mirror bit: the normal is -Z, so the text flips
        // when the eye is on the +Z side.
        expect(above.viewKey[0]).toBe("1");
        expect(below.viewKey[0]).toBe("0");
        // Without a camera, draw it front-facing.
        expect(annotationDraws([dimension(document)])[0].viewKey).toBe("00");
    });

    test("a reversed camera up turns the text half a turn", () => {
        const document = new TestDocument();
        const [upright] = annotationDraws([dimension(document)], camera(undefined, new XYZ(0, -1, 0)));
        const [upsideDown] = annotationDraws([dimension(document)], camera(undefined, new XYZ(0, 1, 0)));
        expect(upright.viewKey[1]).toBe("0");
        expect(upsideDown.viewKey[1]).toBe("1");
    });

    test("hidden annotations and reference infinite lines draw nothing", () => {
        const document = new TestDocument();
        const hidden = dimension(document);
        hidden.visible = false;
        expect(annotationDraws([hidden])).toHaveLength(0);
        const infinite = new RefInfiniteLineAnnotation({
            document,
            name: "line",
            annotationType: "refInfiniteLine",
            point: XYZ.zero,
            direction: XYZ.unitX,
        });
        expect(annotationDraws([infinite])).toHaveLength(0);
    });

    test("a reference segment and a note's leader are single segments", () => {
        const document = new TestDocument();
        const segment = new RefSegmentAnnotation({
            document,
            name: "segment",
            annotationType: "refSegment",
            startPoint: new XYZ(0, 0, 0),
            endPoint: new XYZ(10, 0, 0),
        });
        const note = new TextAnnotation({
            document,
            name: "note",
            annotationType: "text",
            content: "备注",
            position: new XYZ(10, 10, 0),
            leaderPoint: new XYZ(0, 0, 0),
        });
        // Install the font so the note's glyphs are actually laid out: asserting the empty result a
        // missing font produces would pass even if the note drew nothing at all.
        const layout = rs
            .spyOn(defaultFontService, "layout")
            .mockReturnValue(new Float32Array([0, 0, 1, 0, 0, 1]));
        try {
            const draws = annotationDraws([segment, note]);
            expect(draws).toHaveLength(2);
            expect(draws[0].segments.length / 6).toBe(1);
            expect(draws[1].segments.length / 6).toBe(1);
            // One glyph triangle: three points, nine coordinates.
            expect(draws[1].triangles.length / 9).toBe(1);
        } finally {
            layout.mockRestore();
        }
    });
});
