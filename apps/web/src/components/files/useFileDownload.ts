import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";

import { readHostEnvironmentId } from "~/state/primaryEnvironment";

import { downloadMedia } from "../media/mediaContent";
import { toastManager } from "../ui/toast";
import { useFileUrl } from "./useFileUrl";

export function useFileDownload(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const gt = useGT();
  const fileUrl = useFileUrl(environmentId);
  if (fileUrl === null) return null;
  return (cwd: string, filePath: string | Promise<string>) => {
    let progressToast: string | undefined;
    const showProgress = () => {
      progressToast = toastManager.add({ type: "loading", title: gt`Downloading file…` });
    };
    // A file on this computer is usually done before a toast could be read.
    const isLocal = environmentId !== null && environmentId === readHostEnvironmentId();
    const timer = isLocal ? setTimeout(showProgress, 300) : undefined;
    if (!isLocal) showProgress();
    return Promise.resolve(filePath)
      .then(async (path) => {
        const name = path.split(/[\\/]/).at(-1) || path;
        await downloadMedia(await fileUrl(cwd, path), name);
        if (progressToast !== undefined) toastManager.close(progressToast);
      })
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
