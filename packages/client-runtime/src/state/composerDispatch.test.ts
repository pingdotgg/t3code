import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { compactionBlocksSteering, composerRunsDraftLocally } from "./composerDispatch.ts";
import {
  COMPOSER_PREWARM_DELAY_MS,
  COMPOSER_PREWARM_FAILURE_BACKOFF_MS,
  COMPOSER_PREWARM_WARMED_COOLDOWN_MS,
  createComposerSessionPrewarmScheduler,
} from "./composerSessionPrewarm.ts";

it("blocks steering for explicit compaction, and for automatic compaction unless the provider takes steers then", () => {
  const during = (
    text: string | undefined,
    attachments: ReadonlyArray<unknown> = [],
    steersDuringCompaction = true,
  ) =>
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: true,
      steersDuringCompaction,
      run: { userMessageId: "user" },
      messages: [
        ...(text === undefined ? [] : [{ id: "user", text, attachments }]),
        { id: "later", text: "/compact" },
      ],
    });

  for (const text of ["/compact", "  /COMPACT  ", "/compact keep the debugging notes"]) {
    expect(during(text)).toBe(true);
  }
  for (const text of ["Read the code", "/compactify", "please /compact", undefined]) {
    expect(during(text)).toBe(false);
  }
  expect(during("/compact", [{}])).toBe(false);
  expect(during("Read the code", [], false)).toBe(true);

  expect(
    compactionBlocksSteering({
      compactCommandIsActive: true,
      compactionRunning: false,
      steersDuringCompaction: true,
      run: undefined,
      messages: undefined,
    }),
  ).toBe(true);
  expect(
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: false,
      steersDuringCompaction: false,
      run: { userMessageId: "user" },
      messages: [{ id: "user", text: "/compact" }],
    }),
  ).toBe(false);
});

it("treats only the commands the composer runs itself as local", () => {
  const none = {
    holdsOnlyText: true,
    sideChat: false,
    usageLimits: false,
    codexFeedback: false,
    freshSession: false,
  };
  const all = {
    ...none,
    sideChat: true,
    usageLimits: true,
    codexFeedback: true,
    freshSession: true,
  };
  for (const text of ["/btw why?", "/usage-limits", "/feedback slow", "/clear"]) {
    expect(composerRunsDraftLocally({ ...all, text })).toBe(true);
    expect(composerRunsDraftLocally({ ...none, text })).toBe(false);
  }
  expect(composerRunsDraftLocally({ ...all, text: "fix the bug" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/clear" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/side why?" })).toBe(true);
});

it("tracks idle/pending/warmed/failed prewarm states with short failure backoff and 2-minute warmed cooldown", async () => {
  let nowMs = 10_000;
  let nextTimerId = 1;
  const timers = new Map<number, { readonly callback: () => void; readonly delayMs: number }>();
  const resolvers: Array<(warmed: boolean) => void> = [];
  const calls: Array<{ readonly environmentId: EnvironmentId; readonly threadId: ThreadId }> = [];

  const scheduler = createComposerSessionPrewarmScheduler({
    now: () => nowMs,
    scheduleTimeout: (callback, delayMs) => {
      const id = nextTimerId++;
      timers.set(id, { callback, delayMs });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearScheduledTimeout: (timer) => {
      timers.delete(timer as unknown as number);
    },
    requestPrewarm: (input) => {
      calls.push(input);
      return new Promise<boolean>((resolve) => {
        resolvers.push(resolve);
      });
    },
  });

  const envId = EnvironmentId.make("env-1");
  const threadId = ThreadId.make("thread-1");
  const run1 = RunId.make("run-1");
  const run2 = RunId.make("run-2");
  const target = { environmentId: envId, threadId, latestRunId: run1, eligible: true };

  // 1. Typing schedules a single 1.5s debounce timer; whitespace cancels it.
  scheduler.onTypingChange("h", target);
  expect(scheduler.getState().phase).toBe("pending");
  expect(timers.size).toBe(1);
  expect([...timers.values()][0]?.delayMs).toBe(COMPOSER_PREWARM_DELAY_MS);
  scheduler.onTypingChange("   ", target);
  expect(scheduler.getState().phase).toBe("idle");
  expect(timers.size).toBe(0);

  // 2. When the RPC resolves { warmed: false }, it enters "failed" with short backoff (not 2-minute cooldown).
  scheduler.onTypingChange("hello", target);
  const firstTimer = [...timers.entries()][0]!;
  timers.delete(firstTimer[0]);
  firstTimer[1].callback();
  expect(calls.length).toBe(1);
  expect(scheduler.getState()).toMatchObject({ phase: "pending", stage: "requesting" });
  resolvers.shift()!(false);
  await Promise.resolve();
  await Promise.resolve();
  expect(scheduler.getState().phase).toBe("failed");

  // Still suppressed inside the 10s failure backoff window.
  nowMs += COMPOSER_PREWARM_FAILURE_BACKOFF_MS - 1;
  scheduler.onTypingChange("hello!", target);
  expect(timers.size).toBe(0);

  // Allowed to retry right after the short backoff (long before the 2-minute warmed cooldown).
  nowMs += 1;
  scheduler.onTypingChange("hello!!", target);
  expect(scheduler.getState().phase).toBe("pending");
  expect(timers.size).toBe(1);

  // 3. When the RPC resolves { warmed: true }, it enters "warmed" for the full 2-minute idle timeout.
  const secondTimer = [...timers.entries()][0]!;
  timers.delete(secondTimer[0]);
  secondTimer[1].callback();
  expect(calls.length).toBe(2);
  resolvers.shift()!(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(scheduler.getState().phase).toBe("warmed");

  nowMs += COMPOSER_PREWARM_WARMED_COOLDOWN_MS - 1;
  scheduler.onTypingChange("still typing", target);
  expect(timers.size).toBe(0);

  nowMs += 1;
  scheduler.onTypingChange("after idle release", target);
  expect(timers.size).toBe(1);

  // 4. Stale in-flight RPC settled after key change is ignored.
  const thirdTimer = [...timers.entries()][0]!;
  timers.delete(thirdTimer[0]);
  thirdTimer[1].callback();
  expect(calls.length).toBe(3);
  scheduler.sync({ ...target, latestRunId: run2 });
  expect(scheduler.getState().phase).toBe("idle");
  resolvers.shift()!(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(scheduler.getState().phase).toBe("idle");

  scheduler.dispose();
});
