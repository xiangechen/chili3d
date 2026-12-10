// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IDocument } from "../document";
import { Id, Result } from "../foundation";
import type { I18nKeys } from "../i18n";
import { BoundingBox, Matrix4 } from "../math";
import { serializable, serialize } from "../serialize";
import type { IShape, IShapeMeshData, ISubShape, ShapeMeshRange } from "../shape";
import { VisualNode } from "./visualNode";

export interface AssemblyPartOptions {
    id: string;
    brep: string;
    revision?: number;
    bounds: number[];
}

@serializable()
export class AssemblyPart {
    @serialize()
    readonly id: string;

    @serialize()
    readonly brep: string;

    @serialize()
    readonly revision: number;

    @serialize()
    readonly bounds: number[];

    constructor(options: AssemblyPartOptions) {
        if (options.bounds.length !== 6) throw new Error("AssemblyPart bounds must contain 6 numbers");
        this.id = options.id;
        this.brep = options.brep;
        this.revision = options.revision ?? 0;
        this.bounds = [...options.bounds];
    }

    boundingBox(): BoundingBox {
        return new BoundingBox(
            { x: this.bounds[0], y: this.bounds[1], z: this.bounds[2] },
            { x: this.bounds[3], y: this.bounds[4], z: this.bounds[5] },
        );
    }
}

export interface AssemblyInstanceOptions {
    id: string;
    partId: string;
    transform?: Matrix4;
    materialId?: string;
}

@serializable()
export class AssemblyInstance {
    @serialize()
    readonly id: string;

    @serialize()
    readonly partId: string;

    @serialize()
    readonly transform: Matrix4;

    @serialize()
    readonly materialId?: string;

    constructor(options: AssemblyInstanceOptions) {
        this.id = options.id;
        this.partId = options.partId;
        this.transform = options.transform ?? Matrix4.identity();
        this.materialId = options.materialId;
    }
}

export interface AssemblyNodeOptions {
    document: IDocument;
    name: string;
    parts: AssemblyPart[];
    instances: AssemblyInstance[];
    materialId?: string;
    id?: string;
}

@serializable()
export class AssemblyNode extends VisualNode {
    @serialize()
    readonly parts: AssemblyPart[];

    @serialize()
    readonly instances: AssemblyInstance[];

    @serialize()
    readonly materialId?: string;

    private readonly partMap: Map<string, AssemblyPart>;
    private readonly instanceMap: Map<string, AssemblyInstance>;
    private readonly meshes = new Map<string, IShapeMeshData>();
    private readonly materialized = new Map<string, Result<IShape>>();

    constructor(options: AssemblyNodeOptions) {
        super(options.document, options.name, options.id ?? Id.generate());
        this.parts = [...options.parts];
        this.instances = [...options.instances];
        this.materialId = options.materialId;
        this.partMap = new Map(this.parts.map((part) => [part.id, part]));
        this.instanceMap = new Map(this.instances.map((instance) => [instance.id, instance]));
        for (const instance of this.instances) {
            if (!this.partMap.has(instance.partId))
                throw new Error(`Assembly part not found: ${instance.partId}`);
        }
    }

    override display(): I18nKeys {
        return "body.group";
    }

    part(id: string): AssemblyPart | undefined {
        return this.partMap.get(id);
    }

    instance(id: string): AssemblyInstance | undefined {
        return this.instanceMap.get(id);
    }

    meshFor(partId: string): IShapeMeshData | undefined {
        return this.meshes.get(partId);
    }

    setMesh(partId: string, mesh: IShapeMeshData): void {
        if (!this.partMap.has(partId)) throw new Error(`Assembly part not found: ${partId}`);
        this.meshes.set(partId, mesh);
    }

    evictMesh(partId: string): boolean {
        return this.meshes.delete(partId);
    }

    residentPartIds(): string[] {
        return [...this.meshes.keys()];
    }

    materializedPartCount(): number {
        return this.materialized.size;
    }

    materializePart(partId: string): Result<IShape> {
        const cached = this.materialized.get(partId);
        if (cached) return cached;
        const part = this.partMap.get(partId);
        const result = part
            ? this.document.application.shapeProvider.converter.convertFromBrep(part.brep)
            : Result.err(`Assembly part not found: ${partId}`);
        this.materialized.set(partId, result);
        return result;
    }

    resolveRange(partId: string, range: ShapeMeshRange): ISubShape | undefined {
        if (typeof range.shape.findAncestor === "function") return range.shape;
        const parent = this.materializePart(partId);
        if (!parent.isOk) return undefined;
        const source = parent.value.findSubShapes(range.shape.shapeType)[range.shape.index];
        if (!source) return undefined;
        const resolved = Object.assign(source, {
            index: range.shape.index,
            parent: parent.value,
        }) as ISubShape;
        range.shape = resolved;
        return resolved;
    }

    localBoundingBox(): BoundingBox | undefined {
        let result: BoundingBox | undefined;
        for (const instance of this.instances) {
            const part = this.partMap.get(instance.partId);
            if (!part) continue;
            const bounds = BoundingBox.transformed(part.boundingBox(), instance.transform);
            result = result ? BoundingBox.combine(result, bounds) : bounds;
        }
        return result;
    }

    override boundingBox(): BoundingBox | undefined {
        const bounds = this.localBoundingBox();
        return bounds ? BoundingBox.transformed(bounds, this.transform) : undefined;
    }

    override disposeInternal(): void {
        this.meshes.clear();
        for (const shape of this.materialized.values()) shape.unchecked()?.dispose();
        this.materialized.clear();
        super.disposeInternal();
    }
}
