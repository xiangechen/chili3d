// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    command,
    EditableShapeNode,
    type IApplication,
    type ICommand,
    type IDocument,
    type INode,
    type Material,
    Plane,
    XYZ,
} from "@chili3d/core";

export abstract class PerformanceTestCommand implements ICommand {
    protected size = 10;
    protected gap = 1;
    protected rowCols = 40;

    async execute(app: IApplication): Promise<void> {
        const document = await app.newDocument("OCC Performace Test");

        const nodes = [];
        const start = performance.now();
        const distance = this.gap + this.size;
        for (let x = 0; x < this.rowCols; x++) {
            for (let y = 0; y < this.rowCols; y++) {
                for (let z = 0; z < this.rowCols; z++) {
                    const position = XYZ.zero
                        .add(XYZ.unitX.multiply(x * distance))
                        .add(XYZ.unitY.multiply(y * distance))
                        .add(XYZ.unitZ.multiply(z * distance));
                    nodes.push(this.createNode(document, document.modelManager.materials.at(0)!, position));
                }
            }
        }
        document.modelManager.addNode(nodes);
        document.visual.update();
        const created = performance.now() - start;
        // The batch is meshed in the frame `update` asks for. A dialog raised here would stop the
        // main thread before that frame runs, so the meshing — and the status bar's progress with
        // it — would only start once the dialog is dismissed.
        await app.activeView?.whenReady();
        const meshed = performance.now() - start - created;
        alert(
            `Create ${this.rowCols * this.rowCols * this.rowCols} shapes, Time: ${created.toFixed(0)} ms, Mesh + draw: ${meshed.toFixed(0)} ms`,
        );
    }

    protected abstract createNode(document: IDocument, material: Material, position: XYZ): INode;
}

@command({
    key: "test.performance",
    icon: "icon-performance",
})
export class OccPerformanceTestCommand extends PerformanceTestCommand {
    private index = 1;
    shapes: any[] = [];

    protected override createNode(document: IDocument, material: Material, position: XYZ) {
        const plane = Plane.XY.translateTo(position);
        const box = shapeFactory.box(
            plane,
            this.size * Math.random(),
            this.size * Math.random(),
            this.size * Math.random(),
        ).value;
        return new EditableShapeNode({
            document,
            name: `box ${this.index++}`,
            shape: box,
            materialId: material.id,
        });
    }
}
