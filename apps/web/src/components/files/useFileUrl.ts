import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { SourceControlDownload } from "@t3tools/client-runtime/source-control-clients";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import { resolveAssetUrl } from "~/assets/assetUrls";

import { assetEnvironment } from "~/state/assets";
import { readPreparedConnection, useEnvironmentScope } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

export type DownloadSource = "workspace" | "source-control";
export type DownloadFile = string | SourceControlDownload;

/** Mints a URL that serves a host file's bytes; null when this connection cannot read files. */
export function useFileUrl(
  environmentId: EnvironmentId | null,
  source: DownloadSource = "workspace",
) {
  const gt = useGT();
  const canReadFiles = useEnvironmentScope(
    environmentId,
    source === "workspace" ? AuthFilesystemReadScope : AuthOrchestrationReadScope,
  );
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  if (!canReadFiles || environmentId === null) return null;
  return async (cwd: string, path: DownloadFile) => {
    const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
    if (!httpBaseUrl) throw new Error(gt`Reconnect to the environment and try again.`);
    const result = await createUrl({
      environmentId,
      input: {
        resource:
          typeof path === "string"
            ? { _tag: "draft-workspace-file", cwd, path, disposition: "attachment" }
            : path.resource,
      },
    });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
    if (!url) throw new Error(gt`The file could not be loaded. Try again.`);
    return url;
  };
}
