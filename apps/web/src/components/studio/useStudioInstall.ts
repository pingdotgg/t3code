import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { StudioAppId } from "@t3tools/contracts/studio";
import { useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

export type StudioInstallState =
  | { readonly status: "installing" }
  | { readonly status: "failed"; readonly message: string | null }
  | { readonly status: "installed"; readonly basePath: string };

/** Installs an app on the environment's server (a download on its first open) and says where it is. */
export function useStudioInstall(
  environmentId: EnvironmentId,
  appId: StudioAppId,
): { readonly state: StudioInstallState; readonly retry: () => void } {
  const messages = useMessages();
  const install = useAtomCommand(serverEnvironment.installStudioApp, { reportFailure: false });
  const [state, setState] = useState<StudioInstallState>({ status: "installing" });
  const run = useStableCallback((signal: AbortSignal, target: EnvironmentId, app: StudioAppId) =>
    install({ environmentId: target, input: { appId: app } }, { signal }).then((result) => {
      if (signal.aborted) return;
      if (result._tag === "Success") {
        setState({ status: "installed", basePath: result.value.basePath });
        return;
      }
      // Not aborted here, so the interruption came from elsewhere (a shared run or the
      // connection); without a failure the spinner would never end and Retry would never show.
      setState({
        status: "failed",
        message: isAtomCommandInterrupted(result)
          ? null
          : (thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? null),
      });
    }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the environment's server to install the app
  useEffect(() => {
    const abort = new AbortController();
    void run(abort.signal, environmentId, appId);
    return () => abort.abort();
  }, [run, environmentId, appId]);

  return {
    state,
    retry: () => {
      setState({ status: "installing" });
      void run(new AbortController().signal, environmentId, appId);
    },
  };
}
