// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

export interface KeptSegments {
    /// Kept segment coordinates (6 f32 per segment: start xyz, end xyz).
    position: number[];
    /// Index of each kept segment in the original data, used for per-segment ID mapping.
    indexes: number[];
}

/// Filters out segments whose start and end points are identical, keeps the rest, and reports their
/// indices in the original data; returns `undefined` when everything is degenerate.
///
/// The engine requires a standalone line object to contain at least one non-degenerate segment
/// (`EdgeSegment::start != EdgeSegment::end`); a line object with only degenerate segments makes the
/// entire scene rebuild fail. Such segments are common in sketches: each edge of a rectangle preview is
/// its own single-segment line object, and when the cursor is at the same height or same column as the
/// first point (including snap lock), the start and end points of two edges become identical. Degenerate
/// segments can neither be drawn nor picked, so dropping them does not affect display or selection.
///
/// Comparison is done in f32: the engine receives f32 vertices, so two endpoints that differ in f64 but
/// become identical after rounding to f32 are just as degenerate from the engine's point of view.
export function keepNonDegenerateSegments(position: Float32Array | number[]): KeptSegments | undefined {
    const segments: number[] = [];
    const indexes: number[] = [];
    for (let index = 0; index + 5 < position.length; index += 6) {
        const x1 = Math.fround(position[index]);
        const y1 = Math.fround(position[index + 1]);
        const z1 = Math.fround(position[index + 2]);
        const x2 = Math.fround(position[index + 3]);
        const y2 = Math.fround(position[index + 4]);
        const z2 = Math.fround(position[index + 5]);
        if (x1 === x2 && y1 === y2 && z1 === z2) continue;
        indexes.push(index / 6);
        for (let offset = 0; offset < 6; offset++) segments.push(position[index + offset]);
    }
    return indexes.length > 0 ? { position: segments, indexes } : undefined;
}
