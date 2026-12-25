import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { resolveAssetUrl } from "~/assets/assetUrls";
import { m } from "~/i18n/messages";
import { assetEnvironment } from "~/state/assets";
import { readPreparedConnection, useEnvironmentScope } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import { downloadMedia } from "../media/mediaContent";
import { toastManager } from "../ui/toast";

export function useFileDownload(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  if (!canReadFiles || environmentId === null) return null;
  const fileUrl = async (cwd: string, path: string) => {
    const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
    if (!httpBaseUrl) throw new Error(gt("Reconnect to the environment and try again."));
    const result = await createUrl({
      environmentId,
      input: { resource: { _tag: "draft-workspace-file", cwd, path, disposition: "attachment" } },
    });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
    if (!url) throw new Error(gt("The file could not be loaded. Try again."));
    return url;
  };
  return (cwd: string, filePath: string | Promise<string> | readonly string[]) => {
    const files = [filePath].flat();
    const count = files.length;
    const failed: string[] = [];
    let progressToast: string | undefined;
    const timer = setTimeout(() => {
      progressToast = toastManager.add({
        type: "loading",
        title:
          count > 1
            ? gt(
                "{count, plural, one {Downloading {count} file…} other {Downloading {count} files…}}",
                { count },
              )
            : gt("Preparing file download…"),
      });
    }, 300);
    return (async () => {
      let error: unknown;
      for (const [index, file] of files.entries()) {
        // Browsers drop downloads that start back to back.
        if (index > 0) await new Promise((resolve) => setTimeout(resolve, 100));
        const path = await file;
        const name = path.split(/[\\/]/).at(-1) || path;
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
              ? gt("Could not download {name}", {
                  name: failed.slice(0, 3).join(", ") + (failed.length > 3 ? "…" : ""),
                })
              : gt("Could not download file"),
          description: thrownErrorMessage(cause, m) ?? gt("Please try again."),
        }),
      );
  };
}
