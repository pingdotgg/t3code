import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "./ProjectService.ts";
import * as WorktreeSetupTracker from "./WorktreeSetupTracker.ts";

/** The directory a thread works in, or undefined when the thread or its project is gone. */
export const threadWorkspaceRoot = Effect.fn("threadWorkspaceRoot")(
  function* (threadId: ThreadId) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null) return undefined;
    if (shell.worktreePath) return shell.worktreePath;
    return Option.getOrUndefined(yield* projects.getById(shell.projectId))?.workspaceRoot;
  },
  Effect.orElseSucceed(() => undefined),
);

/** `threadWorkspaceRoot`, without falling back to the project's checkout for a missing worktree. */
export const readyThreadWorkspaceRoot = Effect.fn("readyThreadWorkspaceRoot")(
  function* (threadId: ThreadId) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const setup = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    yield* setup.awaitWorkspaceRelease(threadId);
    const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
    const failed = thread.worktreePath === null && (yield* setup.workspaceFailure(threadId));
    if (failed || orchestrationV2WorktreePending(thread.worktreePath, runs)) return undefined;
    return yield* threadWorkspaceRoot(threadId);
  },
  Effect.orElseSucceed(() => undefined),
);
