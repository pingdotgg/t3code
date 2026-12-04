import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { BackgroundWork } from "../../domain/thread/backgroundWork.ts";
import { I18n } from "../../i18n/I18n.ts";
import {
  BackgroundWorkLine,
  BackgroundWorkLineEvents,
  BackgroundWorkLineMessage,
  StopBackgroundWork,
  ThreadSyncStatus,
} from "./ThreadNow.ts";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const childThreadId = ThreadId.make("child-1");

const shell: BackgroundWork = [
  {
    task: { taskId: "shell-1", kind: "command", description: "pnpm dev" },
    line: {
      command: "pnpm dev",
      startedAtMs: 1_000,
      activity: null,
      updatedAtMs: 0,
      remoteChild: null,
    },
    detail: null,
  },
];

const subagents: BackgroundWork = [
  {
    task: { taskId: "agent-1", kind: "subagent", description: "Audit tests", childThreadId },
    line: {
      command: null,
      startedAtMs: 1_000,
      activity: "Reading files",
      updatedAtMs: 2_000,
      remoteChild: null,
    },
    detail: null,
  },
  {
    task: { taskId: "agent-2", kind: "subagent", description: "Fix lint" },
    line: null,
    detail: null,
  },
];

const button = (name: string) => HtmlLocator.role("button", { name });

describe("BackgroundWorkLine", () => {
  it.effect("a lone background command reads Running · its command, and Stop interrupts", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackgroundWorkLine, {
        environmentId,
        threadId,
        stopDisabled: false,
      });
      s.shared(I18n, { locale: "en" })
        .loaded("work", shell)
        .expect(Locator.text("Running · pnpm dev"))
        .toExist()
        .click(button("Stop"))
        .expectExact(StopBackgroundWork.make({ threadId }))
        .expect(button("Stopping..."))
        .toHaveAttribute("disabled")
        .resolve(StopBackgroundWork, BackgroundWorkLineMessage.AcceptedStop());
    }),
  );

  it.effect("subagents the agent waits on read as a count with the newest one's progress", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackgroundWorkLine, {
        environmentId,
        threadId,
        stopDisabled: true,
      });
      s.shared(I18n, { locale: "en" })
        .loaded("work", subagents)
        .expect(Locator.text("Waiting on 2 subagents"))
        .toExist()
        .expect(Locator.text("Audit tests: Reading files"))
        .toExist()
        .expect(button("Stop"))
        .toHaveAttribute("disabled")
        .click(button("Details"))
        .expect(Locator.text("Background work"))
        .toExist()
        .click(button("Open subagent"))
        .emitted(BackgroundWorkLineEvents.RequestedOpenThread({ threadId: childThreadId }));
    }),
  );

  it.effect("draws nothing without background work", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackgroundWorkLine, {
        environmentId,
        threadId,
        stopDisabled: false,
      });
      s.shared(I18n, { locale: "en" }).loaded("work", []).expect(button("Stop")).toBeAbsent();
    }),
  );
});

describe("ThreadSyncStatus", () => {
  it.effect("says the messages sync, and announces a failed sync", () =>
    Effect.gen(function* () {
      const syncing = yield* HtmlScene.make(ThreadSyncStatus, { environmentId, threadId });
      syncing
        .shared(I18n, { locale: "en" })
        .loaded("phase", "syncing")
        .expect(HtmlLocator.role("status"))
        .toHaveText("Syncing messages...");

      const failed = yield* HtmlScene.make(ThreadSyncStatus, { environmentId, threadId });
      failed
        .shared(I18n, { locale: "en" })
        .loaded("phase", "failed")
        .expect(HtmlLocator.role("alert"))
        .toHaveText("Could not sync messages");
    }),
  );

  it.effect("draws nothing once the thread is live", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadSyncStatus, { environmentId, threadId });
      s.shared(I18n, { locale: "en" })
        .loaded("phase", null)
        .expect(HtmlLocator.role("status"))
        .toBeAbsent();
    }),
  );
});
