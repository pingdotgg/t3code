import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope, type EnvironmentId } from "@t3tools/contracts";
import { useMessages, useGT } from "gt-react";
import { useRef } from "react";

import { resolveAssetUrl } from "~/assets/assetUrls";

import { assetEnvironment } from "~/state/assets";
import { readPreparedConnection, useEnvironmentScope } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import { downloadMedia } from "../media/mediaContent";
import { toastManager } from "../ui/toast";

export function useFileDownload(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const gt = useGT();
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  if (!canReadFiles || environmentId === null) return null;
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
      const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
      if (!httpBaseUrl) throw new Error(gt`Reconnect to the environment and try again.`);
      const result = await createUrl({
        environmentId,
        input: { resource: { _tag: "draft-workspace-file", cwd, path, disposition: "attachment" } },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
      if (!url) throw new Error(gt`The file could not be loaded. Try again.`);
      await downloadMedia(url, path.split(/[\\/]/).at(-1) || path);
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

/**
 * Chromium hands other apps a file for a drag that names its URL in `DownloadURL`. The URL has to
 * exist when the drag starts, so it is minted on the press that may become one.
 */
export function useFileDragDownloadUrl(environmentId: EnvironmentId | null, cwd: string) {
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const prepared = useRef<{ path: string; url: string | null } | null>(null);
  if (!canReadFiles || environmentId === null) return null;
  return {
    prepare(path: string) {
      const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
      const name = path.split("/").at(-1) ?? "";
      // `DownloadURL` is "type:name:url", so a name with a colon cannot be written.
      if (!httpBaseUrl || name.length === 0 || name.includes(":")) return;
      const entry: { path: string; url: string | null } = { path, url: null };
      prepared.current = entry;
      void createUrl({
        environmentId,
        input: { resource: { _tag: "draft-workspace-file", cwd, path, disposition: "attachment" } },
      }).then((result) => {
        if (result._tag === "Failure") return;
        const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
        if (url) {
          entry.url = `application/octet-stream:${name}:${new URL(url, window.location.href).href}`;
        }
      });
    },
    downloadUrl: (path: string) => (prepared.current?.path === path ? prepared.current.url : null),
  };
}
