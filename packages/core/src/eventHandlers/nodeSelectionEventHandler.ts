// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IDocument } from "../document";
import type { AsyncController } from "../foundation";
import type { INodeFilter } from "../selectionFilter";
import { ShapeTypes } from "../shape";
import { type IView, type IVisualObject, VisualStates } from "../visual";
import { SelectionHandler } from "./selectionEventHandler";

export class NodeSelectionHandler extends SelectionHandler {
    private _highlights: IVisualObject[] | undefined;
    private _detectAtMouse: IVisualObject[] | undefined;
    private _lockDetected: IVisualObject | undefined; // Used to switch which object is captured
    protected highlighState = VisualStates.edgeHighlight;

    constructor(
        document: IDocument,
        multiMode: boolean,
        controller?: AsyncController,
        readonly filter?: INodeFilter,
    ) {
        super(document, multiMode, controller);
    }

    protected override select(view: IView, event: PointerEvent): number {
        if (!this._highlights?.length) {
            this.clearSelected(this.document);
            return 0;
        }
        const models = this._highlights
            .map((x) => view.document.visual.context.getNode(x))
            .filter((x) => x !== undefined);

        return this.document.selection.setSelectedNodes(models, this.toggleSelect(event));
    }

    protected toggleSelect(event: PointerEvent) {
        return event.shiftKey;
    }

    async getDetecteds(view: IView, event: PointerEvent) {
        const revision = this.detectionRevision;
        if (
            this.rect &&
            Math.abs(this.mouse.x - event.offsetX) > 3 &&
            Math.abs(this.mouse.y - event.offsetY) > 3
        ) {
            return await view.detectVisualRect(
                this.mouse.x,
                this.mouse.y,
                event.offsetX,
                event.offsetY,
                this.filter,
            );
        }
        const detecteds = await view.detectVisual(event.offsetX, event.offsetY, this.filter);
        if (revision !== this.detectionRevision) return [];
        this._detectAtMouse = detecteds;
        const detected = this.getDetecting();
        return detected ? [detected] : [];
    }

    private getDetecting() {
        if (!this._detectAtMouse) return undefined;
        const index = this._lockDetected ? this.getDetcedtingIndex() : 0;
        return this._detectAtMouse[index] || undefined;
    }

    private getDetcedtingIndex() {
        if (!this._detectAtMouse) return -1;
        for (let i = 0; i < this._detectAtMouse.length; i++) {
            if (this._lockDetected === this._detectAtMouse[i]) {
                return i;
            }
        }
        return -1;
    }

    override pointerMove(view: IView, event: PointerEvent): void | Promise<void> {
        const task = super.pointerMove(view, event);
        this._lockDetected = undefined;
        return task;
    }

    protected override async setHighlight(view: IView, event: PointerEvent) {
        const revision = this.detectionRevision;
        const detecteds = await this.getDetecteds(view, event);
        if (revision !== this.detectionRevision) return;
        this.highlightDetecteds(view, detecteds);
    }

    private highlightDetecteds(view: IView, detecteds: IVisualObject[]) {
        this.cleanHighlights();
        detecteds.forEach((x) => {
            view.document.visual.highlighter.addState(x, this.highlighState, ShapeTypes.shape);
        });
        this._highlights = detecteds;
        view.update();
    }

    protected override cleanHighlights(): void {
        this._highlights?.forEach((x) => {
            this.document.visual.highlighter.removeState(x, this.highlighState, ShapeTypes.shape);
        });
        this._highlights = undefined;
    }

    protected override highlightNext(view: IView): void {
        if (this._detectAtMouse && this._detectAtMouse.length > 1) {
            const index = this._lockDetected
                ? (this.getDetcedtingIndex() + 1) % this._detectAtMouse.length
                : 1;
            this._lockDetected = this._detectAtMouse[index];
            const detected = this.getDetecting();
            if (detected) this.highlightDetecteds(view, [detected]);
        }
    }
}
