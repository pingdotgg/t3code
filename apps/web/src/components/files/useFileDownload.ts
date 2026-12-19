import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMessages, useGT } from "gt-react";

import { useFileDownloadUrl } from "~/assets/assetUrls";

import { downloadMedia } from "../media/mediaContent";
import { toastManager } from "../ui/toast";

export function useFileDownload(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const gt = useGT();
  const createUrl = useFileDownloadUrl(environmentId);
  if (createUrl === null) return null;
  return (cwd: string, filePath: string | Promise<string>) => {
    // The whole file is read into memory before the browser saves it, so show that work is running.
    const progressToast = toastManager.add({
      type: "loading",
      title: gt`Preparing file download…`,
    });
    void (async () => {
      const path = await filePath;
      await downloadMedia(await createUrl(cwd, path), path.split(/[\\/]/).at(-1) || path);
      toastManager.close(progressToast);
    })().catch((cause: unknown) =>
      // Same id: updates the pending toast, or shows the error again if it was dismissed.
      toastManager.add({
        id: progressToast,
        type: "error",
        title: gt`Could not download file`,
        description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
      }),
    );
  };
}
