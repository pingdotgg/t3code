import { CommandId, OrchestrationV2ThreadLaunchError, ProjectId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  wasLaunchThreadIdTaken,
  wasLaunchWorktreeLayoutApprovalRequired,
} from "./orchestration.ts";

const launchError = (
  fields: { readonly threadIdTaken?: true; readonly worktreeLayoutApprovalRequired?: true } = {},
) =>
  new OrchestrationV2ThreadLaunchError({
    commandId: CommandId.make("command-1"),
    projectId: ProjectId.make("project-1"),
    message: "Failed to launch thread",
    ...fields,
  });

describe("wasLaunchThreadIdTaken", () => {
  it("recognizes typed launch refusal signals after a wire round trip", () => {
    const codec = Schema.toCodecJson(OrchestrationV2ThreadLaunchError);
    const decode = (error: OrchestrationV2ThreadLaunchError) =>
      Schema.decodeSync(codec)(Schema.encodeSync(codec)(error));

    expect(wasLaunchThreadIdTaken(decode(launchError({ threadIdTaken: true })))).toBe(true);
    expect(wasLaunchThreadIdTaken(decode(launchError()))).toBe(false);
    expect(wasLaunchThreadIdTaken(new Error("Failed to launch thread"))).toBe(false);

    expect(
      wasLaunchWorktreeLayoutApprovalRequired(
        decode(launchError({ worktreeLayoutApprovalRequired: true })),
      ),
    ).toBe(true);
    expect(wasLaunchWorktreeLayoutApprovalRequired(decode(launchError()))).toBe(false);
    expect(wasLaunchWorktreeLayoutApprovalRequired(new Error("Failed to launch thread"))).toBe(
      false,
    );
  });
});
