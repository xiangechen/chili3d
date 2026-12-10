// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { AssemblyNode, AssemblyPart, INode, IShape, ISubShape } from "@chili3d/core";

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
        return this.id(`line-decoration:${node.id}:${part}:${segment}`);
    }

    face(shape: IShape, face: ISubShape, trackedId?: string): string {
        return trackedId ? this.id(`tracked-face:${trackedId}`) : this.id(`face:${shape.id}:${face.id}`);
    }

    edge(shape: IShape, edge: ISubShape, trackedId?: string): string {
        return trackedId ? this.id(`tracked-edge:${trackedId}`) : this.id(`edge:${shape.id}:${edge.id}`);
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
        return this.id(`mesh-face:${node.id}:${triangle}`);
    }

    meshEdge(node: INode, segment: number): string {
        return this.id(`mesh-edge:${node.id}:${segment}`);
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
        return this.id(`assembly-face:${node.id}:${partId}:${faceIndex}`);
    }

    assemblyEdge(node: AssemblyNode, partId: string, edgeIndex: number): string {
        return this.id(`assembly-edge:${node.id}:${partId}:${edgeIndex}`);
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
