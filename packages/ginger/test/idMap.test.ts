// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { ISubShape } from "@chili3d/core";
import { GingerIdMap } from "../src/idMap";

function subShape(id: string): ISubShape {
    return { id } as ISubShape;
}

function node(id: string): never {
    return { id } as never;
}

describe("GingerIdMap derived face/edge IDs", () => {
    test("the same sub-shape keeps its ID and another one does not", () => {
        const ids = new GingerIdMap();
        expect(ids.face(subShape("body_f0001"))).toBe(ids.face(subShape("body_f0001")));
        expect(ids.edge(subShape("body_e0003"))).toBe(ids.edge(subShape("body_e0003")));
        expect(ids.face(subShape("body_f0001"))).not.toBe(ids.face(subShape("body_f0002")));
        // The kind is part of the identity, so one descriptor cannot name both a face and an edge.
        expect(ids.face(subShape("body_x"))).not.toBe(ids.edge(subShape("body_x")));
    });

    test("a tracked ID survives a rebuilt shape and an untracked ID follows it", () => {
        const ids = new GingerIdMap();
        expect(ids.face(subShape("first_f0001"), "tracked-face")).toBe(
            ids.face(subShape("rebuilt_f0001"), "tracked-face"),
        );
        expect(ids.edge(subShape("first_e0001"), "tracked-edge")).toBe(
            ids.edge(subShape("rebuilt_e0001"), "tracked-edge"),
        );
        expect(ids.face(subShape("first_f0001"))).not.toBe(ids.face(subShape("rebuilt_f0001")));
    });

    /// GCAD writes every ID with `BigInt`, and the renderer rejects a value that is not a safe
    /// integer, so a derived ID must be a decimal below 2^53 — never an exponent form, a fraction,
    /// or zero (the engine's "no ID").
    test("every ID parses as a u64 decimal below 2^53", () => {
        const ids = new GingerIdMap();
        const derived = [
            ids.face(subShape("solid_f0001")),
            ids.face(subShape("solid_f0001"), "tracked-face"),
            ids.edge(subShape("solid_e0001")),
            ids.edge(subShape("solid_e0001"), "tracked-edge"),
            ids.meshFace(node("mesh-node"), 12345),
            ids.meshEdge(node("mesh-node"), 67890),
            ids.lineDecoration(node("sketch-node"), "part", 42),
            ids.assemblyFace(node("assembly-node"), "part", 7),
            ids.assemblyEdge(node("assembly-node"), "part", 7),
        ];
        for (const id of derived) {
            expect(id).toMatch(/^[1-9]\d*$/);
            expect(BigInt(id) < 2n ** 53n).toBe(true);
        }
        expect(new Set(derived).size).toBe(derived.length);
    });
});
