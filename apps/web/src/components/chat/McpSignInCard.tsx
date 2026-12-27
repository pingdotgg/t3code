import type { EnvironmentId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadMcpServerList } from "@t3tools/client-runtime/tools-settings";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon } from "lucide-react";

import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { McpServerIcon } from "../McpServerIcon";
import { Button } from "../ui/button";
import { useMcpSignInDialog } from "./McpSignInDialog";
import { WorkLogRow } from "./WorkLog";

const selectProjectId = (shell: EnvironmentThreadShell | null) => shell?.projectId ?? null;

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
  const m = useMessages();
  const allowed = useAtomValue(threadEnvironment.mcpSignInStart.permissionAtom(environmentId));
  const signedInHere = useAtomValue(
    threadEnvironment.mcpSignedInAtom(environmentId, { threadId, server, noticeAt }),
  );
  const projectId = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(scopeThreadRef(environmentId, threadId)),
    selectProjectId,
  );
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  // The icon and address Settings → Tools shows; absent for a server only the agent configures.
  const gateway = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({
      environmentId,
      input: threadMcpServerList(settings, projectId, server),
    }),
    m,
  ).data;
  const listed = gateway?.servers.find((candidate) => candidate.name === server);
  // Another client may have signed T3 in. That grant serves this thread only through the gateway.
  const signedIn = signedInHere || (gateway?.enabled === true && listed?.signIn === "signed-in");
  const start = useAtomCommand(threadEnvironment.mcpSignInStart, { reportFailure: false });
  const complete = useAtomCommand(threadEnvironment.mcpSignInComplete, { reportFailure: false });
  const input = { threadId, providerThreadId, server };
  const { begin, dialog } = useMcpSignInDialog({
    server,
    start: async () => {
      const result = await start({ environmentId, input });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value.authorizationUrl };
    },
    complete: async (callbackUrl) => {
      const result = await complete({ environmentId, input: { ...input, callbackUrl } });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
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
          <span className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
            <span className="truncate">
              {signedIn
                ? gt`Signed in to ${{ server }}`
                : gt`${{ server }} needs a sign-in in T3 Code`}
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
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background">
          <McpServerIcon icon={listed?.icon} className="size-5" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="truncate text-sm font-medium text-foreground">
            {gt`Sign in to ${{ server }}`}
          </p>
          {listed?.summary ? (
            <p dir="auto" className="truncate text-xs text-muted-foreground">
              {listed.summary}
            </p>
          ) : null}
        </div>
        <Button type="button" size="xs" className="shrink-0" onClick={() => void begin()}>
          <T>Sign in</T>
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        <T>The agent needs this sign-in to use the server. You'll finish it in your browser.</T>
      </p>
      {dialog}
    </div>
  );
}
