// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { beforeEach, describe, expect, test } from "@rstest/core";

// Mock CSS module under test
rs.mock("../src/statusbar/statusbar.module.css", () => ({
    panel: "sb-panel",
    tip: "sb-tip",
    left: "sb-left",
    right: "sb-right",
    bridge: "sb-bridge",
    progress: "sb-progress",
    progressTrack: "sb-progress-track",
    progressFill: "sb-progress-fill",
    progressText: "sb-progress-text",
}));

// SnapConfig pulls in the whole snap checkbox stack — replace it with a plain stub;
// it has its own test file (snapConfig.test.ts).
rs.mock("../src/statusbar/snapConfig", () => ({
    SnapConfig: class {},
}));

rs.mock("../src/statusbar/errorStatus", () => ({
    ErrorStatus: class {},
}));

// Recorded collaborators for the core mock. Factories may only reference
// rs.hoisted-created values.
const pubSubRecorder = rs.hoisted(() => {
    const { createPubSubRecorder } = require("./_helpers/coreMocks");
    return createPubSubRecorder();
});

const i18nSetMock = rs.hoisted(() => rs.fn());

const configChanged = rs.hoisted(() => {
    const handlers = new Set<(prop: string) => void>();
    return {
        instance: {
            onPropertyChanged: (h: (prop: string) => void) => handlers.add(h),
        },
        emit: (prop: string) => handlers.forEach((h) => h(prop)),
        clear: () => handlers.clear(),
    };
});

rs.mock("@chili3d/core", () => {
    const actual = rs.hoisted(() => require("@chili3d/core"));
    return {
        ...actual,
        Config: { instance: configChanged.instance },
        I18n: { set: i18nSetMock },
        Navigation3D: {
            navigationKeyMap: () => ({ pan: "Middle", rotate: "Shift+Middle" }),
        },
        PubSub: pubSubRecorder.stub,
    };
});

// Mock element helpers
import "./_helpers/mockElement";

import type { I18nKeys } from "@chili3d/core";
import { Statusbar } from "../src/statusbar/statusbar";
import { mustQuery } from "./_helpers/domHelpers";

const DEFAULT_TIP_ARGS = ["textContent", "prompt.default{0}{1}", "Middle", "Shift+Middle"];

describe("Statusbar", () => {
    beforeEach(() => {
        pubSubRecorder.reset();
        i18nSetMock.mockClear();
        // handlers accumulate per constructed Statusbar — drop stale instances
        configChanged.clear();
    });

    describe("constructor", () => {
        test("should set panel class with the provided className", () => {
            const bar = new Statusbar("test-bar");
            expect(bar.className).toBe("sb-panel test-bar");
        });

        test("should set the default tip from the navigation key map", () => {
            const bar = new Statusbar("test-bar");
            expect(i18nSetMock).toHaveBeenCalledWith(bar.tip, ...DEFAULT_TIP_ARGS);
        });

        test("should render the tip label in the left section", () => {
            const bar = new Statusbar("test-bar");
            const left = mustQuery(bar, ".sb-left");
            expect(left.contains(bar.tip)).toBe(true);
            mustQuery(bar, ".sb-right");
        });

        test("should subscribe to statusBarTip and clearStatusBarTip", () => {
            new Statusbar("test-bar");
            expect(pubSubRecorder.handlers.has("statusBarTip")).toBe(true);
            expect(pubSubRecorder.handlers.has("clearStatusBarTip")).toBe(true);
        });

        test("should subscribe to the assembly mesh progress", () => {
            new Statusbar("test-bar");
            expect(pubSubRecorder.handlers.has("assemblyMeshProgress")).toBe(true);
        });

        test("should subscribe to the document's own mesh progress", () => {
            new Statusbar("test-bar");
            expect(pubSubRecorder.handlers.has("meshProgress")).toBe(true);
        });
    });

    describe("tip updates", () => {
        test("should show the published tip and restore the default on clear", () => {
            const bar = new Statusbar("test-bar");
            i18nSetMock.mockClear();

            const tipHandler = pubSubRecorder.handlers.get("statusBarTip");
            expect(tipHandler).toBeDefined();
            tipHandler!("command.create.box" as I18nKeys);
            expect(i18nSetMock).toHaveBeenCalledWith(bar.tip, "textContent", "command.create.box");

            const clearHandler = pubSubRecorder.handlers.get("clearStatusBarTip");
            expect(clearHandler).toBeDefined();
            clearHandler!();
            expect(i18nSetMock).toHaveBeenCalledWith(bar.tip, ...DEFAULT_TIP_ARGS);
        });

        test("should forward tip arguments to I18n.set", () => {
            const bar = new Statusbar("test-bar");
            i18nSetMock.mockClear();

            const tipHandler = pubSubRecorder.handlers.get("statusBarTip");
            expect(tipHandler).toBeDefined();
            tipHandler!("sketch.dofs{0}" as I18nKeys, 3);
            expect(i18nSetMock).toHaveBeenCalledWith(bar.tip, "textContent", "sketch.dofs{0}", 3);
        });

        test("should refresh the default tip when navigation3D config changes", () => {
            const bar = new Statusbar("test-bar");
            i18nSetMock.mockClear();

            configChanged.emit("navigation3D");

            expect(i18nSetMock).toHaveBeenCalledWith(bar.tip, ...DEFAULT_TIP_ARGS);
        });

        test("should keep a custom tip when navigation3D config changes", () => {
            new Statusbar("test-bar");
            const tipHandler = pubSubRecorder.handlers.get("statusBarTip");
            expect(tipHandler).toBeDefined();
            tipHandler!("command.create.box" as I18nKeys);
            i18nSetMock.mockClear();

            configChanged.emit("navigation3D");

            // the tip is no longer the default one — config change must not reset it
            expect(i18nSetMock).not.toHaveBeenCalled();
        });

        test("should ignore unrelated config changes", () => {
            new Statusbar("test-bar");
            i18nSetMock.mockClear();

            configChanged.emit("language");

            expect(i18nSetMock).not.toHaveBeenCalled();
        });
    });

    describe("assembly mesh progress", () => {
        const progressHandler = () => {
            const handler = pubSubRecorder.handlers.get("assemblyMeshProgress");
            expect(handler).toBeDefined();
            if (!handler) throw new Error("the status bar does not listen for the mesh progress");
            return handler;
        };

        test("should show the count and fill the bar with the meshed share", () => {
            const bar = new Statusbar("test-bar");
            const progress = progressHandler();
            i18nSetMock.mockClear();

            progress(3, 12);

            const container = mustQuery(bar, ".sb-progress");
            expect(mustQuery(container, ".sb-progress-fill").style.width).toBe("25%");
            const track = mustQuery(container, ".sb-progress-track");
            expect(track.getAttribute("aria-valuenow")).toBe("25");
            const text = mustQuery(container, ".sb-progress-text");
            // The count is what names the bar for a reader, so the two must be linked.
            expect(track.getAttribute("aria-labelledby")).toBe(text.id);
            expect(text.id).not.toBe("");
            expect(i18nSetMock).toHaveBeenCalledWith(text, "textContent", "statusBar.meshing{0}{1}", 3, 12);
        });

        test("should keep one bar while the readings advance", () => {
            const bar = new Statusbar("test-bar");
            const progress = progressHandler();

            progress(1, 4);
            const container = mustQuery(bar, ".sb-progress");
            progress(3, 4);

            expect(mustQuery(bar, ".sb-progress")).toBe(container);
            expect(mustQuery(container, ".sb-progress-fill").style.width).toBe("75%");
        });

        test("should drop the bar once the last part has landed or the wave is over", () => {
            const bar = new Statusbar("test-bar");
            const progress = progressHandler();

            progress(2, 4);
            mustQuery(bar, ".sb-progress");

            progress(4, 4);
            expect(bar.querySelector(".sb-progress")).toBeNull();

            progress(1, 4);
            mustQuery(bar, ".sb-progress");
            progress(0, 0);
            expect(bar.querySelector(".sb-progress")).toBeNull();
        });

        test("should show a batch being meshed for the frame with its own bar", () => {
            const bar = new Statusbar("test-bar");
            const mesh = pubSubRecorder.handlers.get("meshProgress");
            expect(mesh).toBeDefined();
            if (!mesh) throw new Error("the status bar does not listen for the mesh progress");
            i18nSetMock.mockClear();

            mesh(3, 8000);

            const container = mustQuery(bar, ".sb-progress");
            expect(mustQuery<HTMLElement>(container, ".sb-progress-fill").style.width).toBe("0%");
            expect(i18nSetMock).toHaveBeenCalledWith(
                mustQuery(container, ".sb-progress-text"),
                "textContent",
                "statusBar.meshing{0}{1}",
                3,
                8000,
            );
        });

        test("should keep the two sources' bars apart", () => {
            const bar = new Statusbar("test-bar");
            const mesh = pubSubRecorder.handlers.get("meshProgress");
            expect(mesh).toBeDefined();
            if (!mesh) throw new Error("the status bar does not listen for the mesh progress");

            progressHandler()(2, 4);
            mesh(3, 8000);
            expect(bar.querySelectorAll(".sb-progress").length).toBe(2);

            // An assembly finishing must not take the batch's reading down, or the reverse.
            mesh(8000, 8000);
            const bars = bar.querySelectorAll(".sb-progress");
            expect(bars.length).toBe(1);
            expect(mustQuery<HTMLElement>(bars[0], ".sb-progress-fill").style.width).toBe("50%");
        });

        test("should drop the bar when the window moves to another document", () => {
            const bar = new Statusbar("test-bar");
            progressHandler()(2, 4);
            mustQuery(bar, ".sb-progress");

            const viewChanged = pubSubRecorder.handlers.get("activeViewChanged");
            expect(viewChanged).toBeDefined();
            if (!viewChanged) throw new Error("the status bar does not listen for the active view");
            viewChanged(undefined);

            // The parts of the document that was showing keep arriving in the background; their
            // reading must not be left standing over the document that is up now.
            expect(bar.querySelector(".sb-progress")).toBeNull();
        });
    });

    describe("bridge status", () => {
        test("should not render a bridge indicator without a status event", () => {
            const bar = new Statusbar("test-bar");

            expect(bar.querySelector(".sb-bridge")).toBeNull();
        });

        test("should render and update the published status and title", () => {
            const bar = new Statusbar("test-bar");
            const handler = pubSubRecorder.handlers.get("bridgeStatusChanged");
            expect(handler).toBeDefined();

            handler!("retrying", "Reconnecting to the local bridge");

            const bridge = mustQuery(bar, ".sb-bridge");
            expect(bridge.textContent).toBe("○ AI bridge");
            expect(bridge.title).toBe("Reconnecting to the local bridge");
            expect(bridge.dataset["status"]).toBe("retrying");

            handler!("connected", "Connected to the local bridge on 127.0.0.1:17373");

            expect(mustQuery(bar, ".sb-bridge")).toBe(bridge);
            expect(bridge.textContent).toBe("● AI bridge");
            expect(bridge.title).toBe("Connected to the local bridge on 127.0.0.1:17373");
            expect(bridge.dataset["status"]).toBe("connected");
        });

        test("should remove the indicator when the bridge stops", () => {
            const bar = new Statusbar("test-bar");
            const handler = pubSubRecorder.handlers.get("bridgeStatusChanged");
            expect(handler).toBeDefined();
            handler!("connected", "Connected");
            mustQuery(bar, ".sb-bridge");

            handler!(undefined);

            expect(bar.querySelector(".sb-bridge")).toBeNull();
        });
    });
});
