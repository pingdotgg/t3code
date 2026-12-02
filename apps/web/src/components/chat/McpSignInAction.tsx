import type { EnvironmentId, ProviderThreadId, ThreadId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { type KeyboardEvent } from "react";

import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { InlineButton } from "../ui/button";
import { useMcpSignInDialog } from "./McpSignInDialog";

const stopRowToggle = (event: KeyboardEvent<HTMLElement>) => event.stopPropagation();

/**
 * Signs an MCP server in from the notice that says it needs one. The agent keeps the
 * credential, or T3 does when the Labs MCP gateway serves the server.
 */
/** Whether the server is signed in: by this tab since the notice, or as the server reports it. */
export function useMcpSignedIn(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly server: string;
  readonly noticeAt: number;
}): boolean {
  const { environmentId, threadId, server, noticeAt } = input;
  const signedInHere = useAtomValue(
    threadEnvironment.mcpSignedInAtom(environmentId, { threadId, server, noticeAt }),
  );
  // After a reload only the server knows the sign-in happened.
  const live = useEnvironmentQuery(
    serverEnvironment.mcpSignInState({ environmentId, input: { threadId, server } }),
  ).data;
  return signedInHere || live?.status === "signedIn";
}

export function McpSignInAction({
  environmentId,
  threadId,
  providerThreadId,
  server,
  noticeAt,
  variant = "inline",
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** The session that asked; without it, the thread's live one. */
  readonly providerThreadId?: ProviderThreadId | undefined;
  readonly server: string;
  /** When the environment raised the notice, in epoch milliseconds. */
  readonly noticeAt: number;
  /**
   * `button`: a card's button, which shows nothing once signed in; the card says so.
   * `compact`: a small button sized for a settings-style row such as the Tools list.
   */
  readonly variant?: "inline" | "button" | "compact";
}) {
  const gt = useGT();
  const allowed = useAtomValue(threadEnvironment.mcpSignInStart.permissionAtom(environmentId));
  const signedIn = useMcpSignedIn({ environmentId, threadId, server, noticeAt });
  const start = useAtomCommand(threadEnvironment.mcpSignInStart, { reportFailure: false });
  const complete = useAtomCommand(threadEnvironment.mcpSignInComplete, { reportFailure: false });
  const input = { threadId, providerThreadId, server };
  const { begin, dialog } = useMcpSignInDialog({
    server,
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
        variant === "button" ? null : variant === "compact" ? (
          <span className="shrink-0 text-xs text-muted-foreground">
            <T>Signed in</T>
          </span>
        ) : (
          <span className="shrink-0 text-sm text-success-foreground">
            <T>Signed in</T>
          </span>
        )
      ) : variant === "button" || variant === "compact" ? (
        <Button
          type="button"
          size="xs"
          variant={variant === "compact" ? "outline" : "default"}
          aria-label={gt("Sign in to {server}", { server })}
          onClick={() => void begin()}
        >
          <T>Sign in</T>
        </Button>
      ) : (
        <InlineButton
          aria-label={gt`Sign in to ${{ server }}`}
          onClick={(event) => {
            event.stopPropagation();
            void begin();
          }}
          onKeyDown={stopRowToggle}
        >
          <T>Sign in</T>
        </InlineButton>
      )}
      {dialog}
    </>
  );
}
