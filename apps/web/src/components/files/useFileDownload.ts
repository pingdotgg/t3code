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
  return (cwd: string, filePath: string | Promise<string>) => {
    // The whole file is read into memory before the browser saves it, so show that work is running.
    const progressToast = toastManager.add({
      type: "loading",
      title: gt("Preparing file download…"),
    });
    void (async () => {
      const path = await filePath;
      const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
      if (!httpBaseUrl) throw new Error(gt("Reconnect to the environment and try again."));
      const result = await createUrl({
        environmentId,
        input: { resource: { _tag: "draft-workspace-file", cwd, path, disposition: "attachment" } },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
      if (!url) throw new Error(gt("The file could not be loaded. Try again."));
      await downloadMedia(url, path.split(/[\\/]/).at(-1) || path);
      toastManager.close(progressToast);
    })().catch((cause: unknown) =>
      // Same id: updates the pending toast, or shows the error again if it was dismissed.
      toastManager.add({
        id: progressToast,
        type: "error",
        title: gt("Could not download file"),
        description: thrownErrorMessage(cause, m) ?? gt("Please try again."),
      }),
    );
  };
}
