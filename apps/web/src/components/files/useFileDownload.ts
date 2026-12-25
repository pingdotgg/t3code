import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type M, msg, part, plural, useGT, useMessages } from "gt-react";

import { readHostEnvironmentId } from "~/state/primaryEnvironment";

import { downloadMedia } from "../media/mediaContent";
import { toastManager } from "../ui/toast";
import { useFileUrl } from "./useFileUrl";

// Pause briefly between successive anchor downloads so browsers do not drop back-to-back triggers.
const MULTI_DOWNLOAD_SPACING_MS = 100;

async function downloadAllFiles(
  cwd: string,
  filePaths: readonly string[],
  fileUrl: (cwd: string, path: string) => Promise<string>,
): Promise<{ failed: number; firstError: unknown }> {
  let failed = 0;
  let firstError: unknown;
  for (let index = 0; index < filePaths.length; index++) {
    const path = filePaths[index]!;
    try {
      await downloadMedia(await fileUrl(cwd, path), path.split(/[\\/]/).at(-1) || path);
      if (index + 1 < filePaths.length) {
        await new Promise((resolve) => setTimeout(resolve, MULTI_DOWNLOAD_SPACING_MS));
      }
    } catch (cause) {
      if (failed === 0) firstError = cause;
      failed += 1;
    }
  }
  return { failed, firstError };
}

function downloadErrorTitle(failed: number, total: number, m: M): string {
  if (total <= 1) return m(msg("Could not download file"));
  if (failed === total) {
    return m(
      msg`${plural(
        { count: failed },
        {
          one: part`Could not download ${{ count: failed }} file`,
          other: part`Could not download ${{ count: failed }} files`,
        },
      )}`,
    );
  }
  return m(
    msg`${plural(
      { count: total },
      {
        one: part`Could not download ${{ failed }} of ${{ count: total }} file`,
        other: part`Could not download ${{ failed }} of ${{ count: total }} files`,
      },
    )}`,
  );
}

export function useFileDownload(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const gt = useGT();
  const fileUrl = useFileUrl(environmentId);
  if (fileUrl === null) return null;
  return (cwd: string, filePath: string | Promise<string> | readonly string[]) => {
    const batchPaths: readonly string[] | null = Array.isArray(filePath) ? filePath : null;
    if (batchPaths !== null && batchPaths.length === 0) return;
    const count = batchPaths !== null ? batchPaths.length : 1;
    let progressToast: string | undefined;
    const showProgress = () => {
      progressToast = toastManager.add({
        type: "loading",
        title:
          count === 1
            ? m(msg("Downloading file…"))
            : gt`${plural(
                { count },
                {
                  one: part`Downloading ${{ count }} file…`,
                  other: part`Downloading ${{ count }} files…`,
                },
              )}`,
      });
    };
    // A file on this computer is usually done before a toast could be read.
    const isLocal = environmentId !== null && environmentId === readHostEnvironmentId();
    const timer = isLocal ? setTimeout(showProgress, 300) : undefined;
    if (!isLocal) showProgress();
    void (async () => {
      const paths = batchPaths ?? [await (filePath as string | Promise<string>)];
      const { failed, firstError } = await downloadAllFiles(cwd, paths, fileUrl);
      if (failed > 0) {
        toastManager.add({
          id: progressToast,
          type: "error",
          title: downloadErrorTitle(failed, paths.length, m),
          description: thrownErrorMessage(firstError, m) ?? gt`Please try again.`,
        });
        return;
      }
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
