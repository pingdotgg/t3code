import { EnvironmentId, ProviderDriverKind, RunId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import type { BackgroundWork } from "../../domain/thread/backgroundWork.ts";
import { I18n } from "../../i18n/I18n.ts";
import { Toast } from "../../ui/index.ts";
import {
  BackgroundWorkLine,
  BackgroundWorkLineEvents,
  BackgroundWorkLineMessage,
  ForceStopThread,
  StopBackgroundWork,
  ThreadNow,
  ThreadNowEvents,
  ThreadNowMessage,
} from "./ThreadNow.ts";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const work: BackgroundWork = [
  { task: { taskId: "shell-1", kind: "command" }, line: null, detail: null },
];

describe("BackgroundWorkLine", () => {
  it.effect(
    "an accepted Stop stays pending, and a failed one says why and can be pressed again",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(BackgroundWorkLine, {
          environmentId,
          threadId,
          stopDisabled: false,
          streamsOutput: false,
          appearance: "dark",
          hidden: false,
        });
        s.loaded("work", work);

        s.send(BackgroundWorkLineMessage.PressedStop()).expectExact(
          StopBackgroundWork.make({ threadId }),
        );
        s.resolve(StopBackgroundWork, BackgroundWorkLineMessage.AcceptedStop());
        assert.deepStrictEqual(s.model.stop, { taskIds: ["shell-1"], accepted: true });
        // A second press while the accepted Stop waits on the tasks does nothing.
        s.send(BackgroundWorkLineMessage.PressedStop());
        s.send(BackgroundWorkLineMessage.ElapsedStopRetry());
        assert.isNull(s.model.stop);

        s.send(BackgroundWorkLineMessage.PressedStop()).expectExact(
          StopBackgroundWork.make({ threadId }),
        );
        s.resolve(StopBackgroundWork, BackgroundWorkLineMessage.FailedStop({ message: "Offline" }));
        s.emitted(BackgroundWorkLineEvents.FailedStop({ message: "Offline" }));
        assert.isNull(s.model.stop);
      }),
  );

  it.effect("a live run's Stop belongs to the composer", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(BackgroundWorkLine, {
        environmentId,
        threadId,
        stopDisabled: true,
        streamsOutput: false,
        appearance: "dark",
        hidden: false,
      });
      s.loaded("work", work);
      s.send(BackgroundWorkLineMessage.PressedStop());
      assert.isNull(s.model.stop);
    }),
  );
});

const nowProps = {
  environmentId,
  threadId,
  runIsLive: false,
  working: false,
  canOperate: true,
  driver: ProviderDriverKind.make("codex"),
  canForceStop: true,
  streamsOutput: true,
  appearance: "dark" as const,
  childInputs: [],
  awaitingUser: false,
};
const runId = RunId.make("run-1");

describe("ThreadNow", () => {
  it.effect("Force stop runs once until the server answers, then says what it did", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadNow, nowProps);
      s.shared(I18n, { locale: "en" })
        .loaded("runStop", null)
        .loaded("goal", null)
        .keepPending("work");
      s.send(ThreadNowMessage.PressedForceStop({ runId })).expectExact(
        ForceStopThread.make({ threadId, runId, locale: "en" }),
      );
      assert.isTrue(s.model.forceStopping);
      // A second press while the first is in flight does nothing.
      s.keepPending(ForceStopThread).send(ThreadNowMessage.PressedForceStop({ runId }));
      s.resolve(
        ForceStopThread,
        ThreadNowMessage.CompletedForceStop({
          toast: { variant: "info", title: "Turn stopped; the agent is still shutting down" },
        }),
      ).sent(
        Toast.Owner,
        Toast.add({
          id: "thread-force-stop",
          variant: "info",
          title: "Turn stopped; the agent is still shutting down",
        }),
      );
      assert.isFalse(s.model.forceStopping);
    }),
  );

  it.effect("without Force stop on this server, the press does nothing", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadNow, { ...nowProps, canForceStop: false });
      s.shared(I18n, { locale: "en" })
        .loaded("runStop", null)
        .loaded("goal", null)
        .keepPending("work");
      s.send(ThreadNowMessage.PressedForceStop({ runId }));
      assert.isFalse(s.model.forceStopping);
    }),
  );

  it.effect("the goal's Resume and Clear ask for their commands as the composer's sends", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadNow, nowProps);
      s.shared(I18n, { locale: "en" })
        .loaded("runStop", null)
        .loaded("goal", null)
        .keepPending("work");
      s.send(ThreadNowMessage.PressedResumeGoal()).emitted(
        ThreadNowEvents.RequestedCommand({
          text: "/goal resume",
          failureMessage: "Failed to resume goal.",
        }),
      );
      s.send(ThreadNowMessage.PressedClearGoal()).emitted(
        ThreadNowEvents.RequestedCommand({
          text: "/goal clear",
          failureMessage: "Failed to clear goal.",
        }),
      );
    }),
  );
});
