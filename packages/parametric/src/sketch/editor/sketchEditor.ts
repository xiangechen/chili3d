// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    ANGLE_UNITS,
    type AsyncController,
    CAMERA_FLY_DURATION,
    type CameraType,
    FontCatalog,
    I18n,
    type I18nKeys,
    type IDisposable,
    type IDocument,
    type IEventHandler,
    type INode,
    type IView,
    LENGTH_UNITS,
    Logger,
    outlineOfPicked,
    type ParameterValue,
    type PickedFont,
    PubSub,
    Result,
    resolveUnitSpec,
    type Scope,
    Transaction,
    type UnitSpec,
    ViewUtils,
    type XYZ,
} from "@chili3d/core";
import type { ParametricBodyNode } from "../../parametricBodyNode";
import {
    type ArrayDraft,
    type ArrayField,
    type ArrayPatch,
    arrayFieldValue,
    DRAFT_ARRAY_ID,
    MAX_ARRAY_COUNT,
    withField,
} from "../arrayOps";
import type { SketchPreviewAt } from "../previewTypes";
import { displaySketchError } from "../sketchError";
import {
    ConstraintKind,
    datumIsSigned,
    datumUnitSpec,
    isExternalEntityId,
    radiusDisplayOf,
    type SketchData,
    type SketchEntityData,
    type SketchEntityType,
    type SketchPointRef,
    type SketchTextData,
} from "../sketchModel";
import type { SketchNode } from "../sketchNode";
import { computeSketchRollback, rollbackRestoreOrder } from "../sketchRollback";
import { fusedTextContours, scaledTextContours, textContoursOf } from "../sketchText";
import { type SketchDiagnostics, SketchSolver, type SolveOutcome } from "../solver";
import * as datumPrompt from "./datumPrompt";
import { type DimensionAnchor, datumReading } from "./dimensionLayout";
import { SketchAnnotationManager } from "./sketchAnnotations";
import { SketchConstraintsPanel } from "./sketchConstraintsPanel";
import { SketchEventHandler } from "./sketchEventHandler";
import { promptSketchText, type SketchTextEdit } from "./sketchTextPrompt";

/**
 * One sketch editing session, and the only thing that owns it.
 *
 * The object is created by `SketchEditor.enter(node)` and disposed by `exit()`; at most one is
 * live at a time (`getActive`). It owns the `SketchSolver`, swaps the view's event handler for
 * `SketchEventHandler`, locks the camera onto the sketch plane, and drives
 * `SketchAnnotationManager`. It is also the layer the sketch COMMANDS talk to — they call
 * `pickPoint`/`pickEntity`, `solve`, `commit`, `promptDatum`, and read `isPicking`.
 *
 * The session's four phases, in order:
 *
 * 1. **Enter** (`enter` → `startSession`, `createSessionSolver`, `installEventHandler`,
 *    `createAnnotations`, `lockCameraOntoPlane`). `applyTimelineRollback` rolls every dependent
 *    body back to this sketch's timeline position first — see `sketch/sketchRollback.ts` and §3
 *    of `docs/parametric.md`.
 * 2. **Editing** — picking (`pickPoint`/`pickEntity`/`pickPosition`, plus
 *    `handlePickPointerDown`), solving (`solve`), and the datum value dialogs
 *    (`promptDatum`/`promptDatumPair`/`editDatum`).
 * 3. **Commit** (`commit`) — writes the solved data back to the node.
 * 4. **Exit** (`exit` → `teardownSession`, `restoreRolledBackBodies`, `restoreViewState`,
 *    `dispose`) — unwinds the rollback in `rollbackRestoreOrder`, restores the camera and the
 *    pre-edit visibility, and clears the active-editor reference.
 *
 * The heavy lifting lives next door: `sketchEventHandler.ts` (pointer/keyboard), and
 * `sketchAnnotations.ts` (constraint badges and dimension graphics).
 */

export type SketchPickKind = "point" | "entity" | "entities" | "entityAt" | "position" | "element";

/** Entity type filter for picks: a single type or a set of acceptable types. */
export type SketchEntityTypeFilter = SketchEntityType | readonly SketchEntityType[];

/**
 * What an element pick answered with: the element under the cursor — a point if one is
 * within reach, otherwise the entity — or nothing at all, which is how "place it here" is
 * said. The uv rides along either way: a placement needs it, and so does inferring which
 * of the two-point readings the user is after.
 */
export interface SketchElementPick {
    readonly hit:
        | { readonly kind: "point"; readonly ref: SketchPointRef }
        | { readonly kind: "entity"; readonly entityId: number }
        | { readonly kind: "position" };
    readonly uv: [number, number];
}

/**
 * An entity pick that also answers with where it was clicked, in sketch (u, v). The
 * trim needs both: the entity says what is being cut, the position says which piece
 * of it the cursor was on.
 */
export interface SketchEntityPick {
    entityId: number;
    uv: [number, number];
    /**
     * The two control points the click landed between, when the pick asked for a *segment*
     * (`segments`) and it landed on a free curve's control net. A segment of a free curve is
     * not something the sketch stores: it is the line between two of the entity's own control
     * points — the line the user sees drawn dashed, and the one a constraint can name, garlic
     * reading four bare points. Absent for a line, whose own two points are its segment.
     */
    segment?: readonly [number, number];
}

/**
 * What an entity hit-test found: the entity, and — for a pick that asked for a segment — the
 * two control points the click was on the line between.
 */
export interface SketchEntityHit {
    readonly entityId: number;
    readonly segment?: readonly [number, number];
}

/** Live-preview callback fed with the pointer uv on each move; undefined when off-plane. */
export type SketchPickPreview = (uv: [number, number] | undefined) => void;

/**
 * Live preview for an entity pick: handed the entity under the cursor (undefined when
 * the pointer is off every one), and answering with the geometry the pick would leave
 * there — the mirror's copies, say. The event handler meshes them; a pick that wants no
 * preview leaves it undefined.
 */
export type SketchEntityPreview = (entityId: number | undefined) => SketchEntityData[] | undefined;

/**
 * What a pending pick is asking for. It travels outward as `activePick`, because the
 * event handler shapes its hover feedback from it — which entity types are acceptable,
 * whether the datum axes count, and what the pick would leave behind.
 */
export interface SketchActivePick {
    kind: SketchPickKind;
    entityType?: SketchEntityTypeFilter;
    /** Entity picks only: also allow picking the datum X/Y axes. */
    datum?: boolean;
    /**
     * Entity picks only: pick a *segment* — a line, or the line between two control points of
     * a free curve (its control net, drawn dashed). What the pick answers with carries which
     * pair it was (`SketchEntityPick.segment`).
     */
    segments?: boolean;
    preview?: SketchPickPreview;
    previewEntity?: SketchEntityPreview;
    previewAt?: SketchPreviewAt;
}

interface PickRequest extends SketchActivePick {
    resolve: (value: any) => void;
}

interface SavedCamera {
    position: XYZ | undefined;
    target: XYZ | undefined;
    up: XYZ | undefined;
    type: CameraType;
}

/** Bodies rolled back for the session and their timeline positions (see `computeSketchRollback`). */
type RollbackMap = ReturnType<typeof computeSketchRollback>;

/** The live sketch session — see the module header for its lifecycle and ownership. */
export class SketchEditor implements IDisposable {
    readonly solver: SketchSolver;
    readonly annotations: SketchAnnotationManager;
    /** Label anchors (relative to the referenced geometry) for datum constraints. */
    readonly dimensionAnchors = new Map<number, DimensionAnchor>();

    private readonly eventHandler: SketchEventHandler;
    private readonly savedHandler: IEventHandler;
    /** The target the session found; returned to only while the node it names still exists. */
    private readonly savedEditingNodes: IDocument["editingNodes"];
    /** The `document.editingNodes` array this session published; used to clear only its own. */
    private readonly editingTarget: readonly INode[];
    private readonly savedWorkplane: IView["workplane"];
    private readonly savedCamera: SavedCamera;
    private pickRequest?: PickRequest;
    private disposed = false;
    /** Visibility before the session; a consumed sketch is hidden but editing shows it. */
    private readonly savedVisible: boolean;
    /**
     * Bodies rolled back to the sketch's timeline position for the session
     * (`computeSketchRollback`), restored in `dispose`. Runtime-only — the feature
     * lists and the undo history never see it.
     */
    private readonly rollback: RollbackMap;
    /** The outcome and diagnostics of the last fine solve — republished after picks, rendered by the panel. */
    private lastOutcome: SolveOutcome = { result: "Ok", dofs: 0 };
    private sketchDiagnostics: SketchDiagnostics = {
        dofs: 0,
        conflicting: [],
        redundant: [],
        guardConflicts: [],
    };
    /** The entity set currently pushed to the node's constraint colouring — see `publishConstraintColors`. */
    private colouring: ReadonlySet<number> | undefined;
    private constraintsPanel?: SketchConstraintsPanel;

    /**
     * At most one sketch is edited at a time (`enter` exits any previous session),
     * so the active session is a private static. Enter with `enter`, leave it
     * (committing changes) with `exit` or Escape.
     */
    private static activeEditor?: SketchEditor;

    // ------------------------------------------------------------------ Static entry points — at most one session is live

    static getActive(): SketchEditor | undefined {
        return SketchEditor.activeEditor;
    }

    static enter(node: SketchNode): SketchEditor {
        SketchEditor.exit();
        // Profile faces are normally shown for picking; hide them while editing.
        node.setShowProfileFaces(false);
        try {
            const editor = new SketchEditor(node.document, node);
            SketchEditor.activeEditor = editor;
            node.document.application.mainWindow?.ribbon.openTab("ribbon.tab.sketch");
            return editor;
        } catch (error) {
            // The constructor already undid its own session state; this is the flag
            // enter() itself set.
            node.setShowProfileFaces(true);
            throw error;
        }
    }

    /** Closes the live session, if any — the instance counterpart is `exit` below. */
    static exit(): void {
        SketchEditor.activeEditor?.exit();
    }

    // ------------------------------------------------------------------ Construction

    constructor(
        readonly document: IDocument,
        readonly node: SketchNode,
    ) {
        // The only non-null assertion in here — resolve it before any session state
        // is written: enter() publishes the active editor only after the constructor
        // returns, so a later throw unwinds in this constructor's own catch, and this
        // one cannot strand anything.
        this.view = this.document.application.activeView!;
        const session = this.startSession();
        this.solver = session.solver;
        this.rollback = session.rollback;

        // From here on every step writes view/session state, and exit() stays a no-op
        // when the constructor throws (the active editor is published only after it
        // returns) — so each completed step queues its own undo, and a throw unwinds
        // the queue in reverse, then releases startSession as well. The steps stay in
        // this body rather than behind helpers: TypeScript only proves a property is
        // assigned when the constructor assigns it itself.
        const teardown: Array<() => void> = [];
        try {
            this.savedCamera = this.captureCamera();
            this.savedWorkplane = this.view.workplane;
            this.savedHandler = document.visual.eventHandler;
            this.savedEditingNodes = document.editingNodes;
            // Named before the camera move: the move frames what this session edits.
            this.editingTarget = [this.node];
            document.editingNodes = this.editingTarget;
            // queued before the camera move, so a throw mid-move still restores them
            teardown.push(() => this.restoreViewState());
            teardown.push(() => this.restoreEditingTarget());
            this.lockCameraOntoPlane(this.view);

            this.eventHandler = this.installEventHandler();
            teardown.push(() => this.restoreEventHandler());

            this.savedVisible = this.showSketchForSession();
            teardown.push(() => this.restoreSketchVisibility());

            this.annotations = this.createAnnotations();
            teardown.push(() => this.annotations.dispose());

            node.onPropertyChanged(this.onNodeDataChanged);
            teardown.push(() => this.node.removePropertyChanged(this.onNodeDataChanged));

            // The session pushes the parameter scope to its own solver (SketchNode's
            // off-session re-solve is skipped while this session owns the node).
            this.document.variables.onPropertyChanged(this.handleVariablesChanged);
            teardown.push(() => this.document.variables.removePropertyChanged(this.handleVariablesChanged));

            this.solve(true);
            PubSub.default.sub("activeViewChanged", this.onActiveViewChanged);
            teardown.push(() => PubSub.default.remove("activeViewChanged", this.onActiveViewChanged));
        } catch (error) {
            for (const undo of teardown.reverse()) {
                try {
                    undo();
                } catch {
                    // keep unwinding the remaining steps
                }
            }
            this.unwindSession();
            throw error;
        }
    }

    // ------------------------------------------------------------------ Session lifecycle: enter, rollback, teardown

    /** Undoes the handler swap `installEventHandler` made. */
    private restoreEventHandler(): void {
        this.eventHandler.dispose();
        this.document.visual.eventHandler = this.savedHandler;
        this.setCanRotate(true);
    }

    /** Undoes the visibility the session forced on the sketch. */
    private restoreSketchVisibility(): void {
        this.document.visual.context.setNodeOnTop([this.node], false);
        this.setNodeVisibleSilently(this.savedVisible);
    }

    /**
     * Claims the session state (editing flag, timeline rollback, solver), unwinding
     * what it already wrote when a later step throws: exit() would be a permanent
     * no-op after a constructor throw — enter() publishes the active editor only
     * after the constructor returns (it restores the profile-face visibility it
     * set itself).
     */
    private startSession(): { rollback: RollbackMap; solver: SketchSolver } {
        // the session owns the solver and dataJson; the node skips its off-session
        // re-solve of external-reference followers while this flag is set
        this.node.setEditingSession(true);
        let rollback: RollbackMap | undefined;
        try {
            rollback = this.applyTimelineRollback();
            return { rollback, solver: this.createSessionSolver() };
        } catch (error) {
            try {
                if (rollback !== undefined) {
                    for (const body of rollbackRestoreOrder(rollback)) {
                        // per-body isolation like unwindSession/dispose: a throwing
                        // restore must not strand the bodies after it
                        try {
                            body.setRollbackIndex(undefined);
                        } catch {
                            // best effort — the body keeps displaying its last good shape
                        }
                    }
                }
            } finally {
                // … and nothing above may skip this — a sketch left session-owned
                // stops following its external references for good
                this.node.setEditingSession(false);
            }
            throw error;
        }
    }

    /**
     * Undoes startSession when a later constructor step throws: the session never
     * became active (enter() publishes it only after the constructor returns), so
     * dispose() will never run to release any of this.
     */
    private unwindSession(): void {
        for (const body of rollbackRestoreOrder(this.rollback)) {
            try {
                body.setRollbackIndex(undefined);
            } catch {
                // best effort — the body keeps displaying its last good shape
            }
        }
        this.node.setEditingSession(false);
        this.solver.dispose();
    }

    /**
     * Rolls dependent bodies back to the sketch's timeline position BEFORE the
     * solver loads: the rollback rebuild re-resolves the plane and the external
     * refs against the capture-time geometry, so the solver seeds exactly the
     * geometry the sketch was drawn on (later features stay hidden all session).
     */
    private applyTimelineRollback(): RollbackMap {
        const rollback = computeSketchRollback(this.document, this.node);
        const failed: ParametricBodyNode[] = [];
        for (const [body, index] of rollback) {
            // A throwing replay must be contained per body: escaping here would skip
            // the map handoff to startSession's catch and strand every body already
            // rolled back above.
            let applied = false;
            try {
                applied = body.setRollbackIndex(index);
            } catch {
                // falls through as a failed replay
            }
            if (!applied) failed.push(body);
        }
        for (const body of failed) {
            // the truncated replay failed — leaving the full chain displayed is
            // more honest than letting plane/external-ref resolution read the
            // later geometry as the sketch's timeline position
            rollback.delete(body);
            try {
                body.setRollbackIndex(undefined);
            } catch {
                // best effort — the body keeps displaying its last good shape
            }
        }
        if (failed.length > 0) {
            // A hard failure: the bodies that would not roll back are left where they are, so
            // this is an error and not one of the notices that fade. `displayError` shows what
            // it is handed — `Toast.error` does not translate, only `Toast.info` does — so the
            // reading is taken here. Like `Toast.info` it cannot escape as an exception, which
            // is what the rollback-map handoff below needs.
            PubSub.default.pub("displayError", I18n.translate("sketch.rollbackFailed"));
        }
        return rollback;
    }

    private createSessionSolver(): SketchSolver {
        const data = this.node.data;
        const solver = new SketchSolver(this.node.plane, data, this.variableScope());
        // the anchor of the face the sketch sits on outlives its boundary refs
        solver.planeOwnerNodeId = this.node.planeRef?.nodeId;
        this.loadAnchors(data);
        return solver;
    }

    private captureCamera(): SavedCamera {
        const controller = this.view.cameraController;
        return {
            position: controller.cameraPosition,
            target: controller.cameraTarget,
            up: controller.cameraUp,
            type: controller.cameraType,
        };
    }

    private installEventHandler(): SketchEventHandler {
        const handler = new SketchEventHandler(this);
        // drop the pre-sketch selection so its highlight doesn't linger in sketch mode
        // (before the handler swap, so a throw here leaves the old handler in place)
        this.document.selection.clearSelection();
        this.document.visual.eventHandler = handler;
        this.setCanRotate(false);
        return handler;
    }

    /** Forces the sketch visible (and on top) for the session; returns the visibility to restore. */
    private showSketchForSession(): boolean {
        const visible = this.node.visible;
        this.setNodeVisibleSilently(true);
        // keep the sketch visible through occluding geometry for the session
        this.document.visual.context.setNodeOnTop([this.node], true);
        return visible;
    }

    private createAnnotations(): SketchAnnotationManager {
        return new SketchAnnotationManager(
            this.view,
            this.solver,
            this.dimensionAnchors,
            (ids) => this.eventHandler.highlightConstraintEntities(ids),
            (id) => this.editDatum(id),
            (id, field) => this.editArrayValue(id, field),
            (id) => this.editOffsetValue(id),
            () => this.arrayDraft,
            () => this.commit(),
        );
    }

    /**
     * Opens an offset curve's distance — what double-clicking its number on the canvas does.
     * The copy has no geometry of its own, so the number *is* the whole of what the user
     * decides about it: the dialog writes it into the entity and `applyDatum` solves and
     * commits, which is what puts the copy where the new distance says.
     *
     * The number is stored resolved, as a pattern's count is: an expression may be typed and is
     * read against the document's parameters, but what the entity keeps is its value.
     */
    editOffsetValue(entityId: number): void {
        const ref = this.solver.entity(entityId)?.offset;
        if (ref === undefined) return;
        // A value may parse and still be one the geometry refuses (a distance that folds the
        // copy): the dialog reports it, and this holds the commit back, so a refused edit
        // leaves no solve-and-commit — and no undo step — behind it.
        let accepted = false;
        void this.promptDatum(
            ref.distance,
            (value) => {
                accepted = this.applyOffsetDistance(entityId, value);
            },
            LENGTH_UNITS,
            undefined,
            {
                title: "sketch.offsetDistance",
                // a negative distance offsets to the other side of the source, which is a real
                // answer — the tool's own arrow allows it
                positiveOnly: false,
                onApplied: () => {
                    if (accepted) this.applyDatum();
                },
            },
        );
    }

    /**
     * Writes a distance into an offset curve, reporting one the geometry cannot carry.
     * `false` is a write that did not happen: the caller holds back its commit.
     */
    private applyOffsetDistance(entityId: number, value: ParameterValue): boolean {
        const resolved = resolveUnitSpec(value, this.variableScope(), LENGTH_UNITS);
        if (!resolved.isOk) {
            displaySketchError(resolved.error);
            return false;
        }
        const result = this.solver.setOffsetDistance(entityId, resolved.value);
        if (!result.isOk) {
            displaySketchError(result.error);
            return false;
        }
        return true;
    }

    /**
     * Opens the array tool on an existing pattern — what double-clicking one of its copies
     * does, and the only way in: the ribbon's array button builds a *new* pattern, and this
     * one edits the one that is there (its reference, the geometry it copies, its removal).
     * The pattern's own numbers are edited on the canvas, one double-click each
     * (`editArrayValue`).
     *
     * The array is handed over rather than fished out of the selection: what the tool has to
     * act on is one record, and the selection is a set of entities that only *implies* which
     * record that is.
     */
    editArray(arrayId: number): void {
        this._arrayEditTarget = arrayId;
        PubSub.default.pub("executeCommand", "sketch.array");
    }

    /**
     * The pattern a tool is in the middle of making or changing, while one is up: what the
     * canvas draws its numbers from when there is no record yet — or none that holds what the
     * tool holds. Set by the array tool on ready and cleared when it ends.
     */
    arrayDraft: ArrayDraft | undefined;

    /**
     * The array a run of the tool was opened on, if it was opened on one — taken rather than
     * read, so that one double-click opens the tool once and the next run builds a new pattern.
     */
    takeArrayEditTarget(): number | undefined {
        const target = this._arrayEditTarget;
        this._arrayEditTarget = undefined;
        return target;
    }

    /**
     * Re-opens one of an array's own numbers — what double-clicking the annotation the canvas
     * draws it on does. The dialog is the dimensions' own, so a count and a spacing are edited
     * in the same voice as a dimension: the same validation, and the same solve and commit
     * behind a confirm.
     *
     * The number may belong to a record or to the pattern a tool is making right now
     * (`arrayDraft`) — the only difference is where a confirmed value goes. A count is asked for
     * as a whole number and a spacing as a length (a turn, as an angle), which is also what the
     * dialog's title says it is naming.
     */
    editArrayValue(arrayId: number, field: ArrayField): void {
        const draft = arrayId === DRAFT_ARRAY_ID ? this.arrayDraft : undefined;
        const pattern = draft?.pattern ?? this.solver.arrays().find((array) => array.id === arrayId)?.pattern;
        if (pattern === undefined) return;
        const current = arrayFieldValue(pattern, field);
        if (current === undefined) return;
        const title = ARRAY_FIELD_TITLE[field];
        // a draft's number is written into the tool, which is holding it until its confirm:
        // solving and committing here would write a record that does not hold it yet
        const write = (value: ParameterValue) => {
            if (draft !== undefined) {
                draft.set(field, value);
                return;
            }
            this.applyArrayPatch(arrayId, { pattern: withField(pattern, field, value) });
        };
        const onApplied = () => {
            if (draft === undefined) this.applyDatum();
        };
        // a count is a whole number of things, and the dialog opens on it as one rather than on
        // the two decimal places a measurement reads to
        if (field.startsWith("count")) {
            void datumPrompt.promptDatum(
                typeof current === "number" ? String(current) : current,
                write,
                onApplied,
                undefined,
                { title, resolve: (input) => resolveArrayCount(input, arrayCountFloor(field)) },
            );
            return;
        }
        // every other number a pattern keeps is a measurement, and measurements are signed:
        // a negative spacing runs the direction the other way and a negative turn turns the
        // other way round, both of which the model and the handles' own arrows allow. The
        // dialog's default reading is positive-only, which is the dimensions' business.
        void this.promptDatum(current, write, field === "twist" ? ANGLE_UNITS : LENGTH_UNITS, undefined, {
            title,
            positiveOnly: false,
            onApplied,
        });
    }

    /** Writes one number into an array's record, reporting a pattern the solver will not take. */
    private applyArrayPatch(arrayId: number, patch: ArrayPatch): void {
        const result = this.solver.updateArray(arrayId, patch);
        if (!result.isOk) displaySketchError(result.error);
    }

    private readonly onActiveViewChanged = (view: IView | undefined) => {
        if (view === undefined || this.document !== view.document) {
            this.exit();
        }
    };

    /** Loads saved datum anchors; constraint ids are stable, stale ones are dropped. */
    private loadAnchors(data: SketchData): void {
        const constraintIds = new Set(data.constraints.map((c) => c.id));
        this.dimensionAnchors.clear();
        for (const x of data.anchors ?? []) {
            if (constraintIds.has(x.id)) this.dimensionAnchors.set(x.id, x.anchor);
        }
    }

    /**
     * A parameter edit while the session is live: push the new scope into the solver,
     * re-solve and commit so the geometry follows. Rare but real — the parameters dialog is
     * modal over a session that stays open behind it, and another view of the same document
     * can edit the table at any time.
     */
    private readonly handleVariablesChanged = (property: string) => {
        if (property !== "variablesJson" || this.disposed) return;
        if (!this.solver.setScope(this.variableScope())) {
            // Nothing moved, but a datum that just stopped resolving (its parameter was
            // deleted or renamed) is only visible on its own annotation — redraw them so
            // the dimension reads as broken instead of silently keeping its last value.
            if (this.solver.datumErrors.size > 0) this.annotations.refresh();
            return;
        }
        this.solve(true);
        this.commit();
    };

    /** Undo/redo rewrites the node data behind the solver's back — resync from it. */
    private readonly onNodeDataChanged = (property: string) => {
        if (property !== "dataJson" || this.disposed) return;
        const history = this.document.history;
        if (history.isUndoing || history.isRedoing) {
            const data = this.node.data;
            this.solver.reset(data);
            this.loadAnchors(data);
            this.annotations.clearConstraintSelection();
            this.refreshExternalDisplay();
            this.solve(true);
            return;
        }
        // A source-part rebuild re-resolves the external references on the node behind
        // the solver's back (untransacted) — reseed the moved externals and re-solve.
        // Unchanged refs (e.g. the editor's own commit) are a cheap no-op.
        if (this.solver.syncExternalRefs(this.node.data.externalRefs ?? [])) {
            // A type-flipped ref cascades its constraints away untransacted — drop
            // their dimension anchors and surface the deletion instead of leaving
            // orphan anchors and a silent constraint loss.
            const removed = this.solver.lastRemovedConstraintIds;
            if (removed.length > 0) {
                for (const id of removed) this.dimensionAnchors.delete(id);
                this.annotations.deselectConstraints(removed);
                PubSub.default.pub("showToast", "sketch.externalRefTypeChanged");
            }
            this.refreshExternalDisplay();
            this.solve(true);
        }
    };

    /** Orthographic top-down view onto the sketch plane; the plane becomes the workplane. */
    private lockCameraOntoPlane(view: IView): void {
        const controller = view.cameraController;
        const plane = this.node.plane;
        const distance = controller.cameraPosition?.distanceTo(controller.cameraTarget) || 1000;
        controller.cameraType = "orthographic";
        controller.lookAt(plane.origin.add(plane.normal.multiply(distance)), plane.origin, plane.yvec, {
            duration: CAMERA_FLY_DURATION,
        });
        // The session named the sketch as its editing target before this move, so "auto"
        // frames the sketch, not the model it sits on.
        controller.fitContent({ duration: CAMERA_FLY_DURATION });
        view.workplane = plane;
    }

    readonly view: IView;

    /** The array a run of the array tool was opened on — see `editArray` / `takeArrayEditTarget`. */
    private _arrayEditTarget: number | undefined;

    // ------------------------------------------------------------------ Picking — the surface the sketch commands drive

    get isPicking(): boolean {
        return this.pickRequest !== undefined;
    }

    /** The pending pick request, used by the event handler for hover feedback. */
    get activePick(): SketchActivePick | undefined {
        return this.pickRequest;
    }

    pickPoint(
        prompt: I18nKeys,
        preview?: SketchPickPreview,
        controller?: AsyncController,
    ): Promise<SketchPointRef | undefined> {
        return this.startPick("point", prompt, undefined, undefined, preview, controller);
    }

    pickEntity(
        prompt: I18nKeys,
        type?: SketchEntityTypeFilter,
        options?: { datum?: boolean; previewEntity?: SketchEntityPreview },
        controller?: AsyncController,
    ): Promise<number | undefined> {
        return this.startPick(
            "entity",
            prompt,
            type,
            options?.datum,
            undefined,
            controller,
            options?.previewEntity,
        );
    }

    pickPosition(
        prompt: I18nKeys,
        preview?: SketchPickPreview,
        controller?: AsyncController,
    ): Promise<[number, number] | undefined> {
        return this.startPick("position", prompt, undefined, undefined, preview, controller);
    }

    /**
     * A pick that may answer with several entities: a click still answers with the one
     * under the cursor, while a rubber-band drag answers with everything it crosses —
     * so a command that wants a set can be driven either way.
     */
    pickEntities(
        prompt: I18nKeys,
        type?: SketchEntityTypeFilter,
        options?: { datum?: boolean; previewEntity?: SketchEntityPreview },
        controller?: AsyncController,
    ): Promise<number[] | undefined> {
        return this.startPick(
            "entities",
            prompt,
            type,
            options?.datum,
            undefined,
            controller,
            options?.previewEntity,
        );
    }

    /** A single entity pick that also answers with the click's position on the plane. */
    pickEntityAt(
        prompt: I18nKeys,
        type?: SketchEntityTypeFilter,
        options?: { datum?: boolean; previewAt?: SketchPreviewAt; segments?: boolean },
        controller?: AsyncController,
    ): Promise<SketchEntityPick | undefined> {
        return this.startPick(
            "entityAt",
            prompt,
            type,
            options?.datum,
            undefined,
            controller,
            undefined,
            options?.previewAt,
            options?.segments,
        );
    }

    /**
     * A pick that answers with whatever the click landed on — and with the click's own
     * position when it landed on nothing. That "nothing" is a real answer, not a miss: it
     * is how a tool that keeps selecting until you click away from the geometry is told to
     * stop and place what it has.
     */
    pickElement(
        prompt: I18nKeys,
        options?: { datum?: boolean; entityType?: SketchEntityTypeFilter; preview?: SketchPickPreview },
        controller?: AsyncController,
    ): Promise<SketchElementPick | undefined> {
        return this.startPick(
            "element",
            prompt,
            options?.entityType,
            options?.datum,
            options?.preview,
            controller,
        );
    }

    /** Answers the pending pick from outside the pointer path — a box drag that resolved it. */
    resolvePick(value: unknown): void {
        const request = this.pickRequest;
        if (request === undefined) return;
        this.pickRequest = undefined;
        this.annotations.suppressConstraintSymbols = false;
        request.resolve(value);
    }

    cancelPick(): void {
        const request = this.pickRequest;
        this.pickRequest = undefined;
        request?.resolve(undefined);
        this.annotations.suppressConstraintSymbols = false;
        this.publishSolveStatus();
    }

    /**
     * Called by the SketchEventHandler on pointerDown. Returns true when a pick
     * request consumed the event (picking suppresses dragging). A multi-entity pick
     * that lands on empty space is the one exception: it answers with the box the
     * handler is about to drag, so the press falls through to that.
     */
    handlePickPointerDown(view: IView, event: PointerEvent): boolean {
        const request = this.pickRequest;
        if (request === undefined) return false;
        if (event.button === 2) {
            this.cancelPick();
            return true;
        }

        if (request.kind === "entities") {
            const hit = this.eventHandler.hitTestEntity(
                view,
                event,
                request.entityType,
                request.datum ?? false,
            );
            if (hit === undefined) return false;
            this.resolvePick([hit.entityId]);
            return true;
        }

        // An element pick always consumes the press: falling through to the handler on a miss
        // would start a point drag or a rubber band, and the miss IS this pick's answer.
        if (request.kind === "element") {
            this.resolveElementPick(view, event, request);
            return true;
        }

        if (request.kind === "entityAt") {
            const hit = this.eventHandler.hitTestEntity(
                view,
                event,
                request.entityType,
                request.datum ?? false,
                request.segments ?? false,
            );
            const uv = this.eventHandler.pointerToUV(view, event);
            if (hit !== undefined && uv !== undefined) this.resolvePick({ ...hit, uv });
            return true;
        }

        const value = this.hitTestPickValue(view, event, request);
        if (value !== undefined) this.resolvePick(value);
        return true;
    }

    /**
     * The value a kind-based pick answers with: the point under the pointer, the id of the
     * entity under it, or the place itself. `undefined` when the pointer found nothing, which
     * the caller reads as a miss.
     */
    private hitTestPickValue(view: IView, event: PointerEvent, request: PickRequest): unknown {
        if (request.kind === "point") return this.eventHandler.hitTestPoint(view, event);
        if (request.kind === "entity") {
            return this.eventHandler.hitTestEntity(view, event, request.entityType, request.datum ?? false)
                ?.entityId;
        }
        return this.eventHandler.pointerToUV(view, event);
    }

    /**
     * Answers an element pick with whatever the click landed on, and with the click's own
     * position when it landed on nothing. Points come first, exactly as hover orders them:
     * a click within reach of an endpoint means that endpoint, not the line through it.
     */
    private resolveElementPick(view: IView, event: PointerEvent, request: PickRequest): void {
        const uv = this.eventHandler.pointerToUV(view, event);
        if (uv === undefined) {
            this.cancelPick();
            return;
        }
        const ref = this.eventHandler.hitTestPoint(view, event);
        if (ref !== undefined) {
            this.resolvePick({ hit: { kind: "point", ref }, uv });
            return;
        }
        const hit = this.eventHandler.hitTestEntity(view, event, request.entityType, request.datum ?? false);
        this.resolvePick(
            hit === undefined
                ? { hit: { kind: "position" }, uv }
                : { hit: { kind: "entity", entityId: hit.entityId }, uv },
        );
    }

    /** Ids of the session-selected sketch entities (empty when nothing is selected). */
    selectedEntityIds(): number[] {
        return this.eventHandler.selectedEntityIds();
    }

    /** Drops the session entity selection, e.g. after a command consumed it. */
    clearEntitySelection(): void {
        this.eventHandler.clearEntitySelection();
    }

    // ------------------------------------------------------------------ Solving, commit and deletion

    solve(fine: boolean): SolveOutcome {
        const outcome = this.solver.solve(fine);
        this.lastOutcome = outcome;
        // garlic's diagnose only has the expected semantics right after a solve. The
        // colouring rides along with it: it is structural — which params the constraints
        // pin — so a drag frame cannot change it, and it is not free at sketch size.
        if (fine) {
            this.sketchDiagnostics = this.solver.diagnose();
            this.publishConstraintColors();
        }
        this.annotations.setConflictingConstraints(this.sketchDiagnostics.conflicting);
        this.annotations.setRedundantConstraints(this.sketchDiagnostics.redundant);
        this.annotations.refresh();
        this.publishSolveStatus();
        this.constraintsPanel?.refresh();
        return outcome;
    }

    /** Tolerance of 8 screen pixels in sketch-plane units at the sketch origin (0 when unavailable). */
    screenTolerance(): number {
        const view = this.document.application.activeView;
        if (view === undefined) return 0;
        const size = ViewUtils.viewPixelSize(view, this.node.plane.origin);
        return size === undefined ? 0 : size * 8;
    }

    /** Deletes constraints (and their datum anchors), then commits (undoable). */
    deleteConstraints(constraintIds: Iterable<number>): void {
        if (this.disposed) return;
        const ids = [...constraintIds];
        if (ids.length === 0) return;
        for (const id of ids) {
            this.solver.removeConstraint(id);
            this.dimensionAnchors.delete(id);
        }
        this.annotations.deselectConstraints(ids);
        this.solve(true);
        this.commit();
    }

    /**
     * Turns dimensions into driven (reference) ones, or back. A driven dimension keeps
     * its id, its refs and its label where it is — only what it does to the sketch
     * changes, which is nothing: garlic solves around it and writes the measurement back.
     * Commits (undoable), and does nothing at all when the selection was already there.
     */
    setConstraintsDriven(constraintIds: Iterable<number>, driven: boolean): void {
        if (this.disposed) return;
        let changed = false;
        for (const id of constraintIds) {
            changed = this.solver.setDriven(id, driven) || changed;
        }
        if (!changed) return;
        this.solve(true);
        this.commit();
    }

    /**
     * Drops the session state of constraints an op removed behind the editor's back —
     * the trim's casualties. The anchors matter: constraint ids are re-allocated
     * (max + 1), so a stale anchor would be inherited by whichever constraint takes
     * the id next and drag its label to the wrong place. The caller commits.
     */
    forgetConstraints(constraintIds: Iterable<number>): void {
        const ids = [...constraintIds];
        if (ids.length === 0) return;
        for (const id of ids) this.dimensionAnchors.delete(id);
        this.annotations.deselectConstraints(ids);
    }

    /**
     * Deletes entities and/or external references in one transaction: every constraint
     * referencing them is removed (with its dimension anchor), then the change commits
     * (undoable — the refs serialize through `dataJson`, so undo restores them via the
     * solver's `reset`).
     */
    deleteEntities(entityIds: Iterable<number>): void {
        if (this.disposed) return;
        const requested = [...entityIds];
        if (requested.length === 0) return;
        const { ids, instances } = this.takeInstancesOut(requested);
        if (ids.length === 0 && instances === 0) return;
        const removedConstraints: number[] = [];
        for (const entityId of ids) {
            // external references are not regular solver entities — they remove through their own flow
            const removed = isExternalEntityId(entityId)
                ? this.solver.removeExternalEntity(entityId)
                : this.solver.removeEntity(entityId);
            for (const constraintId of removed) {
                this.dimensionAnchors.delete(constraintId);
                removedConstraints.push(constraintId);
            }
        }
        this.annotations.deselectConstraints(removedConstraints);
        this.annotations.setHighlightedEntities([]);
        if (ids.some(isExternalEntityId)) this.refreshExternalDisplay();
        this.solve(true);
        this.commit();
    }

    /**
     * Takes the requested ids apart: the ones that are a pattern's instances are taken *out
     * of the pattern* rather than deleted — the geometry is the record's to lay down, so a
     * delete that only removed the entity would have the next solve put it straight back.
     * The count is untouched and the hole stays one (`SketchSolver.skipInstance`), which is
     * how Onshape reads a deleted sketch-pattern occurrence.
     *
     * Which instances the ids name is settled in one pass, because an instance is several
     * entities and the first of them takes the whole of it out — the rest are gone by the
     * time their turn comes, and asking afterwards would read them as ordinary deletions.
     * Returns what is left to delete outright, and how many instances were taken out.
     */
    private takeInstancesOut(requested: readonly number[]): { ids: number[]; instances: number } {
        const instances = new Map<string, number>();
        const ids: number[] = [];
        for (const id of requested) {
            const owner = this.solver.instanceOf(id);
            if (owner === undefined) {
                ids.push(id);
                continue;
            }
            const key = `${owner.arrayId}:${owner.index}`;
            if (!instances.has(key)) instances.set(key, id);
        }
        for (const id of instances.values()) {
            this.solver.skipInstance(id);
        }
        if (instances.size > 0) {
            PubSub.default.pub("showToast", "sketch.arrayInstanceRemoved{0}", instances.size);
        }
        return { ids, instances: instances.size };
    }

    /**
     * Re-renders the session overlays that follow the solver's geometry — the
     * external references and the entity point markers — after refs were added,
     * removed or re-resolved.
     */
    refreshExternalDisplay(): void {
        this.eventHandler.refreshGeometryOverlays();
    }

    commit(): void {
        if (this.disposed) return;
        const data = this.solver.toData();
        if (this.dimensionAnchors.size > 0) {
            data.anchors = [...this.dimensionAnchors].map(([id, anchor]) => ({ id, anchor }));
        }
        Transaction.execute(this.document, "edit sketch", () => {
            this.node.setDataEmitShapeChanged(data);
        });
        // toData re-derives external-ref roles from the constraints — a flip
        // (dashed ↔ solid) shows up only when the session display re-renders
        this.refreshExternalDisplay();
        this.document.visual.update();
    }

    // ------------------------------------------------------------------ Datum value dialogs

    /** The document's parameters, resolved — what every expression datum resolves against. */
    private variableScope(): Scope {
        return this.document.variables.evaluate().scope;
    }

    /**
     * Shows the datum input in a modal dialog; a valid confirm runs `apply`, re-solves and
     * commits. Invalid input keeps the dialog open with an error message; cancelling keeps the
     * current value and runs `onCancel`. The dialog itself is `datumPrompt.ts`.
     *
     * `unit` is what makes an expression judgeable: the dialog cannot tell a variable from
     * a typo, so the editor hands it the slot's expectation and the resolved value.
     */
    promptDatum(
        initial: ParameterValue,
        apply: (value: ParameterValue) => void,
        unit: UnitSpec,
        onCancel?: () => void,
        options?: { positiveOnly?: boolean; maxExclusive?: number; title?: I18nKeys; onApplied?: () => void },
    ): Promise<void> {
        return datumPrompt.promptDatum(
            initial,
            apply,
            options?.onApplied ?? (() => this.applyDatum()),
            onCancel,
            {
                ...options,
                resolve: (input) => resolveUnitSpec(input, this.variableScope(), unit),
            },
        );
    }

    /** Two-value variant of `promptDatum` for multi-datum constraints (Fix = X, Y). */
    promptDatumPair(
        initial: [ParameterValue, ParameterValue],
        apply: (x: ParameterValue, y: ParameterValue) => void,
        unit: UnitSpec,
    ): Promise<void> {
        return datumPrompt.promptDatumPair(initial, apply, () => this.applyDatum(), {
            // a pinned point's coordinates are where it is, and where that is may be negative
            positiveOnly: !datumIsSigned(ConstraintKind.Fix),
            resolve: (input) => resolveUnitSpec(input, this.variableScope(), unit),
        });
    }

    /**
     * Hands a confirmed datum to the solver and reports a write it refused.
     *
     * The dialog closes on the value either way, so a write that never landed is
     * otherwise indistinguishable from a geometry that would not move: the sketch keeps
     * the reading it had, no conflict and no redundancy appear (nothing about the sketch
     * is inconsistent — the constraint simply still holds its old value), and the
     * dimension goes on looking exactly like a driving one that was ignored. A datum
     * fails to land when the constraint is gone, when it has become a reference, or when
     * the value does not resolve against the scope; each of those says so here.
     */
    writeDatum(constraintId: number, value: ParameterValue, index = 0): void {
        const written = this.solver.setDatumSource(constraintId, value, index);
        if (!written.isOk) displaySketchError(written.error);
    }

    /** What a confirmed datum does to the session, whatever the dialog looked like. */
    private applyDatum(): void {
        this.solve(true);
        this.commit();
    }

    /**
     * Re-opens the datum dialog of an existing dimension constraint (double-click edit).
     * A driven dimension has nothing to edit — its value is the geometry's, and the solver
     * would refuse the write — so it says so and the user turns it back into a driving one
     * (the toggle command) instead.
     */
    editDatum(constraintId: number): void {
        const constraint = this.solver.toData().constraints.find((x) => x.id === constraintId);
        if (constraint === undefined) return;
        if (constraint.driven === true) {
            PubSub.default.pub("showToast", "sketch.drivenNotEditable");
            return;
        }
        const unit = datumUnitSpec(constraint.kind);
        if (constraint.datums !== undefined) {
            this.promptDatumPair(
                [constraint.datums[0], constraint.datums[1]],
                (x, y) => {
                    this.writeDatum(constraintId, x, 0);
                    this.writeDatum(constraintId, y, 1);
                },
                unit,
            );
            return;
        }
        if (constraint.datum === undefined) return;
        // The dialog runs in the units the user reads, and a value typed back is handed
        // over as typed: `datumReading` and the solver's own conversion are inverses.
        this.promptDatum(
            datumReading(constraint.kind, constraint.datum, radiusDisplayOf(constraint)),
            (value) => this.writeDatum(constraintId, value),
            unit,
            undefined,
            {
                positiveOnly: !datumIsSigned(constraint.kind),
                // a conic's rho is a ratio in (0, 1) — the one datum with a ceiling
                ...(constraint.kind === ConstraintKind.ConicRho ? { maxExclusive: 1 } : {}),
            },
        );
    }

    /**
     * Re-opens a placed text for editing — what double-clicking one does. The dialog is
     * `sketchTextPrompt.ts`; a confirmed edit re-lays the glyphs when the string or font
     * changed, scales the stored contours when only the height did, and turns them in
     * place when only the angle did, then solves and commits like any value edit
     * (`applyDatum`). No-op when the entity is not there or holds no text — the
     * double-click's hit test can race a delete.
     */
    editText(entityId: number): void {
        const spec = this.solver.textOf(entityId);
        if (spec === undefined) return;
        promptSketchText(
            {
                text: spec.text,
                size: spec.size,
                // the rotation is a param, not sidecar state; a 2-param text is a pre-rotation
                // document's, and reads as unrotated
                angle: this.solver.entity(entityId)?.params[2] ?? 0,
                fontName: spec.fontName,
            },
            (edited) => void this.applyTextEdit(entityId, spec, edited),
            (input) => resolveUnitSpec(input, this.variableScope(), LENGTH_UNITS),
            (input) => resolveUnitSpec(input, this.variableScope(), ANGLE_UNITS),
        );
    }

    /**
     * Writes an edited text into the sketch. What the edit touched decides the path:
     *
     * - the STRING or the FONT — re-lay the glyphs out and rewrite the sidecar; laying
     *   out needs the font, so it is read first — the one the text already has when the
     *   choice did not change (remembered for the session after its first read), the
     *   catalogue's when it did. A font that cannot be had keeps the text as it was, and
     *   says so.
     * - the HEIGHT alone — multiply the stored contours (`scaledTextContours`): layout
     *   is linear in size, so no font is asked for. A text set in a local-file font —
     *   session memory, gone from a reopened document — can still be resized.
     * - the ANGLE alone — re-reads the SAME stored contours turned (`setTextAngle`): the
     *   contours are local-frame and unrotated, so no font is asked for either.
     *
     * Both awaits can outlive the session (a catalogue font is fetched, the merge is
     * kernel work): the editor may already be disposed when the continuation runs, and
     * the solver it would write to is freed — `disposed` says so before either happens.
     */
    private async applyTextEdit(
        entityId: number,
        previous: SketchTextData,
        edited: SketchTextEdit,
    ): Promise<void> {
        let written = false;
        if (edited.text !== previous.text || edited.fontName !== previous.fontName) {
            const picked = pickedFontForEdit(previous, edited.fontName);
            if (picked === undefined) {
                PubSub.default.pub("showToast", "toast.text.fontFailed");
                return;
            }
            const outline = await outlineOfPicked(picked);
            if (this.disposed) return;
            if (!outline.isOk) {
                Logger.warn(outline.error);
                PubSub.default.pub("showToast", "toast.text.fontFailed");
                return;
            }

            // The stored contours are the merged ones — each glyph's strokes fused into their
            // union — so a confirmed edit never writes stroke crossings into the sketch.
            const contours = await fusedTextContours(outline.value, edited.text, edited.size);
            if (this.disposed) return;
            if (!contours.isOk) {
                PubSub.default.pub("displayError", contours.error);
                return;
            }
            written = this.solver.setText(entityId, {
                text: edited.text,
                size: edited.size,
                fontName: picked.name,
                fontUrl: picked.url ?? "",
                contours: JSON.stringify(contours.value),
            });
        } else if (edited.size !== previous.size) {
            written = this.solver.setText(entityId, {
                ...previous,
                size: edited.size,
                contours: JSON.stringify(
                    scaledTextContours(textContoursOf({ text: previous }), edited.size / previous.size),
                ),
            });
        }
        const turned = this.solver.setTextAngle(entityId, edited.angle);
        // nothing changed: confirming an untouched edit must not record a phantom history entry
        if (!written && !turned) return;
        this.solve(true);
        this.commit();
    }

    // ------------------------------------------------------------------ Exit and view restoration

    /** Commits and disposes this session; clears the active-editor reference. */
    exit(): void {
        if (this.disposed) return;
        if (SketchEditor.activeEditor === this) SketchEditor.activeEditor = undefined;
        try {
            this.commit();
        } finally {
            // a commit failure must not strand the session teardown
            this.node.setShowProfileFaces(true);
            this.setNodeVisibleSilently(this.savedVisible);
            this.node.document.application.mainWindow?.ribbon.closeTab("ribbon.tab.sketch");
            this.dispose();
        }
    }

    /** Sets the sketch's visibility without recording an undo history record. */
    private setNodeVisibleSilently(visible: boolean): void {
        const history = this.node.document.history;
        const disabled = history.disabled;
        history.disabled = true;
        try {
            this.node.visible = visible;
        } finally {
            history.disabled = disabled;
        }
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.cancelPick();
        this.document.visual.context.setNodeOnTop([this.node], false);
        // the session owned the colouring; the sketch goes back to one flat colour
        this.node.setConstraintColors(undefined);
        this.node.setEditingSession(false);
        this.node.removePropertyChanged(this.onNodeDataChanged);
        try {
            this.restoreRolledBackBodies();
        } finally {
            this.teardownSession();
        }
    }

    /**
     * Restoring the full chain. For the sketch this is an ordinary source-node rebuild: with
     * the session flag already cleared, refs that later features moved re-resolve and pull
     * their followers, so the off-session follow semantics resume exactly where the rollback
     * paused them.
     *
     * - **Order.** Sources restore before the bodies consuming them (`rollbackRestoreOrder`),
     *   so no body re-evaluates against another's session preview.
     * - **A body deleted mid-session is skipped** — replaying it would leak a shape on the
     *   disposed node.
     * - **A failing replay** must strand neither the bodies after it (per-body isolation, like
     *   `startSession`/`unwindSession`) nor the teardown. `disposed` is already set, so there is
     *   no retry.
     */
    private restoreRolledBackBodies(): void {
        for (const body of rollbackRestoreOrder(this.rollback)) {
            if (this.document.modelManager.findNode((n) => n === body) === undefined) continue;
            try {
                body.setRollbackIndex(undefined);
            } catch {
                // best effort — the body keeps displaying its last good shape
            }
        }
    }

    private teardownSession(): void {
        this.closeConstraintsPanel();
        this.document.variables.removePropertyChanged(this.handleVariablesChanged);
        this.eventHandler.dispose();
        this.annotations.dispose();
        this.document.visual.eventHandler = this.savedHandler;
        this.restoreEditingTarget();
        this.restoreViewState();
        this.setCanRotate(true);
        this.solver.dispose();
        PubSub.default.pub("clearStatusBarTip");
        PubSub.default.remove("activeViewChanged", this.onActiveViewChanged);
    }

    /**
     * Hands the Fit target back to the session the sketch found — a body edit underneath it
     * — but only while this sketch still owns the field and that session's node is still in
     * the document. `findNodeDeep` reaches a node a Component owns outside the tree (a
     * grouped source edited through its instance); `findNode` would read it as deleted. A
     * node that was really removed is not restored, and a target another session has since
     * published is left alone.
     *
     * Known limit: the engine cannot see the Pro editor stack, so an under-session that
     * *ends* while the sketch is open is still restored if its node survives. Two sessions
     * running over one document are not otherwise supported either.
     */
    private restoreEditingTarget(): void {
        if (this.document.editingNodes !== this.editingTarget) return;
        const saved = this.savedEditingNodes;
        const alive =
            saved !== undefined &&
            saved.every((node) => this.document.modelManager.findNodeDeep((n) => n === node) !== undefined);
        this.document.editingNodes = alive ? saved : undefined;
    }

    private restoreViewState(): void {
        if (this.view.isClosed) return;
        this.view.workplane = this.savedWorkplane;
        const controller = this.view.cameraController;
        if (this.savedCamera.position && this.savedCamera.target && this.savedCamera.up) {
            controller.lookAt(this.savedCamera.position, this.savedCamera.target, this.savedCamera.up, {
                duration: CAMERA_FLY_DURATION,
            });
        }
        controller.cameraType = this.savedCamera.type;
    }

    private startPick<T>(
        kind: SketchPickKind,
        prompt: I18nKeys,
        entityType?: SketchEntityTypeFilter,
        datum?: boolean,
        preview?: SketchPickPreview,
        controller?: AsyncController,
        previewEntity?: SketchEntityPreview,
        previewAt?: SketchPreviewAt,
        segments?: boolean,
    ): Promise<T> {
        this.cancelPick();
        PubSub.default.pub("statusBarTip", prompt);
        return new Promise<T>((resolve) => {
            this.pickRequest = {
                kind,
                entityType,
                datum,
                preview,
                previewEntity,
                previewAt,
                segments,
                resolve,
            };
            this.eventHandler.setController(this.view, controller);
            this.annotations.suppressConstraintSymbols = true;
        });
    }

    /**
     * The DOF shown is the diagnostics' own (`SketchDiagnostics.dofs`), not the solve
     * outcome's: garlic's `System::dofs()` reads a cached rank that deliberately lags
     * one real iteration through a singular configuration — a filleted corner, whose
     * tangency Jacobian is singular at the exactly-solved point, came back as 9 where
     * the sketch really has 6. The diagnose report is computed fresh at the current
     * point, so it agrees with the redundancy list right beside it.
     */
    private publishSolveStatus(): void {
        const outcome = this.lastOutcome;
        const dofs = this.sketchDiagnostics.dofs;
        if (outcome.result === "Conflicting") {
            PubSub.default.pub("statusBarTip", "sketch.conflicting");
        } else if (outcome.result === "Stalled" || outcome.result === "Diverged") {
            // garlic gave up on a solve it could not finish — an iteration cap, a collapsed
            // trust region, or too little progress. It hands back the last point it accepted,
            // so the sketch keeps the geometry it had and the edit the user just made is
            // nowhere to be seen. Nothing about the constraints is inconsistent, so no
            // conflict and no redundancy is reported either, and without saying so here the
            // status bar would go on reading out degrees of freedom — which is exactly what
            // makes a value that did not take look like a value that was ignored.
            PubSub.default.pub("statusBarTip", "sketch.solveFailed");
        } else if (dofs === 0) {
            PubSub.default.pub("statusBarTip", "sketch.fullyConstrained");
        } else {
            PubSub.default.pub("statusBarTip", "sketch.dofs{0}", dofs);
        }
    }

    /**
     * Hands the node the constraint colouring — fully constrained entities in the default
     * edge colour, the rest in `VisualConfig.sketchFreeColor`. Republishes on every fine
     * solve, so it rebuilds the node's mesh only when the set really changed: an unchanged
     * set would otherwise drop and re-create the edge geometry for nothing.
     */
    private publishConstraintColors(): void {
        const pinned = this.solver.fullyConstrainedEntities();
        if (sameEntityIds(this.colouring, pinned)) return;
        this.colouring = pinned;
        this.node.setConstraintColors(pinned);
        // the point markers carry the same colour, so they have to follow the flip too
        this.eventHandler.refreshEntityPoints();
    }

    /** Diagnostics of the last fine solve — the constraint list panel renders these. */
    get diagnostics(): SketchDiagnostics {
        return this.sketchDiagnostics;
    }

    /**
     * The entity ids the constraints pin, as of the last fine solve — the set this session
     * colours by. The entity-point markers read it too, so a point takes the same colour
     * as the line it belongs to. Undefined only before the session's first solve.
     */
    get fullyConstrained(): ReadonlySet<number> | undefined {
        return this.colouring;
    }

    toggleConstraintsPanel(): void {
        if (this.disposed) return;
        if (this.constraintsPanel !== undefined) {
            this.closeConstraintsPanel();
            return;
        }
        const panel = new SketchConstraintsPanel(this);
        this.constraintsPanel = panel;
        PubSub.default.pub("showFloatPanel", {
            title: "sketch.constraints",
            content: panel.element,
            width: 300,
            height: 380,
            minWidth: 220,
            minHeight: 160,
            document: this.document,
            onClose: () => {
                panel.dispose();
                if (this.constraintsPanel === panel) this.constraintsPanel = undefined;
            },
        });
        panel.refresh();
    }

    private closeConstraintsPanel(): void {
        const panel = this.constraintsPanel;
        if (panel === undefined) return;
        this.constraintsPanel = undefined;
        PubSub.default.pub("closeFloatPanel", panel.element);
        // without a ui subscriber (unit tests) onClose never runs — clean up directly
        panel.dispose();
    }

    /** Constraint-badge hover equivalent for panel rows: highlight the badge and its entities; undefined clears. */
    highlightConstraint(constraintId: number | undefined): void {
        if (this.disposed) return;
        this.annotations.highlightConstraint(constraintId);
        if (constraintId === undefined) {
            this.eventHandler.highlightConstraintEntities([]);
            return;
        }
        const constraint = this.solver.toData().constraints.find((c) => c.id === constraintId);
        if (constraint === undefined) return;
        this.eventHandler.highlightConstraintEntities([...new Set(constraint.refs.map((r) => r.entityId))]);
    }

    private setCanRotate(value: boolean): void {
        const handler = this.document.visual.viewHandler as unknown as Record<string, unknown>;
        if (handler !== null && typeof handler === "object" && "canRotate" in handler) {
            handler["canRotate"] = value;
        }
    }
}

/**
 * Whether two entity-id sets hold the same entities. `previous` may be undefined, which
 * is the "nothing is colouring this sketch" state a fresh session starts in.
 */
function sameEntityIds(previous: ReadonlySet<number> | undefined, next: ReadonlySet<number>): boolean {
    if (previous === undefined || previous.size !== next.size) return false;
    for (const id of next) {
        if (!previous.has(id)) return false;
    }
    return true;
}

/**
 * The font an edit re-lays out in: the one the text already has when the choice did not
 * change — kept by name and address, a local file's having no address (the session's
 * memory is all that is left of it) — the catalogue's entry when it did. Undefined when
 * the chosen name is neither, which the dialog's own option list makes unreachable.
 */
function pickedFontForEdit(previous: SketchTextData, fontName: string): PickedFont | undefined {
    if (fontName === previous.fontName) {
        return previous.fontUrl === ""
            ? { name: previous.fontName }
            : { name: previous.fontName, url: previous.fontUrl };
    }
    const catalog = FontCatalog.find((font) => font.family === fontName);
    return catalog === undefined ? undefined : { name: catalog.family, url: catalog.url };
}

/** What the dialog that edits an array's number is naming — the field's own name in the bar. */
const ARRAY_FIELD_TITLE: Record<ArrayField, I18nKeys> = {
    countX: "sketch.arrayCountX",
    spacingX: "sketch.arraySpacingX",
    countY: "sketch.arrayCountY",
    spacingY: "sketch.arraySpacingY",
    count: "common.count",
    spacing: "sketch.arraySpacing",
    twist: "sketch.arrayAngle",
};

/**
 * The least a count field may be typed down to. A linear pattern's directions are counted one
 * at a time, and one is what a direction that lays down nothing reads as — it is how the
 * second direction of a grid is turned back off, and the model, the solver and the arrow's
 * own drag all read it that way. A turn or a curve lays all its instances in one run, and a
 * run of one is the seed alone: not a pattern at all, so the floor there is two.
 */
function arrayCountFloor(field: ArrayField): number {
    return field === "countX" || field === "countY" ? 1 : 2;
}

/**
 * A count as the dialog reads it: a whole number of instances, within what a pattern holds.
 * The dialog keeps its box open and shows the message, so a typo never reaches the record —
 * and a count below the floor is refused here rather than left to reach the record, where a
 * whole pattern's count of one would remove the array outright (that is the tool's own
 * button, not something to mistype into).
 */
function resolveArrayCount(input: ParameterValue, floor: number): Result<number> {
    if (typeof input !== "number" || !Number.isInteger(input)) {
        return Result.err("The count must be a whole number");
    }
    if (input < floor) {
        return Result.err(
            floor < 2
                ? "An array direction needs at least one instance"
                : "An array needs at least two instances",
        );
    }
    if (input > MAX_ARRAY_COUNT) {
        return Result.err(`An array holds at most ${MAX_ARRAY_COUNT} instances`);
    }
    return Result.ok(input);
}
