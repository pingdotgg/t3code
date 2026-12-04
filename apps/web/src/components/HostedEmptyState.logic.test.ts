import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  INITIAL_SANDBOX_SETUP_STATE,
  nextSandboxSetupStep,
  SANDBOX_SETUP_POLL_INTERVAL_MS,
  SANDBOX_SETUP_RETRY_INTERVAL_MS,
} from "./HostedEmptyState.logic";

const environmentId = EnvironmentId.make("env-1");
const approval = { verificationUri: "https://clerk.example/device", userCode: "ABCD-EFGH" };
const needsApproval = { status: "needs_approval" as const, environmentId, ...approval };
const stop = { state: INITIAL_SANDBOX_SETUP_STATE, askAgainInMs: null };

describe("nextSandboxSetupStep", () => {
  it("shows nothing and stops when the relay runs no sandboxes", () => {
    expect(nextSandboxSetupStep(INITIAL_SANDBOX_SETUP_STATE, { status: "unavailable" })).toEqual(
      stop,
    );
  });

  it("tries a failed first call three times, then stops without a card", () => {
    const first = nextSandboxSetupStep(INITIAL_SANDBOX_SETUP_STATE, null);
    expect(first).toEqual({
      state: { card: null, initialFailures: 1 },
      askAgainInMs: SANDBOX_SETUP_RETRY_INTERVAL_MS,
    });
    const second = nextSandboxSetupStep(first.state, null);
    expect(second.askAgainInMs).toBe(SANDBOX_SETUP_RETRY_INTERVAL_MS);
    expect(nextSandboxSetupStep(second.state, null)).toEqual({
      state: { card: null, initialFailures: 3 },
      askAgainInMs: null,
    });
    // A retry that succeeds goes on as a first call would.
    expect(nextSandboxSetupStep(second.state, needsApproval).state.card).toEqual({ approval });
  });

  it("shows the code and keeps asking until the sandbox is ready", () => {
    const shown = nextSandboxSetupStep(INITIAL_SANDBOX_SETUP_STATE, needsApproval);
    expect(shown).toEqual({
      state: { card: { approval }, initialFailures: 0 },
      askAgainInMs: SANDBOX_SETUP_POLL_INTERVAL_MS,
    });
    // The same code keeps the same object, so a poll re-renders nothing.
    expect(nextSandboxSetupStep(shown.state, needsApproval).state).toBe(shown.state);
    expect(
      nextSandboxSetupStep(shown.state, { ...needsApproval, userCode: "WXYZ-1234" }).state.card,
    ).toEqual({ approval: { ...approval, userCode: "WXYZ-1234" } });
    expect(nextSandboxSetupStep(shown.state, { status: "ready", environmentId })).toEqual(stop);
  });

  it("shows the card without a code and keeps asking while the sandbox starts", () => {
    const starting = nextSandboxSetupStep(INITIAL_SANDBOX_SETUP_STATE, {
      status: "starting",
      environmentId,
    });
    expect(starting).toEqual({
      state: { card: { approval: null }, initialFailures: 0 },
      askAgainInMs: SANDBOX_SETUP_POLL_INTERVAL_MS,
    });
    expect(nextSandboxSetupStep(starting.state, { status: "ready", environmentId })).toEqual(stop);
  });

  it("keeps the card and asks again when a poll fails", () => {
    const shown = nextSandboxSetupStep(INITIAL_SANDBOX_SETUP_STATE, needsApproval).state;
    expect(nextSandboxSetupStep(shown, null)).toEqual({
      state: shown,
      askAgainInMs: SANDBOX_SETUP_POLL_INTERVAL_MS,
    });
  });

  it("shows no link that is not a web address", () => {
    expect(
      nextSandboxSetupStep(INITIAL_SANDBOX_SETUP_STATE, {
        ...needsApproval,
        verificationUri: "javascript:alert(1)",
      }),
    ).toEqual(stop);
  });
});
