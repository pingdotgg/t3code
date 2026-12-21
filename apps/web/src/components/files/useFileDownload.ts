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
    let progressToast: string | undefined;
    const timer = setTimeout(() => {
      progressToast = toastManager.add({
        type: "loading",
        title: gt`Preparing file download…`,
      });
    }, 300);
    void (async () => {
      const path = await filePath;
      await downloadMedia(await createUrl(cwd, path), path.split(/[\\/]/).at(-1) || path);
      if (progressToast !== undefined) toastManager.close(progressToast);
    })()
      .finally(() => clearTimeout(timer))
      .catch((cause: unknown) =>
        toastManager.add({
          id: progressToast,
          type: "error",
          title: gt`Could not download file`,
          description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
        }),
      );
  };
}
