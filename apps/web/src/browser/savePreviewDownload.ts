import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type PreviewStreamDownload,
  previewStreamFileUrl,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type M, msg } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { readPreviewTransferAccess } from "~/state/previewStream";

export async function savePreviewDownload(
  environmentId: EnvironmentId,
  download: Pick<PreviewStreamDownload, "fileName" | "path">,
  m: M,
): Promise<void> {
  try {
    const access = await readPreviewTransferAccess(environmentId);
    const anchor = document.createElement("a");
    anchor.href = previewStreamFileUrl(access, download);
    anchor.download = download.fileName;
    anchor.click();
  } catch (cause) {
    toastManager.add({
      type: "error",
      title: m(msg`Could not download ${{ name: download.fileName }}`),
      description: thrownErrorMessage(cause, m) ?? undefined,
    });
  }
}
