// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IDocument } from "../document";
import type { Result } from "../foundation";
import type { FolderNode, INode } from "../model";
import type { IShape } from "./shape";

export interface StepImportOptions {
    /**
     * Import as the file's component hierarchy — a folder for each group that holds the first
     * placement of some part, one `AssemblyNode` per distinct part where the file first places it,
     * every placement an instance of that node — instead of a folder of one shape node per
     * placement. Ask for it when the renderer instances (`IVisualContext.supportsAssemblyNode`).
     */
    assembly?: boolean;
}

export interface IShapeConverter {
    convertToIGES(...shapes: IShape[]): Result<string>;
    convertFromIGES(document: IDocument, iges: Uint8Array): Result<FolderNode>;
    convertToSTEP(...shapes: IShape[]): Result<string>;
    convertFromSTEP(document: IDocument, step: Uint8Array, options?: StepImportOptions): Result<INode>;
    /**
     * The same import, read off the main thread where the platform allows it. A large assembly is
     * seconds of parsing, and a window that cannot paint or take input until it is over cannot show
     * the parts as they arrive; a converter without this method reads the file on the calling thread.
     */
    convertFromSTEPAsync?(
        document: IDocument,
        step: Uint8Array,
        options?: StepImportOptions,
    ): Promise<Result<INode>>;
    convertToBrep(shape: IShape): Result<string>;
    convertFromBrep(brep: string): Result<IShape>;
    /**
     * Headless STL export: tessellates each shape (OCCT mesh) and writes STL
     * bytes with no visual layer. Binary by default. See {@link StlExportOptions}.
     */
    convertToSTL(shapes: IShape[], options?: StlExportOptions): Result<Uint8Array>;
    convertFromSTL(document: IDocument, stl: Uint8Array): Result<FolderNode>;
}

export interface StlExportOptions {
    /** Binary STL when true (default), ASCII otherwise. */
    binary?: boolean;
    /** Solid name written into the ASCII header (ignored for binary). */
    name?: string;
}
