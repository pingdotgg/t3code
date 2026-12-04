import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { nextSandboxSetupStep } from "./HostedEmptyState.logic";

const environmentId = EnvironmentId.make("env-1");
const approval = { verificationUri: "https://clerk.example/device", userCode: "ABCD-EFGH" };
const needsApproval = { status: "needs_approval" as const, environmentId, ...approval };

describe("nextSandboxSetupStep", () => {
  it("shows nothing and stops when the relay runs no sandboxes or the first call fails", () => {
    expect(nextSandboxSetupStep(null, { status: "unavailable" })).toEqual({
      approval: null,
      pollAgain: false,
    });
    expect(nextSandboxSetupStep(null, null)).toEqual({ approval: null, pollAgain: false });
  });

  it("shows the code and keeps asking until the sandbox is ready", () => {
    const shown = nextSandboxSetupStep(null, needsApproval);
    expect(shown).toEqual({ approval, pollAgain: true });
    // The same code keeps the same object, so a poll re-renders nothing.
    expect(nextSandboxSetupStep(shown.approval, needsApproval).approval).toBe(shown.approval);
    expect(
      nextSandboxSetupStep(shown.approval, { ...needsApproval, userCode: "WXYZ-1234" }).approval,
    ).toEqual({ ...approval, userCode: "WXYZ-1234" });
    expect(nextSandboxSetupStep(shown.approval, { status: "ready", environmentId })).toEqual({
      approval: null,
      pollAgain: false,
    });
  });

  it("keeps the card and asks again when a poll fails", () => {
    expect(nextSandboxSetupStep(approval, null)).toEqual({ approval, pollAgain: true });
  });

  it("shows no link that is not a web address", () => {
    expect(
      nextSandboxSetupStep(null, { ...needsApproval, verificationUri: "javascript:alert(1)" }),
    ).toEqual({ approval: null, pollAgain: false });
  });
});
