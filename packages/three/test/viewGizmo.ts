// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IViewGizmo } from "@chili3d/core";

export class ViewGizmo extends HTMLElement implements IViewGizmo {
    update(): void {}
    dispose(): void {}
    setDom(dom: HTMLElement) {}
}

// Test double for `./viewGizmo` (aliased in rstest.config.ts): `threeView` builds a gizmo in
// its constructor, and the real implementation draws through a 2D canvas context happy-dom does
// not provide. Keep it a registered custom element so `new` works regardless of load order.
const tag = customElements.get("view-gizmo") ? "view-gizmo-stub" : "view-gizmo";
if (!customElements.get(tag)) {
    customElements.define(tag, ViewGizmo);
}
