import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { BackgroundWork } from "../../domain/thread/backgroundWork.ts";
import { I18n } from "../../i18n/I18n.ts";
import {
  BackgroundWorkLine,
  BackgroundWorkLineMessage,
  StopBackgroundWork,
  ThreadNow,
  ThreadNowEvents,
} from "./ThreadNow.ts";
import { MarkLinesCutOff, MarkTextCutOff } from "./mounts.ts";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const childThreadId = ThreadId.make("child-1");

const shell: BackgroundWork = [
  {
    task: { taskId: "shell-1", kind: "command", description: "pnpm dev" },
    line: {
      command: "pnpm dev",
      commandItemId: null,
      threadId,
      running: true,
      status: "running",
      startedAtMs: 1_000,
      activity: null,
      updatedAtMs: 0,
      remoteChild: null,
      subagent: null,
    },
    detail: null,
  },
];

const subagents: BackgroundWork = [
  {
    task: { taskId: "agent-1", kind: "subagent", description: "Audit tests", childThreadId },
    line: {
      command: null,
      commandItemId: null,
      threadId,
      running: true,
      status: "running",
      startedAtMs: 1_000,
      activity: "Reading files",
      updatedAtMs: 2_000,
      remoteChild: null,
      subagent: null,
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
        streamsOutput: false,
        appearance: "dark",
        hidden: false,
      });
      s.shared(I18n, { locale: "en" })
        .loaded("work", shell)
        .expectMount(MarkTextCutOff({}))
        .expect(Locator.text("Running · pnpm dev", { exact: false }))
        .toExist()
        .click(button("Stop"))
        .expectExact(StopBackgroundWork.make({ threadId }))
        .expect(button("Stopping..."))
        .toHaveAttribute("disabled")
        .resolve(StopBackgroundWork, BackgroundWorkLineMessage.AcceptedStop());
    }),
  );

  it.effect(
    "work only the user can finish gets its own announced Waiting on you line, as apps/web (#63538)",
    () =>
      Effect.gen(function* () {
        const unlock: BackgroundWork = [
          {
            task: {
              taskId: "unlock-1",
              kind: "command",
              description: "Unlock your phone",
              needsUserAction: true,
            },
            line: null,
            detail: null,
          },
        ];
        const props = {
          environmentId,
          threadId,
          stopDisabled: false,
          streamsOutput: false,
          appearance: "dark",
          hidden: false,
        } as const;
        const forUser = yield* HtmlScene.make(BackgroundWorkLine, { ...props, forUser: true });
        forUser
          .shared(I18n, { locale: "en" })
          .loaded("work", [...unlock, ...shell])
          .expect(Locator.text("Waiting on you", { exact: false }))
          .toExist()
          // Announced once: the line's actions, such as a ticking timer, stay outside the alert.
          .expect(HtmlLocator.role("alert"))
          .toHaveText("Waiting on you Unlock your phone")
          // The thread's own work keeps the one Stop.
          .expect(button("Stop"))
          .toBeAbsent();
        const rest = yield* HtmlScene.make(BackgroundWorkLine, props);
        rest
          .shared(I18n, { locale: "en" })
          .loaded("work", [...unlock, ...shell])
          .expectMount(MarkTextCutOff({}))
          .expect(Locator.text("Running · pnpm dev", { exact: false }))
          .toExist()
          .expect(button("Stop"))
          .toExist();
      }),
  );

  it.effect("Details shows only when it adds to the line or the line is cut off (#49162)", () =>
    Effect.gen(function* () {
      const details = button("Details");
      const lone = yield* HtmlScene.make(BackgroundWorkLine, {
        environmentId,
        threadId,
        stopDisabled: false,
        streamsOutput: false,
        appearance: "dark",
        hidden: false,
      });
      lone
        .shared(I18n, { locale: "en" })
        .loaded("work", shell)
        .expectMount(MarkTextCutOff({}))
        .expect(details.pipe(Locator.and(Locator.className("hidden"))))
        .toExist()
        .expect(details.pipe(Locator.and(Locator.className("in-data-text-cut-off:inline-flex"))))
        .toExist();

      const several = yield* HtmlScene.make(BackgroundWorkLine, {
        environmentId,
        threadId,
        stopDisabled: true,
        streamsOutput: false,
        appearance: "dark",
        hidden: false,
      });
      several
        .shared(I18n, { locale: "en" })
        .loaded("work", subagents)
        .expect(details.pipe(Locator.and(Locator.className("hidden"))))
        .toBeAbsent();

      // A running command's Details shows once its output printed something.
      const itemId = TurnItemId.make("bash-1");
      const running: BackgroundWork = shell.map((entry) => ({
        ...entry,
        detail: entry.line === null ? null : { ...entry.line, commandItemId: itemId },
      }));
      const printing = yield* HtmlScene.make(BackgroundWorkLine, {
        environmentId,
        threadId,
        stopDisabled: false,
        streamsOutput: true,
        appearance: "dark",
        hidden: false,
      });
      printing
        .shared(I18n, { locale: "en" })
        .loaded("work", running)
        .expectMount(MarkTextCutOff({}))
        .expect(details.pipe(Locator.and(Locator.className("hidden"))))
        .toExist()
        .loaded("probe", { text: "ready", truncated: false, running: true })
        .expect(details.pipe(Locator.and(Locator.className("hidden"))))
        .toBeAbsent();
    }),
  );

  it.effect(
    "a subagent row shows its child thread's status without a turn item, and the agent's hover card with one, as apps/web (#55901)",
    () =>
      Effect.gen(function* () {
        const reviewThreadId = ThreadId.make("child-2");
        const work: BackgroundWork = [
          {
            task: {
              taskId: "agent-1",
              kind: "subagent",
              description: "Audit tests",
              childThreadId,
            },
            line: null,
            detail: null,
            childStatus: "completed",
          },
          {
            task: { taskId: "agent-2", kind: "subagent", description: "Review" },
            line: null,
            detail: {
              command: null,
              commandItemId: null,
              threadId,
              running: true,
              status: "running",
              startedAtMs: null,
              activity: null,
              updatedAtMs: 0,
              remoteChild: null,
              subagent: {
                title: "Review",
                childThreadId: reviewThreadId,
                detail: null,
                member: {
                  id: "item-2",
                  title: "Review",
                  driver: "codex",
                  status: "waiting",
                  result: "",
                  progress: "",
                  startedAt: null,
                  completedAt: null,
                  childThreadId: reviewThreadId,
                  remoteLabel: null,
                  remote: null,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  origin: "provider_native",
                  model: null,
                  modelSelection: null,
                },
              },
            },
          },
        ];
        const s = yield* HtmlScene.make(BackgroundWorkLine, {
          environmentId,
          threadId,
          stopDisabled: true,
          streamsOutput: false,
          appearance: "dark",
          hidden: false,
        });
        s.shared(I18n, { locale: "en" })
          .loaded("work", work)
          .click(button("Details"))
          .expect(HtmlLocator.role("button", { name: "Open subagent: Audit tests" }))
          .toHaveAttribute("aria-description", "Done")
          .expect(HtmlLocator.role("button", { name: "Open subagent: Review" }))
          .toHaveAttribute("aria-description", "Waiting")
          .expect(HtmlLocator.role("button", { name: "Open subagent: Review" }))
          .toHaveAttribute("data-tooltip-trigger");
      }),
  );

  it.effect("a running command the turn awaits says Waiting in Details, as apps/web (#62161)", () =>
    Effect.gen(function* () {
      const itemId = TurnItemId.make("bash-1");
      const s = yield* HtmlScene.make(BackgroundWorkLine, {
        environmentId,
        threadId,
        stopDisabled: false,
        streamsOutput: true,
        appearance: "dark",
        hidden: false,
      });
      s.shared(I18n, { locale: "en" })
        .loaded("work", [
          {
            task: {
              taskId: "shell-1",
              kind: "command",
              description: "Audit",
              itemId,
              awaited: true,
            },
            line: null,
            detail: {
              command: "sleep 600 && echo done",
              commandItemId: itemId,
              threadId,
              running: true,
              status: "running",
              startedAtMs: 1_000,
              activity: null,
              updatedAtMs: 0,
              remoteChild: null,
              subagent: null,
            },
          },
        ])
        .click(button("Details"))
        .expectMount(MarkLinesCutOff({}))
        .expect(
          Locator.inside(
            HtmlLocator.role("region", { name: "Commands" }),
            Locator.text("Waiting", { exact: false }),
          ),
        )
        .toExist()
        // Space scrolls the focused list instead of typing into the composer, as apps/web.
        .expect(
          Locator.inside(
            HtmlLocator.role("region", { name: "Background work" }),
            Locator.attr("aria-keyshortcuts", "Space Shift+Space"),
          ),
        )
        .toExist();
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

describe("ThreadNow", () => {
  it.effect("the goal line offers Resume while idle and Clear always", () =>
    Effect.gen(function* () {
      const goal = {
        objective: "Ship the release",
        status: "paused" as const,
        tokensUsed: 12_000,
      };
      const s = yield* HtmlScene.make(ThreadNow, nowProps);
      s.shared(I18n, { locale: "en" })
        .loaded("work", [])
        .loaded("runStop", null)
        .loaded("goal", goal)
        .expect(button("Goal paused · 12k tokens"))
        .toExist()
        .expect(Locator.text("Ship the release", { exact: false }))
        .toExist()
        .click(button("Resume"))
        .emitted(
          ThreadNowEvents.RequestedCommand({
            text: "/goal resume",
            failureMessage: "Failed to resume goal.",
          }),
        );

      const working = yield* HtmlScene.make(ThreadNow, { ...nowProps, working: true });
      working
        .shared(I18n, { locale: "en" })
        .loaded("work", [])
        .loaded("runStop", null)
        .loaded("goal", { objective: "Ship the release", status: "active" as const })
        .expect(button("Pursuing goal"))
        .toExist()
        .expect(button("Resume"))
        .toBeAbsent()
        .expect(button("Clear"))
        .toExist();
    }),
  );

  it.effect("the goal line offers only the controls the thread's provider accepts", () =>
    Effect.gen(function* () {
      const goal = { objective: "Ship the release", status: "paused" as const };
      const claude = yield* HtmlScene.make(ThreadNow, {
        ...nowProps,
        driver: ProviderDriverKind.make("claudeAgent"),
      });
      claude
        .shared(I18n, { locale: "en" })
        .loaded("work", [])
        .loaded("runStop", null)
        .loaded("goal", goal)
        .expect(button("Resume"))
        .toBeAbsent()
        .expect(button("Clear"))
        .toExist();

      const antigravity = yield* HtmlScene.make(ThreadNow, {
        ...nowProps,
        driver: ProviderDriverKind.make("antigravity"),
      });
      antigravity
        .shared(I18n, { locale: "en" })
        .loaded("work", [])
        .loaded("runStop", null)
        .loaded("goal", goal)
        .expect(button("Goal paused"))
        .toExist()
        .expect(button("Resume"))
        .toBeAbsent()
        .expect(button("Clear"))
        .toBeAbsent();
    }),
  );
});
