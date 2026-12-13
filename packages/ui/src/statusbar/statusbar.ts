// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type BridgeStatus, Config, I18n, type I18nKeys, Navigation3D, PubSub } from "@chili3d/core";
import { div, label, span } from "@chili3d/element";
import { ErrorStatus } from "./errorStatus";
import { SnapConfig } from "./snapConfig";
import style from "./statusbar.module.css";

/// Ids for the progress readout, so its bar can take its accessible name from the count.
let progressIds = 0;

/// Where a progress reading comes from: an assembly whose parts stream in over seconds, or the
/// shapes of the document being meshed for the frame about to be built.
type ProgressSource = "assembly" | "mesh";
type ProgressParts = { container: HTMLElement; track: HTMLElement; fill: HTMLElement; text: HTMLElement };

// Bridge diagnostics and the brand stay English across locales rather than shipping a
// half-translated label; the tooltip produced by the bridge client follows the same policy.
const BridgeLabels: Record<BridgeStatus, string> = {
    connected: "● AI bridge",
    retrying: "○ AI bridge",
    blocked: "○ AI bridge (blocked)",
    replaced: "○ AI bridge (taken over)",
    closed: "○ AI bridge (closed)",
};

export class Statusbar extends HTMLElement {
    private _isDefaultTip = true;
    private bridge?: HTMLElement;
    /// One bar per source, built when its first reading arrives and dropped when the last item has
    /// landed, so the status bar carries nothing about work that is not happening. The sources keep
    /// apart: an assembly streaming in beside an edit has its own pace, and one finishing must not
    /// take the other's reading down.
    private readonly progress = new Map<ProgressSource, ProgressParts>();
    private readonly right = div({ className: style.right }, new SnapConfig(), new ErrorStatus());

    readonly tip = label({
        textContent: "",
        className: style.tip,
    });

    constructor(className: string) {
        super();
        this.className = `${style.panel} ${className}`;

        this.setDefaultTip();
        this.render();

        PubSub.default.sub("statusBarTip", this.statusBarTip);
        PubSub.default.sub("clearStatusBarTip", this.setDefaultTip);
        PubSub.default.sub("bridgeStatusChanged", this.bridgeStatusChanged);
        PubSub.default.sub("assemblyMeshProgress", this.assemblyMeshProgress);
        PubSub.default.sub("meshProgress", this.meshProgress);
        PubSub.default.sub("activeViewChanged", this.activeViewChanged);
        Config.instance.onPropertyChanged(this.handleConfigChanged);
    }

    private readonly handleConfigChanged = (prop: keyof Config) => {
        if (prop === "navigation3D" && this._isDefaultTip) {
            this.setDefaultTip();
        }
    };

    private render() {
        this.append(div({ className: style.left }, this.tip), this.right);
    }

    private readonly bridgeStatusChanged = (status: BridgeStatus | undefined, title?: string) => {
        if (!status) {
            this.bridge?.remove();
            this.bridge = undefined;
            return;
        }
        if (!this.bridge) {
            this.bridge = label({ className: style.bridge });
            this.right.append(this.bridge);
        }
        this.bridge.textContent = BridgeLabels[status];
        this.bridge.title = title ?? "";
        this.bridge.dataset["status"] = status;
    };

    /// The count of parts the Worker has meshed against the ones the view is waiting for; the last
    /// part (or a wave that gave up on some) clears the bar.
    private readonly assemblyMeshProgress = (done: number, total: number) => {
        this.showProgress("assembly", done, total);
    };

    /// The same reading for the shapes of the document being meshed for the frame about to be
    /// built — a batch large enough to wait on, rather than parts streaming in from a file.
    private readonly meshProgress = (done: number, total: number) => {
        this.showProgress("mesh", done, total);
    };

    private showProgress(source: ProgressSource, done: number, total: number): void {
        const parts = this.progress.get(source);
        if (total <= 0 || done >= total) {
            if (!parts) return;
            parts.container.remove();
            this.progress.delete(source);
            return;
        }
        const shown = parts ?? this.createProgress(source);
        // Rounded down: a bar that reads 100% with shapes still to come is wrong for as long as
        // it is up, and the last shape of a big batch is exactly when it would show.
        const percent = Math.max(0, Math.min(100, Math.floor((done / total) * 100)));
        shown.fill.style.width = `${percent}%`;
        shown.track.setAttribute("aria-valuenow", `${percent}`);
        I18n.set(shown.text, "textContent", "statusBar.meshing{0}{1}", done, total);
    }

    /// A reading describes the document on screen. Another one may take its place (how far along
    /// it is while this one was showing), so the bars go with it rather than being left frozen at
    /// numbers that no longer belong to the picture.
    private readonly activeViewChanged = () => this.clearProgress();

    private clearProgress() {
        for (const parts of this.progress.values()) parts.container.remove();
        this.progress.clear();
    }

    private createProgress(source: ProgressSource): ProgressParts {
        const fill = div({ className: style.progressFill });
        const track = div({ className: style.progressTrack }, fill);
        // The bar is a readout, not a control: it exists only while shapes are arriving.
        track.setAttribute("role", "progressbar");
        track.setAttribute("aria-valuemin", "0");
        track.setAttribute("aria-valuemax", "100");
        const text = span({ className: style.progressText });
        // The count names the bar: a reader announces "Meshing 3/12, 25 percent" rather than a
        // percentage of nothing it can name.
        text.id = `chili-mesh-progress-${++progressIds}`;
        track.setAttribute("aria-labelledby", text.id);
        const container = div({ className: style.progress }, track, text);
        this.right.prepend(container);
        const parts = { container, track, fill, text };
        this.progress.set(source, parts);
        return parts;
    }

    private readonly statusBarTip = (tip: I18nKeys, ...args: any[]) => {
        this._isDefaultTip = false;
        I18n.set(this.tip, "textContent", tip, ...args);
    };

    private readonly setDefaultTip = () => {
        this._isDefaultTip = true;
        const { pan, rotate } = Navigation3D.navigationKeyMap();
        I18n.set(this.tip, "textContent", "prompt.default{0}{1}", pan, rotate);
    };
}

customElements.define("chili-statusbar", Statusbar);
