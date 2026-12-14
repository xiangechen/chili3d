// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    Annotation,
    type AssemblyInstance,
    AssemblyNode,
    type AssemblyPart,
    ComponentNode,
    DefaultDarkEdgeColor,
    DefaultLightEdgeColor,
    type EdgeMeshData,
    type FaceMeshData,
    type IDocument,
    type IShape,
    type Material,
    Matrix4,
    MeshDataUtils,
    MeshNode,
    type ShapeMeshRange,
    ShapeNode,
    type Texture,
    VisualConfig,
    type VisualNode,
} from "@chili3d/core";
import type { GingerIdMap } from "./idMap";
import { keepNonDegenerateSegments } from "./segments";
import { TextureCache, TexturePayloadBuilder, wrapBits } from "./textureCache";
import {
    type GingerDocument,
    type GingerInstance,
    type GingerMaterial,
    type GingerPatch,
    type GingerPatchResult,
    type GingerTextureSlot,
    unsupported,
} from "./types";
import {
    type GingerEntityMetadata,
    GingerVisualEntity,
    type GingerVisualObject,
    HIDDEN_FLAG,
} from "./visualObject";

interface GeometryEntry {
    key: string;
    lineKey: string;
    meshIndex: number;
    lineMeshIndex: number;
    /// The line mesh keys written for this geometry. `addEdges` always writes exactly one line mesh
    /// (the engine allows one line geometry per entity, so line types/colors are merged), each needing
    /// a line instance; the array keeps the per-key instance loop in `addEntity`.
    lineKeys: string[];
    /// The engine ID of each face/edge range in range order; shared by every entity placed from this
    /// geometry (see `GingerEntityMetadata.faceSources`).
    faceSources: readonly string[];
    edgeSources: readonly string[];
}

interface ExpandState {
    entities: GingerVisualEntity[];
    faceRangeOffset: number;
    edgeRangeOffset: number;
}

interface BuildCacheState {
    geometries: Map<string, GeometryEntry>;
    shapeRevisions: Map<string, number>;
    materialIndexes: Map<string, number>;
    materialSignatures: Map<string, string>;
    residentGeometryKeys: Set<string>;
}

export interface GingerPatchCandidate {
    patch: GingerPatch;
    entities: Map<GingerVisualObject, GingerVisualEntity[]>;
}

export interface AssemblyBuildSnapshot {
    /// Node world transforms indexed by `node.id` (16 f32 values).
    readonly nodeWorldTransforms: ReadonlyMap<string, readonly number[]>;
    /// Instance local transforms indexed by `${node.id}:${instance.id}`.
    readonly instanceTransforms: ReadonlyMap<string, readonly number[]>;
    /// Visual flags indexed by `node.id` (values derived from visible/locked).
    readonly flagsByNode: ReadonlyMap<string, number>;
}

export interface AssemblyPartBuilder {
    build(node: AssemblyNode, part: AssemblyPart): GingerDocument;
    commit(): void;
    /// Optional: on build failure, restore the cache state from before `prepareAssemblyParts`.
    abort?(): void;
}

export class SceneAdapter {
    /// Asynchronous decode cache for material textures; the visual context subscribes to `onDecoded`
    /// and rebuilds once when the texture arrives.
    readonly textures = new TextureCache();
    private textureBuilder?: TexturePayloadBuilder;
    private readonly geometries = new Map<string, GeometryEntry>();
    private readonly shapeRevisions = new Map<string, number>();
    private readonly materialIndexes = new Map<string, number>();
    private readonly materialSignatures = new Map<string, string>();
    /// The most recent per-node material array signature. Per-face materials are baked into geometry,
    /// so a material array change must increment the geometry version; this cache is not cleared by a
    /// full build. The key includes the node id: two nodes sharing one `IShape` (a `BodyInstanceNode`
    /// places its source's shape) each have their own paint, and a shared slot would let whichever
    /// node builds first decide the bump for the other.
    private readonly shapeMaterialKeys = new Map<string, string>();
    /// Geometry variants whose baked data depends on the node's paint. `GingerIdMap` only accepts a
    /// numeric revision, so variants take revisions from a reserved range the shape counter never
    /// reaches; the map persists across builds so a variant keeps its key.
    private readonly geometryVariantRevisions = new Map<string, number>();
    private nextGeometryVariantRevision = 1_000_000_000;
    /// `includeEdges` of the most recent full build. A patch only touches the changed visuals, so an
    /// edge-visibility toggle needs a full rebuild to remove the other visuals' line instances.
    private builtIncludeEdges = true;
    /// Whether the last full build still had an undecoded texture. Patches carry no texture payload,
    /// so consuming the revision with one would silently keep the untextured scene.
    private texturesMissing = false;
    private readonly residentGeometryKeys = new Set<string>();
    /// Wireframe mode: surface instances carry the hidden bit, edge instances as usual (matching
    /// Three's Solid/Wireframe layers). Written by the visual context; both rebuilds and patches must
    /// honor it, otherwise a rebuild after switching back to wireframe would draw the surfaces again.
    facesVisible = true;
    /// A shape the Worker pool is meshing right now (`OccMeshLoader.isPending`). Expanding it would
    /// read `node.mesh`, run the synchronous mesher on the main thread, and make the Worker answer
    /// unusable (`OccShape.adoptMesh` refuses once a mesh exists) — so a progressive build leaves it
    /// out and the patch that lands with its Worker mesh adds it.
    pendingMesh?: (shape: IShape) => boolean;

    constructor(
        readonly document: IDocument,
        readonly ids: GingerIdMap,
    ) {}

    assemblyGeometryKey(node: AssemblyNode, part: AssemblyPart, line: boolean): string {
        return line ? this.ids.assemblyLineGeometry(node, part) : this.ids.assemblyGeometry(node, part);
    }

    build(visuals: readonly GingerVisualObject[], includeEdges = true): GingerDocument {
        this.resetBuildCaches();
        this.textureBuilder = new TexturePayloadBuilder();
        const result: GingerDocument = {
            materials: [],
            meshes: [],
            lineMeshes: [],
            instances: [],
            lineInstances: [],
        };
        for (const visual of visuals) {
            visual.entities = this.expand(visual);
            for (const entity of visual.entities) {
                this.addEntity(visual, entity, result, this.materialIndexes, includeEdges);
            }
            this.reservePendingMaterials(visual, result);
            visual.shapeDirty = false;
        }
        for (const [id, index] of this.materialIndexes) {
            const source = this.materialSource(id);
            this.materialSignatures.set(id, this.materialSignature(source, result.materials[index]));
        }
        const textures = this.textureBuilder.build();
        this.texturesMissing = this.textureBuilder.missing;
        this.textureBuilder = undefined;
        if (textures) result.textures = textures;
        for (const mesh of [...result.meshes, ...result.lineMeshes]) this.residentGeometryKeys.add(mesh.key);
        this.builtIncludeEdges = includeEdges;
        return result;
    }

    /// Begin a per-part incremental directory build. First precompute the global material palette in
    /// `visuals` order and each assembly visual's instance order, so every part document carries the
    /// same `materials` and reuses the same set of materialIds, consistent with the material indexes
    /// of the whole `build()`.
    prepareAssemblyParts(
        visuals: readonly GingerVisualObject[],
        includeEdges = true,
        snapshot?: AssemblyBuildSnapshot,
    ): AssemblyPartBuilder {
        const saved = this.captureBuildState();
        this.resetBuildCaches();
        try {
            const palette: GingerMaterial[] = [];
            const indexes = new Map<string, number>();
            const owners = new Map<AssemblyNode, GingerVisualObject>();
            for (const visual of visuals) {
                if (!(visual.node instanceof AssemblyNode)) continue;
                const node = visual.node;
                owners.set(node, visual);
                for (const instance of node.instances) {
                    const source = this.assemblyMaterialId(node, instance);
                    if (indexes.has(source)) continue;
                    const sourceMaterial = this.materialSource(source);
                    if (this.hasTextures(sourceMaterial)) {
                        unsupported("Assembly streaming material textures (Material.map)");
                    }
                    const material = this.material(sourceMaterial);
                    indexes.set(source, palette.length);
                    this.materialSignatures.set(source, this.materialSignature(sourceMaterial, material));
                    palette.push(material);
                }
            }
            for (const [source, index] of indexes) this.materialIndexes.set(source, index);
            const materials = [...palette];
            const pending = new Map<GingerVisualObject, GingerVisualEntity[]>();
            for (const visual of owners.values()) pending.set(visual, []);
            return {
                build: (node, part) =>
                    this.assemblyPartDocument(node, part, owners, pending, materials, includeEdges, snapshot),
                commit: () => {
                    for (const [visual, entities] of pending) {
                        visual.entities = entities;
                        visual.shapeDirty = false;
                    }
                },
                abort: () => this.restoreBuildState(saved),
            };
        } catch (error) {
            // Material resolution may throw `unsupported` synchronously; the builder has not been
            // returned yet, so the caller will not call abort. Restore proactively before throwing, so
            // a half-cleared cache does not affect the subsequent full rebuild.
            this.restoreBuildState(saved);
            throw error;
        }
    }

    /// Record a cache snapshot from before the incremental build; the values themselves are not
    /// modified, so a shallow copy suffices.
    private captureBuildState(): BuildCacheState {
        return {
            geometries: new Map(this.geometries),
            shapeRevisions: new Map(this.shapeRevisions),
            materialIndexes: new Map(this.materialIndexes),
            materialSignatures: new Map(this.materialSignatures),
            residentGeometryKeys: new Set(this.residentGeometryKeys),
        };
    }

    private restoreBuildState(state: BuildCacheState): void {
        this.replaceMap(this.geometries, state.geometries);
        this.replaceMap(this.shapeRevisions, state.shapeRevisions);
        this.replaceMap(this.materialIndexes, state.materialIndexes);
        this.replaceMap(this.materialSignatures, state.materialSignatures);
        this.residentGeometryKeys.clear();
        for (const key of state.residentGeometryKeys) this.residentGeometryKeys.add(key);
    }

    private replaceMap<K, V>(target: Map<K, V>, source: ReadonlyMap<K, V>): void {
        target.clear();
        for (const [key, value] of source) target.set(key, value);
    }

    setResidentGeometryKeys(keys: Iterable<string>): void {
        this.residentGeometryKeys.clear();
        for (const key of keys) this.residentGeometryKeys.add(key);
    }

    refreshAssemblyEntities(visuals: readonly GingerVisualObject[]): void {
        for (const visual of visuals) {
            if (!(visual.node instanceof AssemblyNode)) continue;
            visual.entities = this.expandAssembly(visual, visual.node, undefined, false);
            visual.shapeDirty = false;
            this.refreshAssemblyEntityRanges(visual.entities);
        }
    }

    refreshAssemblyEntityRanges(entities: readonly GingerVisualEntity[]): void {
        for (const entity of entities) {
            const metadata = entity.metadata;
            if (!(entity.node instanceof AssemblyNode) || !metadata) continue;
            if (metadata.faceSources.length > 0 || metadata.edgeSources.length > 0) continue;
            const mesh = entity.mesh;
            if (!mesh) continue;
            if (mesh.faces?.index.length) {
                metadata.faceSources = this.faceIds(
                    mesh.faces,
                    entity.node,
                    undefined,
                    entity.partId,
                ).sources;
            }
            if (mesh.edges?.position.length) {
                const runs = edgeColorRuns(mesh.edges);
                metadata.edgeSources = this.edgeIds(
                    mesh.edges,
                    entity.node,
                    undefined,
                    entity.partId,
                    runs,
                ).sources;
            }
        }
    }

    private resetBuildCaches(): void {
        this.geometries.clear();
        this.shapeRevisions.clear();
        this.materialIndexes.clear();
        this.materialSignatures.clear();
        this.residentGeometryKeys.clear();
    }

    /// The material resolution order for assembly entities must match `GingerVisualEntity.materialId`
    /// exactly.
    private assemblyMaterialId(node: AssemblyNode, instance: AssemblyInstance): string {
        const source =
            instance.materialId ?? node.materialId ?? this.document.modelManager.materials.at(0)?.id ?? "";
        if (typeof source !== "string") unsupported("faceMaterialPair/material array");
        return source;
    }

    private materialSource(source: string): Material | undefined {
        return this.document.modelManager.materials.find((item) => item.id === source);
    }

    /// Build a document containing a single part: the mesh must already be ready from the caller's
    /// `setMesh`; entities are first appended to pending and only merged into their visual by `commit`
    /// after the whole directory succeeds. Geometry caches are cleared per part so meshIndex does not
    /// leak into another document.
    private assemblyPartDocument(
        node: AssemblyNode,
        part: AssemblyPart,
        owners: ReadonlyMap<AssemblyNode, GingerVisualObject>,
        pending: Map<GingerVisualObject, GingerVisualEntity[]>,
        materials: readonly GingerMaterial[],
        includeEdges: boolean,
        snapshot?: AssemblyBuildSnapshot,
    ): GingerDocument {
        const visual = owners.get(node);
        if (!visual) throw new Error(`Assembly visual object does not exist: ${node.id}`);
        if (!node.meshFor(part.id)) throw new Error(`Assembly part is missing a mesh: ${part.id}`);
        this.geometries.clear();
        const result: GingerDocument = {
            materials: [...materials],
            meshes: [],
            lineMeshes: [],
            instances: [],
            lineInstances: [],
        };
        const entities = this.expandAssembly(visual, node, snapshot).filter(
            (entity) => entity.partId === part.id,
        );
        for (const entity of entities) {
            this.addEntity(visual, entity, result, this.materialIndexes, includeEdges, snapshot);
        }
        pending.get(visual)?.push(...entities);
        return result;
    }

    buildPatch(
        changed: readonly GingerVisualObject[],
        removed: readonly GingerVisualObject[],
        includeEdges: boolean,
    ): GingerPatchCandidate | undefined {
        // A patch carries geometry/instances only. A texture uploaded since the last full build has
        // no channel here, and an edge-visibility toggle cannot remove the line instances of the
        // visuals this patch does not touch; either would silently consume the revision. Refusing
        // makes the caller fall back to a full rebuild.
        if (this.texturesMissing) return undefined;
        if (includeEdges !== this.builtIncludeEdges) return undefined;
        const result: GingerDocument = {
            materials: [],
            meshes: [],
            lineMeshes: [],
            instances: [],
            lineInstances: [],
        };
        const materialIds = new Map(this.materialIndexes);
        const candidates = new Map<GingerVisualObject, GingerVisualEntity[]>();
        const invalidatedShapes = new Set<string>();
        for (const visual of changed) {
            if (visual.shapeDirty && visual.shapeId && !invalidatedShapes.has(visual.shapeId)) {
                this.shapeRevisions.delete(visual.shapeId);
                invalidatedShapes.add(visual.shapeId);
            }
            const entities = this.expand(visual);
            if (entities.some((entity) => this.materialChanged(entity.materialId))) return undefined;
            candidates.set(visual, entities);
            for (const entity of entities) {
                this.addEntity(visual, entity, result, materialIds, includeEdges);
            }
        }
        if (result.materials.length > 0) return undefined;
        const operations: GingerPatch["operations"] = [
            ...result.instances.map((instance) => ({
                kind: "upsert" as const,
                role: "surface" as const,
                ...instance,
            })),
            ...result.lineInstances.map((instance) => ({
                kind: "upsert" as const,
                role: "line" as const,
                ...instance,
            })),
        ];
        const upserts = new Set(
            operations.map((operation) => this.roleKey(operation.entityId, operation.role)),
        );
        const removals = new Set<string>();
        // The same node may be removed and then added back (transfer + insertAfter are two
        // notifications): a role already upserted must not also be removed, and the same visual must
        // not be removed twice when it appears in both lists.
        for (const visual of changed) {
            this.collectRemovedRoles(visual.entities, upserts, removals, operations);
        }
        for (const visual of removed) {
            this.collectRemovedRoles(visual.entities, upserts, removals, operations);
        }
        if (operations.length === 0) return undefined;
        return {
            patch: {
                meshes: result.meshes.filter((mesh) => !this.residentGeometryKeys.has(mesh.key)),
                lineMeshes: result.lineMeshes.filter((mesh) => !this.residentGeometryKeys.has(mesh.key)),
                operations,
            },
            entities: candidates,
        };
    }

    commitPatch(
        candidate: GingerPatchCandidate,
        result: GingerPatchResult,
        changed: readonly GingerVisualObject[],
    ): void {
        for (const key of result.reclaimedGeometryKeys) {
            this.residentGeometryKeys.delete(key);
            this.geometries.delete(key);
        }
        for (const mesh of [...candidate.patch.meshes, ...candidate.patch.lineMeshes]) {
            this.residentGeometryKeys.add(mesh.key);
        }
        const visuals = new Map<string, GingerVisualEntity>();
        for (const visual of changed) {
            const entities = candidate.entities.get(visual);
            if (!entities) continue;
            visual.entities = entities;
            visual.shapeDirty = false;
            for (const entity of entities) {
                if (entity.metadata) visuals.set(entity.metadata.entityId, entity);
            }
        }
        for (const operation of result.operations) {
            const entity = visuals.get(operation.entityId);
            if (!entity) continue;
            if (operation.role === "surface") {
                entity.instanceIndex = operation.instances[0];
                entity.surfaceInstanceIndexes = operation.instances;
            } else {
                entity.lineInstanceIndex = operation.instances[0];
                entity.lineInstanceIndexes = operation.instances;
            }
        }
    }

    private collectRemovedRoles(
        previous: readonly GingerVisualEntity[],
        upserts: ReadonlySet<string>,
        removals: Set<string>,
        operations: GingerPatch["operations"],
    ): void {
        for (const entity of previous) {
            const id = entity.metadata?.entityId;
            if (!id) continue;
            const surface = this.roleKey(id, "surface");
            if (entity.instanceIndex !== undefined && !upserts.has(surface) && !removals.has(surface)) {
                removals.add(surface);
                operations.push({ kind: "remove", entityId: id, role: "surface" });
            }
            const line = this.roleKey(id, "line");
            if (entity.lineInstanceIndex !== undefined && !upserts.has(line) && !removals.has(line)) {
                removals.add(line);
                operations.push({ kind: "remove", entityId: id, role: "line" });
            }
        }
    }

    private roleKey(entityId: string, role: "surface" | "line"): string {
        return `${entityId}\0${role}`;
    }

    /// Adds the materials of shapes the Worker pool is still meshing to the palette. Their geometry
    /// arrives through a patch, and a patch carries no material channel: a material first used by a
    /// late arrival would force a whole-scene rebuild instead of the incremental one.
    private reservePendingMaterials(visual: GingerVisualObject, result: GingerDocument): void {
        const reserve = (node: unknown) => {
            // Components nest; the outermost expands every member's mesh.
            if (node instanceof ComponentNode) {
                for (const member of node.component.nodes) reserve(member);
                return;
            }
            if (!(node instanceof ShapeNode) || !this.isMeshPending(node)) return;
            this.materialIndex(node.materialId, result, this.materialIndexes);
        };
        reserve(visual.node);
    }

    /// Whether the Worker pool is meshing this node's shape right now. Only a `ShapeNode` can be
    /// pending: an assembly part carries its own mesh, and a `MeshNode` arrived with one.
    private isMeshPending(node: ShapeNode): boolean {
        if (this.pendingMesh === undefined) return false;
        const shape = node.shape;
        return shape.isOk && this.pendingMesh(shape.value);
    }

    private expand(visual: GingerVisualObject): GingerVisualEntity[] {
        if (visual.node instanceof ShapeNode) {
            return this.isMeshPending(visual.node)
                ? []
                : [new GingerVisualEntity(visual.node, Matrix4.identity(), visual)];
        }
        if (visual.node instanceof MeshNode) {
            return [new GingerVisualEntity(visual.node, Matrix4.identity(), visual)];
        }
        if (visual.node instanceof AssemblyNode) return this.expandAssembly(visual, visual.node);
        if (!(visual.node instanceof ComponentNode)) {
            unsupported(`Node type ${visual.node.constructor.name}`);
        }
        const state: ExpandState = { entities: [], faceRangeOffset: 0, edgeRangeOffset: 0 };
        this.expandNodes(visual, visual.node.component.nodes, Matrix4.identity(), [], state);
        return state.entities;
    }

    private expandAssembly(
        visual: GingerVisualObject,
        node: AssemblyNode,
        snapshot?: AssemblyBuildSnapshot,
        requireMesh = true,
    ): GingerVisualEntity[] {
        const entities: GingerVisualEntity[] = [];
        for (const instance of node.instances) {
            if (!node.part(instance.partId)) continue;
            if (requireMesh && !node.meshFor(instance.partId)) continue;
            // During snapshot builds the instance local transform also comes from the snapshot; the
            // entity's own worldTransform still composes the live node transform (used by later
            // incremental sync), while the directory's final matrix is recomputed from the snapshot by
            // instance().
            // Boundary (S-4): instance local transforms are treated as readonly in core and incremental
            // sync never re-reads `instance.transform`; if core later allows in-place instance transform
            // edits, the snapshot must be extended accordingly.
            const local = snapshot?.instanceTransforms.get(`${node.id}:${instance.id}`);
            const entity = new GingerVisualEntity(
                node,
                local ? Matrix4.fromArray(local) : instance.transform,
                visual,
                instance.partId,
                instance.id,
            );
            entity.metadata = {
                entityId: this.ids.assemblyEntity(node, instance.id),
                geometryKey: "",
                faceSources: [],
                edgeSources: [],
                faceRangeOffset: 0,
                edgeRangeOffset: 0,
            };
            entities.push(entity);
        }
        return entities;
    }

    private expandNodes(
        owner: GingerVisualObject,
        nodes: readonly VisualNode[],
        parentTransform: Matrix4,
        memberPath: string[],
        state: ExpandState,
    ): void {
        for (const node of nodes) {
            const transform = node.transform.multiply(parentTransform);
            const path = [...memberPath, node.id];
            if (node instanceof ComponentNode) {
                this.expandNodes(owner, node.component.nodes, transform, path, state);
                continue;
            }
            // Member annotations have no Shape: the visual context registers them with the transient
            // layer, and they do not participate in merged meshes.
            if (node instanceof Annotation) continue;
            if (!(node instanceof ShapeNode)) unsupported(`Component member ${node.constructor.name}`);
            // A member still queued to the Worker pool is left out for now; the patch that lands
            // with its mesh adds it, and the range offsets are recomputed from the members present.
            if (this.isMeshPending(node)) continue;
            const entity = new GingerVisualEntity(node, transform, owner);
            entity.metadata = {
                entityId: this.ids.entity(owner.node, path),
                geometryKey: "",
                faceSources: [],
                edgeSources: [],
                faceRangeOffset: state.faceRangeOffset,
                edgeRangeOffset: state.edgeRangeOffset,
            };
            state.entities.push(entity);
            state.faceRangeOffset += node.mesh.faces?.range.length ?? 0;
            state.edgeRangeOffset += node.mesh.edges?.range.length ?? 0;
        }
    }

    private addEntity(
        visual: GingerVisualObject,
        entity: GingerVisualEntity,
        result: GingerDocument,
        materialIds: Map<string, number>,
        includeEdges: boolean,
        snapshot?: AssemblyBuildSnapshot,
    ): void {
        const node = entity.node;
        let geometry: GeometryEntry;
        if (node instanceof AssemblyNode) {
            geometry = this.assemblyGeometry(entity, node, result, includeEdges, materialIds);
        } else if (node instanceof MeshNode) {
            geometry = this.meshNodeGeometry(visual, entity, node, result, includeEdges, materialIds);
        } else {
            if (!node.shape.isOk) unsupported(`Shape is not initialized: ${node.shape.error}`);
            geometry = this.geometry(visual, entity, node.shape.value, result, includeEdges, materialIds);
        }
        const materialId = this.materialIndex(entity.materialId, result, materialIds);
        const previous = entity.metadata;
        const metadata: GingerEntityMetadata = {
            entityId: previous?.entityId ?? this.ids.entity(visual.node),
            geometryKey: geometry.key,
            lineGeometryKey: geometry.lineMeshIndex >= 0 ? geometry.lineKey : undefined,
            faceSources: geometry.faceSources,
            edgeSources: geometry.edgeSources,
            faceRangeOffset: previous?.faceRangeOffset ?? 0,
            edgeRangeOffset: previous?.edgeRangeOffset ?? 0,
        };
        entity.metadata = metadata;
        const input = this.instance(visual, entity, geometry, materialId, snapshot);
        // A document instance may be split into multiple render slots, so the array index is not the
        // renderer slot; the real index is backfilled by the renderer via applyInstanceMapping, and on
        // the patch path by commitPatch.
        if (geometry.meshIndex >= 0) {
            entity.instanceIndex = undefined;
            entity.surfaceInstanceIndexes = [];
            result.instances.push(input);
        } else {
            entity.instanceIndex = undefined;
            entity.surfaceInstanceIndexes = [];
        }
        entity.lineInstanceIndex = undefined;
        entity.lineInstanceIndexes = [];
        // Each line mesh split out by line type/color gets one line instance: the engine merges multiple
        // instances of the same entity per entity, and picking and highlighting remain per entity. Edge
        // instances do not carry the ghost bit: whole-entity faceTransparent only yields the surfaces,
        // while edges still show (and remain pickable and highlightable).
        const lineFlags = snapshot?.flagsByNode.get(entity.node.id) ?? visual.flags;
        for (const key of geometry.lineKeys) {
            result.lineInstances.push({ ...input, mesh: key, flags: lineFlags });
        }
    }

    private assemblyGeometry(
        entity: GingerVisualEntity,
        node: AssemblyNode,
        result: GingerDocument,
        includeEdges: boolean,
        materialIds: Map<string, number>,
    ): GeometryEntry {
        const part = entity.partId ? node.part(entity.partId) : undefined;
        if (!part) unsupported("Assembly entity is missing its part definition");
        const key = this.ids.assemblyGeometry(node, part);
        const cached = this.geometries.get(key);
        if (cached) return cached;
        const entry: GeometryEntry = {
            key,
            lineKey: this.ids.assemblyLineGeometry(node, part),
            meshIndex: -1,
            lineMeshIndex: -1,
            lineKeys: [],
            faceSources: [],
            edgeSources: [],
        };
        const mesh = entity.mesh;
        if (mesh?.faces?.index.length) {
            entry.meshIndex = result.meshes.length;
            this.addFaces(result, entry, entity.node, undefined, mesh.faces, materialIds, part.id);
        }
        if (includeEdges && mesh?.edges?.position.length) {
            const start = result.lineMeshes.length;
            this.addEdges(result, entry, entity.node, undefined, mesh.edges, part.id);
            if (result.lineMeshes.length > start) entry.lineMeshIndex = start;
        }
        this.geometries.set(key, entry);
        return entry;
    }

    private geometry(
        visual: GingerVisualObject,
        entity: GingerVisualEntity,
        shape: IShape,
        result: GingerDocument,
        includeEdges: boolean,
        materialIds: Map<string, number>,
    ): GeometryEntry {
        let revision = this.shapeRevisions.get(shape.id);
        if (revision === undefined) {
            const contentChanged = visual.shapeDirty && visual.shapeId === shape.id;
            revision = this.ids.revision(
                shape,
                contentChanged || this.materialsChangedFor(shape.id, entity.node),
            );
            this.shapeRevisions.set(shape.id, revision);
        }
        visual.shapeId = shape.id;
        // Per-face materials are baked into the mesh as a per-triangle table. A BodyInstanceNode
        // places its source's shape (same `shape.id`) under its own paint, so the paint is part of
        // the key; identical paint still shares one entry.
        const variantRevision = this.geometryVariantRevision(
            shape.id,
            revision,
            this.materialTableSignature(entity.node),
        );
        const key = this.ids.geometry(shape, variantRevision);
        const cached = this.geometries.get(key);
        if (cached) return cached;
        const entry: GeometryEntry = {
            key,
            lineKey: this.ids.lineGeometry(shape, variantRevision),
            meshIndex: -1,
            lineMeshIndex: -1,
            lineKeys: [],
            faceSources: [],
            edgeSources: [],
        };
        const mesh = entity.mesh;
        if (!mesh) unsupported("Entity is missing a display mesh");
        if (mesh.faces?.index.length) {
            entry.meshIndex = result.meshes.length;
            this.addFaces(result, entry, entity.node, shape, mesh.faces, materialIds);
        }
        if (includeEdges && mesh.edges?.position.length) {
            const start = result.lineMeshes.length;
            this.addEdges(result, entry, entity.node, shape, mesh.edges);
            if (result.lineMeshes.length > start) entry.lineMeshIndex = start;
        }
        this.geometries.set(key, entry);
        return entry;
    }

    /// Geometry of a pure mesh node: no kernel shape and no sub-shape ranges; vertices/indices come
    /// directly from `MeshNode.mesh`. When the `mesh` property changes (`visual.shapeDirty`) the
    /// revision increments and the old geometry key is invalidated.
    private meshNodeGeometry(
        visual: GingerVisualObject,
        entity: GingerVisualEntity,
        node: MeshNode,
        result: GingerDocument,
        includeEdges: boolean,
        materialIds: Map<string, number>,
    ): GeometryEntry {
        const revision = this.ids.nodeRevision(
            node,
            (visual.shapeDirty && visual.shapeId === node.id) || this.materialsChangedFor(node.id, node),
        );
        visual.shapeId = node.id;
        const key = this.ids.meshGeometry(node, revision);
        const cached = this.geometries.get(key);
        if (cached) return cached;
        const entry: GeometryEntry = {
            key,
            lineKey: this.ids.meshLineGeometry(node, revision),
            meshIndex: -1,
            lineMeshIndex: -1,
            lineKeys: [],
            faceSources: [],
            edgeSources: [],
        };
        const mesh = entity.mesh;
        if (!mesh) unsupported("Entity is missing a display mesh");
        if (mesh.faces?.index.length) {
            entry.meshIndex = result.meshes.length;
            this.addFaces(result, entry, node, undefined, mesh.faces, materialIds);
        }
        if (includeEdges && mesh.edges?.position.length) {
            const start = result.lineMeshes.length;
            this.addEdges(result, entry, node, undefined, mesh.edges);
            if (result.lineMeshes.length > start) entry.lineMeshIndex = start;
        }
        this.geometries.set(key, entry);
        return entry;
    }

    private addFaces(
        result: GingerDocument,
        entry: GeometryEntry,
        node: ShapeNode | AssemblyNode | MeshNode,
        shape: IShape | undefined,
        mesh: FaceMeshData,
        materialIds: Map<string, number>,
        partId?: string,
    ) {
        const { ofTriangle: faceOfTriangle, sources } = this.faceIds(mesh, node, shape, partId);
        entry.faceSources = sources;
        const materialOfTriangle = this.triangleMaterials(node, mesh, result, materialIds);
        result.meshes.push({
            key: entry.key,
            vertices: [],
            positions: mesh.position,
            normals: mesh.normal,
            uvs: mesh.uv,
            indices: Array.from(mesh.index),
            faceOfTriangle,
            ...(materialOfTriangle ? { materialOfTriangle } : {}),
        });
    }

    /// Per-triangle materials: the face mesh's `groups` (Three's multi-material geometry groups)
    /// partition the triangles by material array; the engine has no "multiple materials per instance",
    /// so this is folded into per-triangle palette indexes.
    /// When there is only one group, or all groups use the same material, no material table is written
    /// (the instance material suffices).
    private triangleMaterials(
        node: ShapeNode | AssemblyNode | MeshNode,
        mesh: FaceMeshData,
        result: GingerDocument,
        materialIds: Map<string, number>,
    ): number[] | undefined {
        const groups = mesh.groups;
        if (!groups || groups.length <= 1) return undefined;
        const sources = this.materialSources(node);
        if (!sources || sources.length <= 1) return undefined;
        const triangleCount = mesh.index.length / 3;
        const indexes = new Array<number>(triangleCount);
        let uniform = true;
        let first = -1;
        for (let triangle = 0; triangle < triangleCount; triangle++) {
            const start = triangle * 3;
            const group = groups.find((item) => start >= item.start && start < item.start + item.count);
            const source = sources[group?.materialIndex ?? 0] ?? sources[0];
            const index = this.materialIndex(source, result, materialIds);
            indexes[triangle] = index;
            if (first < 0) first = index;
            else if (index !== first) uniform = false;
        }
        return uniform ? undefined : indexes;
    }

    /// The node's material source ID sequence (each entry of the `materialId` array is used by the
    /// groups' `materialIndex`).
    /// Assembly parts and Component members render with their own instance/member material and do not
    /// participate in per-face materials.
    private materialSources(node: ShapeNode | AssemblyNode | MeshNode): string[] | undefined {
        if (node instanceof AssemblyNode) return undefined;
        const id = node.materialId;
        return Array.isArray(id) ? id : [id];
    }

    /// The paint that feeds a geometry's baked per-triangle material table: the node's material
    /// source sequence plus its face/material pairs (both inputs of `MeshUtils.mergeFaceMesh`). Empty
    /// when the node has no paint, so an unpainted body and its unpainted instance still share one
    /// geometry.
    private materialTableSignature(node: ShapeNode | AssemblyNode | MeshNode): string {
        if (!(node instanceof ShapeNode)) return "";
        const pairs = node.faceMaterialPair;
        if (pairs.length === 0) return "";
        const sources = this.materialSources(node) ?? [];
        return `${JSON.stringify(sources)}#${pairs
            .map((pair) => `${pair.faceIndex}:${pair.materialIndex}`)
            .join(",")}`;
    }

    /// The revision a geometry variant uses. `GingerIdMap` only takes a number, so variants are
    /// assigned revisions from a range the shape revision counter never reaches; the map persists
    /// across builds, keeping a variant's key stable.
    private geometryVariantRevision(shapeId: string, revision: number, signature: string): number {
        if (signature === "") return revision;
        const key = `${shapeId}\0${revision}\0${signature}`;
        let variant = this.geometryVariantRevisions.get(key);
        if (variant === undefined) {
            variant = this.nextGeometryVariantRevision++;
            this.geometryVariantRevisions.set(key, variant);
        }
        return variant;
    }

    /// Whether this node's material array changed since its previous build; on change the geometry
    /// revision must increment, otherwise the engine reuses geometry baked with the old materials.
    /// Keyed per node (not per shape) so two nodes sharing one shape cannot overwrite each other's
    /// signature. The map is not cleared by `resetBuildCaches`.
    private materialsChangedFor(
        shapeId: string,
        node: { id: string; materialId?: string | string[] },
    ): boolean {
        const key = `${shapeId}\0${node.id}`;
        const signature = JSON.stringify(node.materialId ?? "");
        const previous = this.shapeMaterialKeys.get(key);
        this.shapeMaterialKeys.set(key, signature);
        return previous !== undefined && previous !== signature;
    }

    private addEdges(
        result: GingerDocument,
        entry: GeometryEntry,
        node: ShapeNode | AssemblyNode | MeshNode,
        shape: IShape | undefined,
        mesh: EdgeMeshData,
        partId?: string,
    ) {
        // The engine's CAD ID mapping allows only one face mesh + one line mesh per entity: splitting
        // the same sketch node into multiple line meshes by color would raise "EntityId N already added
        // to scene" when building the scene. So exactly one line mesh is always written here—the line
        // type comes from the first run, and when colors disagree the scene-wide uniform edge color is
        // used, with per-segment colors overlaid by the transient layer
        // (`GingerVisualContext.edgeOverlays`; the engine's line geometry likewise has no per-vertex colors).
        //
        // Degenerate segments (identical start and end points) are filtered out first: the engine requires
        // every line object to have at least one non-degenerate segment, while meshes such as sketches come
        // with zero-length edges. When the whole run is degenerate the record is skipped; the line instance
        // reuses `entry.lineKey`.
        const runs = edgeColorRuns(mesh);
        entry.lineKeys.length = 0;
        if (runs.length === 0) return;
        const runColor = runs.every((run) => run.color === runs[0].color) ? runs[0].color : 0;
        // The kernel bakes `VisualConfig.defaultEdgeColor` into ordinary bodies' edge meshes at
        // mesh time. Emitting that number as the line geometry's own color would pin the edges to
        // the theme active then: the engine prefers a per-geometry color over `camera.edge_color`,
        // and a theme switch only re-sends that uniform color without a rebuild. Omitting it lets
        // the uniform color (and therefore the current theme) win.
        const color = isUniformEdgeColor(runColor) ? 0 : runColor;
        const { ofSegment: edgeOfSegment, sources } = this.edgeIds(mesh, node, shape, partId, runs);
        entry.edgeSources = sources;
        const segments: number[] = [];
        for (const run of runs) segments.push(...run.segments);
        // Per-object line width in CSS pixels, matching Three's `data.lineWidth ?? 1`. GCAD encoding
        // converts it to physical pixels for the current view. A single line mesh can only have one
        // width, and the engine carries it on the line geometry.
        const lineWidth = mesh.lineWidth ?? 1;
        result.lineMeshes.push({
            key: entry.lineKey,
            segments,
            edgeOfSegment,
            lineType: runs[0].lineType,
            ...(color ? { color } : {}),
            lineWidth,
        });
        entry.lineKeys.push(entry.lineKey);
    }

    /// The engine's per-triangle face IDs plus the ID of every face range, in range order. A range
    /// covers exactly one sub-shape, so its ID is resolved once instead of once per triangle (the
    /// former per-triangle path rebuilt a `face:<shape>:<face>` key for all 600k triangles of a 50k
    /// document and kept each key in the ID table forever).
    private faceIds(
        mesh: FaceMeshData,
        node: ShapeNode | AssemblyNode | MeshNode,
        shape: IShape | undefined,
        partId?: string,
    ): { ofTriangle: string[]; sources: string[] } {
        const ofTriangle = new Array<string>(mesh.index.length / 3);
        // Mesh nodes have no sub-shapes: every triangle gets its own ID and there is nothing to map.
        if (node instanceof MeshNode) {
            for (let triangle = 0; triangle < ofTriangle.length; triangle++) {
                ofTriangle[triangle] = this.ids.meshFace(node, triangle);
            }
            return { ofTriangle, sources: [] };
        }
        const ranges = mesh.range;
        // Empty slots stay "" so that a range covering no triangle does not consume a local ID: the
        // engine numbers them by first appearance in `ofTriangle`.
        const sources: string[] = new Array(ranges.length).fill("");
        let cursor = 0;
        for (let triangle = 0; triangle < ofTriangle.length; triangle++) {
            const [range, index] = this.faceRange(ranges, triangle, cursor);
            cursor = index;
            if (!sources[index]) sources[index] = this.faceSource(node, shape, range, partId);
            ofTriangle[triangle] = sources[index];
        }
        return { ofTriangle, sources };
    }

    /// The same split for edges: the ID of every edge range in range order, and one ID per kept
    /// segment. A segment outside every range is a display-only decoration (a sketch's point cross)
    /// and gets an ID of its own.
    private edgeIds(
        mesh: EdgeMeshData,
        node: ShapeNode | AssemblyNode | MeshNode,
        shape: IShape | undefined,
        partId: string | undefined,
        runs: readonly EdgeColorRun[],
    ): { ofSegment: string[]; sources: string[] } {
        const ofSegment: string[] = [];
        if (node instanceof MeshNode) {
            for (const run of runs) {
                for (const segment of run.indexes) ofSegment.push(this.ids.meshEdge(node, segment));
            }
            return { ofSegment, sources: [] };
        }
        const ranges = mesh.range;
        const sources: string[] = new Array(ranges.length).fill("");
        for (const run of runs) {
            let cursor = 0;
            for (const segment of run.indexes) {
                const [range, index] = this.edgeRange(ranges, segment, cursor);
                if (index >= 0) cursor = index;
                if (!range) {
                    ofSegment.push(this.ids.lineDecoration(node, partId ?? "", segment));
                    continue;
                }
                if (!sources[index]) sources[index] = this.edgeSource(node, shape, range, partId);
                ofSegment.push(sources[index]);
            }
        }
        return { ofSegment, sources };
    }

    /// The face range covering a triangle, walking forward from `cursor`: ranges partition the mesh in
    /// order, so each triangle only looks at the range the previous one ended in. A range that does not
    /// cover the triangle falls back to `rangeAt`, which keeps the "first matching range" rule of the
    /// former per-triangle scan and still refuses an uncovered triangle.
    private faceRange(ranges: ShapeMeshRange[], triangle: number, cursor: number): [ShapeMeshRange, number] {
        const start = triangle * 3;
        let index = cursor;
        while (index < ranges.length && start >= ranges[index].start + ranges[index].count) index++;
        const range = ranges[index];
        if (range && start + 3 <= range.start + range.count) return [range, index];
        const found = this.rangeAt(ranges, start, 3);
        return [found, ranges.indexOf(found)];
    }

    /// The edge range covering a segment, as `faceRange`; `undefined` is a display-only segment (a
    /// sketch's point cross) that no range covers, which the caller gives an ID of its own.
    private edgeRange(
        ranges: ShapeMeshRange[],
        segment: number,
        cursor: number,
    ): [ShapeMeshRange | undefined, number] {
        const start = segment * 2;
        let index = cursor;
        while (index < ranges.length && start >= ranges[index].start + ranges[index].count) index++;
        const range = ranges[index];
        if (range && start + 2 <= range.start + range.count) return [range, index];
        const found = this.findRange(ranges, start, 2);
        return found ? [found, ranges.indexOf(found)] : [undefined, -1];
    }

    private faceSource(
        node: ShapeNode | AssemblyNode,
        shape: IShape | undefined,
        range: ShapeMeshRange,
        partId?: string,
    ): string {
        if (node instanceof AssemblyNode) {
            if (!partId) unsupported("Assembly face is missing its part ID");
            return this.ids.assemblyFace(node, partId, range.shape.index);
        }
        if (!shape) unsupported("Shape is missing its geometric identity");
        return this.ids.face(range.shape, this.trackedId(node, "face", range.shape.index));
    }

    private edgeSource(
        node: ShapeNode | AssemblyNode,
        shape: IShape | undefined,
        range: ShapeMeshRange,
        partId?: string,
    ): string {
        if (node instanceof AssemblyNode) {
            if (!partId) unsupported("Assembly edge is missing its part ID");
            return this.ids.assemblyEdge(node, partId, range.shape.index);
        }
        if (!shape) unsupported("Shape is missing its geometric identity");
        return this.ids.edge(range.shape, this.trackedId(node, "edge", range.shape.index));
    }

    private trackedId(node: ShapeNode, kind: "face" | "edge", index: number): string | undefined {
        type TrackedNode = ShapeNode & {
            source?: ShapeNode;
            faceIdAt?: (index: number) => string | undefined;
            edgeIdAt?: (index: number) => string | undefined;
        };
        const tracked = node as TrackedNode;
        const source = tracked.source as TrackedNode | undefined;
        const method = kind === "face" ? "faceIdAt" : "edgeIdAt";
        return tracked[method]?.call(tracked, index) ?? source?.[method]?.call(source, index);
    }

    /// The range covering the given vertex interval; display-only segments (sketch point crosses) have
    /// no range and return undefined.
    private findRange(ranges: ShapeMeshRange[], start: number, count: number): ShapeMeshRange | undefined {
        return ranges.find((item) => start >= item.start && start + count <= item.start + item.count);
    }

    private rangeAt(ranges: ShapeMeshRange[], start: number, count: number): ShapeMeshRange {
        const range = this.findRange(ranges, start, count);
        if (!range) unsupported("Face/edge range does not cover the display index");
        // `range.transform` only records the matrix used during merging: `MeshUtils.combineFaceMeshData`
        // has already baked the matrix into the vertex positions (`matrix.ofPoints`), and applying it
        // again would transform twice. Three only uses it to convert local coordinates for sub-shape /
        // rectangle selection, while Ginger's CPU picking uses the baked vertices directly, so it is
        // ignored here. The sketch's section profile faces are exactly such merged meshes, and every range
        // carries a (usually identity) matrix; rejecting them would prevent closed-profile sketches from
        // being rebuilt after leaving the editing session.
        return range;
    }

    private instance(
        visual: GingerVisualObject,
        entity: GingerVisualEntity,
        geometry: GeometryEntry,
        materialId: number,
        snapshot?: AssemblyBuildSnapshot,
    ): GingerInstance {
        const entityId = entity.metadata?.entityId;
        if (!entityId) unsupported("Entity is missing a stable EntityId");
        return {
            entityId,
            mesh: geometry.key,
            transform: this.instanceTransform(entity, snapshot),
            materialId,
            // Surface instances carry the ghost bit (whole-entity faceTransparent; the selection Overlay
            // still draws it) and the wireframe hidden bit; edge instances take their flags separately
            // in addEntity.
            flags:
                (snapshot?.flagsByNode.get(entity.node.id) ?? visual.surfaceFlags) |
                (this.facesVisible ? 0 : HIDDEN_FLAG),
        };
    }

    /// During snapshot builds, the instance world transform must be recomputed from the snapshot's node
    /// world transform and instance local transform, not via `entity.worldTransform()` (which reads the
    /// live node transform). The non-snapshot path keeps the original behavior.
    private instanceTransform(entity: GingerVisualEntity, snapshot?: AssemblyBuildSnapshot): number[] {
        if (!snapshot) return Array.from(entity.worldTransform().toArray());
        const world = snapshot.nodeWorldTransforms.get(entity.node.id);
        const local = entity.instanceId
            ? snapshot.instanceTransforms.get(`${entity.node.id}:${entity.instanceId}`)
            : undefined;
        if (world && local)
            return Array.from(Matrix4.fromArray(local).multiply(Matrix4.fromArray(world)).toArray());
        if (world) return Array.from(entity.localTransform.multiply(Matrix4.fromArray(world)).toArray());
        return Array.from(entity.worldTransform().toArray());
    }

    private materialChanged(source: string | string[]): boolean {
        // Per-face materials: any signature change in the material array requires a full rebuild
        // (material indexes are baked into the geometry).
        // The signature includes texture references: swapping a texture also requires a full rebuild (the
        // texture payload is sent down with the scene).
        const ids = Array.isArray(source) ? source : [source];
        return ids.some((id) => {
            const sourceMaterial = this.materialSource(id);
            const signature = this.materialSignature(sourceMaterial, this.material(sourceMaterial));
            return this.materialSignatures.get(id) !== signature;
        });
    }

    /// The full material signature: textureless palette data + the image string of each texture slot.
    private materialSignature(sourceMaterial: Material | undefined, material: GingerMaterial): string {
        return `${JSON.stringify(material)}|${this.textureSignature(sourceMaterial)}`;
    }

    private textureSignature(sourceMaterial: Material | undefined): string {
        if (!sourceMaterial) return "";
        // Texture references and UV transforms both participate in the signature: changing
        // offset/repeat/rotation likewise requires a full rebuild.
        return JSON.stringify(
            [
                sourceMaterial.map,
                sourceMaterial.normalMap,
                sourceMaterial.emissiveMap,
                sourceMaterial.roughnessMap,
                sourceMaterial.metalnessMap,
            ].map((texture) => [
                texture.image,
                texture.wrapS,
                texture.wrapT,
                texture.offset.x,
                texture.offset.y,
                texture.repeat.x,
                texture.repeat.y,
                texture.rotation,
                texture.center.x,
                texture.center.y,
            ]),
        );
    }

    private hasTextures(sourceMaterial: Material | undefined): boolean {
        if (!sourceMaterial) return false;
        return [
            sourceMaterial.map.image,
            sourceMaterial.normalMap.image,
            sourceMaterial.emissiveMap.image,
            sourceMaterial.roughnessMap.image,
            sourceMaterial.metalnessMap.image,
        ].some((image) => image.length > 0);
    }

    /// Register the textures referenced by the material into this build's texture payload. Images that
    /// are not yet decoded are registered as cache requests, and finished textures are bound
    /// immediately; when an image is missing the slot renders untextured, and the visual context
    /// rebuilds once decoding completes.
    private registerTextures(index: number, sourceMaterial: Material | undefined): void {
        const builder = this.textureBuilder;
        if (!builder || !sourceMaterial) return;
        const slots = builder.material(index);
        const bind = (kind: "baseColor" | "emissive" | "normal", texture: Texture | undefined): string[] => {
            if (!texture?.image) return [];
            const decoded = this.textures.get(texture.image);
            if (!decoded) {
                builder.missing = true;
                return [texture.image];
            }
            const imageIndex = builder.addImage(builder.slotKey(decoded, texture.image), decoded);
            slots[kind] = textureSlot(texture, imageIndex);
            return [];
        };
        const requested = [
            ...bind("baseColor", sourceMaterial.map),
            ...bind("emissive", sourceMaterial.emissiveMap),
            ...bind("normal", sourceMaterial.normalMap),
        ];
        const roughness = sourceMaterial.roughnessMap.image ?? "";
        const metalness = sourceMaterial.metalnessMap.image ?? "";
        if (roughness || metalness) {
            const composite = this.textures.compositeMetallicRoughness(roughness, metalness);
            if (!composite) {
                builder.missing = true;
                requested.push(...this.textures.missingMetallicRoughness(roughness, metalness));
            } else {
                const imageIndex = builder.addImage(composite.key, composite.texture);
                // The composited metallic/roughness texture keeps only one UV transform: the roughness
                // map's is preferred.
                const source = sourceMaterial.roughnessMap.image
                    ? sourceMaterial.roughnessMap
                    : sourceMaterial.metalnessMap;
                slots.metallicRoughness = textureSlot(source, imageIndex);
            }
        }
        if (sourceMaterial.bumpMap.image) {
            // The engine has no bump height map: ignore it and keep the rest of the appearance, so the
            // whole document is not rejected.
            console.warn("Ginger does not support bumpMap yet; ignoring it");
        }
        this.textures.request(requested);
    }

    /// Material source ID → palette index. An array means per-face materials (`materialId: string[]`):
    /// every entry is registered into the palette; the instance record uses the first, and the rest are
    /// referenced by the per-triangle material table.
    private materialIndex(
        source: string | string[],
        result: GingerDocument,
        indexes: Map<string, number>,
    ): number {
        if (Array.isArray(source)) {
            if (source.length === 0) return this.materialIndex("", result, indexes);
            let first = -1;
            for (const id of source) {
                const index = this.materialIndex(id, result, indexes);
                if (first < 0) first = index;
            }
            return first;
        }
        const existing = indexes.get(source);
        if (existing !== undefined) return existing;
        const sourceMaterial = this.document.modelManager.materials.find((item) => item.id === source);
        const material = this.material(sourceMaterial);
        const index = result.materials.length;
        result.materials.push(material);
        indexes.set(source, index);
        this.registerTextures(index, sourceMaterial);
        return index;
    }

    private material(source?: Material): GingerMaterial {
        if (source === undefined) {
            return { baseColor: [0.65, 0.65, 0.65, 1], metallic: 0, roughness: 0.5, emissive: [0, 0, 0] };
        }
        // Opacity < 1 is sent as BLEND: the engine uses WBOIT on the expanded stream (MDI rejects BLEND).
        // Transparent pixels cannot be picked in the GPU selection attachment, but chili3d's picking is
        // CPU-based, so it is unaffected.
        const opacity = Math.min(1, Math.max(0, source.opacity));
        return {
            baseColor: [...this.color(source.color), opacity],
            metallic: source.metalness,
            roughness: source.roughness,
            emissive: this.color(source.emissive).map((value) => value * source.emissiveIntensity) as [
                number,
                number,
                number,
            ],
            alphaMode: opacity < 1 ? "blend" : "opaque",
        };
    }

    private color(source: number | string): [number, number, number] {
        const value = parseColorHex(source);
        if (value === undefined) unsupported(`Color ${source}`);
        return [((value >> 16) & 0xff) / 255, ((value >> 8) & 0xff) / 255, (value & 0xff) / 255];
    }
}

/// Parse a document material colour (`0xRRGGBB` number or `#rgb`/`#rrggbb`/`0xRRGGBB` string) into
/// its 24-bit RGB value. Shared by the scene material adapter and transient preview colour lookup so
/// the body and its preview agree on what a colour string means.
export function parseColorHex(source: number | string | undefined): number | undefined {
    if (typeof source === "number") {
        return Number.isInteger(source) && source >= 0 && source <= 0xffffff ? source : undefined;
    }
    if (typeof source !== "string") return undefined;
    const text = source.trim();
    const hex = text.startsWith("#")
        ? text.slice(1)
        : text.toLowerCase().startsWith("0x")
          ? text.slice(2)
          : undefined;
    if (hex === undefined) return undefined;
    if (/^[0-9a-fA-F]{6}$/.test(hex)) return Number.parseInt(hex, 16);
    if (/^[0-9a-fA-F]{3}$/.test(hex)) {
        const [r, g, b] = hex;
        return Number.parseInt(`${r}${r}${g}${g}${b}${b}`, 16);
    }
    return undefined;
}

/// One run folded out of an edge mesh by "line type + color": color `0` means the scene-wide uniform
/// edge color, and `indexes` are the segment numbers within the mesh for each segment of this run
/// (degenerate segments already filtered out).
export interface EdgeColorRun {
    readonly lineType: EdgeMeshData["lineType"];
    /// `0xRRGGBB`; 0 means unspecified.
    readonly color: number;
    /// Endpoint coordinates, six numbers per segment.
    readonly segments: number[];
    readonly indexes: number[];
}

/// Fold an edge mesh into line type/color continuous runs, shared by the document line mesh and the
/// transient layer's per-segment color overlay.
/// The engine description of one texture slot: image index, wrap, and the UV transform applied before
/// sampling. chili3d's `Texture.rotation` is in degrees; the engine and Three's matrices both use radians.
function textureSlot(texture: Texture, imageIndex: number): GingerTextureSlot {
    return {
        image: imageIndex,
        wrapS: wrapBits(texture.wrapS),
        wrapT: wrapBits(texture.wrapT),
        offset: [texture.offset.x, texture.offset.y],
        repeat: [texture.repeat.x, texture.repeat.y],
        rotation: (texture.rotation * Math.PI) / 180,
        center: [texture.center.x, texture.center.y],
    };
}

export function edgeColorRuns(mesh: EdgeMeshData): EdgeColorRun[] {
    const runs: EdgeColorRun[] = [];
    for (const run of MeshDataUtils.splitEdgeRuns(mesh)) {
        const kept = keepNonDegenerateSegments(run.position);
        if (!kept) continue;
        const firstSegment = run.startVertex / 2;
        let current:
            | { lineType: EdgeMeshData["lineType"]; color: number; segments: number[]; indexes: number[] }
            | undefined;
        for (let index = 0; index < kept.indexes.length; index++) {
            const segment = kept.indexes[index];
            const color = segmentColor(mesh, run.startVertex, segment);
            const positions = kept.position.slice(index * 6, index * 6 + 6);
            if (current === undefined || current.color !== color) {
                current = { lineType: run.lineType, color, segments: [], indexes: [] };
                runs.push(current);
            }
            current.segments.push(...positions);
            current.indexes.push(firstSegment + segment);
        }
    }
    return runs;
}

/// Whether this color is the theme's uniform edge color rather than a per-geometry override.
///
/// Ordinary bodies' edge meshes carry `VisualConfig.defaultEdgeColor` captured when they were
/// meshed. Both theme constants are checked because a cached mesh may still hold the other theme's
/// value after a switch (the mesh is not rebuilt by `applyTheme`).
function isUniformEdgeColor(color: number): boolean {
    return (
        color === 0 ||
        color === VisualConfig.defaultEdgeColor ||
        color === DefaultLightEdgeColor ||
        color === DefaultDarkEdgeColor
    );
}

/// The color of one segment: `0xRRGGBB`; 0 means use the scene-wide uniform edge color.
///
/// The color may come from a per-vertex array (linear RGB, Three's vertex color convention), or be a
/// single number (sRGB).
function segmentColor(mesh: EdgeMeshData, startVertex: number, segment: number): number {
    const color = mesh.color;
    if (color === undefined) return 0;
    if (!Array.isArray(color)) return color;
    // Per-vertex colors are laid out with three components per vertex; both endpoints of a segment have
    // the same color, so taking the start is enough.
    const base = (startVertex + segment * 2) * 3;
    if (base + 2 >= color.length) return 0;
    return (srgbByte(color[base]) << 16) | (srgbByte(color[base + 1]) << 8) | srgbByte(color[base + 2]);
}

/// Linear RGB component → sRGB byte (0..255).
///
/// The sketch provides constraint colors in Three's vertex color convention (linear RGB), while the
/// engine's edge color is a display-space sRGB component (`camera.edge_color`), so a reverse encoding is
/// done here to make the picture brightness match Three.
function srgbByte(linear: number): number {
    const c = Math.min(1, Math.max(0, linear));
    const srgb = c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
    return Math.round(srgb * 255);
}
