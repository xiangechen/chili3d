// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type BridgeStatus, Config, I18n, type I18nKeys, Navigation3D, PubSub } from "@chili3d/core";
import { div, label, span } from "@chili3d/element";
import { ErrorStatus } from "./errorStatus";
import { SnapConfig } from "./snapConfig";
import style from "./statusbar.module.css";

/// Ids for the progress readout, so its bar can take its accessible name from the count.
let progressIds = 0;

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
    /// The parts of an assembly being meshed, while there are any: its bar, its fill and the count
    /// beside it. Built when the first reading arrives and dropped when the last part has landed,
    /// so the status bar carries nothing about work that is not happening.
    private progress?: { container: HTMLElement; track: HTMLElement; fill: HTMLElement; text: HTMLElement };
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

    /// The reading is the count of parts the Worker has meshed against the ones the view is
    /// waiting for; the last part (or a wave that gave up on some) clears the bar.
    private readonly assemblyMeshProgress = (done: number, total: number) => {
        if (total <= 0 || done >= total) {
            this.clearProgress();
            return;
        }
        this.progress ??= this.createProgress();
        // Rounded down: a bar that reads 100% with parts still to come is wrong for as long as
        // it is up, and the last part of a big assembly is exactly when it would show.
        const percent = Math.max(0, Math.min(100, Math.floor((done / total) * 100)));
        this.progress.fill.style.width = `${percent}%`;
        this.progress.track.setAttribute("aria-valuenow", `${percent}`);
        I18n.set(this.progress.text, "textContent", "statusBar.meshing{0}{1}", done, total);
    };

    /// A reading describes the document on screen. Another one may take its place (how far along
    /// it is while this one was showing), so the bar goes with it rather than being left frozen at
    /// numbers that no longer belong to the picture.
    private readonly activeViewChanged = () => this.clearProgress();

    private clearProgress() {
        this.progress?.container.remove();
        this.progress = undefined;
    }

    private createProgress() {
        const fill = div({ className: style.progressFill });
        const track = div({ className: style.progressTrack }, fill);
        // The bar is a readout, not a control: it exists only while parts are arriving.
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
        return { container, track, fill, text };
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
