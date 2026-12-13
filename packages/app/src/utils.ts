// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { CAMERA_FLY_DURATION, I18n, type IApplication, PubSub, Transaction } from "@chili3d/core";

export async function importFiles(application: IApplication, files: File[] | FileList) {
    const document = application.activeView?.document ?? (await application.newDocument("Untitled"));
    PubSub.default.pub(
        "showPermanent",
        async () => {
            await Transaction.executeAsync(document, "import model", async () => {
                await document.application.dataExchange.import(document, files);
            });
            // Frame the selection or the whole scene — not whatever an editing session
            // owns, which is what "auto" would pick while a body or sketch is open.
            document.application.activeView?.cameraController.fitContent({
                duration: CAMERA_FLY_DURATION,
                scope: "selection",
            });
        },
        "toast.excuting{0}",
        I18n.translate("command.file.import"),
    );
}
