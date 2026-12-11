// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    Matrix4,
    type ShapeType,
    ShapeTypes,
    VisualConfig,
    type VisualNode,
    type VisualState,
    VisualStates,
} from "@chili3d/core";
import type { WebModel } from "../lib/ginger_web";
import { GingerHighlighter } from "../src/highlighter";
import type { GingerTransientRenderer } from "../src/transientRenderer";
import type { GingerVisualObject } from "../src/visualObject";

function visual(node: object, surface: number[], lines: number[]): GingerVisualObject {
    return {
        node,
        entities: [{ surfaceInstanceIndexes: surface, lineInstanceIndexes: lines }],
        ghostFaces: false,
    } as unknown as GingerVisualObject;
}

function rendererMock() {
    return {
        setCadSelections: rs.fn((_json: string) => {}),
        setHighlightColors: rs.fn((_json: string) => {}),
    } as unknown as WebModel & {
        setCadSelections: ReturnType<typeof rs.fn>;
    };
}

/// A body-like visual whose entity carries the given vertices and two surface slots.
function vertexVisual(node: object, positions: number[], ranges: { start: number; count: number }[]) {
    const entity = {
        mesh: {
            faces: undefined,
            edges: undefined,
            vertexs: { position: new Float32Array(positions), range: ranges, size: 3 },
        },
        worldTransform: () => Matrix4.identity(),
        surfaceInstanceIndexes: [0, 1],
        lineInstanceIndexes: [2],
    };
    return {
        node,
        entities: [entity],
        ghostFaces: false,
    } as unknown as GingerVisualObject;
}

function transientMock() {
    let next = 1;
    const displayed: { id: number; datas: { position: Float32Array; size: number; color?: number }[] }[] = [];
    const removed: number[] = [];
    const transient = {
        displayMesh(datas: { position: Float32Array; size: number; color?: number }[]) {
            const id = next++;
            displayed.push({ id, datas });
            return id;
        },
        removeMesh(id: number) {
            removed.push(id);
        },
    } as unknown as GingerTransientRenderer;
    return { transient, displayed, removed };
}

describe("GingerHighlighter.apply", () => {
    test("does not republish when the selection is unchanged", () => {
        const first = visual({ name: "a" } as unknown as VisualNode, [0], [1]);
        const second = visual({ name: "b" } as unknown as VisualNode, [2], [3]);
        const visuals = [first, second];
        const highlighter = new GingerHighlighter(
            undefined,
            () => {},
            () => visuals,
        );
        const renderer = rendererMock();

        highlighter.addState(first, VisualStates.edgeSelected, ShapeTypes.shape);
        expect(highlighter.apply(renderer)).toBe(true);
        expect(renderer.setCadSelections).toHaveBeenCalledTimes(1);
        expect(JSON.parse(renderer.setCadSelections.mock.calls[0][0])).toEqual([
            { instanceIndex: 1, state: "selected" },
        ]);

        // Unrelated frames and a remove/add of the same effective state: the content is the same,
        // so nothing is serialized/republished and the caller need not draw again.
        expect(highlighter.apply(renderer)).toBe(false);
        highlighter.removeState(first, VisualStates.edgeSelected, ShapeTypes.shape);
        highlighter.addState(first, VisualStates.edgeSelected, ShapeTypes.shape);
        expect(highlighter.apply(renderer)).toBe(false);
        expect(renderer.setCadSelections).toHaveBeenCalledTimes(1);

        // A selection state change must be republished.
        highlighter.addState(second, VisualStates.edgeSelected, ShapeTypes.shape);
        highlighter.apply(renderer);
        expect(renderer.setCadSelections).toHaveBeenCalledTimes(2);
        expect(JSON.parse(renderer.setCadSelections.mock.calls[1][0])).toEqual([
            { instanceIndex: 1, state: "selected" },
            { instanceIndex: 3, state: "selected" },
        ]);
    });

    test("republishes when instance slots change (after a scene rebuild remaps them)", () => {
        const first = visual({ name: "a" } as unknown as VisualNode, [0], [1]);
        const visuals = [first];
        const highlighter = new GingerHighlighter(
            undefined,
            () => {},
            () => visuals,
        );
        const renderer = rendererMock();

        highlighter.addState(first, VisualStates.edgeSelected, ShapeTypes.shape);
        highlighter.apply(renderer);
        expect(JSON.parse(renderer.setCadSelections.mock.calls[0][0])).toEqual([
            { instanceIndex: 1, state: "selected" },
        ]);

        // After a full rebuild the same visual object's slots become new instance indexes, so the
        // old cache cannot be reused.
        (first.entities[0] as unknown as { surfaceInstanceIndexes: number[] }).surfaceInstanceIndexes = [7];
        (first.entities[0] as unknown as { lineInstanceIndexes: number[] }).lineInstanceIndexes = [8];
        highlighter.apply(renderer);
        expect(renderer.setCadSelections).toHaveBeenCalledTimes(2);
        expect(JSON.parse(renderer.setCadSelections.mock.calls[1][0])).toEqual([
            { instanceIndex: 8, state: "selected" },
        ]);
    });

    test.each([
        {
            name: "edge-only hover",
            state: VisualStates.edgeHighlight,
            expected: [{ instanceIndex: 1, state: "highlight" }],
        },
        {
            name: "face-only hover",
            state: VisualStates.faceHighlight,
            expected: [{ instanceIndex: 0, state: "highlight" }],
        },
        {
            name: "combined selection",
            state: (VisualStates.edgeSelected | VisualStates.faceSelected) as VisualState,
            expected: [
                { instanceIndex: 0, state: "selected" },
                { instanceIndex: 1, state: "selected" },
            ],
        },
    ])("maps a whole $name only to the requested geometry", ({ state, expected }) => {
        const body = visual({ name: "body" } as unknown as VisualNode, [0], [1]);
        const highlighter = new GingerHighlighter(
            undefined,
            () => {},
            () => [body],
        );
        const renderer = rendererMock();

        highlighter.addState(body, state, ShapeTypes.shape);
        highlighter.apply(renderer);

        expect(JSON.parse(renderer.setCadSelections.mock.calls[0][0])).toEqual(expected);
    });
});

describe("GingerHighlighter vertex states", () => {
    test("a single vertex does not tint the body's surfaces", () => {
        const visual = vertexVisual(
            { name: "body" },
            [1, 2, 3, 4, 5, 6],
            [
                { start: 0, count: 1 },
                { start: 1, count: 1 },
            ],
        );
        const { transient } = transientMock();
        const highlighter = new GingerHighlighter(
            transient,
            () => {},
            () => [visual],
        );
        const renderer = rendererMock();

        highlighter.addState(visual, VisualStates.edgeHighlight, ShapeTypes.vertex, 1);
        highlighter.apply(renderer);

        // Before the fix this branch emitted the entity's [0, 1] surface slots for vertex 7.
        expect(JSON.parse(renderer.setCadSelections.mock.calls[0][0])).toEqual([]);
    });

    test("draws the picked vertex as a transient point marker and removes it with the state", () => {
        const visual = vertexVisual(
            { name: "body" },
            [1, 2, 3, 4, 5, 6],
            [
                { start: 0, count: 1 },
                { start: 1, count: 1 },
            ],
        );
        const { transient, displayed, removed } = transientMock();
        const highlighter = new GingerHighlighter(
            transient,
            () => {},
            () => [visual],
        );
        const renderer = rendererMock();

        highlighter.addState(visual, VisualStates.edgeHighlight, ShapeTypes.vertex, 1);
        highlighter.apply(renderer);

        expect(displayed).toHaveLength(1);
        const data = displayed[0].datas[0];
        expect(data.size).toBe(5);
        expect(data.color).toBe(VisualConfig.highlightEdgeColor);
        // Vertex 1 of the second range, transformed by the entity's identity world transform.
        expect(Array.from(data.position)).toEqual([4, 5, 6]);

        // Unchanged frames keep the same marker instead of re-uploading it.
        highlighter.apply(renderer);
        expect(displayed).toHaveLength(1);

        highlighter.removeState(visual, VisualStates.edgeHighlight, ShapeTypes.vertex, 1);
        highlighter.apply(renderer);
        expect(removed).toEqual([displayed[0].id]);
    });

    test("resolves a global vertex range index to the entity that owns it", () => {
        // A ComponentNode expands into one entity per member, so the pick path reports a VISUAL-GLOBAL
        // range index (the preceding entities' vertex range counts are added). The marker must use the
        // owning entity's local range, not apply the global index to every entity.
        const first = {
            mesh: {
                faces: undefined,
                edges: undefined,
                vertexs: {
                    position: new Float32Array([0, 0, 0, 1, 0, 0]),
                    range: [
                        { start: 0, count: 1 },
                        { start: 1, count: 1 },
                    ],
                    size: 3,
                },
            },
            worldTransform: () => Matrix4.identity(),
            surfaceInstanceIndexes: [],
            lineInstanceIndexes: [],
        };
        const second = {
            mesh: {
                faces: undefined,
                edges: undefined,
                vertexs: {
                    position: new Float32Array([10, 0, 0]),
                    range: [{ start: 0, count: 1 }],
                    size: 3,
                },
            },
            worldTransform: () => Matrix4.identity(),
            surfaceInstanceIndexes: [],
            lineInstanceIndexes: [],
        };
        const visual = {
            node: { name: "component" },
            entities: [first, second],
            ghostFaces: false,
        } as unknown as GingerVisualObject;
        const { transient, displayed } = transientMock();
        const highlighter = new GingerHighlighter(
            transient,
            () => {},
            () => [visual],
        );
        const renderer = rendererMock();

        // 0 and 1 are the first body's two ranges; 2 is the second body's single range (2 preceding ranges).
        highlighter.addState(visual, VisualStates.edgeHighlight, ShapeTypes.vertex, 0);
        highlighter.addState(visual, VisualStates.edgeHighlight, ShapeTypes.vertex, 1);
        highlighter.addState(visual, VisualStates.edgeHighlight, ShapeTypes.vertex, 2);
        highlighter.apply(renderer);

        expect(displayed).toHaveLength(3);
        expect(displayed.map((entry) => Array.from(entry.datas[0].position))).toEqual([
            [0, 0, 0],
            [1, 0, 0],
            [10, 0, 0],
        ]);
    });

    test("drops a marker once its node is no longer among the visuals", () => {
        const body = vertexVisual({ name: "body" }, [1, 2, 3], [{ start: 0, count: 1 }]);
        const visuals = [body];
        const { transient, displayed, removed } = transientMock();
        const highlighter = new GingerHighlighter(
            transient,
            () => {},
            () => visuals,
        );
        const renderer = rendererMock();

        highlighter.addState(body, VisualStates.edgeHighlight, ShapeTypes.vertex, 0);
        highlighter.apply(renderer);
        expect(displayed).toHaveLength(1);

        // The node leaves the document: the marker must not keep reconciling from a stale visual.
        visuals.length = 0;
        highlighter.apply(renderer);
        expect(removed).toEqual([displayed[0].id]);
    });

    test("a whole vertex state marks every vertex", () => {
        const visual = vertexVisual(
            { name: "point" },
            [1, 2, 3, 4, 5, 6],
            [
                { start: 0, count: 1 },
                { start: 1, count: 1 },
            ],
        );
        const { transient, displayed } = transientMock();
        const highlighter = new GingerHighlighter(
            transient,
            () => {},
            () => [visual],
        );
        const renderer = rendererMock();

        highlighter.addState(visual, VisualStates.edgeSelected, ShapeTypes.vertex);
        highlighter.apply(renderer);

        expect(displayed).toHaveLength(1);
        expect(Array.from(displayed[0].datas[0].position)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(displayed[0].datas[0].color).toBe(VisualConfig.selectedEdgeColor);
    });

    test("a selected vertex uses the selected color at its own position", () => {
        const visual = vertexVisual(
            { name: "body" },
            [1, 2, 3, 4, 5, 6],
            [
                { start: 0, count: 1 },
                { start: 1, count: 1 },
            ],
        );
        const { transient, displayed } = transientMock();
        const highlighter = new GingerHighlighter(
            transient,
            () => {},
            () => [visual],
        );
        const renderer = rendererMock();

        highlighter.addState(visual, VisualStates.edgeSelected, ShapeTypes.vertex, 1);
        highlighter.apply(renderer);

        expect(displayed).toHaveLength(1);
        expect(Array.from(displayed[0].datas[0].position)).toEqual([4, 5, 6]);
        expect(displayed[0].datas[0].color).toBe(VisualConfig.selectedEdgeColor);
    });
});

describe("GingerHighlighter non-vertex states draw no vertex markers", () => {
    // The face/edge index names a surface/edge range, not a vertex range. Before the fix it was
    // fed to the vertex marker table, so an unrelated vertex range got a point drawn on it.
    test.each([
        { name: "face highlight", state: VisualStates.faceHighlight, type: ShapeTypes.face, index: 0 },
        { name: "face selection", state: VisualStates.faceSelected, type: ShapeTypes.face, index: 0 },
        { name: "edge highlight", state: VisualStates.edgeHighlight, type: ShapeTypes.edge, index: 1 },
        { name: "edge selection", state: VisualStates.edgeSelected, type: ShapeTypes.edge, index: 1 },
    ])("$name draws no vertex marker", ({ state, type, index }) => {
        const visual = vertexVisual(
            { name: "body" },
            [1, 2, 3, 4, 5, 6],
            [
                { start: 0, count: 1 },
                { start: 1, count: 1 },
            ],
        );
        const { transient, displayed } = transientMock();
        const highlighter = new GingerHighlighter(
            transient,
            () => {},
            () => [visual],
        );
        const renderer = rendererMock();

        highlighter.addState(visual, state, type, index);
        highlighter.apply(renderer);

        expect(displayed).toHaveLength(0);
        expect(highlighter.transientMarkerCount).toBe(0);
    });

    test("a combined face|vertex state still draws the vertex marker", () => {
        // Picking accepts both vertices and faces but reports the face state; the vertex bit must
        // still produce the marker (Three's `subVertexPart` checks the type the same way).
        const visual = vertexVisual(
            { name: "body" },
            [1, 2, 3, 4, 5, 6],
            [
                { start: 0, count: 1 },
                { start: 1, count: 1 },
            ],
        );
        const { transient, displayed } = transientMock();
        const highlighter = new GingerHighlighter(
            transient,
            () => {},
            () => [visual],
        );
        const renderer = rendererMock();

        highlighter.addState(
            visual,
            VisualStates.edgeSelected,
            (ShapeTypes.face | ShapeTypes.vertex) as ShapeType,
            1,
        );
        highlighter.apply(renderer);

        expect(displayed).toHaveLength(1);
        expect(Array.from(displayed[0].datas[0].position)).toEqual([4, 5, 6]);
        expect(highlighter.transientMarkerCount).toBe(1);
    });
});
