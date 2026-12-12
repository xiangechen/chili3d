// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { AssemblyNode, AssemblyPart, INode, IShape, ISubShape } from "@chili3d/core";

/// Seeds keep the four ID kinds apart, so a face and an edge with the same descriptor cannot land on
/// the same number.
const FACE_SEED = 0x811c9dc5;
const FACE_TRACKED_SEED = 0x2545f491;
const EDGE_SEED = 0x9e3779b1;
const EDGE_TRACKED_SEED = 0x7f4a7c15;

/// The engine takes every ID as a u64 decimal string (`gcad` writes them through `BigInt`), and a
/// document keeps one per face and per edge — 900k of them for 50k bodies. A counter table would
/// retain a descriptor string and a value string per sub-shape for the whole session (measured at
/// ~150 MB of a 660 MB heap), so a face/edge ID is the 53-bit hash of its descriptor instead: the
/// same descriptor always yields the same number (the stability the counter provided, including
/// across geometry revisions for tracked IDs), and the table — along with every key it built — goes
/// away. 53 bits is the widest integer a double holds exactly, and the engine parses the decimal
/// string back into a u64, so an ID never collides within a mesh (12 faces for a box) and practically
/// never across one (birthday bound at 900k IDs: ~2e-8).
function hashedId(value: string, seed: number): string {
    let high = seed | 0;
    let low = (seed ^ 0x5bd1e995) | 0;
    for (let index = 0; index < value.length; index++) {
        const code = value.charCodeAt(index);
        high = Math.imul(high ^ code, 0x01000193);
        low = Math.imul(low ^ code, 0x85ebca6b);
        low ^= low >>> 15;
    }
    // 21 bits of one lane above 32 bits of the other: an exact integer below 2^53. Zero is the
    // engine's "no ID" value, so it is never returned.
    return `${(high >>> 11) * 4294967296 + (low >>> 0) || 1}`;
}

/// Counters for the IDs the document itself stores and compares: an entity ID and a geometry key are
/// kept in metadata, matched against the resident set, and used as `Map` keys, so they stay small,
/// monotonic and equal to the previous build's.
export class GingerIdMap {
    private nextId = 1n;
    private readonly ids = new Map<string, string>();
    private readonly revisions = new Map<string, number>();

    entity(node: INode, memberPath: readonly string[] = []): string {
        return this.id(`entity:${node.id}:${memberPath.join("/")}`);
    }

    geometry(shape: IShape, revision: number): string {
        return this.id(`geometry:${shape.id}:${revision}`);
    }

    lineGeometry(shape: IShape, revision: number): string {
        return this.id(`line-geometry:${shape.id}:${revision}`);
    }

    lineDecoration(node: INode, part: string, segment: number): string {
        return hashedId(`${node.id}\0${part}\0${segment}`, FACE_SEED);
    }

    /// A sub-shape's own id already names its parent shape (`<parent>_f0001`), which is what keeps the
    /// ID unique inside a mesh; `trackedId`, when present, is the persistent identity that must survive
    /// a rebuilt shape and wins over it.
    face(face: ISubShape, trackedId?: string): string {
        return trackedId ? hashedId(trackedId, FACE_TRACKED_SEED) : hashedId(face.id, FACE_SEED);
    }

    edge(edge: ISubShape, trackedId?: string): string {
        return trackedId ? hashedId(trackedId, EDGE_TRACKED_SEED) : hashedId(edge.id, EDGE_SEED);
    }

    revision(shape: IShape, bump: boolean): number {
        return this.revisionOf(shape.id, bump);
    }

    nodeRevision(node: INode, bump: boolean): number {
        return this.revisionOf(`mesh-node:${node.id}`, bump);
    }

    meshGeometry(node: INode, revision: number): string {
        return this.id(`mesh-geometry:${node.id}:${revision}`);
    }

    meshLineGeometry(node: INode, revision: number): string {
        return this.id(`mesh-line-geometry:${node.id}:${revision}`);
    }

    meshFace(node: INode, triangle: number): string {
        return hashedId(`${node.id}\0${triangle}`, FACE_SEED);
    }

    meshEdge(node: INode, segment: number): string {
        return hashedId(`${node.id}\0${segment}`, EDGE_SEED);
    }

    private revisionOf(key: string, bump: boolean): number {
        const previous = this.revisions.get(key) ?? 0;
        const revision = previous + (bump ? 1 : 0);
        this.revisions.set(key, revision);
        return revision;
    }

    assemblyEntity(node: AssemblyNode, instanceId: string): string {
        return this.id(`assembly-entity:${node.id}:${instanceId}`);
    }

    assemblyGeometry(node: AssemblyNode, part: AssemblyPart): string {
        return this.id(`assembly-geometry:${node.id}:${part.id}:${part.revision}`);
    }

    assemblyLineGeometry(node: AssemblyNode, part: AssemblyPart): string {
        return this.id(`assembly-line-geometry:${node.id}:${part.id}:${part.revision}`);
    }

    assemblyFace(node: AssemblyNode, partId: string, faceIndex: number): string {
        return hashedId(`${node.id}\0${partId}\0${faceIndex}`, FACE_SEED);
    }

    assemblyEdge(node: AssemblyNode, partId: string, edgeIndex: number): string {
        return hashedId(`${node.id}\0${partId}\0${edgeIndex}`, EDGE_SEED);
    }

    private id(key: string): string {
        let value = this.ids.get(key);
        if (value === undefined) {
            value = this.nextId.toString();
            this.nextId++;
            this.ids.set(key, value);
        }
        return value;
    }
}
