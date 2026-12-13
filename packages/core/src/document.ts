// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IApplication } from "./application";
import type { History, IDisposable, IPropertyChanged, ObservableCollection } from "./foundation";
import type { INode } from "./model";
import type { ModelManager } from "./modelManager";
import type { IVariableTable } from "./parameters/variableTable";
import type { IPicker, ISelection } from "./selection";
import type { Serialized } from "./serialize";
import type { Act, IVisual } from "./visual";

export const DOCUMENT_FILE_EXTENSION = ".cd";
export const PLUGIN_FILE_EXTENSION = ".chiliplugin";

export interface IDocument extends IPropertyChanged, IDisposable {
    readonly selection: ISelection;
    readonly picker: IPicker;
    readonly id: string;
    readonly history: History;
    readonly visual: IVisual;
    readonly application: IApplication;
    readonly modelManager: ModelManager;
    /** Document-wide parameters shared by every body and sketch (see `variableTable.ts`). */
    readonly variables: IVariableTable;
    name: string;
    acts: ObservableCollection<Act>;
    /**
     * The nodes the document's editing session is editing — a body edited directly, a
     * sketch. Fit's "auto" scope frames them instead of the whole scene, whose other bodies
     * a hide isolation may have taken out of view. A temporary pick swapping
     * `visual.eventHandler` does not disturb it: the session still owns the document.
     *
     * A session publishes it while it runs and clears — or hands back — the target when it
     * ends. Untouched, the viewport's default — the selection when there is one, the whole
     * scene otherwise — applies. A caller that must frame something else names its nodes on
     * `fitContent`.
     */
    editingNodes: readonly INode[] | undefined;
    userData?: Record<string, unknown>;
    save(): Promise<void>;
    close(): Promise<void>;
    serialize(): Serialized;
}
