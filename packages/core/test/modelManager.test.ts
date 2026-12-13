// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { rs } from "@rstest/core";

import {
    Component,
    FolderNode,
    GroupNode,
    Id,
    type INode,
    type INodeLinkedList,
    InternalClassName,
    type ModelManager,
    type NodeRecord,
    NodeUtils,
    type OnNodeChanged,
    UserData,
    XYZ,
} from "../src";
import { TestDocument } from "../test-utils";

function newNode(name: string, id?: string): INode {
    return {
        id: id ?? Id.generate(),
        name,
        visible: true,
        parentVisible: true,
        parent: undefined,
        previousSibling: undefined,
        nextSibling: undefined,
        userData: new UserData(),
        onPropertyChanged: () => {},
        clearPropertyChanged() {},
        removePropertyChanged: () => {},
        clone: () => ({}) as any,
        dispose() {},
    };
}

function getChildren(node: INode): INode[] {
    const result: INode[] = [];
    let child = (node as any).firstChild;
    while (child) {
        result.push(child);
        child = child.nextSibling;
    }
    return result;
}

describe("ModelManager", () => {
    let doc: TestDocument;
    let modelManager: ModelManager;

    beforeEach(() => {
        doc = new TestDocument();
        modelManager = doc.modelManager;
    });

    describe("constructor", () => {
        test("should initialize with empty components", () => {
            expect(modelManager.components).toHaveLength(0);
        });

        test("should initialize with empty materials collection", () => {
            expect(modelManager.materials).not.toBeNull();
            expect(modelManager.materials).toHaveLength(0);
        });

        test("should initialize with empty node changed observers", () => {
            expect(modelManager["_nodeChangedObservers"].size).toBe(0);
        });
    });

    describe("rootNode", () => {
        test("should return FolderNode when accessed first time", () => {
            const rootNode = modelManager.rootNode;
            expect(rootNode).toBeInstanceOf(FolderNode);
            expect(rootNode.name).toBe(doc.name);
        });

        test("should return same instance on subsequent accesses", () => {
            const rootNode1 = modelManager.rootNode;
            const rootNode2 = modelManager.rootNode;
            expect(rootNode1).toBe(rootNode2);
        });

        test("should set new rootNode", () => {
            const newRoot = new FolderNode({ document: doc, name: "newRoot" });
            modelManager.rootNode = newRoot;
            expect(modelManager.rootNode).toBe(newRoot);
        });

        test("should update document name when rootNode name changes", () => {
            const newRoot = new FolderNode({ document: doc, name: "newRoot" });
            modelManager.rootNode = newRoot;
            newRoot.name = "updatedName";
            expect(doc.name).toBe("updatedName");
        });

        test("should not update if setting same rootNode", () => {
            const rootNode = modelManager.rootNode;
            const initialName = doc.name;
            modelManager.rootNode = rootNode;
            expect(doc.name).toBe(initialName);
        });

        test("should set undefined rootNode to new FolderNode", () => {
            modelManager.rootNode = undefined as any;
            const rootNode = modelManager.rootNode;
            expect(rootNode).toBeInstanceOf(FolderNode);
            expect(rootNode.name).toBe(doc.name);
        });
    });

    describe("currentNode", () => {
        test("should return undefined by default", () => {
            expect(modelManager.currentNode).toBeUndefined();
        });

        test("should set currentNode", () => {
            const node = new FolderNode({ document: doc, name: "current" });
            modelManager.currentNode = node;
            expect(modelManager.currentNode).toBe(node);
        });

        test("should set currentNode to undefined", () => {
            const node = new FolderNode({ document: doc, name: "current" });
            modelManager.currentNode = node;
            modelManager.currentNode = undefined;
            expect(modelManager.currentNode).toBeUndefined();
        });

        test("should refuse a GroupNode as currentNode", () => {
            // A GroupNode is a FolderNode subtype, so the type checker lets it through;
            // nodes added to it would inherit its transform.
            const group = new GroupNode({ document: doc, name: "group" });
            modelManager.currentNode = group;
            expect(modelManager.currentNode).toBeUndefined();
        });
    });

    describe("node observers", () => {
        test("should add and remove node observer", () => {
            const observer: OnNodeChanged = () => {};
            modelManager.addNodeObserver(observer);
            expect(modelManager["_nodeChangedObservers"].has(observer)).toBe(true);

            modelManager.removeNodeObserver(observer);
            expect(modelManager["_nodeChangedObservers"].has(observer)).toBe(false);
        });

        test("should notify node observer when notifyNodeChanged is called", () => {
            let called = false;
            let receivedRecords: any[] = [];
            const observer: OnNodeChanged = (records) => {
                called = true;
                receivedRecords = records;
            };
            modelManager.addNodeObserver(observer);

            const records = [{ node: {} as INode, action: 0 as any }];
            modelManager.notifyNodeChanged(records);

            expect(called).toBe(true);
            expect(receivedRecords).toBe(records);
        });

        test("should notify multiple observers", () => {
            let callCount1 = 0;
            let callCount2 = 0;
            const observer1: OnNodeChanged = () => {
                callCount1++;
            };
            const observer2: OnNodeChanged = () => {
                callCount2++;
            };
            modelManager.addNodeObserver(observer1);
            modelManager.addNodeObserver(observer2);

            const records = [{ node: {} as INode, action: 0 as any }];
            modelManager.notifyNodeChanged(records);

            expect(callCount1).toBe(1);
            expect(callCount2).toBe(1);
        });
    });

    describe("addNode", () => {
        test("should add node to currentNode if set", () => {
            const currentNode = new FolderNode({ document: doc, name: "current" });
            modelManager.addNode(currentNode);
            modelManager.currentNode = currentNode;

            const childNode = newNode("child");
            modelManager.addNode(childNode);

            const children = getChildren(currentNode);
            expect(children).toContain(childNode);
        });

        test("should fall back to the root when currentNode left the tree", () => {
            const folder = new FolderNode({ document: doc, name: "stale" });
            modelManager.addNode(folder);
            modelManager.rootNode.remove(folder);
            modelManager.currentNode = folder;

            const childNode = newNode("child");
            modelManager.addNode(childNode);

            expect(getChildren(modelManager.rootNode)).toContain(childNode);
            expect(modelManager.currentNode).toBe(modelManager.rootNode);
        });

        test("should add node to rootNode if currentNode is not set", () => {
            const childNode = newNode("child");
            modelManager.addNode(childNode);

            const children = getChildren(modelManager.rootNode);
            expect(children).toContain(childNode);
            // The root is a fallback, not a user choice: it must not become the current folder.
            expect(modelManager.currentNode).toBeUndefined();
        });

        test("should add multiple nodes", () => {
            const child1 = newNode("child1");
            const child2 = newNode("child2");
            modelManager.addNode([child1, child2]);

            const children = getChildren(modelManager.rootNode);
            expect(children).toContain(child1);
            expect(children).toContain(child2);
        });
    });

    describe("currentNode lifecycle", () => {
        test("should reset to the root when the current folder is removed", () => {
            const folder = new FolderNode({ document: doc, name: "folder" });
            modelManager.addNode(folder);
            modelManager.currentNode = folder;

            modelManager.rootNode.remove(folder);

            expect(modelManager.currentNode).toBe(modelManager.rootNode);
        });

        test("should reset to the root when an ancestor of the current folder is removed", () => {
            const outer = new FolderNode({ document: doc, name: "outer" });
            modelManager.addNode(outer);
            const inner = new FolderNode({ document: doc, name: "inner" });
            outer.add(inner);
            modelManager.currentNode = inner;

            modelManager.rootNode.remove(outer);

            expect(modelManager.currentNode).toBe(modelManager.rootNode);
        });

        test("should reset to the root when the current folder is transferred out", () => {
            const folder = new FolderNode({ document: doc, name: "folder" });
            modelManager.addNode(folder);
            modelManager.currentNode = folder;

            modelManager.rootNode.transfer(folder);

            expect(modelManager.currentNode).toBe(modelManager.rootNode);
        });

        test("should keep creating nodes after an undone folder is disposed by the history", () => {
            // The record of an undone add is disposed as soon as a new record clears the redo
            // stack, which nulls the folder's document — adding through it used to throw.
            const folder = new FolderNode({ document: doc, name: "folder" });
            modelManager.addNode(folder);
            modelManager.currentNode = folder;
            doc.history.undo();
            expect(modelManager.currentNode).toBe(modelManager.rootNode);

            const child = new FolderNode({ document: doc, name: "child" });
            modelManager.addNode(child);

            expect(getChildren(modelManager.rootNode)).toContain(child);
        });
    });

    describe("findNode", () => {
        test("should return undefined when rootNode is not initialized", () => {
            modelManager["_rootNode"] = undefined;
            const result = modelManager.findNode(() => true);
            expect(result).toBeUndefined();
        });

        test("should find node by predicate", () => {
            const parent = new FolderNode({ document: doc, name: "parent" });
            const targetNode = newNode("target");
            parent.add(targetNode);
            modelManager.rootNode = parent;

            const found = modelManager.findNode((node) => node.name === "target");
            expect(found).toBe(targetNode);
        });

        test("should return undefined when node not found", () => {
            const parent = new FolderNode({ document: doc, name: "parent" });
            modelManager.rootNode = parent;

            const found = modelManager.findNode((node) => node.name === "nonexistent");
            expect(found).toBeUndefined();
        });

        test("should search in nested children", () => {
            const parent = new FolderNode({ document: doc, name: "parent" });
            const child = new FolderNode({ document: doc, name: "child" });
            const targetNode = newNode("target");
            child.add(targetNode);
            parent.add(child);
            modelManager.rootNode = parent;

            const found = modelManager.findNode((node) => node.name === "target");
            expect(found).toBe(targetNode);
        });
    });

    describe("findNodes", () => {
        test("should return empty array when rootNode is not initialized", () => {
            modelManager["_rootNode"] = undefined;
            const result = modelManager.findNodes();
            expect(result).toEqual([]);
        });

        test("should return all nodes when no predicate", () => {
            const parent = new FolderNode({ document: doc, name: "parent" });
            const child1 = newNode("child1");
            const child2 = newNode("child2");
            parent.add([child1, child2]);
            modelManager.rootNode = parent;

            const nodes = modelManager.findNodes();
            expect(nodes).toHaveLength(2);
        });

        test("should filter nodes by predicate", () => {
            const parent = new FolderNode({ document: doc, name: "parent" });
            const special1 = newNode("special1");
            const special2 = newNode("special2");
            const normal = newNode("normal");
            parent.add([special1, special2, normal]);
            modelManager.rootNode = parent;

            const specialNodes = modelManager.findNodes((node) => node.name.includes("special"));
            expect(specialNodes).toHaveLength(2);
            expect(specialNodes).toContain(special1);
            expect(specialNodes).toContain(special2);
        });

        test("should search in nested children", () => {
            const parent = new FolderNode({ document: doc, name: "parent" });
            const child = new FolderNode({ document: doc, name: "child" });
            const nestedNode = newNode("nested");
            child.add(nestedNode);
            parent.add(child);
            modelManager.rootNode = parent;

            const nodes = modelManager.findNodes();
            expect(nodes).toHaveLength(2);
        });
    });

    describe("findNodeDeep", () => {
        test("finds a node that a Component holds outside the document tree", () => {
            const node = newNode("component-node");
            const component = new Component({
                name: "component",
                nodes: [node as never],
                origin: XYZ.zero,
            });
            modelManager.components.push(component);

            expect(modelManager.findNode((x) => x.id === node.id)).toBeUndefined();
            expect(modelManager.findNodeDeep((x) => x.id === node.id)).toBe(node);
            expect(modelManager.findNodesDeep((x) => x.id === node.id)).toEqual([node]);
        });

        test("descends into a component member's own child list", () => {
            const parentNode = new FolderNode({ document: doc, name: "inside-component" });
            const child = newNode("consumed-tool");
            parentNode.add(child);
            const component = new Component({
                name: "component",
                nodes: [parentNode as never],
                origin: XYZ.zero,
            });
            modelManager.components.push(component);

            expect(modelManager.findNodeDeep((x) => x.id === child.id)).toBe(child);
            expect(modelManager.findNodesDeep((x) => x.id === child.id)).toEqual([child]);
        });
    });

    describe("findNodeById", () => {
        test("finds nodes in the tree and nodes a Component definition holds", () => {
            const inTree = new FolderNode({ document: doc, name: "in-tree" });
            modelManager.addNode(inTree);
            const inComponent = newNode("in-component");
            modelManager.components.push(
                new Component({ name: "component", nodes: [inComponent as never], origin: XYZ.zero }),
            );

            expect(modelManager.findNodeById(inTree.id)).toBe(inTree);
            // The index answers what `findNodeDeep` reaches, not just the document tree.
            expect(modelManager.findNodeById(inComponent.id)).toBe(inComponent);
            expect(modelManager.findNodeById("missing")).toBeUndefined();
        });

        test("sees a node added to a folder that is not in the tree yet", () => {
            // An import fills its folder while that folder is still detached, and the nodes in
            // it have to answer by id before the folder lands: an imported part's repeats are
            // `BodyInstanceNode`s, and each resolves its source this way as it is displayed.
            const folder = new FolderNode({ document: doc, name: "detached" });
            const child = new FolderNode({ document: doc, name: "child" });
            folder.add(child);

            expect(modelManager.findNodeById(child.id)).toBe(child);
        });

        test("sees a node added after the index was built", () => {
            expect(modelManager.findNodeById("missing")).toBeUndefined();

            const node = new FolderNode({ document: doc, name: "late" });
            modelManager.addNode(node);

            expect(modelManager.findNodeById(node.id)).toBe(node);
        });

        test("sees a Component definition filled after the index was built", () => {
            expect(modelManager.findNodeById("missing")).toBeUndefined();

            const member = newNode("member");
            modelManager.components.push(
                new Component({ name: "component", nodes: [member as never], origin: XYZ.zero }),
            );

            expect(modelManager.findNodeById(member.id)).toBe(member);
        });

        test("forgets the members of a Component that leaves", () => {
            const member = newNode("member");
            const component = new Component({
                name: "component",
                nodes: [member as never],
                origin: XYZ.zero,
            });
            modelManager.components.push(component);
            expect(modelManager.findNodeById(member.id)).toBe(member);

            modelManager.components.remove(component);

            expect(modelManager.findNodeById(member.id)).toBeUndefined();
        });

        test("drops a removed subtree and restores it on undo", () => {
            const folder = new FolderNode({ document: doc, name: "folder" });
            const child = new FolderNode({ document: doc, name: "child" });
            folder.add(child);
            modelManager.addNode(folder);
            expect(modelManager.findNodeById(child.id)).toBe(child);

            modelManager.rootNode.remove(folder);
            expect(modelManager.findNodeById(folder.id)).toBeUndefined();
            expect(modelManager.findNodeById(child.id)).toBeUndefined();

            doc.history.undo();
            expect(modelManager.findNodeById(folder.id)).toBe(folder);
            expect(modelManager.findNodeById(child.id)).toBe(child);
        });

        test("keeps a node that is retargeted by a move", () => {
            const from = new FolderNode({ document: doc, name: "from" });
            const to = new FolderNode({ document: doc, name: "to" });
            const node = new FolderNode({ document: doc, name: "moving" });
            modelManager.addNode([from, to]);
            from.add(node);
            expect(modelManager.findNodeById(node.id)).toBe(node);

            from.move(node, to);
            expect(modelManager.findNodeById(node.id)).toBe(node);
            expect(node.parent).toBe(to);
        });

        test("stops handing out a node that was disposed without a remove record", () => {
            const node = new FolderNode({ document: doc, name: "doomed" });
            modelManager.addNode(node);
            expect(modelManager.findNodeById(node.id)).toBe(node);

            // A history record can release a node it owns without a structural notification.
            node.dispose();

            expect(modelManager.findNodeById(node.id)).toBeUndefined();
        });

        test("keeps a node whose ownership was transferred", () => {
            const node = new FolderNode({ document: doc, name: "transferred" });
            modelManager.addNode(node);
            expect(modelManager.findNodeById(node.id)).toBe(node);

            // A transfer takes the node out of the tree in the same breath as it lands it in a
            // Component definition, so the id must stay resolvable.
            modelManager.rootNode.transfer(node);

            expect(node.parent).toBeUndefined();
            expect(modelManager.findNodeById(node.id)).toBe(node);
        });

        test("forgets the old tree when the root is replaced", () => {
            const node = new FolderNode({ document: doc, name: "old" });
            modelManager.addNode(node);
            expect(modelManager.findNodeById(node.id)).toBe(node);

            modelManager.rootNode = new FolderNode({ document: doc, name: "fresh" });

            expect(modelManager.findNodeById(node.id)).toBeUndefined();
        });
    });

    describe("serialize", () => {
        test("should serialize components, nodes, and materials", () => {
            const childNode = new FolderNode({ document: doc, name: "child" });
            modelManager.addNode(childNode);

            const serialized = modelManager.serialize();

            expect(serialized.components).not.toBeNull();
            expect(serialized.nodes).not.toBeNull();
            expect(serialized.materials).not.toBeNull();
        });

        test("should serialize rootNode", () => {
            const serialized = modelManager.serialize();
            expect(serialized.nodes).not.toBeNull();
        });
    });

    describe("deserialize", () => {
        test("should deserialize components, materials, and nodes", async () => {
            const data = {
                components: [],
                nodes: [
                    { [InternalClassName]: "FolderNode", properties: { name: "root", id: Id.generate() } },
                ],
                materials: [],
            };

            await modelManager.deserialize(data);

            expect(modelManager.components).toHaveLength(0);
            expect(modelManager.materials).toHaveLength(0);
            expect(modelManager.rootNode).not.toBeNull();
        });

        test("notifies once with the fully attached root after deserialize", async () => {
            const rootId = Id.generate();
            const childId = Id.generate();
            const data = {
                components: [],
                nodes: [
                    { [InternalClassName]: "FolderNode", name: "root", id: rootId },
                    { [InternalClassName]: "FolderNode", name: "child", id: childId, parentId: rootId },
                ],
                materials: [],
            };
            const calls: NodeRecord[][] = [];
            let childVisibleAtNotify = false;
            modelManager.addNodeObserver((records) => {
                calls.push(records);
                childVisibleAtNotify = modelManager.findNode((n) => n.id === childId) !== undefined;
            });

            await modelManager.deserialize(data);

            expect(calls.length).toBe(1);
            expect(calls[0][0].node).toBe(modelManager.rootNode);
            expect(childVisibleAtNotify).toBe(true);
        });

        test("should wrap a non-folder root instead of dropping the tree", async () => {
            const bare = newNode("bare") as unknown as INodeLinkedList;
            const deserializeNode = rs.spyOn(NodeUtils, "deserializeNode").mockResolvedValue(bare);
            const warn = rs.spyOn(console, "warn").mockImplementation(() => {});
            try {
                await modelManager.deserialize({ components: [], nodes: [], materials: [] });

                expect(modelManager.rootNode).toBeInstanceOf(FolderNode);
                expect(modelManager.rootNode.firstChild).toBe(bare);
                expect(bare.parent).toBe(modelManager.rootNode);
                expect(warn).toHaveBeenCalledWith(expect.stringContaining(bare.id));
            } finally {
                deserializeNode.mockRestore();
                warn.mockRestore();
            }
        });

        test("should open an empty document when the saved nodes are empty", async () => {
            await modelManager.deserialize({ components: [], nodes: [], materials: [] });

            expect(modelManager.rootNode).toBeInstanceOf(FolderNode);
            expect(modelManager.rootNode.count).toBe(0);
        });
    });

    describe("dispose", () => {
        test("should clear node changed observers", () => {
            const observer: OnNodeChanged = () => {};
            modelManager.addNodeObserver(observer);
            modelManager.dispose();
            expect(modelManager["_nodeChangedObservers"].size).toBe(0);
        });

        test("should remove material collection changed handler", () => {
            modelManager.materials.push({ dispose: () => {} } as any);
            expect(modelManager.materials).toHaveLength(1);
            modelManager.dispose();
            expect(modelManager.materials).toHaveLength(0);
        });

        test("should set rootNode to undefined", () => {
            modelManager.dispose();
            expect(modelManager["_rootNode"]).toBeUndefined();
        });

        test("should set currentNode to undefined", () => {
            modelManager.currentNode = new FolderNode({ document: doc, name: "current" });
            modelManager.dispose();
            expect(modelManager.currentNode).toBeUndefined();
        });
    });
});
