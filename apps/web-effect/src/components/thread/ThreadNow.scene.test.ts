import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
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
  CommandOutputPanel,
  ForceStopThread,
  ShellCommandBlock,
  StopBackgroundWork,
  ThreadNow,
  ThreadNowEvents,
  ThreadNowMessage,
  ThreadSyncStatus,
} from "./ThreadNow.ts";
import { FollowOutputEnd, MarkLinesCutOff, MarkTextCutOff, ResizeCommandOutput } from "./mounts.ts";
import { WatchedPullRequests } from "./WatchedPullRequests.ts";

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
        .expect(Locator.text("Running · pnpm dev"))
        .toExist()
        .click(button("Stop"))
        .expectExact(StopBackgroundWork.make({ threadId }))
        .expect(button("Stopping..."))
        .toHaveAttribute("disabled")
        .resolve(StopBackgroundWork, BackgroundWorkLineMessage.AcceptedStop());
    }),
  );

  it.effect("work only the user can finish gets its own Waiting on you line, as apps/web", () =>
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
        .expect(Locator.text("Waiting on you"))
        .toExist()
        // The thread's own work keeps the one Stop.
        .expect(button("Stop"))
        .toBeAbsent();
      const rest = yield* HtmlScene.make(BackgroundWorkLine, props);
      rest
        .shared(I18n, { locale: "en" })
        .loaded("work", [...unlock, ...shell])
        .expectMount(MarkTextCutOff({}))
        .expect(Locator.text("Running · pnpm dev"))
        .toExist()
        .expect(button("Stop"))
        .toExist();
    }),
  );

  it.effect("subagents the agent waits on read as a count with the newest one's progress", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackgroundWorkLine, {
        environmentId,
        threadId,
        stopDisabled: true,
        streamsOutput: false,
        appearance: "dark",
        hidden: false,
      });
      s.shared(I18n, { locale: "en" })
        .loaded("work", subagents)
        .expect(Locator.text("Waiting on 2 subagents"))
        .toExist()
        .expect(Locator.text("Audit tests: Reading files"))
        .toExist()
        .expect(button("Stop"))
        .toHaveAttribute("disabled")
        // Details expands the work under the line, and Hide folds it away again.
        .expect(button("Details"))
        .toHaveAttribute("aria-expanded", "false")
        .click(button("Details"))
        .expect(button("Hide"))
        .toHaveAttribute("aria-expanded", "true")
        .expect(HtmlLocator.role("region", { name: "Background work" }))
        .toExist()
        .click(button("Open subagent: Audit tests"))
        .emitted(BackgroundWorkLineEvents.RequestedOpenThread({ threadId: childThreadId }))
        // Opening a subagent leaves the details open beside it.
        .expect(HtmlLocator.role("region", { name: "Background work" }))
        .toExist()
        .click(button("Hide"))
        .expect(HtmlLocator.role("region", { name: "Background work" }))
        .toBeAbsent()
        .expect(button("Details"))
        .toHaveAttribute("aria-expanded", "false");
    }),
  );

  it.effect("a remote task's Open subagent reads it through the link, or opens it in place", () =>
    Effect.gen(function* () {
      const studio = EnvironmentId.make("studio");
      const remoteThreadId = ThreadId.make("remote-1");
      const remote: BackgroundWork = [
        {
          task: { taskId: "agent-1", kind: "subagent", description: "Audit tests" },
          line: null,
          detail: {
            command: null,
            commandItemId: null,
            threadId,
            running: true,
            status: "running",
            startedAtMs: 1_000,
            activity: null,
            updatedAtMs: 2_000,
            remoteChild: { environmentId: studio, threadId: remoteThreadId, label: "Studio" },
            subagent: null,
          },
        },
      ];
      const props = {
        environmentId,
        threadId,
        stopDisabled: true,
        streamsOutput: false,
        appearance: "dark" as const,
        hidden: false,
      };
      const opens = { viaEnvironmentId: environmentId, environmentId: studio };
      const target = {
        viaEnvironmentId: environmentId,
        environmentId: studio,
        threadId: remoteThreadId,
        label: "Studio",
        title: "Audit tests",
      };
      const press = {
        button: 0,
        x: 0,
        y: 0,
        shift: false,
        ctrl: true,
        alt: false,
        meta: true,
        pointerId: -1,
        pointerType: "mouse",
      };
      const linked = yield* HtmlScene.make(BackgroundWorkLine, props);
      linked
        .shared(I18n, { locale: "en" })
        .loaded("work", remote)
        .click(button("Details"))
        .loaded("remoteOpens", opens, { mode: "linked", label: null })
        .click(button("Open subagent: Audit tests"))
        .emitted(BackgroundWorkLineEvents.RequestedOpenLinkedThread({ target, intent: "primary" }))
        .loaded("remoteOpens", opens, { mode: "linked", label: null })
        .fire(button("Open subagent: Audit tests"), "click", press)
        .emitted(
          BackgroundWorkLineEvents.RequestedOpenLinkedThread({ target, intent: "alternate" }),
        );

      const direct = yield* HtmlScene.make(BackgroundWorkLine, props);
      direct
        .shared(I18n, { locale: "en" })
        .loaded("work", remote)
        .click(button("Details"))
        .loaded("remoteOpens", opens, { mode: "direct", label: "Studio" })
        .click(button("Open subagent: Audit tests"))
        .emitted(
          BackgroundWorkLineEvents.RequestedOpenRemoteThread({
            environmentId: studio,
            threadId: remoteThreadId,
          }),
        );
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

  it.effect("draws nothing while a Stop in progress shows in its place", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackgroundWorkLine, {
        environmentId,
        threadId,
        stopDisabled: false,
        streamsOutput: false,
        appearance: "dark",
        hidden: true,
      });
      s.shared(I18n, { locale: "en" }).loaded("work", shell).expect(button("Stop")).toBeAbsent();
    }),
  );

  it.effect("pull request watches read as one group in the line, as apps/web", () =>
    Effect.gen(function* () {
      const watch = (reference: string): BackgroundWork[number] => ({
        task: {
          taskId: `pull-request-watch:pingdotgg/t3code${reference}`,
          kind: "monitor",
          description: `Watching pingdotgg/t3code${reference}`,
        },
        line: null,
        detail: null,
      });
      const s = yield* HtmlScene.make(BackgroundWorkLine, {
        environmentId,
        threadId,
        stopDisabled: true,
        streamsOutput: false,
        appearance: "dark",
        hidden: false,
      });
      s.shared(I18n, { locale: "en" })
        .loaded("work", [watch("#12"), watch("#13"), ...subagents.slice(1)])
        .expect(Locator.text("Fix lint, Watching pull requests #12 and #13"))
        .toExist();
    }),
  );

  it.effect("Details groups subagents, puts one asking a question first, and lists watches", () =>
    Effect.gen(function* () {
      const watch: BackgroundWork[number] = {
        task: {
          taskId: "pull-request-watch:github.com/pingdotgg/t3code#12",
          kind: "monitor",
          description: "Watching pull request #12",
        },
        line: null,
        detail: null,
      };
      const opened = {
        _tag: "RequestedOpenChangeRequest" as const,
        url: "https://github.com/pingdotgg/t3code/pull/12",
        ask: null,
        external: false,
      };
      const s = yield* HtmlScene.make(BackgroundWorkLine, {
        environmentId,
        threadId,
        stopDisabled: true,
        streamsOutput: false,
        appearance: "dark",
        hidden: false,
        childInputs: [
          {
            environmentId,
            threadId: childThreadId,
            title: "Audit tests",
            sideChat: false,
            approval: false,
          },
        ],
      });
      s.shared(I18n, { locale: "en" })
        .loaded("work", [...subagents.toReversed(), watch])
        .click(button("Details"))
        .expect(HtmlLocator.role("heading", { name: "Subagents" }))
        .toExist()
        // The subagent waiting on a question names it instead of its status, and comes first.
        .expect(HtmlLocator.role("button", { name: "Audit testsOpen question" }))
        .toExist()
        .expect(Locator.text("Fix lint"))
        .toExist()
        .click(HtmlLocator.role("button", { name: "Audit testsOpen question" }))
        .emitted(BackgroundWorkLineEvents.RequestedOpenThread({ threadId: childThreadId }))
        .childEmit(WatchedPullRequests, "watched-pull-requests", opened)
        .emitted(BackgroundWorkLineEvents.RequestedOpenChangeRequest(opened));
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

  it.effect("draws nothing without background work", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackgroundWorkLine, {
        environmentId,
        threadId,
        stopDisabled: false,
        streamsOutput: false,
        appearance: "dark",
        hidden: false,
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

describe("BackgroundWorkLine details", () => {
  it.effect("a running command shows its highlighted command and its live output", () =>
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
            task: { taskId: "shell-1", kind: "command", description: "Audit", itemId },
            line: null,
            detail: {
              command: "python3 audit.py -j 6",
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
        .expect(Locator.text("Audit"))
        .toExist()
        // The command reads behind a prompt, clamped until Show more when it runs long.
        .expect(Locator.text("$"))
        .toExist()
        .expect(button("Show more").pipe(Locator.and(Locator.className("hidden"))))
        .toExist()
        .click(button("Show more"))
        .expect(button("Show less"))
        .toHaveAttribute("aria-expanded", "true")
        .expect(HtmlLocator.role("region", { name: "Output" }))
        .toExist();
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
          Locator.inside(HtmlLocator.role("region", { name: "Commands" }), Locator.text("Waiting")),
        )
        .toExist();
    }),
  );
});

describe("ShellCommandBlock", () => {
  it.effect("draws the command plain, then in the highlighter's colours", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ShellCommandBlock, {
        command: "git status",
        appearance: "dark",
      });
      s.expect(Locator.text("git"))
        .toExist()
        .loaded("tokens", [
          [
            { content: "git", offset: 0, color: "#ff0000" },
            { content: " status", offset: 3, color: "#00ff00", fontStyle: 1 },
          ],
        ])
        .expect(Locator.text("git"))
        .toHaveStyle({ color: "#ff0000" })
        .expect(Locator.text("status"))
        .toHaveStyle({ color: "#00ff00", fontStyle: "italic" });
    }),
  );
});

describe("CommandOutputPanel", () => {
  const props = {
    environmentId,
    threadId,
    itemId: TurnItemId.make("bash-1"),
    appearance: "dark" as const,
  };

  it.effect("streams coloured output, and says when the start was cut", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CommandOutputPanel, props);
      s.shared(I18n, { locale: "en" })
        .expect(Locator.text("Loading output…"))
        .toExist()
        .loaded("output", {
          text: "\u001b[31mfailed\u001b[0m done",
          truncated: true,
          running: true,
        })
        .expect(Locator.text("Earlier output not shown"))
        .toExist()
        .expect(Locator.text("failed"))
        .toExist()
        .expect(Locator.text("failed"))
        .toHaveStyle({ color: "#f47067" })
        .expectMount(FollowOutputEnd({}));
    }),
  );

  it.effect("Details' output has a handle that resizes it, as apps/web", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CommandOutputPanel, { ...props, resizable: true });
      s.shared(I18n, { locale: "en" })
        .loaded("output", { text: "ready", truncated: false, running: true })
        .expectMount(FollowOutputEnd({}))
        .expectMount(ResizeCommandOutput({}))
        .expect(HtmlLocator.role("separator", { name: "Resize command output" }))
        .toHaveAttribute("tabindex", "0");
    }),
  );

  it.effect("a finished command with nothing printed says so", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CommandOutputPanel, props);
      s.shared(I18n, { locale: "en" })
        .loaded("output", { text: "", truncated: false, running: false })
        .expect(Locator.text("No output."))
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
const runId = RunId.make("run-1");
const stop = (state: "stopping" | "unresponsive") => ({
  state,
  runId,
  requestedAt: "2026-12-04T00:00:00.000Z",
  background: false,
});

describe("ThreadNow", () => {
  it.effect("a Stop in progress takes the work line's place", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadNow, nowProps);
      s.shared(I18n, { locale: "en" })
        .loaded("work", [])
        .loaded("goal", null)
        .loaded("runStop", stop("stopping"))
        .expect(Locator.text("Stopping"))
        .toExist()
        .expect(HtmlLocator.role("alert"))
        .toBeAbsent()
        .expect(button("Force stop"))
        .toBeAbsent()
        .expect(Locator.text("Agent not responding to Stop"))
        .toBeAbsent();
    }),
  );

  it.effect("an agent that ignores Stop needs the user, and Force stop ends it", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadNow, {
        ...nowProps,
        childInputs: [
          {
            environmentId,
            threadId: ThreadId.make("child-1"),
            title: "Audit tests",
            sideChat: false,
            approval: false,
          },
        ],
      });
      s.shared(I18n, { locale: "en" })
        .loaded("work", [])
        .loaded("goal", null)
        .loaded("runStop", stop("unresponsive"))
        // The unanswered Stop takes the place of the child's question.
        .expect(HtmlLocator.role("alert"))
        .toHaveText(
          "Agent not responding to Stop It may be short on memory. Force stop kills its processes.Force stop",
        )
        .expect(Locator.text("Subagent needs input"))
        .toBeAbsent()
        .click(button("Force stop"))
        .expectExact(ForceStopThread.make({ threadId, runId, locale: "en" }))
        .expect(button("Force stopping..."))
        .toBeDisabled()
        .resolve(ForceStopThread, ThreadNowMessage.CompletedForceStop({ toast: null }))
        .expect(button("Force stop"))
        .toBeDisabled(false);
    }),
  );

  it.effect("work only the user can finish takes the questions line's place, as apps/web", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadNow, {
        ...nowProps,
        childInputs: [
          {
            environmentId,
            threadId: ThreadId.make("child-1"),
            title: "Audit tests",
            sideChat: false,
            approval: true,
          },
        ],
      });
      s.shared(I18n, { locale: "en" })
        .loaded("work", [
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
        ])
        .loaded("goal", null)
        .loaded("runStop", null)
        .expect(button("Open approval"))
        .toBeAbsent();
    }),
  );

  it.effect("a subagent's question asks the user, and opens the subagent", () =>
    Effect.gen(function* () {
      const childId = ThreadId.make("child-1");
      const remote = EnvironmentId.make("env-2");
      const s = yield* HtmlScene.make(ThreadNow, {
        ...nowProps,
        childInputs: [
          {
            environmentId: remote,
            threadId: childId,
            title: "Audit tests",
            sideChat: false,
            approval: true,
          },
        ],
      });
      s.shared(I18n, { locale: "en" })
        .loaded("work", [])
        .loaded("goal", null)
        .loaded("runStop", null)
        .expect(HtmlLocator.role("alert"))
        .toHaveText("Subagent needs approval Audit testsOpen approval")
        .click(button("Open approval"))
        .emitted(ThreadNowEvents.RequestedOpenThread({ environmentId: remote, threadId: childId }));

      const waiting = yield* HtmlScene.make(ThreadNow, {
        ...nowProps,
        awaitingUser: true,
        childInputs: [
          {
            environmentId,
            threadId: childId,
            title: "Audit tests",
            sideChat: false,
            approval: false,
          },
        ],
      });
      waiting
        .shared(I18n, { locale: "en" })
        .loaded("work", [])
        .loaded("goal", null)
        .loaded("runStop", null)
        .expect(HtmlLocator.role("alert"))
        .toBeAbsent();
    }),
  );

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
        .expect(Locator.text("Ship the release"))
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
