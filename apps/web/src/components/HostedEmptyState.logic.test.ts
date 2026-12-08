import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  INITIAL_SANDBOX_SETUP_STATE,
  nextSandboxSetupStep,
  SANDBOX_SETUP_POLL_INTERVAL_MS,
  SANDBOX_SETUP_RETRY_INTERVAL_MS,
} from "./HostedEmptyState.logic";

const environmentId = EnvironmentId.make("env-1");
const starting = { status: "starting" as const, environmentId };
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
      state: { starting: false, initialFailures: 1 },
      askAgainInMs: SANDBOX_SETUP_RETRY_INTERVAL_MS,
    });
    const second = nextSandboxSetupStep(first.state, null);
    expect(second.askAgainInMs).toBe(SANDBOX_SETUP_RETRY_INTERVAL_MS);
    expect(nextSandboxSetupStep(second.state, null)).toEqual({
      state: { starting: false, initialFailures: 3 },
      askAgainInMs: null,
    });
    // A retry that succeeds goes on as a first call would.
    expect(nextSandboxSetupStep(second.state, starting).state.starting).toBe(true);
  });

  it("shows the card and keeps asking while the sandbox starts, until it is ready", () => {
    const shown = nextSandboxSetupStep(INITIAL_SANDBOX_SETUP_STATE, starting);
    expect(shown).toEqual({
      state: { starting: true, initialFailures: 0 },
      askAgainInMs: SANDBOX_SETUP_POLL_INTERVAL_MS,
    });
    // A poll that changes nothing keeps the same object, so it re-renders nothing.
    expect(nextSandboxSetupStep(shown.state, starting).state).toBe(shown.state);
    expect(nextSandboxSetupStep(shown.state, { status: "ready", environmentId })).toEqual(stop);
  });

  it("keeps the card and asks again when a poll fails", () => {
    const shown = nextSandboxSetupStep(INITIAL_SANDBOX_SETUP_STATE, starting).state;
    expect(nextSandboxSetupStep(shown, null)).toEqual({
      state: shown,
      askAgainInMs: SANDBOX_SETUP_POLL_INTERVAL_MS,
    });
  });
});
