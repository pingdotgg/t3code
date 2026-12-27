import { useAtomValue } from "@effect/atom-react";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  type ConnectMcpApprovalCall,
  ConnectMcpApprovalUnavailableError,
} from "@t3tools/client-runtime/state/connectMcpApproval";
import type { AuthMcpApprovalDetails } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { getMessages, msg, T, useGT } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { useAuth, useCabriCodeAuth } from "../../cloud/cabricodeAuth";
import { runConnectMcpApproval } from "../../state/connectMcpApproval";
import { retryClerkLoad, useClerkLoadFailed } from "../clerk/clerkLoadFailure";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { toastManager } from "../ui/toast";
import {
  type McpApprovalAnswer,
  type McpApprovalTransport,
  McpConsent,
  readAuthorizationRequest,
} from "./ConnectAgentSurface";

const isUnavailable = Schema.is(ConnectMcpApprovalUnavailableError);
const isConnectionTransientError = Schema.is(ConnectionTransientError);

function readEnvironmentId(): EnvironmentId | null {
  const value = new URL(window.location.href).searchParams.get("environment");
  return value ? EnvironmentId.make(value) : null;
}

/** Sends each call with the owner's T3 Connect session and remembers where the environment is. */
function connectTransport(
  environmentId: EnvironmentId,
  onEnvironment: (environment: { readonly url: string; readonly label: string }) => void,
): McpApprovalTransport {
  const send = async (
    call: ConnectMcpApprovalCall,
  ): Promise<McpApprovalAnswer<AuthMcpApprovalDetails>> => {
    const result = await runConnectMcpApproval(environmentId, call);
    if (Result.isFailure(result)) {
      const { failure } = result;
      const m = await getMessages();
      if (isConnectionTransientError(failure) && failure.verificationCode !== undefined) {
        return {
          kind: "error",
          message: errorDisplayMessage(failure, m) ?? failure.message,
          deviceCode: failure.verificationCode,
        };
      }
      return {
        kind: "error",
        message: isUnavailable(failure)
          ? failure.message
          : m(msg("Could not reach this environment. Try again.")),
      };
    }
    onEnvironment({
      url: result.success.environmentUrl,
      label: result.success.environmentLabel,
    });
    const { answer } = result.success;
    switch (answer.kind) {
      case "details":
        return { kind: "ok", value: answer.details };
      case "redirect":
        return { kind: "redirect", url: answer.url };
      case "refused":
        return { kind: "error", message: answer.message };
    }
  };
  return {
    load: (authorization) => send({ kind: "approval", payload: authorization }),
    decide: (authorization, decision) =>
      send({ kind: "decision", payload: { authorization, decision } }),
  };
}

/**
 * The consent screen for an agent sign-in on a T3 Connect environment: the owner signs in to
 * T3 Connect here and approves with that session, so no sign-in code is needed.
 */
export function ApproveAgentSurface() {
  const gt = useGT();
  const [environmentId] = useState(readEnvironmentId);
  const [authorization] = useState(readAuthorizationRequest);
  // Another site could frame this page and steer a click onto Approve.
  const [framed] = useState(() => window.top !== window.self);
  const [environment, setEnvironment] = useState<{
    readonly url: string;
    readonly label: string;
  } | null>(null);
  const [transport] = useState(() =>
    environmentId === null ? null : connectTransport(environmentId, setEnvironment),
  );
  const { signOut } = useCabriCodeAuth();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  const { isLoaded, isSignedIn } = useAuth();
  const loadFailed = useClerkLoadFailed();
  const session = useAtomValue(managedRelaySessionAtom);
  const signInOpened = useRef(false);

  const openSignInOnLoad = useEffectEvent(openAuthPrompt);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaves for the sign-in page once the session has loaded and nobody is signed in
  useEffect(() => {
    if (!isLoaded || isSignedIn || signInOpened.current || framed) return;
    signInOpened.current = true;
    openSignInOnLoad();
  }, [framed, isLoaded, isSignedIn]);

  const switchAccount = () => {
    // Signed out, this page leaves for the sign-in page, also after an earlier trip there.
    signInOpened.current = false;
    signOut().catch(() =>
      toastManager.add({
        type: "error",
        title: gt`Could not sign out`,
        description: gt`Check your connection, then try again.`,
      }),
    );
  };

  if (environmentId === null || transport === null) {
    return (
      <Message
        title={gt`This sign-in link is incomplete`}
        description={gt`Close this page and start the sign-in again from your agent.`}
      />
    );
  }

  if (framed) {
    return (
      <Message
        title={gt`Open this page in its own window`}
        description={gt`For your safety, agent sign-ins cannot be approved inside another site.`}
      />
    );
  }

  if (loadFailed) {
    return (
      <Message
        title={gt`Could not load sign-in`}
        description={gt`CabriCode Cloud sign-in did not load. Check your connection, then try again.`}
      >
        <div className="mt-6">
          <Button type="button" onClick={retryClerkLoad}>
            <T>Retry sign-in</T>
          </Button>
        </div>
      </Message>
    );
  }

  if (!isLoaded || (isSignedIn && session === null)) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          context={gt`Agent sign-in`}
          title={gt`Connecting to CabriCode Cloud`}
          description={gt`One moment while your account loads.`}
        />
        <Spinner className="mt-6" size="lg" tone="muted" />
      </StandalonePage>
    );
  }

  if (!isSignedIn) {
    return (
      <Message
        title={gt`Sign in to approve`}
        description={gt`Sign in to CabriCode Cloud with the account this environment is linked to.`}
      >
        <div className="mt-6">
          <Button type="button" onClick={openAuthPrompt}>
            <T>Sign in</T>
          </Button>
        </div>
      </Message>
    );
  }

  const search = new URLSearchParams(window.location.search);
  search.delete("environment");
  return (
    <McpConsent
      authorization={authorization}
      transport={transport}
      requireLevelChoice
      environmentLabel={environment?.label}
      footer={
        <div className="mt-6 flex flex-wrap gap-2">
          {environment ? (
            <Button
              size="sm"
              variant="link"
              render={
                <a href={`${new URL("/connect-agent", environment.url).toString()}?${search}`} />
              }
            >
              <T>Use a sign-in code instead</T>
            </Button>
          ) : null}
          <Button size="sm" variant="link" onClick={switchAccount} type="button">
            <T>Use another account</T>
          </Button>
        </div>
      }
    />
  );
}

function Message({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  return (
    <StandalonePage>
      <StandalonePageHeader context={gt`Agent sign-in`} title={title} description={description} />
      {children}
    </StandalonePage>
  );
}
