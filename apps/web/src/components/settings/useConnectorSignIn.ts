import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ConnectorId } from "@t3tools/contracts/connectors";
import * as Cause from "effect/Cause";
import { msg } from "gt-react";
import { useRef, useState } from "react";

import { ensureLocalApi } from "~/localApi";
import { connectorEnvironment } from "~/state/connectors";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { m } from "~/t4/messages";
import { toastManager } from "../ui/toast";

/** An MCP server to sign in to on its own page. */
export interface OAuthSignInTarget {
  readonly connectorId?: ConnectorId;
  readonly name: string;
  readonly url: string;
}

export type ConnectorSignInState =
  | { readonly status: "idle" }
  | { readonly status: "starting"; readonly service: string }
  | { readonly status: "waiting"; readonly service: string; readonly authUrl: string };

export const connectorFailureMessage = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
};

/** Opens a service's consent screen and waits for the server to finish the sign-in. */
export function useConnectorSignIn(environmentId: EnvironmentId, onConnected?: () => void) {
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const startGoogle = useAtomCommand(connectorEnvironment.startGoogleSignIn, {
    reportFailure: false,
  });
  const startOAuth = useAtomCommand(connectorEnvironment.startOAuthSignIn, {
    reportFailure: false,
  });
  const waitForSignIn = useAtomCommand(connectorEnvironment.waitForSignIn, {
    reportFailure: false,
  });
  const [state, setState] = useState<ConnectorSignInState>({ status: "idle" });
  // Bumped by cancel, so a sign-in that settles afterwards leaves the page alone.
  const attempt = useRef(0);

  /** Resolves with why the sign-in could not start, or null once the service's page is open. */
  const start = async (target: "google" | OAuthSignInTarget): Promise<string | null> => {
    if (httpBaseUrl === null) return m(msg("T3 Code is not connected to this machine."));
    const service = target === "google" ? "Google" : target.name;
    const mine = ++attempt.current;
    setState({ status: "starting", service });
    const started =
      target === "google"
        ? await startGoogle({ environmentId, input: { httpBaseUrl } })
        : await startOAuth({ environmentId, input: { ...target, httpBaseUrl } });
    if (attempt.current !== mine) return null;
    if (started._tag !== "Success") {
      setState({ status: "idle" });
      return connectorFailureMessage(started.cause);
    }
    setState({ status: "waiting", service, authUrl: started.value.authUrl });
    void ensureLocalApi()
      .shell.openExternal(started.value.authUrl)
      .catch(() => undefined);
    void waitForSignIn({ environmentId, input: { state: started.value.state } }).then(
      (finished) => {
        if (attempt.current !== mine) return;
        setState({ status: "idle" });
        if (finished._tag === "Success") {
          toastManager.add({
            type: "success",
            title: m(msg`${{ name: finished.value.name }} connected`),
          });
          onConnected?.();
        } else {
          toastManager.add({
            type: "error",
            title: m(msg`${{ service }} not connected`),
            description: connectorFailureMessage(finished.cause),
          });
        }
      },
    );
    return null;
  };

  const cancel = () => {
    attempt.current += 1;
    setState({ status: "idle" });
  };

  return {
    status: state.status,
    service: state.status === "idle" ? "" : state.service,
    authUrl: state.status === "waiting" ? state.authUrl : "",
    start,
    cancel,
  };
}
