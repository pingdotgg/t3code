import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ThreadLaunchService } from "../src/orchestration-v2/ThreadLaunchService.ts";

export const layerPeerLaunch = (launch?: ThreadLaunchService["Service"]["launch"]) => {
  const unimplemented = () => Effect.die(new Error("ThreadLaunchService method not configured"));
  const service: ThreadLaunchService["Service"] = {
    launch: launch ?? unimplemented,
    checkWorktreeBase: () => Effect.void,
    isNonGitProject: () => Effect.succeed(false),
    childWorktreeRepositories: () => Effect.undefined,
    resolveClientWorkspaceStrategy: (input) =>
      Effect.succeed(
        input.workspaceStrategy.type === "worktree"
          ? {
              ...input.workspaceStrategy,
              baseRef: input.workspaceStrategy.baseRef ?? "main",
            }
          : input.workspaceStrategy,
      ),
    retryPreparation: unimplemented,
    prepareRun: () => Effect.void,
  };
  return Layer.succeed(ThreadLaunchService, ThreadLaunchService.of(service));
};
