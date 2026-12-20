import { botThreadId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveComposerSendDispatchMode,
  resolveComposerSendPresentation,
} from "./composerSendPresentation";

const BOT = botThreadId(EnvironmentId.make("environment"));
const THREAD = ThreadId.make("thread");

const idle = {
  threadId: THREAD,
  editingQueuedMessage: false,
  running: false,
  canSteer: false,
  followUpBehavior: "queue",
  deliveryDeferred: false,
} as const;

describe("resolveComposerSendPresentation", () => {
  it("never promises steering the provider cannot do", () => {
    const presentation = resolveComposerSendPresentation({
      ...idle,
      running: true,
      canSteer: false,
      followUpBehavior: "steer",
    });

    expect(presentation.label).toBe("Queue");
    expect(presentation.action).toBe("queue");
    expect(presentation.alternate).toBeNull();
    expect(presentation.offersFollowUpChoice).toBe(false);
  });

  it("offers the bot only steering while other threads keep the follow-up choice", () => {
    const running = { ...idle, running: true, canSteer: true };

    expect(resolveComposerSendPresentation({ ...running, threadId: BOT })).toMatchObject({
      label: "Steer",
      action: "steer",
      alternate: null,
      offersFollowUpChoice: false,
    });
    expect(resolveComposerSendPresentation(running)).toMatchObject({
      label: "Queue",
      action: "queue",
      alternate: "steer",
      offersFollowUpChoice: true,
    });
  });
});

it("steers every bot send while it works, whatever the follow-up setting or the opposite action", () => {
  const send = {
    running: true,
    canSteer: true,
    setupRunning: false,
    followUpBehavior: "queue",
    redirectsApproval: false,
    override: undefined,
  } as const;
  for (const [overrides, dispatchMode] of [
    [{ threadId: BOT }, "steer"],
    [{ threadId: BOT, followUpBehavior: "steer", override: "queue" }, "steer"],
    [{ threadId: BOT, canSteer: false }, null],
    [{ threadId: BOT, setupRunning: true }, "steer"],
    [{ threadId: BOT, running: false, setupRunning: true }, "steer"],
    [{ threadId: BOT, canSteer: false, setupRunning: true }, "queue"],
    [{ threadId: BOT, running: false, setupRunning: false }, null],
    [{ threadId: THREAD }, "queue"],
    [{ threadId: THREAD, followUpBehavior: "steer", setupRunning: true }, "steer"],
    [{ threadId: THREAD, followUpBehavior: "queue", setupRunning: true }, "queue"],
    [{ threadId: THREAD, override: "steer" }, "steer"],
  ] as const) {
    expect(resolveComposerSendDispatchMode({ ...send, ...overrides })).toBe(dispatchMode);
  }
});
