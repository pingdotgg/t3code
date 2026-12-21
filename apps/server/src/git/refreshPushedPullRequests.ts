import {
  CommandId,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import * as OrchestratorV2 from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";

export const refreshPushedPullRequests = Effect.fn("refreshPushedPullRequests")(
  function* (
    input: Pick<GitRunStackedActionInput, "cwd" | "threadId" | "projectId">,
    result: Pick<GitRunStackedActionResult, "push">,
  ) {
    if (result.push.status !== "pushed") return;
    const pullRequests = yield* PullRequestService.PullRequestService;
    if (input.threadId !== undefined) {
      const engine = yield* OrchestratorV2.OrchestratorV2;
      const thread = yield* engine.getThreadShell(input.threadId);
      if (thread !== null) {
        if (thread.pullRequests?.some((link) => link.watch !== undefined)) {
          const random = yield* SecureRandom.SecureRandom;
          yield* engine.dispatch({
            type: "thread.pull-request-watch.checks-reopen",
            commandId: CommandId.make(`server:pr-action-push-checks:${yield* random.uuidV4()}`),
            threadId: input.threadId,
            afterPush: true,
          });
        }
        yield* pullRequests.refreshAfterTurn(thread.projectId, { pushed: true });
        return;
      }
    }
    if (input.projectId !== undefined) {
      yield* pullRequests.refreshAfterTurn(input.projectId, { pushed: true });
      return;
    }
    const projects = yield* (yield* ProjectStore.ProjectStoreV2).listShells();
    yield* Effect.forEach(
      projects.filter((project) => project.workspaceRoot === input.cwd),
      (project) => pullRequests.refreshAfterTurn(project.id, { pushed: true }),
      { discard: true },
    );
  },
  Effect.ignore({ log: true }),
);
