// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { IDocument } from "../document";
import { HistoryObservable, type IDisposable, Id, type IPropertyChanged } from "../foundation";
import { property } from "../property";
import { type Serialized, Serializer, serialize } from "../serialize";
import { UserData } from "./userData";

export interface INode extends IPropertyChanged, IDisposable {
    readonly id: string;
    visible: boolean;
    parentVisible: boolean;
    name: string;
    userData: UserData;
    parent: INodeLinkedList | undefined;
    previousSibling: INode | undefined;
    nextSibling: INode | undefined;
    clone(): this;
}

export interface INodeLinkedList extends INode {
    get firstChild(): INode | undefined;
    get lastChild(): INode | undefined;
    /** A single node or a batch. Batches are passed as an array, never spread: a document-sized
     * batch overflows the call stack as an argument list (`RangeError`, around 10⁵ items). */
    add(items: INode | INode[]): void;
    remove(items: INode | INode[]): void;
    transfer(items: INode | INode[]): void;
    size(): number;
    insertAfter(target: INode | undefined, node: INode): void;
    insertBefore(target: INode | undefined, node: INode): void;
    move(child: INode, newParent: this, newPreviousSibling?: INode): void;
}

export abstract class Node extends HistoryObservable implements INode {
    parent: INodeLinkedList | undefined;
    previousSibling: INode | undefined;
    nextSibling: INode | undefined;

    @serialize()
    readonly id: string;

    constructor(document: IDocument, name: string, id: string) {
        super(document);
        this.id = id;
        this.setPrivateValue("name", name || "untitled");
    }

    @serialize()
    @property("common.name")
    get name() {
        return this.getPrivateValue("name");
    }
    set name(value: string) {
        this.setProperty("name", value);
    }

    @serialize()
    get visible(): boolean {
        return this.getPrivateValue("visible", true);
    }
    set visible(value: boolean) {
        this.setProperty("visible", value, () => this.onVisibleChanged());
    }

    /**
     * Generic serializable data bag, open to any feature (the auxiliary-line display is its
     * first consumer). The bag is immutable: write by assigning a derived bag back —
     * `node.userData = node.userData.with(key, value)` (`without(key)` removes) — so the
     * undo history restores it by identity; values follow `UserData`'s rules (primitives,
     * arrays, `@serializable` instances — an `IShape` included). A write never rebuilds the
     * mesh on its own — callers whose entries feed the display follow up with
     * `GeometryNode.refreshMesh`.
     */
    @serialize()
    get userData(): UserData {
        return this.getPrivateValue("userData", new UserData());
    }
    set userData(value: UserData) {
        this.setProperty("userData", value);
    }

    protected abstract onVisibleChanged(): void;

    get parentVisible() {
        return this.getPrivateValue("parentVisible", true);
    }
    set parentVisible(value: boolean) {
        this.setProperty("parentVisible", value, () => this.onParentVisibleChanged());
    }

    override disposeInternal(): void {
        this.document.visual.context.removeNode([this]);
        // Read through the getter so a node that never stored anything disposes an empty bag
        // instead of touching the private field by name.
        this.userData.dispose();
        super.disposeInternal();
    }

    clone(): this {
        const oldValue = this.document.history.disabled;
        try {
            this.document.history.disabled = true;
            const serialized = Serializer.serializeObject(this);
            serialized["id"] = Id.generate();
            serialized["name"] = `${this.name}_copy`;
            return Serializer.deserializeObject(this.document, serialized) as this;
        } finally {
            this.document.history.disabled = oldValue;
        }
    }

    protected abstract onParentVisibleChanged(): void;
}

export class NodeUtils {
    public static isLinkedListNode(node: INode): node is INodeLinkedList {
        return (node as INodeLinkedList).add !== undefined;
    }

    /**
     * A name of the form `<baseName><n>` for a node about to be created, where n is one
     * past the highest index already used by a node of that base name in the document —
     * the first box of a document is `Box1`, the next `Box2`. Existing names without an
     * index (`Box`, `Box_copy`, a user rename) take part only as far as they block the
     * bare base name: they carry no index to continue from.
     */
    static generateName(document: IDocument, baseName: string): string {
        const pattern = new RegExp(`^${NodeUtils.escapeRegExp(baseName)}(\\d+)$`);
        let max = 0;
        for (const node of document.modelManager.findNodes()) {
            const index = pattern.exec(node.name)?.[1];
            if (index !== undefined) {
                max = Math.max(max, Number(index));
            }
        }
        return `${baseName}${max + 1}`;
    }

    private static escapeRegExp(value: string): string {
        return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

    static getNodesBetween(node1: INode, node2: INode): INode[] {
        if (node1 === node2) return [node1];
        const nodes: INode[] = [];
        const prePath = NodeUtils.getPathToRoot(node1);
        const curPath = NodeUtils.getPathToRoot(node2);
        const index = NodeUtils.getCommonParentIndex(prePath, curPath);
        const parent = prePath.at(1 - index) as INodeLinkedList;
        if (parent === curPath[0] || parent === prePath[0]) {
            const child = parent === curPath[0] ? prePath[0] : curPath[0];
            NodeUtils.getNodesFromParentToChild(nodes, parent, child);
        } else if (NodeUtils.currentAtBack(prePath.at(-index)!, curPath.at(-index)!)) {
            NodeUtils.getNodesFromPath(nodes, prePath, curPath, index);
        } else {
            NodeUtils.getNodesFromPath(nodes, curPath, prePath, index);
        }
        return nodes;
    }

    static getNodesFromPath(nodes: INode[], path1: INode[], path2: INode[], commonIndex: number) {
        NodeUtils.nodeOrChildrenAppendToNodes(nodes, path1[0]);
        NodeUtils.path1ToCommonNodes(nodes, path1, commonIndex);
        NodeUtils.commonToPath2Nodes(nodes, path1, path2, commonIndex);
    }

    static path1ToCommonNodes(nodes: INode[], path1: INode[], commonIndex: number) {
        for (let i = 0; i < path1.length - commonIndex; i++) {
            let next = path1[i].nextSibling;
            while (next !== undefined) {
                NodeUtils.nodeOrChildrenAppendToNodes(nodes, next);
                next = next.nextSibling;
            }
        }
    }

    static commonToPath2Nodes(nodes: INode[], path1: INode[], path2: INode[], commonIndex: number) {
        let nextParent = path1.at(-commonIndex)?.nextSibling;
        while (nextParent) {
            if (nextParent === path2[0]) {
                nodes.push(path2[0]);
                return;
            }
            if (NodeUtils.isLinkedListNode(nextParent)) {
                if (NodeUtils.getNodesFromParentToChild(nodes, nextParent, path2[0])) {
                    return;
                }
            } else {
                nodes.push(nextParent);
            }
            nextParent = nextParent.nextSibling;
        }
    }

    public static nodeOrChildrenAppendToNodes(nodes: INode[], node: INode) {
        if (NodeUtils.isLinkedListNode(node)) {
            NodeUtils.getNodesFromParentToChild(nodes, node);
        } else {
            nodes.push(node);
        }
    }

    public static findTopLevelNodes(nodes: Set<INode>) {
        const result: INode[] = [];
        for (const node of nodes) {
            if (!NodeUtils.containsDescendant(nodes, node)) {
                result.push(node);
            }
        }
        return result;
    }

    static containsDescendant(nodes: Set<INode>, node: INode): boolean {
        if (node.parent === undefined) return false;
        if (nodes.has(node.parent)) return true;
        return NodeUtils.containsDescendant(nodes, node.parent);
    }

    private static getNodesFromParentToChild(
        nodes: INode[],
        parent: INodeLinkedList,
        until?: INode,
    ): boolean {
        nodes.push(parent);
        let node = parent.firstChild;
        while (node !== undefined) {
            if (until === node) {
                nodes.push(node);
                return true;
            }

            if (NodeUtils.isLinkedListNode(node)) {
                if (NodeUtils.getNodesFromParentToChild(nodes, node, until)) return true;
            } else {
                nodes.push(node);
            }
            node = node.nextSibling;
        }
        return false;
    }

    private static currentAtBack(preNode: INode, curNode: INode) {
        while (preNode.nextSibling !== undefined) {
            if (preNode.nextSibling === curNode) return true;
            preNode = preNode.nextSibling;
        }
        return false;
    }

    private static getCommonParentIndex(prePath: INode[], curPath: INode[]) {
        let index = 1;
        for (index; index <= Math.min(prePath.length, curPath.length); index++) {
            if (prePath.at(-index) !== curPath.at(-index)) break;
        }
        if (prePath.at(1 - index) !== curPath.at(1 - index)) throw new Error("can not find a common parent");
        return index;
    }

    private static getPathToRoot(node: INode): INode[] {
        const path: INode[] = [];
        let parent: INode | undefined = node;
        while (parent !== undefined) {
            path.push(parent);
            parent = parent.parent;
        }
        return path;
    }

    /**
     * The first descendant of `parent` matching `predicate`, in pre-order.
     *
     * Iterative on purpose: the recursive form descended into `nextSibling`, so its depth
     * was the sibling count — a flat folder of a few thousand nodes overflowed the stack.
     */
    static findNode(parent: INodeLinkedList, predicate: (value: INode) => boolean) {
        const stack: INode[] = parent.firstChild ? [parent.firstChild] : [];
        while (stack.length > 0) {
            const node = stack.pop();
            if (node === undefined) break;
            if (predicate(node)) return node;
            // Pushed in reverse so the child is popped before its sibling — pre-order,
            // the same order the recursive form visited.
            if (node.nextSibling) stack.push(node.nextSibling);
            if (NodeUtils.isLinkedListNode(node) && node.firstChild) stack.push(node.firstChild);
        }
        return undefined;
    }

    static findNodes(parent: INodeLinkedList, predicate?: (value: INode) => boolean) {
        const result: INode[] = [];
        const stack: INode[] = parent.firstChild ? [parent.firstChild] : [];
        while (stack.length > 0) {
            const node = stack.pop();
            if (!node) break;
            if (!predicate || predicate(node)) result.push(node);
            if (node.nextSibling) stack.push(node.nextSibling);
            if (NodeUtils.isLinkedListNode(node) && node.firstChild) stack.push(node.firstChild);
        }
        return result;
    }

    static *children(root: INodeLinkedList): Generator<INode> {
        let node = root.firstChild;
        while (node) {
            yield node;
            if (NodeUtils.isLinkedListNode(node)) {
                yield* NodeUtils.children(node);
            }
            node = node.nextSibling;
        }
    }

    static serializeNode(node: INode) {
        const nodes: Serialized[] = [];
        // Iterative for the same reason as `findNode`: the sibling chain is as long as the
        // document is wide, and recursing along it overflowed the stack on a large save.
        const pending: [INode, string | undefined][] = [[node, undefined]];
        for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
            const [current, parentId] = next;
            const serialized: any = Serializer.serializeObject(current);
            if (parentId) serialized["parentId"] = parentId;
            nodes.push(serialized);

            if (current.nextSibling) pending.push([current.nextSibling, parentId]);
            if (NodeUtils.isLinkedListNode(current) && current.firstChild) {
                pending.push([current.firstChild, current.id]);
            }
        }
        return nodes;
    }

    public static async deserializeNode(document: IDocument, nodes: Serialized[]) {
        const nodeMap: Map<string, INodeLinkedList> = new Map();
        nodes.forEach((n) => {
            const node = Serializer.deserializeObject(document, n);
            if (NodeUtils.isLinkedListNode(node)) {
                nodeMap.set(n["id"], node);
            }
            const parentId = (n as any)["parentId"];
            if (!parentId) return;
            if (nodeMap.has(parentId)) {
                nodeMap.get(parentId)!.add(node);
            } else {
                console.warn(`parent not found: ${parentId}`);
            }
        });
        // An empty save (hand-edited, or a write that never finished) has no root to look
        // up: return undefined so the caller opens an empty document instead of throwing.
        return Promise.resolve(nodeMap.get(nodes.at(0)?.["id"]));
    }
}
