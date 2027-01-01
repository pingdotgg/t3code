import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, part, plural, useGT, useMessages } from "gt-react";

import { readHostEnvironmentId } from "~/state/primaryEnvironment";

import { downloadMedia } from "../media/mediaContent";
import { toastManager } from "../ui/toast";
import { type DownloadFile, type DownloadSource, useFileUrl } from "./useFileUrl";

export function useFileDownload(
  environmentId: EnvironmentId | null,
  source: DownloadSource = "workspace",
) {
  const m = useMessages();
  const gt = useGT();
  const fileUrl = useFileUrl(environmentId, source);
  if (fileUrl === null) return null;
  return (cwd: string, filePath: DownloadFile | Promise<string> | readonly string[]) => {
    const files = [filePath].flat();
    const count = files.length;
    const failed: string[] = [];
    let progressToast: string | undefined;
    const showProgress = () => {
      progressToast = toastManager.add({
        type: "loading",
        title:
          count > 1
            ? gt`${plural({ count }, { one: part`Downloading ${{ count }} file…`, other: part`Downloading ${{ count }} files…` })}`
            : m(msg("Downloading file…")),
      });
    };
    // A file on this computer is usually done before a toast could be read.
    const isLocal = environmentId !== null && environmentId === readHostEnvironmentId();
    const timer = isLocal ? setTimeout(showProgress, 300) : undefined;
    if (!isLocal) showProgress();
    return (async () => {
      let error: unknown;
      for (const [index, file] of files.entries()) {
        // Browsers drop downloads that start back to back.
        if (index > 0) await new Promise((resolve) => setTimeout(resolve, 100));
        const path = await file;
        const name = typeof path === "string" ? path.split(/[\\/]/).at(-1) || path : path.name;
        try {
          await downloadMedia(await fileUrl(cwd, path), name);
        } catch (cause) {
          if (failed.length === 0) error = cause;
          failed.push(name);
        }
      }
      if (failed.length > 0) throw error;
      if (progressToast !== undefined) toastManager.close(progressToast);
    })()
      .finally(() => clearTimeout(timer))
      .catch((cause: unknown) =>
        toastManager.add({
          id: progressToast,
          type: "error",
          title:
            count > 1
              ? gt`Could not download ${{ name: failed.slice(0, 3).join(", ") + (failed.length > 3 ? "…" : "") }}`
              : gt`Could not download file`,
          description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
        }),
      );
  };
}
