// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    type AsyncController,
    BodyInstanceNode,
    type FeatureItem,
    type FeatureMissingInput,
    type FeatureReference,
    I18n,
    type I18nKeys,
    type IDocument,
    Id,
    type IEqualityComparer,
    type IFeatureListNode,
    type INode,
    type INodeLinkedList,
    type IShape,
    isInstanceNode,
    isPropertyChanged,
    Matrix4,
    NodeChildList,
    type NodeRecord,
    ParameterShapeNode,
    PubSub,
    Result,
    type Scope,
    ShapeNode,
    serializable,
    serialize,
    Transaction,
    type TransformMode,
    type VisualNode,
} from "@chili3d/core";
import { ReselectFeatureCommand } from "./commands/reselectCommand";
import {
    AxisReselectSession,
    DirectionReselectSession,
    EdgeReselectSession,
    EndFaceReselectSession,
    EndVertexReselectSession,
    evaluateChainSnapshot,
    type FaceCaptureNode,
    type FacePickTarget,
    FaceReselectSession,
    HolePointsReselectSession,
    PathReselectSession,
    PatternPathReselectSession,
    PlaneReselectSession,
    ProfileReselectSession,
    RibChainReselectSession,
} from "./commands/reselectSession";
import {
    dependencyFeatures,
    dependentFeatures,
    evaluateFeature,
    type FeatureData,
    featureHandler,
    isRigidTransform,
    type ResolvedEndTargets,
    resolveBooleanTool,
    type ShapeTracking,
    type UnresolvedInputs,
} from "./features";
import {
    BodyTimeline,
    type FeatureCacheEntry,
    type RefSnapshot,
    sameTransform,
} from "./features/bodyTimeline";
import {
    type FeatureTimelineState,
    type IBodyTimelineNode,
    isBodyTimelineNode,
} from "./features/bodyTracking";
import type { EdgeRef } from "./features/edgeRef";
import { findSketch } from "./features/extrude";
import {
    type BooleanFeatureData,
    type ExtrudeFeatureData,
    type HoleFeatureData,
    type MirrorFeatureData,
    type PatternFeatureData,
    type PatternLineSource,
    type PrimitiveFeatureData,
    type RevolveFeatureData,
    type RibFeatureData,
    type SweepFeatureData,
    suppressionOf,
    type TransformFeatureData,
} from "./features/feature";
import type { ProfileRef } from "./features/profileRef";
import { syncNodeWatches } from "./nodeWatch";
import { isPlaneNode } from "./plane/planeNodeContract";
import { danglingProfileRefs, SketchNode } from "./sketch/sketchNode";
import { ensureVariableSync } from "./variableSync";

/**
 * The parametric body: a node whose geometry is DERIVED by replaying an ordered feature list.
 *
 * The serialized state is `featuresJson` — an array of `FeatureData` — plus
 * `rollbackBarIndex`, the persisted rollback-bar position. No shape is ever
 * stored; every rebuild re-runs the list from the top, which is what makes an upstream edit (move
 * a line in a sketch) propagate: the chain re-evaluates and everything downstream follows.
 * A body detached from the root tree sleeps unless a live root-tree instance reads it;
 * upstream changes coalesce into one catch-up when it resumes.
 *
 * One run of `evaluateChain`:
 *
 * 1. For each feature in order, `featureHandler(feature.type).evaluate(feature, context)` gets
 *    the previous feature's shape and returns this one's. A `Result.err` stops the chain and the
 *    previous shape and cache are KEPT — a failed rebuild is never shown.
 * 2. `ShapeTracking` collects each step's stable sub-shape ids and the stored refs it actually
 *    matched; `refreshAnchoredRefs` writes those back into the feature JSON, so the next edit
 *    measures drift from the latest match rather than from the original pick.
 * 3. Per-feature results are cached (`BodyTimeline`) keyed on the feature JSON, the variable
 *    scope, and the identity of the input and referenced shapes — so editing one feature only
 *    re-evaluates from that feature on.
 *
 * Where to look:
 *
 * - **Editing the list** (add / move / suppress / rename) — "Feature list editing".
 * - **Re-picking referenced shapes** — the section of that name; the interaction itself lives in
 *   `commands/reselectSession.ts`.
 * - **How a run works** — "Chain evaluation" and its "Cache plumbing".
 * - **Stable ids across rebuilds** — "Tracking facade" is the query surface other layers call;
 *   `features/` is where the ids are actually built.
 * - **Why a rebuilt sketch is re-followed before the chain reads it** — "Following referenced
 *   sketches".
 *
 * `docs/parametric.md` has the module's wider architecture.
 */

/** Shape plus tracked sub-shape ids produced by evaluating one feature. */
interface FeatureStepOutput {
    readonly shape: IShape;
    readonly faceIds?: (string | undefined)[];
    readonly edgeIds?: (string | undefined)[];
    /** Fingerprints the feature actually matched this run — re-anchored into the feature. */
    readonly resolvedProfiles?: ProfileRef[];
    /** Edge anchors the feature actually matched this run — re-anchored into the feature. */
    readonly resolvedEdges?: (EdgeRef | undefined)[];
    /** End-condition target anchors the feature actually matched — re-anchored like the rest. */
    readonly resolvedTargets?: ResolvedEndTargets;
    /** Picks that no longer resolved this run; the feature built from the rest. */
    readonly unresolved?: UnresolvedInputs;
}

export interface ParametricBodyNodeOptions {
    document: IDocument;
    features?: FeatureData[];
    /** Serialized form produced by the Serializer; takes precedence over `features`. */
    featuresJson?: string;
    /** Persisted rollback-bar position — see `rollbackBarIndex`. */
    rollbackBarIndex?: number;
    id?: string;
}

/** What a chain run resolved per feature, keyed by feature id — what `refreshAnchoredRefs` reads. */
interface ResolvedByFeature {
    readonly profiles: Map<string, ProfileRef[]>;
    /** Positional, holes and all — `pattern`'s anchors carry them (see `ShapeTracking`). */
    readonly edges: Map<string, (EdgeRef | undefined)[]>;
    readonly targets: Map<string, ResolvedEndTargets>;
    readonly unresolved: Map<string, UnresolvedInputs>;
}

/**
 * Files one step's resolutions under its feature, so a later feature's re-anchor reads them
 * without re-deriving them (see `refreshAnchoredRefs`). A step that resolved none of a kind
 * leaves the map's earlier entry for that feature alone.
 */
function recordResolutions(resolved: ResolvedByFeature, featureId: string, step: FeatureStepOutput): void {
    if (step.resolvedProfiles !== undefined) resolved.profiles.set(featureId, step.resolvedProfiles);
    if (step.resolvedEdges !== undefined) resolved.edges.set(featureId, step.resolvedEdges);
    if (step.resolvedTargets !== undefined) resolved.targets.set(featureId, step.resolvedTargets);
    if (step.unresolved !== undefined) resolved.unresolved.set(featureId, step.unresolved);
}

/** A body whose shape is replayed from its feature list — see the module header above. */
@serializable()
export class ParametricBodyNode
    extends ParameterShapeNode
    implements IFeatureListNode, INodeLinkedList, IBodyTimelineNode
{
    /**
     * Consumed boolean tools live under the body (see `syncConsumedTools`). Children
     * never render in the scene — the tree lists them grayed under the body, where
     * selecting one still opens its feature list for editing.
     */
    private readonly _children: NodeChildList = new NodeChildList(this, () => false);

    // ------------------------------------------------------------------ Node plumbing: the linked-list contract

    get firstChild() {
        return this._children.firstChild;
    }
    get lastChild() {
        return this._children.lastChild;
    }
    size(): number {
        return this._children.count;
    }
    add(items: INode | INode[]): void {
        this._children.add(items);
    }
    remove(items: INode | INode[]): void {
        this._children.remove(items);
    }
    transfer(items: INode | INode[]): void {
        this._children.transfer(items);
    }
    insertBefore(target: INode | undefined, node: INode): void {
        this._children.insertBefore(target, node);
    }
    insertAfter(target: INode | undefined, node: INode): void {
        this._children.insertAfter(target, node);
    }
    move(child: INode, newParent: this, newPreviousSibling?: INode): void {
        this._children.move(child, newParent, newPreviousSibling);
    }

    override display(): I18nKeys {
        return "body.parametricBody";
    }

    /** A move is a feature, not a placement: the chain itself must stay in world space. */
    override get transformMode(): TransformMode {
        return "feature";
    }

    /**
     * Records a world-space move as a `transform` feature and keeps this node's own
     * transform identity.
     *
     * Order matters: the feature rebuild reads `host.worldTransform()` (see
     * `hostSpace.ts`), so the stale placement must be cleared BEFORE the new feature is
     * appended — otherwise the rebuild maps every tool through the old transform and the
     * geometry lands in the wrong place. A body with no feature list has nothing to
     * replay, so it keeps the direct placement behavior.
     */
    override applyTransform(transform: Matrix4): boolean {
        const placement = this.transform.multiply(transform);
        if (placement.equals(Matrix4.identity())) return true;
        // OCCT's gp_Trsf is a similarity transform and silently orthogonalizes a
        // non-uniform scale; refuse it before it becomes a feature nobody can explain.
        if (!isRigidTransform(placement)) {
            PubSub.default.pub(
                "showToast",
                "error.default:{0}",
                "Only rigid transforms (move, rotate, mirror) are supported",
            );
            return false;
        }
        if (this.features.length === 0) {
            this.transform = placement;
            return true;
        }

        const bar = this.rollbackBarIndex;
        // Nothing is visible behind a bar at zero: there is no chain input to move, and
        // a transform feature at that position would fail the rebuild. Refuse BEFORE
        // clearing the node transform, so the attempt leaves the body untouched.
        if (bar === 0) return false;
        this.transform = Matrix4.identity();

        const feature: TransformFeatureData = {
            id: Id.generate(),
            type: "transform",
            matrix: placement.toArray(),
        };
        const features = [...this.features];
        // Insert AT the bar (not at the end) so the move applies to the visible chain
        // only; the bar then moves past it so the features it hides stay hidden.
        // A bar at or past the end is inert — the full chain builds, so append.
        const index = bar !== undefined && bar < features.length ? bar : features.length;
        features.splice(index, 0, feature);
        // Move the bar past the new feature BEFORE rebuilding, so one rebuild sees the
        // final list and stop. At/past the end the bar is inert and is cleared, which
        // also handles a stale bar left at the old feature count (e.g. after a removal):
        // otherwise the new feature would land exactly behind it and the move would do
        // nothing while still reporting success.
        const nextBar = index + 1 >= features.length ? undefined : index + 1;
        if (nextBar !== this.rollbackBarIndex) {
            this.setProperty("rollbackBarIndex", nextBar);
        }
        this.setFeaturesEmitShapeChanged(features);
        return true;
    }

    /**
     * A copy of a parametric body is an instance of it: the copy placement is a node
     * transform (not a feature), so the same source can back any number of instances and
     * editing the source carries every one of them. `Detach` is the escape hatch.
     */
    override get copiesAsInstance(): boolean {
        return true;
    }

    override cloneForCopy(transform: Matrix4): VisualNode {
        return BodyInstanceNode.fromSource(this, transform);
    }

    @serialize()
    get featuresJson(): string {
        return this.getPrivateValue("featuresJson");
    }
    set featuresJson(value: string) {
        this.setPropertyEmitShapeChanged("featuresJson", value);
    }

    get features(): FeatureData[] {
        return JSON.parse(this.featuresJson);
    }

    /** Referenced nodes (sketches) currently watched for shape changes, by id. */
    private readonly _watched = new Map<string, INode>();
    /**
     * Watched datum planes, kept apart from `_watched`: their display rectangle's `shape`
     * changes with the sketches bound to them and is NOT a change to the plane. Reacting
     * to it would rebuild every body that uses the plane as a neutral/mirror/cut plane.
     */
    private readonly _watchedPlanes = new Map<string, INode>();
    private readonly _featureErrors = new Map<string, string>();
    /** Non-fatal conditions surfaced on the feature row (e.g. a sketch's dangling external refs). */
    private readonly _featureWarnings = new Map<string, string>();
    /** Features whose `suppressBy` variable suppression was ACTIVE on the last run. */
    private readonly _variableSuppressed = new Set<string>();
    /** Picks each feature could not re-resolve on the last run, by feature id. */
    private readonly _featureUnresolved = new Map<string, UnresolvedInputs>();
    /** What the last successful run produced — cache entries and per-index chain states. */
    private readonly _timeline = new BodyTimeline();
    /** Guards against re-entrant evaluation when a watched node generates mid-evaluation. */
    private _evaluating = false;
    /** Whether the root tree or a Component has owned this body; distinguishes a new detached node. */
    private _hasBeenInDocument = false;
    /** Detached bodies sleep unless a root-tree instance still reads their shape. */
    private _dormant = false;
    /** Coalesces changes received while dormant into one catch-up evaluation on resume. */
    private _rebuildPending = false;
    /** The variable revision used by the last completed evaluation. */
    private _evaluatedVariableRevision: number | undefined;
    /**
     * True while `syncConsumedTools` moves tool nodes in or out. A move emits a node
     * record for a watched tool, but its SHAPE did not change — rebuilding mid-move would
     * read the tool before it is attached and report "Boolean tool not found".
     */
    private _syncingTools = false;
    /** False until the first evaluation; see the `shape` getter. */
    private _evaluated = false;
    /**
     * Runtime-only session state (never serialized, never transacted): when set,
     * `evaluateChain` replays only the features before this index. The sketch editor
     * rolls the body back to the edited sketch's timeline position for the session
     * (see `computeSketchRollback`), and `pickFeatureEdges` uses the same mechanism
     * for its pre-feature pick preview — both leave the feature list and the undo
     * history untouched. When the persisted rollback bar (`rollbackBarIndex`) is also
     * set, the stricter of the two truncations wins (`evaluationStop`).
     */
    private _rollbackIndex: number | undefined;

    // ------------------------------------------------------------------ Session rollback

    /** The active session-rollback position (`IBodyTimelineNode.rollbackIndex`). */
    get rollbackIndex(): number | undefined {
        return this._rollbackIndex;
    }

    /**
     * Truncates the feature replay at `index` (undefined restores the full chain) and
     * re-evaluates. Returns false when the replay failed or the body is dormant: the last
     * good shape is kept (the same policy as watched-node rebuilds), so the displayed
     * geometry is NOT the requested timeline position — the caller should revert the
     * rollback rather than let plane/external-reference resolution read it as one.
     */
    setRollbackIndex(index: number | undefined): boolean {
        const clamped = index === undefined ? undefined : Math.max(0, Math.min(index, this.features.length));
        if (this._rollbackIndex === clamped) return true;
        this._rollbackIndex = clamped;
        if (this._dormant) {
            this._rebuildPending = true;
            return false;
        }
        const result = this.generateShape();
        if (!result.isOk) return false;
        this.shape = result;
        this.document.visual.update();
        return true;
    }

    // ------------------------------------------------------------------ Persisted rollback bar

    /**
     * `IFeatureListNode.rollbackBarIndex`: the feature-list index the user's rollback
     * bar sits at — features at and after it are excluded from EVERY rebuild, saved
     * with the document and undoable like any feature edit. Unlike the session
     * rollback above, the bar-truncated chain IS the body's real shape, so references
     * resolve against it normally and no consumer needs to know the bar exists.
     * A stored value at or past the feature count is inert (the full chain builds).
     */
    @serialize()
    get rollbackBarIndex(): number | undefined {
        return this.getPrivateValue("rollbackBarIndex");
    }

    /** Undo/redo assigns through the property (PropertyHistoryRecord), so a setter is required. */
    set rollbackBarIndex(value: number | undefined) {
        this.setRollbackBar(value);
    }

    /**
     * Moves the rollback bar and rebuilds through the property, so the move is one
     * recorded edit. `undefined` — or any position at or past the feature count —
     * restores the full chain; a no-op position changes nothing.
     */
    setRollbackBar(index: number | undefined): void {
        const clamped =
            index === undefined || index >= this.features.length ? undefined : Math.max(0, Math.floor(index));
        if (this.rollbackBarIndex === clamped) return;
        this.setPropertyEmitShapeChanged("rollbackBarIndex", clamped);
    }

    /**
     * The effective replay stop: the stricter of the session rollback (a transient
     * preview) and the persisted rollback bar (the user's truncation). Suppressed
     * features still count toward the index — the truncation is by list position.
     */
    private evaluationStop(featureCount: number): number {
        // The public getter, not the field: a reselect preview overrides it (and tests
        // shadow it) and both the replay and the ref anchors must follow that position.
        return Math.min(this.rollbackIndex ?? featureCount, this.rollbackBarIndex ?? featureCount);
    }

    /**
     * The feature-list index the chain currently evaluates to — the timeline position a
     * reference captured now belongs to. A reference taken while the persisted rollback
     * bar hides later features must anchor there, not at the full chain.
     */
    evaluationStopIndex(): number {
        return this.evaluationStop(this.features.length);
    }

    /**
     * `IFeatureListNode.featureDependents` — the panel's suppression-cascade hint.
     * Delegates the id algebra to `dependentFeatures` over the committed timeline.
     */
    featureDependents(featureId: string): string[] | undefined {
        const features = this.features;
        const index = features.findIndex((feature) => feature.id === featureId);
        if (index < 0) return undefined;
        return dependentFeatures(this._timeline, features, index, this.id);
    }

    /**
     * `IFeatureListNode.featureDependencies` — the panel's "depends on" line, the
     * inverse of `featureDependents` over the same committed timeline.
     */
    featureDependencies(featureId: string): string[] | undefined {
        const features = this.features;
        const index = features.findIndex((feature) => feature.id === featureId);
        if (index < 0) return undefined;
        return dependencyFeatures(this._timeline, features, index, this.id);
    }

    // ------------------------------------------------------------------ Construction, shape invalidation and consumed tools

    constructor(options: ParametricBodyNodeOptions) {
        super({ document: options.document, id: options.id });
        this.setPrivateValue("featuresJson", options.featuresJson ?? JSON.stringify(options.features ?? []));
        this.setPrivateValue("rollbackBarIndex", options.rollbackBarIndex);
        this.document.modelManager.addNodeObserver(this.handleReferencedNodeChanged);
        ensureVariableSync(options.document);
    }

    setFeaturesEmitShapeChanged(features: FeatureData[]): void {
        this.setPropertyEmitShapeChanged("featuresJson", JSON.stringify(features));
    }

    protected override setPropertyEmitShapeChanged<K extends keyof this>(
        property: K,
        newValue: this[K],
        onPropertyChanged?: (property: K, oldValue: this[K]) => void,
        equals?: IEqualityComparer<this[K]> | undefined,
    ): boolean {
        const changed = super.setPropertyEmitShapeChanged(property, newValue, onPropertyChanged, equals);
        if (changed && property === "featuresJson") this.syncConsumedTools();
        return changed;
    }

    /**
     * Moves consumed boolean tools under this node and releases the rest back next to
     * it. Idempotent — rewriting `featuresJson` to an equivalent list moves nothing.
     * Skipped while history is disabled: undo/redo restores the recorded moves itself.
     */
    private syncConsumedTools(): void {
        if (this.document.history.disabled) return;
        this._syncingTools = true;
        try {
            this.moveConsumedTools();
        } finally {
            this._syncingTools = false;
        }
    }

    private moveConsumedTools(): void {
        const desired = new Set(
            this.features
                .filter((x): x is BooleanFeatureData => x.type === "boolean" && x.consumeTools !== false)
                .flatMap((x) => x.toolIds),
        );
        let child = this.firstChild;
        // Released tools land after the previously released one so the tree order
        // matches the order they had under the body.
        let anchor: INode = this;
        while (child !== undefined) {
            const next = child.nextSibling;
            if (!desired.has(child.id) && this.parent !== undefined) {
                this.transfer(child);
                this.parent.insertAfter(anchor, child);
                anchor = child;
            }
            child = next;
        }
        for (const id of desired) {
            const node = this.document.modelManager.findNode((n) => n.id === id);
            if (!(node instanceof ShapeNode) || node === this || node.parent === this) continue;
            if (this.isAncestor(node)) continue;
            node.parent?.transfer(node);
            this.add(node);
        }
    }

    /** True when `node` is on this node's ancestor chain — moving it here would cycle. */
    private isAncestor(node: INode): boolean {
        let ancestor = this.parent;
        while (ancestor !== undefined) {
            if (ancestor === node) return true;
            ancestor = ancestor.parent;
        }
        return false;
    }

    // ------------------------------------------------------------------ Feature list editing

    featureItems(): readonly FeatureItem[] {
        return this.features.map((feature) => {
            const handler = featureHandler(feature.type);
            const display = handler?.display;
            const icon = handler?.icon;
            return {
                id: feature.id,
                name: feature.name,
                display:
                    typeof display === "function"
                        ? display(feature)
                        : (display ?? ("common.name" as I18nKeys)),
                icon: typeof icon === "function" ? icon(feature) : icon,
                suppressed: feature.suppressed === true,
                suppressVariable: feature.suppressBy?.variable,
                suppressVariableInvert: feature.suppressBy?.invert === true,
                suppressedByVariable: this._variableSuppressed.has(feature.id),
                error: this._featureErrors.get(feature.id),
                warning: this._featureWarnings.get(feature.id),
                missingInputs: this.missingInputs(feature),
                reselectable: handler?.reselectable === true,
                references: this.featureReferences(feature),
                parameters: handler?.parameters(feature) ?? [],
            };
        });
    }

    /**
     * The placeholders this feature's row shows for the picks it lost — one per entry,
     * numbered the way the user counts them (1-based), because the label is read by a
     * person looking at "Profile 1, Profile 2", not by an index.
     */
    private missingInputs(feature: FeatureData): FeatureMissingInput[] | undefined {
        const unresolved = this._featureUnresolved.get(feature.id);
        if (unresolved === undefined || unresolved.refIndexes.length === 0) return undefined;
        return unresolved.refIndexes.map((refIndex) => ({
            key: unresolved.key,
            refIndex,
            label: I18n.translate("body.missingPick{0}", refIndex + 1),
        }));
    }

    /**
     * The feature's declared references resolved to nodes, dangles dropped — a
     * deleted sketch leaves the feature's rebuild error as the only trace, same as
     * it did when the tree held the reference rows.
     */
    private featureReferences(feature: FeatureData): FeatureReference[] | undefined {
        const refs = (featureHandler(feature.type)?.references?.(feature) ?? []).flatMap((ref) => {
            const node = this.referenceNode(feature, ref.key);
            return node === undefined ? [] : [{ key: ref.key, display: ref.display, node }];
        });
        return refs.length > 0 ? refs : undefined;
    }

    /** Resolves one declared reference by key; undefined when it was deleted. */
    private referenceNode(feature: FeatureData, key: string): INode | undefined {
        const declared = featureHandler(feature.type)?.references?.(feature);
        const nodeId = declared?.find((ref) => ref.key === key)?.nodeId;
        return nodeId === undefined ? undefined : this.document.modelManager.findNode((n) => n.id === nodeId);
    }

    /**
     * Opens the node a feature's reference points at, by publishing the same
     * `nodeDoubleClicked` the tree and viewport do — what "opening" means is the
     * node's business (a sketch enters its editing session; see `sketch/index.ts`).
     */
    activateReference(featureId: string, key: string): void {
        const feature = this.features.find((x) => x.id === featureId);
        if (feature === undefined) return;
        const node = this.referenceNode(feature, key);
        if (node !== undefined) PubSub.default.pub("nodeDoubleClicked", node);
    }

    setFeatureParameter(featureId: string, key: string, value: number | string | boolean): void {
        const features = this.features.map((feature) => {
            if (feature.id !== featureId) return feature;
            return featureHandler(feature.type)?.setParameter(feature, key, value) ?? feature;
        });
        this.setFeaturesEmitShapeChanged(features);
    }

    setFeatureSuppressed(featureId: string, suppressed: boolean): void {
        const features = this.features.map((feature) =>
            feature.id === featureId ? { ...feature, suppressed } : feature,
        );
        this.setFeaturesEmitShapeChanged(features);
    }

    setFeatureSuppressVariable(
        featureId: string,
        value: { variable: string; invert?: boolean } | undefined,
    ): void {
        const features = this.features.map((feature) =>
            feature.id === featureId ? { ...feature, suppressBy: value } : feature,
        );
        this.setFeaturesEmitShapeChanged(features);
    }

    moveFeature(featureId: string, offset: -1 | 1): void {
        const features = [...this.features];
        const index = features.findIndex((feature) => feature.id === featureId);
        const target = index + offset;
        if (index < 0 || target < 0 || target >= features.length) return;
        [features[index], features[target]] = [features[target], features[index]];
        this.setFeaturesEmitShapeChanged(features);
    }

    moveFeatureTo(featureId: string, index: number): void {
        const features = [...this.features];
        const from = features.findIndex((feature) => feature.id === featureId);
        if (from < 0) return;
        const [feature] = features.splice(from, 1);
        features.splice(Math.max(0, Math.min(index, features.length)), 0, feature);
        this.setFeaturesEmitShapeChanged(features);
    }

    /** Renaming does not change geometry — record and notify without a rebuild. */
    renameFeature(featureId: string, name: string): void {
        const features = this.features.map((feature) =>
            feature.id === featureId ? { ...feature, name: name === "" ? undefined : name } : feature,
        );
        this.setProperty("featuresJson", JSON.stringify(features));
    }

    removeFeature(featureId: string): void {
        this.setFeaturesEmitShapeChanged(this.features.filter((feature) => feature.id !== featureId));
    }

    // ------------------------------------------------------------------ Re-picking referenced shapes

    /**
     * Re-picks the shapes a feature references and replaces its stored refs — edges of
     * a fillet/chamfer, profiles of an extrude, profiles and path of a sweep. The pick
     * runs as a `ReselectFeatureCommand` registered as the application's executing
     * command, so starting any other command mid-pick cancels this session through the
     * command service's normal lifecycle — its cleanup (restoring the rollback preview
     * and re-enabling the history) always completes before the new command runs.
     */
    async reselectShapes(featureId: string): Promise<void> {
        await ReselectFeatureCommand.start(this, featureId);
    }

    /**
     * The pick session of `reselectShapes`, driven by `ReselectFeatureCommand` with the
     * command's controller — cancelling the command cancels this pick. The interaction
     * itself lives in the session classes; all this does is route to the right one and
     * transact the confirmed refs, keeping undo one step. For edge features the session
     * rolls the body back to just before the feature for the duration of the pick (the
     * stored refs were captured from that pre-feature geometry). The body node is
     * re-selected afterwards so the feature panel stays open.
     */
    async reselectSession(featureId: string, controller: AsyncController): Promise<void> {
        const featureIndex = this.features.findIndex((x) => x.id === featureId);
        const feature = this.features[featureIndex];
        if (feature === undefined) return;
        // An extrude with an end-condition target or a direction override re-picks THAT — the
        // lost pick its unresolved row reports. A plain blind extrude keeps the profile pick;
        // a face-sourced one (`source`) falls through to the face pick below (the sketch path
        // was a dead action there, since `reselectProfiles` needs a sketchId).
        if (feature.type === "extrude") {
            const condition = feature.endCondition ?? "blind";
            if (condition === "upToFace" || condition === "upToVertex" || feature.direction !== undefined) {
                return this.reselectExtrudeEnd(feature, featureIndex, controller);
            }
            if (feature.source === undefined) return this.reselectProfiles(feature, controller);
        }
        if (feature.type === "sweep") return this.reselectSweepRefs(feature, controller);
        // A rib keeps its chain the way the sweep keeps its path: a run of sketch edges named by
        // entity, which an edit to the sketch can leave dangling.
        if (feature.type === "rib") return this.reselectRibChain(feature, controller);
        // A revolve's references are its sketch profiles and its axis line edge — the sweep's
        // pair of sequential picks.
        if (feature.type === "revolve") return this.reselectRevolveRefs(feature, featureIndex, controller);
        // A mirror's one reference is its plane — re-picked with the command's own plane pick.
        if (feature.type === "mirror") return this.reselectMirrorPlane(feature, featureIndex, controller);
        // A pattern's references are its direction/axis line edges — one pick, two when a
        // linear pattern carries a second direction.
        if (feature.type === "pattern") return this.reselectPatternLines(feature, featureIndex, controller);
        // A hole keeps its face and re-picks its center points — the same loop the command ran.
        if (feature.type === "hole") return this.reselectHolePoints(feature, featureIndex, controller);
        // A primitive's one reference is its direction override — the same line-edge pick a
        // pattern's direction makes. A primitive without one (every sphere) has nothing to
        // re-pick and falls through to a no-op.
        if (feature.type === "primitive" && feature.direction !== undefined) {
            return this.reselectPrimitiveDirection(feature, featureIndex, controller);
        }
        const faceTarget = this.facePickTarget(feature);
        if (faceTarget !== undefined) {
            return this.reselectFaces(feature.id, featureIndex, faceTarget, controller);
        }
        if (feature.type !== "fillet" && feature.type !== "chamfer") return;

        const edges = await new EdgeReselectSession(this).pick(feature, featureIndex, controller);
        if (edges === undefined) return;

        Transaction.execute(this.document, "reselect edges", () => {
            const features = this.features.map((x) => (x.id === featureId ? { ...x, edges } : x));
            this.setFeaturesEmitShapeChanged(features);
            this.document.selection.clearSelection();
            this.document.visual.update();
        });
    }

    /**
     * Re-picks a mirror's plane and stores it, one undo step. The session rolls the body back to
     * just before the mirror for the pick (see `PlaneReselectSession`).
     */
    private async reselectMirrorPlane(
        feature: MirrorFeatureData,
        featureIndex: number,
        controller: AsyncController,
    ): Promise<void> {
        const plane = await new PlaneReselectSession(this).pick(featureIndex, controller);
        if (plane === undefined) return;

        Transaction.execute(this.document, "reselect plane", () => {
            const features = this.features.map((x) =>
                x.id === feature.id && x.type === "mirror" ? { ...x, plane } : x,
            );
            this.setFeaturesEmitShapeChanged(features);
            this.document.selection.clearSelection();
            this.document.visual.update();
        });
    }

    /**
     * Re-picks a pattern's direction (and second direction, when set) or axis and stores the
     * replacement sources, one undo step. Two sequential picks run like the sweep's pair:
     * cancelling either discards BOTH, so the feature never keeps a half-updated pair.
     */
    private async reselectPatternLines(
        feature: PatternFeatureData,
        featureIndex: number,
        controller: AsyncController,
    ): Promise<void> {
        if (feature.mode === "curve") {
            return this.reselectPatternPath(feature, featureIndex, controller);
        }
        const session = new DirectionReselectSession(this);
        const first = await session.pick(featureIndex, controller);
        if (first === undefined) return;
        let second: PatternLineSource | undefined;
        if (feature.mode === "linear" && feature.direction2 !== undefined) {
            second = await session.pick(featureIndex, controller);
            if (second === undefined) return;
        }

        Transaction.execute(this.document, "reselect pattern direction", () => {
            const features = this.features.map((x): FeatureData => {
                if (x.id !== feature.id || x.type !== "pattern") return x;
                if (x.mode === "curve") return x;
                if (x.mode === "circular") return { ...x, axis: first };
                return second === undefined
                    ? { ...x, direction: first }
                    : { ...x, direction: first, direction2: second };
            });
            this.setFeaturesEmitShapeChanged(features);
            this.document.selection.clearSelection();
            this.document.visual.update();
        });
    }

    /**
     * Re-picks a curve pattern's whole path and stores the replacement, one undo step. The set
     * is replaced WHOLE: the edges only mean something as one chain, so keeping a survivor of
     * the previous pick would join two paths the user never chose.
     */
    private async reselectPatternPath(
        feature: PatternFeatureData,
        featureIndex: number,
        controller: AsyncController,
    ): Promise<void> {
        const path = await new PatternPathReselectSession(this).pick(featureIndex, controller);
        if (path === undefined) return;

        Transaction.execute(this.document, "reselect pattern path", () => {
            const features = this.features.map(
                (x): FeatureData =>
                    x.id === feature.id && x.type === "pattern" && x.mode === "curve" ? { ...x, path } : x,
            );
            this.setFeaturesEmitShapeChanged(features);
            this.document.selection.clearSelection();
            this.document.visual.update();
        });
    }

    /**
     * Re-picks a hole's center points on its stored face and stores the replacement center set
     * — raw (u, v) picks and sketch-point bindings both, one undo step. The session rolls the
     * body back to just before the hole for the pick (see `HolePointsReselectSession`). The
     * set is replaced WHOLE: a re-pick that bound nothing drops the old binding with it.
     */
    private async reselectHolePoints(
        feature: HoleFeatureData,
        featureIndex: number,
        controller: AsyncController,
    ): Promise<void> {
        const picked = await new HolePointsReselectSession(this).pick(feature, featureIndex, controller);
        if (picked === undefined) return;

        Transaction.execute(this.document, "reselect hole centers", () => {
            const features = this.features.map((x): FeatureData => {
                if (x.id !== feature.id || x.type !== "hole") return x;
                const { sketchPoints: _, ...rest } = x;
                return {
                    ...rest,
                    points: picked.points,
                    ...(picked.sketchPoints === undefined ? {} : { sketchPoints: picked.sketchPoints }),
                };
            });
            this.setFeaturesEmitShapeChanged(features);
            this.document.selection.clearSelection();
            this.document.visual.update();
        });
    }

    /**
     * Re-picks an extrude's end-condition target (up-to-face / up-to-vertex) or, when it has
     * one, its direction override — the picks the unresolved row can point at — and stores the
     * replacement, one undo step. The sessions roll the body back to just before the feature,
     * as the edge session does: a target on the host itself names geometry of the extrude's
     * INPUT, which only the rolled-back shape offers.
     */
    private async reselectExtrudeEnd(
        feature: ExtrudeFeatureData,
        featureIndex: number,
        controller: AsyncController,
    ): Promise<void> {
        const condition = feature.endCondition ?? "blind";
        if (condition === "upToFace") {
            const endFace = await new EndFaceReselectSession(this).pick(featureIndex, controller);
            if (endFace === undefined) return;
            Transaction.execute(this.document, "reselect end face", () => {
                const features = this.features.map((x) =>
                    x.id === feature.id && x.type === "extrude" ? { ...x, endFace } : x,
                );
                this.setFeaturesEmitShapeChanged(features);
                this.document.selection.clearSelection();
                this.document.visual.update();
            });
            return;
        }
        if (condition === "upToVertex") {
            const endVertex = await new EndVertexReselectSession(this).pick(featureIndex, controller);
            if (endVertex === undefined) return;
            Transaction.execute(this.document, "reselect end vertex", () => {
                const features = this.features.map((x) =>
                    x.id === feature.id && x.type === "extrude" ? { ...x, endVertex } : x,
                );
                this.setFeaturesEmitShapeChanged(features);
                this.document.selection.clearSelection();
                this.document.visual.update();
            });
            return;
        }
        const direction = await new DirectionReselectSession(this).pick(featureIndex, controller);
        if (direction === undefined) return;
        Transaction.execute(this.document, "reselect direction", () => {
            const features = this.features.map((x) =>
                x.id === feature.id && x.type === "extrude" ? { ...x, direction } : x,
            );
            this.setFeaturesEmitShapeChanged(features);
            this.document.selection.clearSelection();
            this.document.visual.update();
        });
    }

    /**
     * Re-picks a primitive's direction override and stores it, one undo step — the extrude
     * direction's routing (see `reselectExtrudeEnd`) for the feature's only pick.
     */
    private async reselectPrimitiveDirection(
        feature: PrimitiveFeatureData,
        featureIndex: number,
        controller: AsyncController,
    ): Promise<void> {
        const direction = await new DirectionReselectSession(this).pick(featureIndex, controller);
        if (direction === undefined) return;
        Transaction.execute(this.document, "reselect direction", () => {
            const features = this.features.map((x) =>
                x.id === feature.id && x.type === "primitive" ? { ...x, direction } : x,
            );
            this.setFeaturesEmitShapeChanged(features);
            this.document.selection.clearSelection();
            this.document.visual.update();
        });
    }

    /**
     * Where a feature keeps the faces it names, and the frame those refs live in — undefined for a
     * feature whose refs are edges or sketch profiles. The re-pick session needs both the current
     * refs and a way to write replacements back (it rebuilds the chain with them as a live
     * preview), and only the feature's own shape knows where they go.
     */
    private facePickTarget(feature: FeatureData): FacePickTarget | undefined {
        // Own-chain faces: a shell's openings, a draft's or an offset's faces. All name sub-shapes
        // of the shape the chain has built, so they are matched against `context.input` in its own
        // frame — and none captures an outward normal, because all three accept curved faces, which
        // the planar normal gate would reject on a legitimate re-match.
        if (feature.type === "shell" || feature.type === "draft" || feature.type === "offsetFace") {
            return {
                refs: feature.faces,
                withRefs: (f, refs) =>
                    f.type === "shell" || f.type === "draft" || f.type === "offsetFace"
                        ? { ...f, faces: refs }
                        : f,
                captureNormal: false,
                refFrame: "local",
            };
        }

        const source = "source" in feature ? feature.source : undefined;
        if (source === undefined) return undefined;
        // A `source` names faces of an existing body, which is the host's own only when the
        // feature was joined back onto the body it was built from — a standalone thicken and one
        // joined elsewhere both name a DIFFERENT node, and the pick has to run on that one.
        const captureNode = source.nodeId === this.id ? this : this.sourceFaceNode(source.nodeId);
        if (captureNode === undefined) return undefined;
        return {
            refs: source.profiles,
            withRefs: (f, refs) =>
                "source" in f && f.source !== undefined
                    ? { ...f, source: { ...f.source, profiles: refs } }
                    : f,
            // A press-pull takes planar faces only, so its pick keeps the outward normal as a
            // match gate; a thicken and a shell accept curved ones and must not.
            captureNormal: feature.type === "extrude",
            // A `source` ref is a world-space fingerprint — `resolveSourceFaces` matches it
            // against the source node's world geometry. Captured node-local, it would still
            // re-match while its tracked id survives (the id hit ignores geometry, and the match
            // re-anchors the ref) — and fail permanently the moment the id is gone.
            refFrame: "world",
            captureNode,
        };
    }

    /**
     * The body a `source` id names, when it can carry tracked face ids — undefined when it is
     * gone. A `source` may also name a plain shape node (an imported body is not parametric);
     * that one keeps the no-op it has today, having no ids to re-pick against.
     */
    private sourceFaceNode(nodeId: string): FaceCaptureNode | undefined {
        const node = this.document.modelManager.findNode((x) => x.id === nodeId);
        return node instanceof ParametricBodyNode ? node : undefined;
    }

    /** Re-picks the faces of `target` and stores them, one undo step. */
    private async reselectFaces(
        featureId: string,
        featureIndex: number,
        target: FacePickTarget,
        controller: AsyncController,
    ): Promise<void> {
        const faces = await new FaceReselectSession(this).pick(featureIndex, target, controller);
        if (faces === undefined) return;

        Transaction.execute(this.document, "reselect faces", () => {
            const features = this.features.map((x) => (x.id === featureId ? target.withRefs(x, faces) : x));
            this.setFeaturesEmitShapeChanged(features);
            this.document.selection.clearSelection();
            this.document.visual.update();
        });
    }

    /**
     * Re-picks the profiles of an extrude feature. Body-face extrudes (`source`) re-match
     * by fingerprint, so only sketch profiles can be re-picked. Confirming with nothing
     * selected clears `profiles` — back to extruding every profile of the sketch.
     */
    private async reselectProfiles(feature: ExtrudeFeatureData, controller: AsyncController): Promise<void> {
        if (feature.sketchId === undefined) return;
        const sketch = findSketch(this.document, feature.sketchId);
        if (sketch === undefined) return;

        const profiles = await new ProfileReselectSession(this).pick(feature, sketch, controller);
        if (profiles === undefined) return;

        Transaction.execute(this.document, "reselect profiles", () => {
            const features = this.features.map((x) =>
                x.id === feature.id ? { ...x, profiles: profiles.length > 0 ? profiles : undefined } : x,
            );
            this.setFeaturesEmitShapeChanged(features);
            this.document.visual.update();
        });
    }

    /**
     * Re-picks a sweep feature's references: the sketch profiles first, then the path
     * edges on the path node — two sequential picks in one command. Cancelling either
     * discards BOTH (each session's teardown has already restored its own preview), so
     * the feature never keeps a half-updated pair. A missing sketch or path node skips
     * just that pick; the confirmed parts transact as one undo step. Body-face sweeps
     * (`source`) re-match by fingerprint, so only sketch profiles can be re-picked
     * (the extrude re-pick's contract).
     */
    private async reselectSweepRefs(feature: SweepFeatureData, controller: AsyncController): Promise<void> {
        const sketch =
            feature.sketchId === undefined ? undefined : findSketch(this.document, feature.sketchId);
        const pathNode = this.document.modelManager.findNode((n) => n.id === feature.path.nodeId);

        let profiles: ProfileRef[] | undefined;
        if (sketch !== undefined) {
            const picked = await new ProfileReselectSession(this).pick(feature, sketch, controller);
            if (picked === undefined) return;
            profiles = picked;
        }
        let edges: EdgeRef[] | undefined;
        if (pathNode instanceof ShapeNode) {
            const picked = await new PathReselectSession(this).pick(feature, pathNode, controller);
            if (picked === undefined) return;
            edges = picked;
        }
        if (profiles === undefined && edges === undefined) return;

        Transaction.execute(this.document, "reselect sweep references", () => {
            const features = this.features.map((x) => {
                if (x.id !== feature.id || x.type !== "sweep") return x;
                return {
                    ...x,
                    ...(profiles === undefined
                        ? {}
                        : { profiles: profiles.length > 0 ? profiles : undefined }),
                    ...(edges === undefined ? {} : { path: { ...x.path, edges } }),
                };
            });
            this.setFeaturesEmitShapeChanged(features);
            this.document.selection.clearSelection();
            this.document.visual.update();
        });
    }

    /**
     * Re-picks a revolve feature's references: the sketch profiles first, then the axis
     * line edge — the sweep's pair of sequential picks. Cancelling either discards BOTH
     * (each session's teardown has already restored its own preview), so the feature
     * never keeps a half-updated pair. A missing sketch skips just the profile pick.
     * The axis pick also refreshes the world-space snapshot the rebuild falls back to
     * when the source ref can no longer resolve (see `AxisReselectSession`).
     *
     * The axis pick is a single click with no live preview, so the commit is the first
     * rebuild the new axis takes part in. Rehearsing it first keeps a failing payload —
     * an axis crossing the profile, a downstream feature losing its references — from
     * landing as a surprise on the feature row: the failure is toasted against the pick
     * and the feature keeps its previous refs instead.
     */
    private async reselectRevolveRefs(
        feature: RevolveFeatureData,
        featureIndex: number,
        controller: AsyncController,
    ): Promise<void> {
        const sketch = findSketch(this.document, feature.sketchId);

        let profiles: ProfileRef[] | undefined;
        if (sketch !== undefined) {
            const picked = await new ProfileReselectSession(this).pick(feature, sketch, controller);
            if (picked === undefined) return;
            profiles = picked;
        }
        const axis = await new AxisReselectSession(this).pick(featureIndex, controller);
        if (axis === undefined) return;

        const features = this.features.map((x) => {
            if (x.id !== feature.id || x.type !== "revolve") return x;
            return {
                ...x,
                // An empty profile confirmation means "revolve every profile", stored
                // as no `profiles` at all — the extrude re-pick's contract.
                ...(profiles === undefined ? {} : { profiles: profiles.length > 0 ? profiles : undefined }),
                axis: axis.axis,
                axisSource: { nodeId: axis.nodeId, edge: axis.edge },
            };
        });
        const rehearsal = evaluateChainSnapshot(this, features);
        if (!rehearsal.isOk) {
            PubSub.default.pub("showToast", "error.default:{0}", rehearsal.error);
            return;
        }
        rehearsal.value.dispose();

        Transaction.execute(this.document, "reselect revolve references", () => {
            this.setFeaturesEmitShapeChanged(features);
            this.document.selection.clearSelection();
            this.document.visual.update();
        });
    }

    /**
     * Re-picks a rib's chain — the open sketch edges the fin stands on. The chain is named by the
     * sketch's own entity ids rather than by geometry, so a re-pick is a re-selection of edges in
     * that one sketch; an empty confirmation cancels with a toast (a rib with no chain is not a
     * rib). No rollback: the sketch's shape does not depend on this feature.
     */
    private async reselectRibChain(feature: RibFeatureData, controller: AsyncController): Promise<void> {
        const sketch = findSketch(this.document, feature.sketchId);
        if (sketch === undefined) return;
        const entityIds = await new RibChainReselectSession(this).pick(feature, sketch, controller);
        if (entityIds === undefined) return;

        Transaction.execute(this.document, "reselect rib chain", () => {
            const features = this.features.map((x) =>
                x.id === feature.id && x.type === "rib" ? { ...x, entityIds } : x,
            );
            this.setFeaturesEmitShapeChanged(features);
            this.document.selection.clearSelection();
            this.document.visual.update();
        });
    }

    // ------------------------------------------------------------------ Shape: derived state

    /**
     * The shape is derived state: `featuresJson` (the recorded property) regenerates it
     * on undo/redo. Recording the shape too would let redo re-apply a stale snapshot
     * whose wasm shape cache eviction has already disposed (kernel error "null is not
     * a valid TopoDS_Shape"). The history guard assumes `super.setShape` runs fully
     * synchronously — keep it that way.
     */
    protected override setShape(shape: Result<IShape>) {
        const history = this.document.history;
        const disabled = history.disabled;
        history.disabled = true;
        try {
            super.setShape(shape);
        } finally {
            history.disabled = disabled;
        }
    }

    /**
     * A persisted failure is not re-evaluated on every read: feature edits and
     * watched-node changes already re-evaluate eagerly, so the getter retries only
     * when never evaluated yet, or when a reference that was missing at evaluation
     * time appears later (document load order) — detected by a growing watch set.
     * A dormant evaluated body returns its last result. A never-evaluated one may still
     * build on an explicit read, such as when a new Component freezes its mesh.
     */
    override get shape(): Result<IShape> {
        // A mid-chain read (e.g. a consumed sketch's external-ref resolution reading
        // this node as its source) gets the previous result as-is: recomputing here
        // would re-enter generateShape.
        if (this._evaluating) return this._shape;
        if (
            !this._isDisposed &&
            !this._shape.isOk &&
            (!this._evaluated || (!this._dormant && this.hasNewReferences()))
        ) {
            this._shape = this.generateShape();
        }
        return this._shape;
    }
    override set shape(value: Result<IShape>) {
        this.setShape(value);
    }

    private hasNewReferences(): boolean {
        const before = this._watched.size + this._watchedPlanes.size;
        this.syncWatchedNodes();
        return this._watched.size + this._watchedPlanes.size > before;
    }

    protected generateShape(): Result<IShape> {
        if (this._dormant && this._evaluated) {
            this._rebuildPending = true;
            return this._shape;
        }
        const variableRevision = this.document.variables.revision;
        this._rebuildPending = false;
        this._evaluated = true;
        this.syncWatchedNodes();
        this._featureErrors.clear();
        this._featureWarnings.clear();
        this._featureUnresolved.clear();
        this._variableSuppressed.clear();
        this._evaluating = true;
        try {
            const result = this.evaluateChain();
            this._evaluatedVariableRevision = variableRevision;
            return result;
        } finally {
            this._evaluating = false;
        }
    }

    // `IBodyTrackingNode` — pure forwarding; `BodyTimeline` owns the id arrays and
    // documents the contracts (what makes an id shared, what "overlaps" means).

    // ------------------------------------------------------------------ Tracking facade (IBodyTrackingNode / IBodyTimelineNode)

    hasTrackedIds(kind: "edge" | "face"): boolean {
        return this._timeline.tracksIds(kind);
    }

    faceIdAt(index: number): string | undefined {
        return this._timeline.idAt(index, "face");
    }

    faceIndexById(id: string): number | undefined {
        return this._timeline.indexOfId("face", id);
    }

    faceIndexesOfId(id: string): number[] {
        return this._timeline.indexesOfId("face", id);
    }

    edgeIdAt(index: number): string | undefined {
        return this._timeline.idAt(index, "edge");
    }

    edgeIndexById(id: string): number | undefined {
        return this._timeline.indexOfId("edge", id);
    }

    edgeIndexesOfId(id: string): number[] {
        return this._timeline.indexesOfId("edge", id);
    }

    faceIdIsShared(id: string | undefined): boolean {
        return this._timeline.idIsShared("face", id);
    }

    edgeIdIsShared(id: string | undefined): boolean {
        return this._timeline.idIsShared("edge", id);
    }

    get featureCount(): number {
        return this.features.length;
    }

    /**
     * `IBodyTimelineNode`: the chain state entering the feature at `index` — the geometry
     * a sketch's external references resolve against when their timeline anchor
     * (`SketchData.refPositions`) points here, so a downstream feature (e.g. a cut into
     * the referenced edge) does not make them dangle. See `BodyTimeline.stateAt`.
     */
    timelineStateAt(index: number): FeatureTimelineState | undefined {
        return this._timeline.stateAt(index);
    }

    timelineStateAfter(index: number): FeatureTimelineState | undefined {
        return this._timeline.stateAfter(Math.min(index, this.evaluationStopIndex()));
    }

    /**
     * The first boolean taking `nodeId` as a tool — where this body swallowed that node's
     * geometry. `consumeTools: false` still counts: it only keeps the tool in the tree, the
     * fused shape (and so the circularity) is the same.
     */
    consumingFeatureIndex(nodeId: string): number | undefined {
        const index = this.features.findIndex(
            (feature): feature is BooleanFeatureData =>
                feature.type === "boolean" && feature.toolIds.includes(nodeId),
        );
        return index < 0 ? undefined : index;
    }

    // ------------------------------------------------------------------ Chain evaluation

    /**
     * Replays the feature list, reusing cached per-feature results while the feature
     * data, the document's variable scope, its input shape, and its referenced node
     * shapes are all unchanged — so editing one feature only re-evaluates from that
     * feature on.
     * A session rollback (`_rollbackIndex`) or the persisted rollback bar
     * (`rollbackBarIndex`) stops the replay early (`evaluationStop`); the truncation
     * is by feature-list index, so user-suppressed features still count.
     */
    private evaluateChain(): Result<IShape> {
        let input: IShape | undefined;
        let faceIds: (string | undefined)[] | undefined;
        let edgeIds: (string | undefined)[] | undefined;
        // The document's parameter table, not a per-body one: every body in the
        // document resolves the same names, and a variable edit invalidates every
        // body's cache through `cacheKey` below.
        const scope = this.document.variables.evaluate().scope;
        const nextCache: FeatureCacheEntry[] = [];
        const resolved: ResolvedByFeature = {
            profiles: new Map(),
            edges: new Map(),
            targets: new Map(),
            unresolved: new Map(),
        };
        const features = this.features;
        const stop = this.evaluationStop(features.length);
        // Sketches already re-resolved this run (see followReferencedSketches): a
        // sketch referenced by N features was followed — re-parsed, re-scanned —
        // N times per run, while one resolution already writes fresh snapshots
        // back for every later feature.
        const followedSketches = new Set<string>();
        // Chain state entering each feature-list index — the timeline sketch external
        // refs anchor to (see `timelineStateAt`). Handed to the timeline as the in-flight
        // run for its duration, so mid-chain ref resolutions see THIS run's states.
        const timeline = this._timeline.beginRun();
        try {
            for (let index = 0; index < features.length && index < stop; index++) {
                timeline.push({ shape: input, faceIds, edgeIds });
                const feature = features[index];
                if (feature.suppressed || this.isSuppressedByVariable(feature, scope)) continue;
                this.followReferencedSketches(feature, followedSketches);
                this.refreshConsumedTools(feature);
                const step = this.evaluateFeatureStep(feature, scope, input, faceIds, edgeIds, nextCache);
                if (!step.isOk) {
                    return this.abandonChain(feature, step.error, nextCache, features, resolved.unresolved);
                }
                input = step.value.shape;
                faceIds = step.value.faceIds;
                edgeIds = step.value.edgeIds;
                recordResolutions(resolved, feature.id, step.value);
            }
        } finally {
            this._timeline.endRun();
        }
        this._timeline.commit(nextCache, timeline, this.currentShape());
        this.refreshAnchoredRefs(resolved.profiles, resolved.edges, resolved.targets);
        this.markUnresolvedInputs(resolved.unresolved);
        this.markUnresolvedExternalRefs(features);
        // An empty feature list (user removed every feature) is an empty compound, so
        // the view drops the stale solid instead of keeping a ghost (same as SketchNode).
        if (input === undefined) return shapeFactory.combine([]);
        return Result.ok(input);
    }

    /**
     * Ends the run at the feature that failed. The previous cache and shape stay: id queries
     * must keep describing the displayed shape, not a truncated prefix of a rebuild that never
     * made it to the screen. The unresolved-input warnings are repopulated here too — the
     * per-feature lost picks collected before the failure (`unresolved`, the ones the success
     * path installs at its end) as well as the sketch-level ones: they describe what the
     * features ahead of the failure already reached, not the chain run, and one failing feature
     * would otherwise wipe them off the other rows.
     */
    private abandonChain(
        feature: FeatureData,
        error: string,
        nextCache: FeatureCacheEntry[],
        features: FeatureData[],
        unresolved: ReadonlyMap<string, UnresolvedInputs>,
    ): Result<IShape> {
        this._featureErrors.set(feature.id, String(error));
        this._timeline.discard(nextCache, this.currentShape());
        this.markUnresolvedInputs(unresolved);
        this.markUnresolvedExternalRefs(features);
        return Result.err(error);
    }

    /**
     * Re-solve the tools this boolean is about to read, when they are themselves derived
     * from this body — the press-pull-onto-yourself pattern (body B is swept off a face of
     * body A, then fused back into A). Those tools are circular by construction: the boolean
     * needs the tool's shape, while the tool's refs resolve against this body's chain state
     * up to that very boolean (`sourceFaceMatcher.ts`). Solving the tool HERE — after the
     * state entering this feature was pushed, so `timelineStateAt` already describes it —
     * hands the boolean the current revision of its referenced tool prefix, and this body's
     * `_evaluating` flag keeps the tool's shape change from bouncing back into this run.
     *
     * Without it the two bodies trade revisions: each rebuild reads the other's stale shape
     * and hands back a new one, hundreds of rounds of kernel work per edit.
     */
    private refreshConsumedTools(feature: FeatureData): void {
        if (feature.type !== "boolean") return;
        for (const toolId of feature.toolIds) {
            const node = this.document.modelManager.findNode((n) => n.id === toolId);
            if (node === this || !(node instanceof ParametricBodyNode)) continue;
            if (!node.references(this.id)) continue;
            node.refreshForConsumer();
        }
    }

    /** True when any feature of this body names `nodeId` — a sketch or a press-pull source. */
    private references(nodeId: string): boolean {
        return this.features.some((feature) =>
            (featureHandler(feature.type)?.nodeIds(feature) ?? []).includes(nodeId),
        );
    }

    /** Every node id the feature list reads, watched or not — a missing one is never watched. */
    private referencedIds(): Set<string> {
        return new Set(
            this.features.flatMap((feature) => featureHandler(feature.type)?.nodeIds(feature) ?? []),
        );
    }

    private isInRootTree(): boolean {
        let current: INode | undefined = this;
        while (current !== undefined) {
            if (current === this.document.modelManager.rootNode) return true;
            current = current.parent;
        }
        return false;
    }

    private hasLiveInstance(): boolean {
        return (
            this.document.modelManager.findNode(
                (node) => isInstanceNode(node) && node.sourceId === this.id,
            ) !== undefined
        );
    }

    private updateDormancy(): void {
        const inRootTree = this.isInRootTree();
        if (inRootTree) this._hasBeenInDocument = true;
        if (
            !this._hasBeenInDocument &&
            this.document.modelManager.findNodeDeep((node) => node === this) === this
        ) {
            this._hasBeenInDocument = true;
        }
        this._dormant = this._hasBeenInDocument && !inRootTree && !this.hasLiveInstance();
    }

    /**
     * A node this body's features read entering or leaving the document: a sketch or a
     * boolean tool deleted, or either coming back through undo.
     *
     * The watch set cannot see this. It reacts to a node's property changes, and a removed
     * node emits none — so without this the features would report nothing and keep the
     * stale shape (a deleted tool's geometry still fused into the result), and the user
     * would have no way to tell the reference had gone.
     *
     * Node records carry the final parent pointers, so root-tree membership also catches
     * an ancestor's removal and transfers into a frozen Component. The first attachment
     * is not a resume; a body with a live root-tree instance remains active off-tree.
     */
    private readonly handleReferencedNodeChanged = (records: NodeRecord[]) => {
        const wasDormant = this._dormant;
        this.updateDormancy();
        const resumed = wasDormant && !this._dormant;
        if (this._evaluating || this._syncingTools) return;
        if (
            resumed &&
            (this._rebuildPending || this._evaluatedVariableRevision !== this.document.variables.revision)
        ) {
            this.rebuildFromUpstream();
            return;
        }
        if (this._dormant) {
            const wanted = this.referencedIds();
            if (records.some((record) => record.node !== this && wanted.has(record.node.id))) {
                this._rebuildPending = true;
            }
            return;
        }

        const wanted = this.referencedIds();
        const relevant = records.some(
            (record) => wanted.has(record.node.id) && (!resumed || record.node !== this),
        );
        if (!relevant) return;

        const result = this.generateShape();
        if (result.isOk) this.shape = result;
        this.emitPropertyChanged("featuresJson", this.featuresJson);
    };

    /** True when a body this node watches takes it as a boolean tool (see `refreshConsumedTools`). */
    private isConsumedByWatched(): boolean {
        for (const node of this._watched.values()) {
            if (node instanceof ParametricBodyNode && node.consumingFeatureIndex(this.id) !== undefined) {
                return true;
            }
        }
        return false;
    }

    /**
     * Re-runs the chain for the body that consumes this one and installs the result; a
     * failed rebuild keeps the last shape silently, exactly as a watch-triggered rebuild
     * does. Re-entrant calls are dropped — two bodies that consume each other would
     * otherwise recurse.
     */
    private refreshForConsumer(): void {
        if (this._evaluating) return;
        const result = this.generateShape();
        if (result.isOk) this.shape = result;
    }

    // ------------------------------------------------------------------ Following referenced sketches

    /**
     * Re-resolves the external references of the sketches this feature reads, so the chain's
     * FIRST pass already works on post-edit geometry.
     *
     * Why it cannot wait: the catch-up would otherwise run only after a successful chain (the
     * sketch's source watch fires on the emitted shape change). A first pass reading the stale
     * sketch can fail outright — a cut whose sketch geometry no longer intersects the rebuilt
     * body becomes a no-op, a downstream fillet then reports "Edge not found after rebuild" for
     * its vanished edges, the failed chain keeps the old shape, and so the watch never fires and
     * the sketch never catches up. Resolving against the in-flight timeline
     * (`BodyTimeline.beginRun`) is what makes the fresh state available this early.
     *
     * A sketch owned by a live editor session is left alone — the session's solver reconciles
     * its refs itself.
     *
     * `followedSketches` memoizes the run (one Set per `evaluateChain`): a sketch referenced by
     * several features is re-resolved once, not once per feature, since the first follow already
     * persists fresh snapshots for every later feature. One narrow exception: a sketch
     * referencing THIS body whose timeline anchor (`SketchData.refPositions`) the in-flight
     * replay has not reached yet resolves against the final-shape fallback (`timelineStateAt` is
     * not ready at that point), so that first result must NOT be pinned for the rest of the run
     * — a later feature at or past the anchor can still follow with the anchored state, and
     * memoizing would freeze the fallback resolution for the whole run.
     */
    private followReferencedSketches(feature: FeatureData, followedSketches: Set<string>): void {
        for (const id of featureHandler(feature.type)?.nodeIds(feature) ?? []) {
            if (id === this.id || followedSketches.has(id)) continue;
            const node = this.document.modelManager.findNode((n) => n.id === id);
            if (!(node instanceof SketchNode) || node.editingSession) {
                // Nothing to follow now or later this run (a session cannot start
                // mid-run) — memoize to skip the repeat lookup as well.
                followedSketches.add(id);
                continue;
            }
            node.followExternalRefs();
            if (!this.anchorStatePending(node)) followedSketches.add(id);
        }
    }

    /**
     * True when `sketch` anchors an external reference to this body
     * (`SketchData.refPositions`) at a timeline position the in-flight replay has
     * not produced yet, so the follow that just ran used the final-shape fallback
     * and must not be memoized (see `followReferencedSketches`). The gate mirrors
     * `sourceEdges`: an anchor at or past the feature count never consults the
     * timeline, so no fallback is involved and the memo applies.
     */
    private anchorStatePending(sketch: SketchNode): boolean {
        const anchor = sketch.data.refPositions?.[this.id];
        return (
            anchor !== undefined && anchor < this.featureCount && this.timelineStateAt(anchor) === undefined
        );
    }

    /**
     * Whether `feature.suppressBy` suppresses the feature under `scope` right now:
     * the variable resolving to 0 suppresses (`invert` flips the test). A variable that
     * is missing or not a finite number suppresses NOTHING and raises a feature warning
     * instead — a typo'd name must never silently hide geometry.
     */
    private isSuppressedByVariable(feature: FeatureData, scope: Scope): boolean {
        const active = suppressionOf(feature, scope);
        if (active === undefined) {
            this._featureWarnings.set(
                feature.id,
                I18n.translate("body.suppressVariableMissing{0}", feature.suppressBy!.variable),
            );
            return false;
        }
        if (active) this._variableSuppressed.add(feature.id);
        return active;
    }

    /**
     * Surfaces dangling profile-role external refs of consumed sketches as a feature-level
     * warning.
     *
     * - **Why a dangling flag means a genuine loss.** Refs sourced from a parametric body resolve
     *   against the shape at the sketch's timeline anchor (`SketchData.refPositions`, see
     *   `timelineStateAt`), and the sketch then builds profiles from the frozen snapshot — so a
     *   dangling flag means the edge is gone at the anchor too (the upstream geometry was edited
     *   away), and the geometry is silently wrong. Worth flagging.
     * - **And why the converse stays silent.** An edge consumed by a downstream feature of the
     *   source body itself (a cut into it) still exists at the anchor, resolves there, and never
     *   dangles — Onshape-style silence for the feature system working as intended.
     * - **Scope.** Runs only after a fully successful chain, with sketch lookups memoized per
     *   rebuild, and is truncated at the evaluation stop (session rollback or persisted
     *   rollback bar) so hidden features don't report warnings for geometry the user
     *   cannot see.
     * - **Revolve's `axisSource.nodeId` is deliberately not checked.** The axis edge re-matches
     *   through its own `EdgeRef` on the source's shape, and if the axis sketch itself is degraded
     *   that match can silently fall back to the world-space snapshot axis — an accepted, narrower
     *   degradation than rebuilding whole profiles from frozen geometry. Flagging it would warn on
     *   dangling refs unrelated to the axis line.
     */
    private markUnresolvedExternalRefs(features: FeatureData[]): void {
        const checked = new Map<string, boolean>();
        const stop = this.evaluationStop(features.length);
        for (let index = 0; index < features.length && index < stop; index++) {
            const feature = features[index];
            if (feature.suppressed || this._variableSuppressed.has(feature.id)) continue;
            if (!("sketchId" in feature) || feature.sketchId === undefined) continue;
            let dangling = checked.get(feature.sketchId);
            if (dangling === undefined) {
                const sketch = findSketch(this.document, feature.sketchId);
                dangling = sketch !== undefined && danglingProfileRefs(sketch).length > 0;
                checked.set(feature.sketchId, dangling);
            }
            // The feature's own lost picks are the more specific fault and keep the row:
            // a sketch-level note does not replace "one of your picks is gone".
            if (dangling && !this._featureUnresolved.has(feature.id)) {
                this._featureWarnings.set(feature.id, "Sketch has unresolved external references");
            }
        }
    }

    /**
     * Records the picks each feature could not re-resolve — the feature built from the
     * rest, so this is a warning on the row rather than a failure. The rows themselves
     * (`featureItems().missingInputs`) come from the same map; this only adds the one-line
     * summary a collapsed row shows.
     */
    private markUnresolvedInputs(unresolved: ReadonlyMap<string, UnresolvedInputs>): void {
        for (const [featureId, inputs] of unresolved) {
            this._featureUnresolved.set(featureId, inputs);
            this._featureWarnings.set(
                featureId,
                I18n.translate("body.missingInputs{0}", inputs.refIndexes.length),
            );
        }
    }

    // ------------------------------------------------------------------ Cache plumbing

    /** Evaluates one feature against the current chain state, returning its output. */
    private evaluateFeatureStep(
        feature: FeatureData,
        scope: Scope,
        input: IShape | undefined,
        faceIds: (string | undefined)[] | undefined,
        edgeIds: (string | undefined)[] | undefined,
        nextCache: FeatureCacheEntry[],
    ): Result<FeatureStepOutput> {
        const key = this.cacheKey(feature, scope);
        const cached = this.validCacheEntry(key, input, nextCache.length, feature);
        if (cached !== undefined) {
            nextCache.push(cached);
            return Result.ok({
                shape: cached.shape,
                faceIds: cached.faceIds,
                edgeIds: cached.edgeIds,
                unresolved: cached.unresolved,
            });
        }
        return this.evaluateAndCache(feature, key, scope, input, faceIds, edgeIds, nextCache);
    }

    /** Cache-miss path of `evaluateFeatureStep`: evaluates the feature and stores the result. */
    private evaluateAndCache(
        feature: FeatureData,
        key: string,
        scope: Scope,
        input: IShape | undefined,
        faceIds: (string | undefined)[] | undefined,
        edgeIds: (string | undefined)[] | undefined,
        nextCache: FeatureCacheEntry[],
    ): Result<FeatureStepOutput> {
        const tracking: ShapeTracking = {
            inputFaceIds: faceIds ?? [],
            outputFaceIds: [],
            inputEdgeIds: edgeIds ?? [],
            outputEdgeIds: [],
        };
        const result = evaluateFeature(feature, {
            document: this.document,
            host: this,
            input,
            scope,
            tracking,
        });
        if (!result.isOk) return Result.err(result.error);
        // A handler that cannot track (e.g. the kernel lacks history) leaves the
        // output empty — ids stay undefined from here on rather than guessing.
        const output: FeatureStepOutput = {
            shape: result.value,
            faceIds: tracking.outputFaceIds.length > 0 ? tracking.outputFaceIds : undefined,
            edgeIds: tracking.outputEdgeIds.length > 0 ? tracking.outputEdgeIds : undefined,
            resolvedProfiles: tracking.resolvedProfiles,
            resolvedEdges: tracking.resolvedEdges,
            resolvedTargets: tracking.resolvedTargets,
            unresolved: tracking.unresolved,
        };
        nextCache.push({
            json: key,
            input,
            refs: this.snapshotNodeRefs(feature),
            shape: output.shape,
            faceIds: output.faceIds,
            edgeIds: output.edgeIds,
            unresolved: output.unresolved,
        });
        return Result.ok(output);
    }

    /** Cache keys include the scope snapshot so a variable change invalidates dependents. */
    private cacheKey(feature: FeatureData, scope: Scope): string {
        return scope.size === 0 ? JSON.stringify(feature) : JSON.stringify([feature, [...scope]]);
    }

    /** The cached entry for `index`, when the feature data, the input and the refs all still match. */
    private validCacheEntry(
        key: string,
        input: IShape | undefined,
        index: number,
        feature: FeatureData,
    ): FeatureCacheEntry | undefined {
        const entry = this._timeline.entryAt(index);
        if (entry === undefined || entry.input !== input || entry.json !== key) {
            return undefined;
        }
        for (const [id, snapshot] of entry.refs) {
            const current = this.snapshotNodeRef(feature, id);
            if (current.identity !== snapshot.identity) return undefined;
            if (!sameTransform(current.transform, snapshot.transform)) return undefined;
        }
        return entry;
    }

    private snapshotNodeRefs(feature: FeatureData): Map<string, RefSnapshot> {
        const refs = new Map<string, RefSnapshot>();
        for (const id of featureHandler(feature.type)?.nodeIds(feature) ?? []) {
            // A feature may reference the host itself (e.g. an extrude sourced on one
            // of its own faces) — the input-identity check already covers that.
            if (id === this.id) continue;
            refs.set(id, this.snapshotNodeRef(feature, id));
        }
        return refs;
    }

    private snapshotNodeRef(feature: FeatureData, id: string): RefSnapshot {
        const node = this.document.modelManager.findNode((n) => n.id === id);
        if (!(node instanceof ShapeNode)) return { identity: undefined, transform: undefined };
        if (feature.type === "boolean") {
            const tool = resolveBooleanTool(feature, feature.toolIds.indexOf(id), node);
            if (tool.isOk) return { identity: tool.value.shape, transform: node.worldTransform() };
        }
        return { identity: node.shape, transform: node.worldTransform() };
    }

    /**
     * The shape currently on display, which `BodyTimeline` must never dispose — its
     * lifecycle belongs to `ShapeNode.disposeInternal`.
     */
    private currentShape(): IShape | undefined {
        return this._shape.isOk ? this._shape.value : undefined;
    }

    // ------------------------------------------------------------------ Ref write-back and node watching

    /**
     * Re-anchors stored shape references to what the last evaluation actually
     * matched: each feature handler writes its matched profile fingerprints and
     * edge anchors back into the feature JSON (`FeatureHandler.applyResolvedRefs`).
     * Refs captured at pick time would otherwise measure drift from the original
     * position on every edit — and an edge ref whose id died keeps paying
     * fingerprint matching with a stale anchor on every rebuild. Runs only after a
     * fully successful chain; the rewrite is derived state (like the shape), so it
     * is neither transacted nor shape-changing.
     */
    private refreshAnchoredRefs(
        profiles: ReadonlyMap<string, ProfileRef[]>,
        edges: ReadonlyMap<string, (EdgeRef | undefined)[]>,
        targets: ReadonlyMap<string, ResolvedEndTargets>,
    ): void {
        if (profiles.size === 0 && edges.size === 0 && targets.size === 0) return;
        let changed = false;
        const features = this.features.map((feature) => {
            const next = featureHandler(feature.type)?.applyResolvedRefs?.(feature, {
                resolvedProfiles: profiles.get(feature.id),
                resolvedEdges: edges.get(feature.id),
                resolvedTargets: targets.get(feature.id),
            });
            // Untouched features skip the stringify pair — the common case.
            if (next === undefined || next === feature) return feature;
            if (JSON.stringify(next) === JSON.stringify(feature)) return feature;
            changed = true;
            return next;
        });
        if (!changed) return;
        const history = this.document.history;
        const disabled = history.disabled;
        history.disabled = true;
        try {
            // setProperty (not the shape-changing variant): the geometry is already
            // built — this only persists the re-anchored refs.
            this.setProperty("featuresJson", JSON.stringify(features));
        } finally {
            history.disabled = disabled;
        }
    }

    /** Watches the current feature references and drops stale ones (see `syncNodeWatches`). */
    private syncWatchedNodes(): void {
        const wanted = new Set(
            this.features
                .flatMap((f) => featureHandler(f.type)?.nodeIds(f) ?? [])
                // Never watch ourselves — a self-referencing feature (e.g. an extrude
                // sourced on the body's own face) would re-evaluate on every rebuild.
                .filter((id) => id !== this.id),
        );
        // Datum planes are watched for their PLANE, not their display rectangle (see
        // `_watchedPlanes`).
        const planes = new Set<string>();
        for (const id of wanted) {
            // Already-classified ids need no tree lookup; only resolve the new ones.
            if (this._watchedPlanes.has(id)) {
                planes.add(id);
                continue;
            }
            if (this._watched.has(id)) continue;
            const node = this.document.modelManager.findNode((candidate) => candidate.id === id);
            if (isPlaneNode(node)) planes.add(id);
        }
        syncNodeWatches(
            this.document,
            this._watched,
            new Set([...wanted].filter((id) => !planes.has(id))),
            this.handleWatchedNodeChanged,
        );
        syncNodeWatches(this.document, this._watchedPlanes, planes, this.handlePlaneSourceChanged);
    }

    // The referenced node assigns its new shape before notifying (setProperty order),
    // so reacting to "shape" always reads fresh upstream geometry. "transform" matters
    // too: a boolean tool is mapped into this body's local space, so moving it must
    // re-evaluate. A failed rebuild (e.g. the sketch is mid-edit with an open profile)
    // keeps the last good shape silently — the feature panel shows the error — instead
    // of toasting per change.
    private readonly handleWatchedNodeChanged = (property: string) => {
        if (property !== "shape" && property !== "transform") return;
        this.rebuildFromUpstream();
    };

    /**
     * A watched datum plane changed. Only a real plane change matters: `plane` is emitted
     * by `PlaneNode` when its definition resolves to a different plane, and `transform` is
     * kept for consistency with other nodes. Its display rectangle's `shape` is ignored.
     */
    private readonly handlePlaneSourceChanged = (property: string) => {
        if (property !== "plane" && property !== "transform") return;
        this.rebuildFromUpstream();
    };

    /**
     * Re-derives the shape because something upstream changed — a watched node's
     * geometry, or the document's parameter table (`applyVariables`, dispatched by
     * `variableSync.ts`). A failed rebuild keeps the last good shape silently; the
     * feature panel carries the error. Dormant bodies record the change for resume.
     */
    private rebuildFromUpstream(): void {
        // Skip while evaluating: a referenced node (e.g. the sketch) may generate its
        // shape lazily mid-evaluation and notify — the in-flight pass reads it fresh.
        if (this._evaluating) return;
        if (this._dormant) {
            this._rebuildPending = true;
            return;
        }
        // A rolled-back source (a sketch-session preview) must not re-evaluate
        // bystanders: the preview hides later features' geometry, the rebuilt shape
        // would be wrong, and the run would re-anchor refs onto the preview and
        // persist them. The session exit clears the flag BEFORE restoring the
        // shape, so the restore notification passes this guard and rebuilds.
        for (const node of this._watched.values()) {
            if (isBodyTimelineNode(node) && node.rollbackIndex !== undefined) return;
        }
        // A watched body that CONSUMES this one owns this rebuild instead: it re-solves us
        // right before its boolean, against the chain state we actually anchor to
        // (`refreshConsumedTools`). Reacting here as well would make the two trade revisions
        // forever — its shape is rebuilt from ours, so every round invalidates the other's
        // cached evaluation. The consumed body's placement of its own features still
        // rebuilds it directly, and so does the consumer once it stops consuming us.
        if (this.isConsumedByWatched()) return;

        const result = this.generateShape();
        if (result.isOk) {
            this.shape = result;
            this.document.visual.update();
        }
        this.emitPropertyChanged("featuresJson", this.featuresJson);
    }

    /** `IVariableConsumer`: bodies re-derive after the sketches that read the same table. */
    readonly variableSyncOrder = 1;

    /**
     * `IVariableConsumer`: the document's parameter table changed, so every feature
     * re-resolves against the new scope. The chain cache invalidates itself — the
     * scope is part of `cacheKey` — so this is a genuine rebuild, guarded the same
     * way a watched-node change is.
     */
    applyVariables(): void {
        this.rebuildFromUpstream();
    }

    override disposeInternal(): void {
        // Drop session rollback state so a stale editor-side reference never triggers
        // a replay that would leak a shape onto this disposed node.
        this._rollbackIndex = undefined;
        this.document.modelManager.removeNodeObserver(this.handleReferencedNodeChanged);
        for (const node of this._watched.values()) {
            if (isPropertyChanged(node)) node.removePropertyChanged(this.handleWatchedNodeChanged);
        }
        this._watched.clear();
        for (const node of this._watchedPlanes.values()) {
            if (isPropertyChanged(node)) node.removePropertyChanged(this.handlePlaneSourceChanged);
        }
        this._watchedPlanes.clear();
        this._children.dispose();
        this._timeline.dispose(this.currentShape());
        super.disposeInternal();
    }
}
