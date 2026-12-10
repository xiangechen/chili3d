// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IDocument } from "../document";
import { type AsyncController, Logger } from "../foundation";
import type { IEventHandler, IView } from "../visual";

const MOUSE_MIDDLE = 4;

const SelectionRectStyle = `
    border: 1px solid var(--primary-color);
    background-color: rgba(74, 158, 255, 0.3);
    position: absolute;
    pointer-events: none;
    display: none;
    left: 0px;
    right: 0px;
    width: 0px;
    height: 0px;
`;

interface SelectionRect {
    element: HTMLElement;
    clientX: number;
    clientY: number;
}

export abstract class SelectionHandler implements IEventHandler {
    protected rect?: SelectionRect;
    protected showRect = true;
    protected suppressRect = false;
    protected mouse = { isDown: false, x: 0, y: 0 };
    protected readonly pointerEventMap: Map<number, PointerEvent> = new Map();
    protected detectionRevision = 0;
    protected gestureRevision = 0;
    private highlightTask: Promise<void> = Promise.resolve();
    private highlightPoint?: { x: number; y: number };

    isEnabled = true;
    /**
     * Whether a click that selected something settles a single pick on the spot. False
     * leaves the pick open for the confirm bar / Enter (see `PickShapeOptions.finishOnClick`).
     */
    finishOnClick = true;

    constructor(
        readonly document: IDocument,
        protected multiMode: boolean,
        readonly controller?: AsyncController,
    ) {
        controller?.onCancelled((s) => {
            this.clearSelected(document);
            this.cleanHighlights();
        });
    }

    #disposed = false;
    readonly dispose = () => {
        if (!this.#disposed) {
            this.#disposed = true;

            this.disposeInternal();
        }
    };

    protected disposeInternal() {
        this.detectionRevision++;
        this.gestureRevision++;
        this.removeRect();
        this.pointerEventMap.clear();
    }

    pointerMove(view: IView, event: PointerEvent): void | Promise<void> {
        if (event.buttons === MOUSE_MIDDLE) return;
        if (this.rect) this.updateRect(this.rect, event);
        this.queueHighlight(view, event);
        return this.highlightTask;
    }

    private queueHighlight(view: IView, event: PointerEvent) {
        this.detectionRevision++;
        this.highlightPoint = { x: event.offsetX, y: event.offsetY };
        const revision = this.detectionRevision;
        this.highlightTask = (async () => this.setHighlight(view, event))().catch((error) => {
            if (revision === this.detectionRevision) Logger.error("Async pick failed", error);
        });
    }

    protected abstract setHighlight(view: IView, event: PointerEvent): void | Promise<void>;

    protected abstract cleanHighlights(): void;

    protected clearSelected(document: IDocument) {
        document.selection.clearSelection();
    }

    protected abstract select(view: IView, event: PointerEvent): number;

    protected abstract highlightNext(view: IView): void;

    /** In multi mode, returning true after a pick completes the selection immediately. */
    protected canFinishSelection(): boolean {
        return false;
    }

    pointerDown(view: IView, event: PointerEvent): void {
        event.preventDefault();
        if (event.button === 0 && event.isPrimary) {
            // A new press owns the pointer from here on: a release still waiting on its own
            // pick belongs to the previous gesture and must not commit (or tear down the
            // rect) over this one.
            this.gestureRevision++;
            this.removeRect();
            this.mouse = { isDown: true, x: event.offsetX, y: event.offsetY };
            if (this.multiMode && this.showRect) {
                this.rect = this.initRect(event);
            }
        }
        this.pointerEventMap.set(event.pointerId, event);
    }

    protected initRect(event: PointerEvent): SelectionRect {
        const rect = document.createElement("div");
        rect.style.cssText = SelectionRectStyle;
        this.document.application.mainWindow?.appendChild(rect);
        return { element: rect, clientX: event.clientX, clientY: event.clientY };
    }

    protected updateRect(rect: SelectionRect, event: PointerEvent) {
        if (this.suppressRect || this.pointerEventMap.size !== 1) return;
        rect.element.style.display = "block";
        const [x1, y1] = [Math.min(rect.clientX, event.clientX), Math.min(rect.clientY, event.clientY)];
        const [x2, y2] = [Math.max(rect.clientX, event.clientX), Math.max(rect.clientY, event.clientY)];
        Object.assign(rect.element.style, {
            left: `${x1}px`,
            top: `${y1}px`,
            width: `${x2 - x1}px`,
            height: `${y2 - y1}px`,
        });
    }

    pointerOut(_view: IView, event: PointerEvent): void {
        this.detectionRevision++;
        this.highlightPoint = undefined;
        if (event.isPrimary) {
            this.gestureRevision++;
            this.mouse.isDown = false;
            this.removeRect();
            this.cleanHighlights();
        }
        this.pointerEventMap.delete(event.pointerId);
    }

    async pointerUp(view: IView, event: PointerEvent): Promise<void> {
        event.preventDefault();
        if (event.isPrimary) this.gestureRevision++;
        const gesture = this.gestureRevision;

        if (this.mouse.isDown && event.isPrimary) {
            // The pick can await a frame while a move (or a pointer out) arrives; only what
            // was under the released position, in the gesture it released, may be committed.
            if (await this.settleHighlight(view, event, gesture)) {
                this.completeSelection(view, event);
            }
        } else if (!this.mouse.isDown) {
            this.removeRect();
        }
        this.pointerEventMap.delete(event.pointerId);
    }

    /**
     * Drives the highlight round up to the released position. A round overtaken by a move has
     * its result dropped by the revision check in `setHighlight`, so it is run again there;
     * the last round, with no newer revision, is the one `select` may read.
     */
    private async settleHighlight(view: IView, event: PointerEvent, gesture: number): Promise<boolean> {
        for (;;) {
            if (gesture !== this.gestureRevision) return false;
            const point = this.highlightPoint;
            if (!point || point.x !== event.offsetX || point.y !== event.offsetY) {
                this.queueHighlight(view, event);
            }
            const revision = this.detectionRevision;
            await this.highlightTask;
            if (gesture !== this.gestureRevision) return false;
            if (revision === this.detectionRevision) return true;
        }
    }

    pointerCancel(_view: IView, event: PointerEvent): void {
        this.detectionRevision++;
        this.gestureRevision++;
        this.mouse.isDown = false;
        this.removeRect();
        this.cleanHighlights();
        this.pointerEventMap.delete(event.pointerId);
    }

    protected completeSelection(view: IView, event: PointerEvent): number {
        this.mouse.isDown = false;
        this.removeRect();
        const count = this.select(view, event);
        this.cleanHighlights();
        view.update();
        if (count > 0 && (this.canFinishSelection() || (!this.multiMode && this.finishOnClick))) {
            this.controller?.success();
        }
        return count;
    }

    protected removeRect() {
        this.rect?.element.remove();
        this.rect = undefined;
    }

    keyDown(view: IView, event: KeyboardEvent): void {
        if (event.key === "Escape") {
            this.controller ? this.controller.cancel() : this.clearSelected(view.document.visual.document);
            this.cleanHighlights();
        } else if (event.key === "Enter" || event.key === " ") {
            // DefaultEventHandler is should pass Enter/Space to HotkeyService,
            if (this !== this.document.visual.defaultEventHandler) {
                event.preventDefault();
                event.stopImmediatePropagation();
            }
            this.cleanHighlights();
            this.controller?.success(); // accept selection
        } else if (event.key === "Tab") {
            event.preventDefault();
            this.highlightNext(view);
        }
    }
}
