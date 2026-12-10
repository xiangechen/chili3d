// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { Application, CommandService, HotkeyService, ShowPropertyEventHandler } from "@chili3d/app";
import {
    Config,
    Constants,
    I18n,
    type IApplication,
    type IDataExchange,
    type IService,
    type IShapeProvider,
    type IStorage,
    type IVisualFactory,
    type IWindow,
    type Locale,
    Logger,
} from "@chili3d/core";
// Type-only on purpose: `@chili3d/ginger` is still imported dynamically in the `use*`
// methods below, so a build that never selects it does not pull the package into the
// main chunk.
import type { GingerRendererOptions } from "@chili3d/ginger";
import { DefaultDataExchange } from "./defaultDataExchange";
import { installApplicationErrorCapture } from "./errorCapture";
import { detectRenderer, hasWebGL2 } from "./rendererSupport";
import {
    DefaultRibbon,
    mergeRibbonProfiles,
    ParametricRibbonProfiles,
    type RibbonProfileExtra,
} from "./ribbon";

export type { GingerRendererOptions };

export class AppBuilder {
    protected readonly _inits: (() => Promise<void>)[] = [];
    protected readonly _ribbonExtras: RibbonProfileExtra[] = [];
    protected _storage?: IStorage;
    protected _visualFactory?: IVisualFactory;
    protected _shapeProvider?: IShapeProvider;
    protected _window?: IWindow;

    constructor() {
        this.installErrorCapture();
        this.initI18n();
        this.initConfig();
        this.ensureAPI();
    }

    protected ensureAPI() {
        this._inits.push(async () => {
            Logger.info("initializing api");

            (globalThis as any).Chili3dCore = await import("@chili3d/core");
            (globalThis as any).Chili3dElement = await import("@chili3d/element");
        });
    }

    protected initConfig() {
        Config.instance.init("config");
        return this;
    }

    protected initI18n() {
        this._inits.push(async () => {
            Logger.info("initializing i18n");

            const i18n = await import("@chili3d/i18n");
            for (const key of Object.keys(i18n)) {
                I18n.addLanguage((i18n as { [key: string]: Locale })[key]);
            }
        });
    }

    installErrorCapture() {
        installApplicationErrorCapture();
    }

    useIndexedDB() {
        this._inits.push(async () => {
            Logger.info("initializing IndexedDBStorage");

            const db = await import("@chili3d/storage");
            this._storage = new db.IndexedDBStorage();
            await this._storage.createDBIfNeeded(Constants.DBName, [
                Constants.DocumentTable,
                Constants.RecentTable,
            ]);
        });
        return this;
    }

    useWasmOcc() {
        this._inits.push(async () => {
            Logger.info("initializing wasm occ");

            const wasm = await import("@chili3d/wasm");
            await wasm.initWasm();
            this._shapeProvider = new wasm.OccShapeProvider();
        });
        return this;
    }

    useParametric(): this {
        this._inits.push(async () => {
            Logger.info("initializing parametric");

            // registers sketch/feature commands, the SketchNode/ParametricBodyNode
            // serializers, and exposes the sketch ribbon contributions
            const parametric = await import("@chili3d/parametric");
            await parametric.initGarlic();
            parametric.installAnnotationAssociations();
            this._ribbonExtras.push(...parametric.SketchRibbonProfiles, ...ParametricRibbonProfiles);
        });
        return this;
    }

    useThree(): this {
        this._inits.push(() => this.initThree());
        return this;
    }

    useGinger(options?: GingerRendererOptions): this {
        this._inits.push(() => this.initGinger(options));
        return this;
    }

    protected async initThree(): Promise<void> {
        Logger.info("initializing three");

        const three = await import("@chili3d/three");
        this._visualFactory = new three.ThreeVisulFactory((d) => new ShowPropertyEventHandler(d));
    }

    protected async initGinger(options?: GingerRendererOptions): Promise<void> {
        Logger.info("initializing ginger");
        const ginger = await import("@chili3d/ginger");
        this._visualFactory = new ginger.GingerVisualFactory((d) => new ShowPropertyEventHandler(d), options);
    }

    /**
     * Picks the renderer: an explicit `?renderer=` wins,
     * and when neither names a backend the browser decides — WebGPU selects Ginger, WebGL2
     * without WebGPU selects Three, and a browser with neither throws so the entry point can
     * show the message. This is also where a Ginger chunk that fails to load falls back to
     * Three: the init runs before storage, wasm, the UI, or any window exists, so recovering
     * here cannot leave a half-built application behind. `auto` means the same as naming
     * nothing.
     */
    useConfiguredRenderer(options?: GingerRendererOptions): this {
        this._inits.push(async () => {
            const named = new URLSearchParams(window.location.search).get("renderer");
            const choice = named ?? (await detectRenderer());
            if (!choice) {
                throw new Error(
                    "Chili3D needs WebGPU or WebGL to render, and this browser supports neither. " +
                        "Please use a recent browser with hardware acceleration enabled.",
                );
            }
            if (choice === "ginger") {
                try {
                    await this.initGinger(options);
                } catch (error) {
                    if (!hasWebGL2()) throw error;
                    const reason = error instanceof Error ? error.message : String(error);
                    Logger.warn(`The Ginger renderer could not start (${reason}); falling back to Three.`);
                    await this.initThree();
                }
            } else if (choice === "three") {
                await this.initThree();
            } else {
                throw new Error(`Unknown renderer: ${choice}; expected three, ginger`);
            }
        });
        return this;
    }

    useUI(): this {
        this._inits.push(async () => {
            Logger.info("initializing MainWindow");

            const ui = await import("@chili3d/ui");
            const app = document.getElementById("app") as HTMLElement;
            this._window = new ui.MainWindow(await this.getRibbonTabs(), "iconfont.js", app);
        });
        return this;
    }

    async getRibbonTabs() {
        return mergeRibbonProfiles(DefaultRibbon, this._ribbonExtras);
    }

    async build(): Promise<IApplication> {
        for (const init of this._inits) {
            await init();
        }
        this.ensureNecessary();

        const app = this.createApp();
        await this._window?.init(app);
        await this.loadDefaultPlugins(app);
        await this.connectBridge();

        Logger.info("Application build completed");

        return app;
    }

    /**
     * `?bridge=<port>` asks this page to connect back to a local bridge process, which an external
     * agent drives the document through (see the `@chili3d/mcp` package). The parameter is
     * checked before the import, so a page that did not ask for it never loads the client.
     */
    protected async connectBridge(): Promise<void> {
        if (!new URLSearchParams(window.location.search).has("bridge")) return;
        const { bridgePortFromUrl, connectBridge } = await import("@chili3d/ai");
        const port = bridgePortFromUrl(window.location.search);
        if (port === undefined) {
            // A typo in the parameter would otherwise look like "the bridge is not running".
            Logger.warn("ignoring an invalid ?bridge value; it must be a port number");
            return;
        }
        connectBridge(port);
    }

    protected async loadDefaultPlugins(app: IApplication) {
        const urlObj = new URL(window.location.href);
        const pathParts = urlObj.pathname
            .split("/")
            .map((x) => x.trim())
            .filter((x) => x.length > 0);
        if (pathParts.at(-1)?.endsWith(".html")) pathParts.pop();
        urlObj.pathname = `${pathParts.join("/")}/`;
        const folderUrl = `${urlObj.href}plugins/`;
        try {
            const response = await fetch(`${folderUrl}plugins.json`);
            if (!response.ok) {
                return;
            }
            const config = await response.json();
            const plugins = config.plugins as string[];
            for (const plugin of plugins ?? []) {
                await app.pluginManager.loadFromUrl(folderUrl + plugin);
            }
        } catch {
            Logger.warn(`Failed to load plugins from folder: ${folderUrl}`);
        }
    }

    createApp() {
        return new Application({
            storage: this._storage!,
            shapeProvider: this._shapeProvider!,
            visualFactory: this._visualFactory!,
            services: this.getServices(),
            mainWindow: this._window,
            dataExchange: this.initDataExchange(),
        });
    }

    initDataExchange(): IDataExchange {
        return new DefaultDataExchange();
    }

    private ensureNecessary() {
        if (this._shapeProvider === undefined) {
            throw new Error("ShapeProvider not set");
        }
        if (this._visualFactory === undefined) {
            throw new Error("VisualFactory not set");
        }
        if (this._storage === undefined) {
            throw new Error("storage has not been initialized");
        }
    }

    protected getServices(): IService[] {
        return [new CommandService(), new HotkeyService()];
    }
}
