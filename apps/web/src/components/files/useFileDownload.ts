import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { resolveAssetUrl } from "~/assets/assetUrls";
import { m } from "~/i18n/messages";
import { formatBytes } from "~/lib/formatBytes";
import { assetEnvironment } from "~/state/assets";
import { readPreparedConnection, useEnvironmentScope } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import { downloadMedia, type MediaReadProgress } from "../media/mediaContent";
import { toastManager } from "../ui/toast";

const PROGRESS_TOAST_DELAY_MS = 750;
const PROGRESS_UPDATE_INTERVAL_MS = 250;

export function useFileDownload(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  if (!canReadFiles || environmentId === null) return null;

  const describeProgress = ({ loaded, total }: MediaReadProgress) =>
    // Compressed responses report the encoded length, so the decoded byte count can pass it.
    total !== null && loaded <= total
      ? gt`${{ loaded: formatBytes(loaded) }} of ${{ total: formatBytes(total) }} (${{ percent: Math.floor((loaded / total) * 100) }}%)`
      : gt`${{ loaded: formatBytes(loaded) }} received`;

  return (cwd: string, filePath: string | Promise<string>) => {
    const cancel = new AbortController();
    let toastId: ReturnType<typeof toastManager.add> | null = null;
    let showTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshTimer: ReturnType<typeof setInterval> | undefined;
    let progress: MediaReadProgress | null = null;

    const finish = () => {
      clearTimeout(showTimer);
      clearInterval(refreshTimer);
      if (toastId !== null) toastManager.close(toastId);
    };
    const showProgress = (name: string) => {
      let shown = progress && describeProgress(progress);
      const id = toastManager.add({
        type: "loading",
        title: gt`Downloading ${{ name }}`,
        description: shown,
        timeout: 0,
        actionProps: {
          children: gt`Cancel`,
          onClick: () => {
            cancel.abort();
            finish();
          },
        },
        data: { hideCopyButton: true },
      });
      toastId = id;
      refreshTimer = setInterval(() => {
        const next = progress && describeProgress(progress);
        if (next === shown) return;
        shown = next;
        toastManager.update(id, { description: next });
      }, PROGRESS_UPDATE_INTERVAL_MS);
    };

    void (async () => {
      const path = await filePath;
      const name = path.split(/[\\/]/).at(-1) || path;
      showTimer = setTimeout(() => showProgress(name), PROGRESS_TOAST_DELAY_MS);
      const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
      if (!httpBaseUrl) throw new Error(gt`Reconnect to the environment and try again.`);
      const result = await createUrl({
        environmentId,
        input: { resource: { _tag: "draft-workspace-file", cwd, path, disposition: "attachment" } },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
      if (!url) throw new Error(gt`The file could not be loaded. Try again.`);
      await downloadMedia(url, name, {
        signal: cancel.signal,
        onProgress: (next) => {
          progress = next;
        },
      });
      finish();
    })().catch((cause: unknown) => {
      finish();
      if (cancel.signal.aborted) return;
      toastManager.add({
        type: "error",
        title: gt`Could not download file`,
        description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
      });
    });
  };
}
