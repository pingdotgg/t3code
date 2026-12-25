import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import { agentDelegateWorktrees } from "@t3tools/client-runtime/workspace-basename-lookup";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/ui/Command";

import type { ThreadSnapshot } from "../../domain/thread/timeline.ts";
import { findChatFileLink } from "../../lib/markdown/fileLinkLookup.ts";
import * as Environments from "../../services/Environments.ts";
import * as FilesApi from "../../services/FilesApi.ts";

/**
 * apps/web ChatMarkdown's findWorkspaceFileMatch: the file a relative chat link means, from the
 * thread's folder, the environment's other projects or the folders the agent `cd`-ed into or ran
 * `git -C` in. Null opens the link as written.
 */
export class FindChatFileLink extends Command.Service<FindChatFileLink>()(
  "t3/thread/FindChatFileLink",
  {
    args: {
      environmentId: EnvironmentId,
      threadId: ThreadId,
      cwd: Schema.String,
      lookupPath: Schema.String,
      agentDirectories: Schema.Array(Schema.String),
      gitDirectories: Schema.optionalKey(Schema.Array(Schema.String)),
      /** The reply citing the path: when it finished (null while streaming), for its delegates. */
      reply: Schema.optionalKey(
        Schema.Struct({ id: Schema.String, finishedAt: Schema.NullOr(Schema.String) }),
      ),
      /** The server's `shellThreadFamilies`: its shell can leave finished subagents out. */
      families: Schema.optionalKey(Schema.Boolean),
    },
    success: Schema.NullOr(Schema.String),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      const environments = yield* Environments.Environments;
      // Optional so a client without the shell sync (play tests) searches the thread's folder.
      const shells = yield* Effect.serviceOption(EnvironmentShells.EnvironmentShells);
      return ({
        environmentId,
        threadId,
        cwd,
        lookupPath,
        agentDirectories,
        gitDirectories,
        reply,
        families,
      }) =>
        Effect.gen(function* () {
          const snapshot = Option.isNone(shells)
            ? Option.none()
            : Option.flatMap(
                yield* Stream.runHead(shells.value.changes(environmentId)),
                (state) => state.snapshot,
              );
          const projectId = Option.match(snapshot, {
            onNone: () => undefined,
            onSome: (shell) => shell.threads.find((thread) => thread.id === threadId)?.projectId,
          });
          const projectRoots = Option.match(snapshot, {
            onNone: () => [],
            onSome: (shell) =>
              shell.projects.flatMap((project) =>
                project.id === projectId ? [] : [project.workspaceRoot],
              ),
          });
          // apps/web's agentDelegateWorktrees, from the shell and, where it leaves finished
          // subagents out, the thread's family.
          const delegateWorktrees =
            reply === undefined
              ? undefined
              : Effect.gen(function* () {
                  const shellThreads = Option.match(snapshot, {
                    onNone: () => [],
                    onSome: (shell) => shell.threads,
                  });
                  const familyThreads =
                    families === true
                      ? yield* environments.rpc(environmentId).client.pipe(
                          Effect.flatMap((client) =>
                            client[ORCHESTRATION_V2_WS_METHODS.getThreadFamily]({ threadId }),
                          ),
                          Effect.map((family) => family.threads),
                          Effect.timeout("5 seconds"),
                          Effect.orElseSucceed(() => []),
                        )
                      : [];
                  const finishedAt =
                    reply.finishedAt === null ? null : DateTime.make(reply.finishedAt);
                  return agentDelegateWorktrees(
                    [
                      {
                        sourceThreadId: threadId,
                        sourceItemId: reply.id,
                        item: {
                          type: "assistant_message",
                          completedAt: finishedAt === null ? null : Option.getOrNull(finishedAt),
                        },
                      },
                    ],
                    { sourceThreadId: threadId, sourceItemId: reply.id },
                    [cwd, ...agentDirectories],
                    [...shellThreads, ...familyThreads],
                  );
                });
          const found = yield* findChatFileLink(files, {
            lookupPath,
            cwd,
            projectRoots,
            agentDirectories,
            delegateWorktrees,
            gitDirectories,
          });
          return found === null ? null : resolveWorkspaceFilePath(found, cwd);
        });
    }),
  );
}

/** The reply a file link sits in, which FindChatFileLink reads its delegates' worktrees for. */
export const citingReply = (
  snapshot: ThreadSnapshot | null,
  shellThreadFamilies: boolean | undefined,
  rowId: string,
) => {
  const row = snapshot?.rows.find((candidate) => candidate.id === rowId);
  return {
    ...(row?._tag === "AssistantMessage"
      ? { reply: { id: rowId, finishedAt: row.streaming ? null : row.updatedAt } }
      : {}),
    families: shellThreadFamilies === true,
  };
};
