// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

/**
 * A section plane's reference frame and name label → world-space line segments/triangles.
 *
 */

import { type BoundingBox, defaultFontService, type Plane, type SectionPlaneNode, XYZ } from "@chili3d/core";

export interface SectionFrameDraw {
    readonly node: SectionPlaneNode;
    /// World-space segment endpoints, 6 numbers per segment.
    readonly segments: number[];
    /// World-space triangle vertices, 9 numbers per triangle.
    readonly triangles: number[];
    readonly color: number;
    /// Geometry fingerprint: changes once label glyphs arrive or when the frame size changes; the transient layer uses it to decide on a resend.
    readonly viewKey: string;
}

const FRAME_COLOR = 0x0000ee;
const FALLBACK_SIZE = 100;

interface FrameLayout {
    readonly center: XYZ;
    readonly width: number;
    readonly height: number;
}

export function sectionFrameDraws(
    nodes: Iterable<SectionPlaneNode>,
    bounds?: BoundingBox,
): SectionFrameDraw[] {
    const draws: SectionFrameDraw[] = [];
    for (const node of nodes) {
        if (!node.visible || !node.parentVisible) continue;
        draws.push(frameDraw(node, bounds));
    }
    return draws;
}

function frameDraw(node: SectionPlaneNode, bounds?: BoundingBox): SectionFrameDraw {
    const plane = node.plane;
    const layout = frameLayout(plane, bounds);
    const segments = frameSegments(plane, layout);
    const triangles = labelTriangles(plane, layout, node.name);
    return {
        node,
        segments,
        triangles,
        color: FRAME_COLOR,
        // The frame's geometry moves with the plane: a drag along the normal or a rotation keeps the
        // size (and the label's triangle count) unchanged, so the key must also carry the plane's pose
        // and the label text. A same-length rename otherwise reuses the previous label.
        viewKey: `${node.name}\0${planeKey(plane)}:${layout.width.toFixed(3)}x${layout.height.toFixed(
            3,
        )}:${triangles.length}`,
    };
}

function planeKey(plane: Plane): string {
    const values = [plane.origin, plane.normal, plane.xvec, plane.yvec];
    return values
        .flatMap((vector) => [vector.x, vector.y, vector.z].map((value) => value.toFixed(4)))
        .join(",");
}

/// Project the scene bounding box's 8 corners onto the section plane's coordinates and take the range, expanded by 2% (at least 0.1), matching Three.
function frameLayout(plane: Plane, bounds?: BoundingBox): FrameLayout {
    if (!bounds) return { center: plane.origin, width: FALLBACK_SIZE, height: FALLBACK_SIZE };
    const center = plane.project(
        new XYZ({
            x: (bounds.min.x + bounds.max.x) / 2,
            y: (bounds.min.y + bounds.max.y) / 2,
            z: (bounds.min.z + bounds.max.z) / 2,
        }),
    );
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (let corner = 0; corner < 8; corner++) {
        const offset = new XYZ({
            x: (corner & 1 ? bounds.max.x : bounds.min.x) - plane.origin.x,
            y: (corner & 2 ? bounds.max.y : bounds.min.y) - plane.origin.y,
            z: (corner & 4 ? bounds.max.z : bounds.min.z) - plane.origin.z,
        });
        const x = offset.dot(plane.xvec);
        const y = offset.dot(plane.yvec);
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
    }
    const padding = Math.max(Math.max(maxX - minX, maxY - minY) * 0.02, 0.1);
    return {
        center,
        width: Math.max(maxX - minX + padding * 2, 0.2),
        height: Math.max(maxY - minY + padding * 2, 0.2),
    };
}

function frameSegments(plane: Plane, layout: FrameLayout): number[] {
    const x = plane.xvec.multiply(layout.width / 2);
    const y = plane.yvec.multiply(layout.height / 2);
    const corners = [
        layout.center.sub(x).sub(y),
        layout.center.add(x).sub(y),
        layout.center.add(x).add(y),
        layout.center.sub(x).add(y),
    ];
    const segments: number[] = [];
    for (let index = 0; index < corners.length; index++) {
        const start = corners[index];
        const end = corners[(index + 1) % corners.length];
        segments.push(start.x, start.y, start.z, end.x, end.y, end.z);
    }
    return segments;
}

/// The name is placed at the top-left: the glyph height is originally 5% of the frame's short side, with a
/// 0.4-glyph-height padding on each side (Three's `updateLabelTransform`). The glyphs are 2D points in em
/// units, laid out along the frame's xvec/yvec.
function labelTriangles(plane: Plane, layout: FrameLayout, name: string): number[] {
    const laid = defaultFontService.layout(name);
    if (laid.length === 0) return [];
    let minX = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (let index = 0; index + 1 < laid.length; index += 2) {
        minX = Math.min(minX, laid[index]);
        maxY = Math.max(maxY, laid[index + 1]);
    }
    const textHeight = Math.min(layout.width, layout.height) * 0.05;
    const padding = textHeight * 0.4;
    const corner = layout.center
        .sub(plane.xvec.multiply(layout.width / 2 - padding))
        .add(plane.yvec.multiply(layout.height / 2 - padding));
    const triangles: number[] = [];
    for (let index = 0; index + 1 < laid.length; index += 2) {
        const point = corner
            .add(plane.xvec.multiply((laid[index] - minX) * textHeight))
            .add(plane.yvec.multiply((laid[index + 1] - maxY) * textHeight));
        triangles.push(point.x, point.y, point.z);
    }
    return triangles;
}
