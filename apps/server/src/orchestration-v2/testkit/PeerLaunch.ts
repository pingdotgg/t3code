import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ThreadLaunchService } from "../ThreadLaunchService.ts";

export const layerPeerLaunch = (launch?: ThreadLaunchService["Service"]["launch"]) =>
  Layer.mock(ThreadLaunchService)(
    launch
      ? {
          launch,
          resolveClientWorkspaceStrategy: (input) =>
            Effect.succeed(
              input.workspaceStrategy.type === "worktree"
                ? {
                    ...input.workspaceStrategy,
                    baseRef: input.workspaceStrategy.baseRef ?? "main",
                  }
                : input.workspaceStrategy,
            ),
        }
      : {},
  );
