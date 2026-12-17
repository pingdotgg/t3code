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
  it("recognizes a launch refused because its thread id is taken, after a wire round trip", () => {
    const codec = Schema.toCodecJson(OrchestrationV2ThreadLaunchError);
    const decode = (error: OrchestrationV2ThreadLaunchError) =>
      Schema.decodeSync(codec)(Schema.encodeSync(codec)(error));

    expect(wasLaunchThreadIdTaken(decode(launchError({ threadIdTaken: true })))).toBe(true);
    expect(wasLaunchThreadIdTaken(decode(launchError()))).toBe(false);
    expect(wasLaunchThreadIdTaken(new Error("Failed to launch thread"))).toBe(false);
  });

  it("recognizes a launch refused until layout commands are approved, after a wire round trip", () => {
    const codec = Schema.toCodecJson(OrchestrationV2ThreadLaunchError);
    const refused = Schema.decodeSync(codec)(
      Schema.encodeSync(codec)(launchError({ worktreeLayoutApprovalRequired: true })),
    );

    expect(wasLaunchWorktreeLayoutApprovalRequired(refused)).toBe(true);
    expect(wasLaunchWorktreeLayoutApprovalRequired(launchError())).toBe(false);
    expect(wasLaunchThreadIdTaken(refused)).toBe(false);
  });
});
