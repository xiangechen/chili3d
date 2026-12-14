// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IDocument } from "../document";
import type { INode } from "../model";
import { type ShapeMeshData, ShapeTypes } from "../shape";
import type { INodeVisual } from "./visualObject";
import { VisualStates } from "./visualShape";

export interface PreviewVisualOptions {
    /** Nodes whose display the preview replaces — hidden for as long as it shows. */
    standsInFor?: INode[];
    /**
     * Node visuals whose faces are ghosted (faceTransparent) while the preview shows. Use this
     * instead of `standsInFor` when the original must stay visible and pickable: a hidden body
     * cannot be picked, and picking more edges or faces is the whole point of leaving the
     * gesture open.
     *
     * The preview is drawn ahead of the ghost: it reads as the solid result on every face the
     * operation keeps, and the ghost shows where the operation removes material. Without that
     * the two are coplanar and the ghost veils the whole preview. Renderers differ on removed
     * geometry that lies in front of the preview surface: Three's depth test blends the ghost
     * over the preview there, while Ginger's transient layer draws ghosts first without depth
     * test, so they are overwritten wherever the preview covers them and show only outside the
     * preview's covered pixels.
     */
    ghost?: INodeVisual[];
    /** How opaque the preview is drawn. Defaults to the translucent picking preview. */
    opacity?: number;
    onTop?: boolean;
    /**
     * The material of the node the preview stands in for: the preview then reads in the body's
     * own material rather than the neutral face colour, so it shows the result instead of a
     * stand-in. Renderers without a material model approximate it with the material's base colour.
     */
    materialId?: string | string[];
}

/**
 * The preview a picking command shows while it collects its input: the one mesh the viewport
 * holds on the command's behalf, replaced on every update and taken down when the command ends.
 * Keeping the id here is what stops a re-preview from stacking a second copy on the first — the
 * command's own state is the shape it is building, not this.
 *
 * A preview that shows the result of combining with an existing body also stands in for that
 * body, which goes invisible (or ghosted) for as long as the preview shows it.
 */
export class PreviewVisual {
    private id: number | undefined;
    private standingInFor: INode[] = [];
    private ghosted: INodeVisual[] = [];

    /**
     * Replaces what is on screen with `meshes`. An empty `meshes` takes the preview down and
     * puts every node back, which is what input that cannot be built yet (or no longer) looks
     * like.
     */
    show(document: IDocument, meshes: ShapeMeshData[], options: PreviewVisualOptions = {}): void {
        const nextGhost = new Set<INodeVisual>(meshes.length > 0 ? (options.ghost ?? []) : []);
        const nextStanding = new Set<INode>(meshes.length > 0 ? (options.standsInFor ?? []) : []);
        const retainedGhost = this.ghosted.filter((owner) => nextGhost.has(owner));
        const retainedStanding = this.standingInFor.filter((node) => nextStanding.has(node));
        this.ghosted = this.ghosted.filter((owner) => !nextGhost.has(owner));
        this.standingInFor = this.standingInFor.filter((node) => !nextStanding.has(node));
        this.hide(document);
        if (meshes.length === 0) return;

        this.id = document.visual.context.displayMesh(meshes, {
            meshOpacity: options.opacity ?? 0.5,
            onTop: options.onTop,
            // A preview drawn beside a ghost stands in for the whole body and is coplanar with the
            // original on every face the operation keeps. It asks for the depth tie so it reads as
            // the solid result, leaving the ghost visible only where the original sticks out of it.
            push: (options.ghost?.length ?? 0) > 0,
            materialId: options.materialId,
        });
        this.ghosted = retainedGhost;
        this.standingInFor = retainedStanding;
        for (const node of options.standsInFor ?? []) {
            if (this.standingInFor.includes(node)) continue;
            document.visual.context.setVisible(node, false);
            this.standingInFor.push(node);
        }
        for (const owner of options.ghost ?? []) {
            if (this.ghosted.includes(owner)) continue;
            document.visual.highlighter.addState(owner, VisualStates.faceTransparent, ShapeTypes.shape);
            this.ghosted.push(owner);
        }
        document.visual.update();
    }

    /** Takes the preview down; refreshing the view is the caller's to do. */
    hide(document: IDocument): void {
        for (const owner of this.ghosted) {
            document.visual.highlighter.removeState(owner, VisualStates.faceTransparent, ShapeTypes.shape);
        }
        this.ghosted = [];
        for (const node of this.standingInFor) {
            // Back to what the node model says it should be, not blindly visible: a body
            // the user had already hidden stays hidden.
            document.visual.context.setVisible(node, node.visible && node.parentVisible);
        }
        this.standingInFor = [];
        if (this.id === undefined) return;

        document.visual.context.removeMesh(this.id);
        this.id = undefined;
    }
}
