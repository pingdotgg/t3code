import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { VcsRef } from "@t3tools/contracts/git";
import { deriveLocalBranchNameFromRemoteRef } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { detailsActionCause, type DetailsActionError } from "../../../domain/thread/detailsData.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import * as T3Server from "../../../services/T3Server.ts";
import * as ThreadApi from "../../../services/ThreadApi.ts";
import { resolveBranchSelectionTarget, resolveConfirmedSelectedRef } from "./branchCheckout.ts";

export const SwitchThreadRefArgs = Schema.Struct({
  threadId: ThreadId,
  cwd: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  /** The project checkout's root, known while the thread works in the project folder. */
  projectCheckoutRoot: Schema.NullOr(Schema.String),
  ref: VcsRef,
  /** The thread has a provider session, which a move to another checkout stops first. */
  stopSession: Schema.Boolean,
  /** A turn runs: apps/web refuses to move the thread to another worktree meanwhile. */
  turnRunning: Schema.Boolean,
  locale: Schema.String,
});

/**
 * apps/web BranchToolbarBranchSelector `selectBranch` for a thread: a ref checked out in another
 * worktree moves the thread into that worktree instead of switching this checkout. Fails with
 * the message to show.
 */
export const threadRefSwitcher = Effect.gen(function* () {
  const server = yield* T3Server.T3Server;
  const api = yield* ThreadApi.ThreadApi;
  const moveFailed = (error: DetailsActionError) =>
    `${error.message}: ${detailsActionCause(error)}`;
  return ({
    threadId,
    cwd,
    worktreePath,
    projectCheckoutRoot,
    ref: listed,
    stopSession,
    turnRunning,
    locale,
  }: typeof SwitchThreadRefArgs.Type): Effect.Effect<void, string> =>
    Effect.gen(function* () {
      // The listed refs can predate a checkout an agent ran itself.
      const ref =
        listed.worktreePath === null
          ? listed
          : resolveConfirmedSelectedRef(
              listed,
              yield* api
                .vcsRefs({ cwd: listed.worktreePath, query: listed.name })
                .pipe(Effect.orElseSucceed(() => null)),
            );
      const shell = yield* Stream.runHead(server.shellStream);
      const projectId = Option.getOrNull(shell)?.threads.find(
        (thread) => thread.id === threadId,
      )?.projectId;
      const projectCwd =
        Option.getOrNull(shell)?.projects.find((project) => project.id === projectId)
          ?.workspaceRoot ?? (worktreePath === null ? cwd : null);
      if (projectCwd === null) {
        return yield* server
          .switchVcsRef({ cwd, refName: ref.name })
          .pipe(Effect.mapError(T3Server.t3ServerErrorText));
      }
      const target = resolveBranchSelectionTarget({
        activeProjectCwd: projectCwd,
        activeProjectCheckoutRoot: projectCheckoutRoot ?? undefined,
        activeWorktreePath: worktreePath,
        refName: ref,
      });
      if (turnRunning && target.nextWorktreePath !== worktreePath) {
        return yield* Effect.fail(
          messagesFor(locale)(msg("Stop the current turn to switch worktrees.")),
        );
      }
      if (target.reuseExistingWorktree && !target.staysInActiveCheckout) {
        return yield* api
          .moveThreadCheckout({
            threadId,
            branch: ref.name,
            worktreePath: target.nextWorktreePath,
            stopSession,
          })
          .pipe(Effect.mapError(moveFailed));
      }
      yield* server
        .switchVcsRef({ cwd: target.checkoutCwd, refName: ref.name })
        .pipe(Effect.mapError(T3Server.t3ServerErrorText));
      return yield* api
        .moveThreadCheckout({
          threadId,
          branch: ref.isRemote
            ? deriveLocalBranchNameFromRemoteRef(ref.name, ref.remoteName)
            : ref.name,
          worktreePath: target.nextWorktreePath,
          stopSession: stopSession && target.nextWorktreePath !== worktreePath,
        })
        .pipe(Effect.mapError(moveFailed));
    });
});
