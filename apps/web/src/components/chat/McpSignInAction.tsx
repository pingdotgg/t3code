import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ProviderThreadId,
  type ThreadId,
} from "@t3tools/contracts";
import { formatMcpServerDisplayName } from "@t3tools/client-runtime/work-log/presentation";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { type KeyboardEvent } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { useMcpSignInDialog } from "./McpSignInDialog";

const stopRowToggle = (event: KeyboardEvent<HTMLElement>) => event.stopPropagation();

/**
 * Signs an MCP server in from the notice that says it needs one. The agent keeps the
 * credential, or T3 does when the Labs MCP gateway serves the server. "Don't ask again" stops
 * the notice in new threads on this environment, until the server is signed in.
 */
export function McpSignInAction({
  environmentId,
  threadId,
  providerThreadId,
  server,
  noticeAt,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly server: string;
  /** When the environment raised the notice, in epoch milliseconds. */
  readonly noticeAt: number;
}) {
  const gt = useGT();
  const displayServer = formatMcpServerDisplayName(server);
  const allowed = useAtomValue(threadEnvironment.mcpSignInStart.permissionAtom(environmentId));
  const signedIn = useAtomValue(
    threadEnvironment.mcpSignedInAtom(environmentId, { threadId, server, noticeAt }),
  );
  const canDismiss = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const dismissedServers = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId),
  )?.dismissedMcpSignIns;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const start = useAtomCommand(threadEnvironment.mcpSignInStart, { reportFailure: false });
  const complete = useAtomCommand(threadEnvironment.mcpSignInComplete, { reportFailure: false });
  const input = { threadId, providerThreadId, server };
  const { begin, dialog } = useMcpSignInDialog({
    server: displayServer,
    start: async () => {
      const result = await start({ environmentId, input });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause) }
        : { ok: true, value: result.value.authorizationUrl };
    },
    complete: async (callbackUrl) => {
      const result = await complete({ environmentId, input: { ...input, callbackUrl } });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause) }
        : { ok: true, value: result.value };
    },
  });
  if (!allowed) return null;

  return (
    <>
      {signedIn ? (
        <span className="inline-flex h-6 shrink-0 items-center text-meta text-success-foreground">
          <T>Signed in</T>
        </span>
      ) : (
        <>
          <Button
            type="button"
            size="xs"
            variant="secondary"
            aria-label={gt`Sign in to ${{ server: displayServer }}`}
            onClick={(event) => {
              event.stopPropagation();
              void begin();
            }}
            onKeyDown={stopRowToggle}
          >
            <T>Sign in</T>
          </Button>
          {canDismiss && dismissedServers !== undefined && !dismissedServers.includes(server) ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              aria-label={gt`Don't ask to sign in to ${{ server: displayServer }} again`}
              onClick={(event) => {
                event.stopPropagation();
                void updateSettings({
                  environmentId,
                  input: { patch: { dismissedMcpSignIns: [...dismissedServers, server] } },
                });
              }}
              onKeyDown={stopRowToggle}
            >
              <T>Don't ask again</T>
            </Button>
          ) : null}
        </>
      )}
      {dialog}
    </>
  );
}
