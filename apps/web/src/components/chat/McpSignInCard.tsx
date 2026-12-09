import type { EnvironmentId, ProviderThreadId, ThreadId } from "@t3tools/contracts";
import { formatMcpServerDisplayName } from "@t3tools/client-runtime/work-log/presentation";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon } from "lucide-react";

import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { McpServerIcon } from "../McpServerIcon";
import { Button } from "../ui/button";
import { useMcpSignInDialog } from "./McpSignInDialog";
import { WorkLogRow } from "./WorkLog";

/**
 * The sign-in that finishes a server an agent just added for the user: a card with the server's
 * icon and address, settling into a quiet row once T3 holds the sign-in.
 */
export function McpSignInCard({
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
  const signedInHere = useAtomValue(
    threadEnvironment.mcpSignedInAtom(environmentId, { threadId, server, noticeAt }),
  );
  // The icon and address Settings → Tools shows; absent for a server only the agent configures.
  const gateway = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({ environmentId, input: {} }),
    useMessages(),
  ).data;
  const listed = gateway?.servers.find((candidate) => candidate.name === server);
  // Another client may have signed T3 in. That grant serves this thread only through the gateway.
  const signedIn = signedInHere || (gateway?.enabled === true && listed?.signIn === "signed-in");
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
  const icon = <McpServerIcon icon={listed?.icon} />;

  if (signedIn || !allowed) {
    return (
      <WorkLogRow
        data-v2-item-type="system_notice"
        icon={icon}
        label={
          <span
            className={
              signedIn
                ? "flex min-w-0 items-center gap-1.5 text-body text-muted-foreground"
                : "flex min-w-0 items-center gap-1.5 text-body text-foreground"
            }
          >
            <span className="truncate">
              {signedIn
                ? gt`Signed in to ${{ server: displayServer }}`
                : gt`${{ server: displayServer }} needs a sign-in in T3 Code`}
            </span>
            {signedIn ? (
              <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success-foreground" />
            ) : null}
          </span>
        }
      >
        {dialog}
      </WorkLogRow>
    );
  }

  return (
    <div
      data-v2-item-type="system_notice"
      className="my-1.5 flex min-w-0 flex-col gap-2.5 rounded-card surface-panel p-3 text-meta"
    >
      <div className="flex min-w-0 items-start gap-2">
        <McpServerIcon icon={listed?.icon} className="mt-0.5 size-4" />
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="min-w-0 text-label text-foreground wrap-break-word">
            {gt`Sign in to ${{ server: displayServer }}`}
          </span>
          {listed?.summary ? (
            <span className="min-w-0 truncate text-meta text-muted-foreground">
              {listed.summary}
            </span>
          ) : null}
        </div>
        <Button type="button" size="sm" className="ms-auto shrink-0" onClick={() => void begin()}>
          <T>Sign in</T>
        </Button>
      </div>
      <p className="text-body text-foreground">
        <T>The agent needs this sign-in to use the server. You'll finish it in your browser.</T>
      </p>
      {dialog}
    </div>
  );
}
