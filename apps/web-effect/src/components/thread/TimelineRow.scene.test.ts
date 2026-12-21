import {
  ComposerContextId,
  EnvironmentId,
  ProviderInstanceId,
  RuntimeRequestId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Component } from "effect/ui";
// oxlint-disable-next-line no-restricted-imports -- a scene stands in for the approval menu's kit child
import { Menu, MenuEvents } from "effect/ui/kit";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { projectThreadSnapshot, ThreadRow, type WorkEntry } from "../../domain/thread/timeline.ts";
import { item, projection } from "../../domain/thread/timeline.test-fixtures.ts";
import type { TurnItemFields } from "../../services/ThreadProjection.test-fixtures.ts";
import { MountFileReadHighlight } from "../../lib/fileReadHighlight.ts";
import { ReadAloudRoot } from "./ReadAloud.ts";
import { MountThoughtPreview } from "../../lib/markdown/thoughtPreview.ts";
import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";
import type { WorkflowMember } from "../../domain/thread/workflowOpening.ts";
import { I18n } from "../../i18n/I18n.ts";
import { ObserveVisibleAnimation } from "../../lib/visibleAnimation.ts";
import { ChatMarkdown, ChatMarkdownEvents } from "../../lib/wordsMarkdown.ts";
import {
  MeasureTallEnoughToFold,
  RememberToolIcon,
  RevealOnFindMatch,
  TimelineRow,
  TimelineRowEvents,
} from "./TimelineRow.ts";

const threadId = ThreadId.make("thread-1");

/** A primary-button press with no modifiers, as `click` sends; tests override what they need. */
const press = {
  button: 0,
  x: 0,
  y: 0,
  shift: false,
  ctrl: false,
  alt: false,
  meta: false,
  pointerId: -1,
  pointerType: "mouse",
};

const base = {
  threadId,
  theme: "dark" as const,
  busy: false,
  findQuery: "",
  readOnly: false,
  guestShareId: null,
  timestampFormat: "locale" as const,
  cwd: "/repo",
};

const steer = ThreadRow.UserMessage({
  id: "u2",
  messageId: "u2",
  runId: null,
  text: "Use the other file",
  createdAt: "",
  attachments: [],
  images: [],
  context: [],
  guest: null,
  attribution: null,
  sender: null,
  intent: "steer",
  unread: true,
  rewind: null,
});

const requestId = RuntimeRequestId.make("request-1");

const approval = ThreadRow.ApprovalRequest({
  id: "approval-1",
  requestId,
  requestKind: "command",
  prompt: "printf 'probe' > out.txt",
  reason: "",
  status: "pending",
  appName: "",
  options: null,
  live: true,
  fullAccessOverride: null,
  pushHooks: null,
});

// The chat markdown children whose props restrict the mentions they chip.
const restrictedMarkdown = (kinds: "models" | "none") => {
  const find = (node: Locator.Node): ReadonlyArray<Locator.Node> => [
    ...(node.props?.["mentionKinds"] === kinds ? [node] : []),
    ...(node.children ?? []).flatMap(find),
  ];
  return Locator.make(`ChatMarkdown(mentionKinds: ${kinds})`, <N extends Locator.Node>(root: N) =>
    find(root).filter((node): node is N => node.props?.["markdown"] !== undefined),
  );
};

describe("TimelineRow", () => {
  it.effect("a plan chips model mentions alone, as apps/web passes it no skills", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: ThreadRow.ProposedPlan({
          id: "plan-1",
          foldId: null,
          markdown: "# Plan\n\nAsk model:codex/gpt-6.1 to run $review.",
          streaming: false,
          status: "proposed",
        }),
      });
      s.expect(restrictedMarkdown("models")).toHaveCount(1);
    }),
  );

  it.effect("a pane that cannot fork, as a subagent's, offers no fork, as apps/web", () =>
    Effect.gen(function* () {
      const answer = ThreadRow.AssistantMessage({
        id: "answer-1",
        messageId: "msg-answer",
        foldId: null,
        runId: RunId.make("run-1"),
        text: "Done.",
        streaming: false,
        createdAt: "",
        updatedAt: "",
        status: "completed",
        embedsResult: false,
        canFork: true,
      });
      const fork = HtmlLocator.role("button", { name: "Fork from this response" });
      const readAloud = ReadAloudRoot({ id: ":thread-1:msg-answer", markdown: "Done." });
      const thread = yield* HtmlScene.make(TimelineRow, { ...base, row: answer });
      thread.expectMount(readAloud).expect(fork).toExist();
      const subagent = yield* HtmlScene.make(TimelineRow, { ...base, row: answer, noFork: true });
      subagent.expectMount(readAloud).expect(fork).toBeAbsent();
    }),
  );

  it.effect("shimmers a compaction in progress, paused while it is off screen", () =>
    Effect.gen(function* () {
      // apps/web's live-activity-focus: ObserveVisibleAnimation runs the CSS shimmer only on screen.
      const compaction = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: ThreadRow.Compaction({
          id: "compaction-1",
          foldId: null,
          title: "",
          label: "Compacting context…",
          before: null,
          after: null,
          failure: null,
          active: true,
        }),
      });
      compaction.expectMount(ObserveVisibleAnimation({}));
      const working = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: ThreadRow.Working({ id: "working-1", startedAt: "", compacting: true }),
      });
      working.expectMount(ObserveVisibleAnimation({}));
    }),
  );

  it.effect("reads a compaction's token counts in the app language, as apps/web (#56225)", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: ThreadRow.Compaction({
          id: "compaction-2",
          foldId: null,
          title: "",
          label: "Context compacted",
          before: 123_456,
          after: 12_345,
          failure: null,
          active: false,
        }),
      });
      s.shared(I18n, { locale: "de" })
        .expect(Locator.attr("data-timeline-row", "compaction"))
        .toHaveAttribute("aria-label", "Context compacted (123K → 12,3K tokens)");
    }),
  );

  it.effect(
    "lines a compaction notice up with the tool calls, its failure selectable, as apps/web (#55117)",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(TimelineRow, {
          ...base,
          row: ThreadRow.Compaction({
            id: "compaction-3",
            foldId: null,
            title: "",
            label: "Context compaction failed",
            before: null,
            after: null,
            failure: "Request timed out",
            active: false,
          }),
        });
        s.shared(I18n, { locale: "en" })
          .expect(Locator.attr("data-timeline-row", "compaction"))
          .toHaveAttribute("class", "py-1")
          .expect(Locator.text("Request timed out"))
          .toHaveAttribute("class", "select-text!");
      }),
  );

  it.effect(
    "a right-to-left folded agent message keeps its opening words, as apps/web (#60290)",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(TimelineRow, {
          ...base,
          row: ThreadRow.UserMessage({
            ...steer,
            intent: "turn_start",
            unread: false,
            attribution: "agent",
            text: "הסקירה הסתיימה\n\nהמיגרציה מוחקת את האינדקס.",
          }),
        });
        s.shared(I18n, { locale: "en" })
          .expect(Locator.text("הסקירה הסתיימה"))
          .toHaveAttribute("dir", "rtl");
        s.expectMount(RevealOnFindMatch({}));
        s.expectMount(MeasureTallEnoughToFold());
      }),
  );

  it.effect("marks a steer the agent has not read yet, and only the first of a run", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, { ...base, row: steer });
      s.expect(Locator.text("Steer · waiting to be read")).toExist();
      s.expectMount(MeasureTallEnoughToFold());
      const continued = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: steer,
        continuesSteer: true,
      });
      continued.expect(Locator.text("Steer · waiting to be read")).toBeAbsent();
      continued.expectMount(MeasureTallEnoughToFold());
    }),
  );

  it.effect(
    "asks for approval in one card and answers from its actions, as apps/web (#53224)",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(TimelineRow, { ...base, row: approval });
        s.expect(Locator.text("Command approval"))
          .toExist()
          .click(HtmlLocator.role("button", { name: "Approve" }))
          .emitted(TimelineRowEvents.DecidedApproval({ requestId, decision: "accept" }))
          // "Always allow this session" waits behind the "More" menu, as apps/web's.
          .expect(HtmlLocator.role("button", { name: "Always allow this session" }))
          .toBeAbsent();
      }),
  );

  it.effect(
    "offers to remember a project approval only with the settings grant, as apps/web (#56425)",
    () =>
      Effect.gen(function* () {
        const remembered = ThreadRow.ApprovalRequest({
          ...approval,
          options: [
            { decision: "decline", label: "Decline", warning: null },
            { decision: "accept", label: "Approve", warning: null },
            { decision: "acceptAlways", label: "Always allow", warning: null, scope: "project" },
          ],
        });
        const projectOption = HtmlLocator.role("menuitem", {
          name: "Always allow in this project",
        });
        const open = MenuEvents.RequestedOpen({ triggerId: null, reason: "trigger-press" });
        const denied = yield* HtmlScene.make(TimelineRow, { ...base, row: remembered });
        denied.expect(HtmlLocator.role("button", { name: "More approval options" })).toBeAbsent();
        const s = yield* HtmlScene.make(TimelineRow, {
          ...base,
          row: remembered,
          canRememberApproval: true,
        });
        s.childEmit(Menu, "more-approval-options", open)
          .expect(projectOption)
          .toExist()
          .childEmit(Menu, "more-approval-options", MenuEvents.Picked({ value: "acceptAlways" }))
          .emitted(TimelineRowEvents.DecidedApproval({ requestId, decision: "acceptAlways" }));
      }),
  );

  it.effect("collapses a long plan with carriage-return line endings (#49249)", () =>
    Effect.gen(function* () {
      const plan = ["# Plan", ...Array.from({ length: 21 }, (_, i) => `- Step ${i + 1}`)].join(
        "\r",
      );
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: ThreadRow.ProposedPlan({
          id: "plan-1",
          foldId: null,
          markdown: plan,
          streaming: false,
          status: "proposed",
        }),
      });
      s.expect(HtmlLocator.role("button", { name: "Expand plan" }))
        .toExist()
        .expectMount(RevealOnFindMatch({}));
    }),
  );

  it.effect("draws the approval actions as real buttons, not text links (#47713)", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, { ...base, row: approval });
      s.expect(HtmlLocator.role("button", { name: "Approve" }))
        .toHaveAttribute("data-slot", "button")
        .expect(HtmlLocator.role("button", { name: "Decline" }))
        .toHaveAttribute("data-slot", "button")
        .expect(HtmlLocator.role("button", { name: "More approval options" }))
        .toHaveAttribute("data-slot", "button")
        .expect(HtmlLocator.role("button", { name: "More approval options" }))
        .toHaveText("")
        .expect(Locator.text("·"))
        .toBeAbsent();
    }),
  );

  it.effect("names the reset time of a usage limit", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: ThreadRow.ProviderError({
          id: "error-1",
          foldId: null,
          createdAt: "2026-12-02T10:00:00.000Z",
          status: "failed",
          usageLimit: true,
          resetAt: null,
          message: "Usage limit reached",
          detail: "You hit your limit",
          verificationUrl: null,
        }),
      });
      s.expect(Locator.text("Usage limit reached."))
        .toExist()
        .expect(Locator.text("You hit your limit"))
        .toBeAbsent();
    }),
  );

  it.effect("draws a workflow's script message as its plan, with its phases and agents", () =>
    Effect.gen(function* () {
      const childThreadId = ThreadId.make("child-1");
      const agent = (id: string, title: string, overrides: Partial<WorkflowMember> = {}) => ({
        id,
        title,
        status: "running" as const,
        detail: null,
        model: "gpt-5",
        effort: null,
        speed: null,
        progress: null,
        result: null,
        startedAt: null,
        completedAt: null,
        childThreadId: null,
        ...overrides,
      });
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: ThreadRow.UserMessage({
          ...steer,
          intent: "turn_start",
          unread: false,
          text: "await agent('Write code')",
          workflowOpening: {
            title: "Ship it",
            description: "Write and review the change",
            agents: "3 agents · 1 working",
            script: "await agent('Write code')",
            driver: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            phases: [
              {
                index: 0,
                title: "Build",
                settledCount: 1,
                members: [
                  agent("a-1", "Write code", {
                    childThreadId,
                    startedAt: "2026-12-03T00:00:00.000Z",
                    detail: "Editing files",
                  }),
                  agent("a-2", "Lint", { status: "failed", detail: "Lint failed" }),
                ],
              },
            ],
            unphasedMembers: [agent("a-3", "Review")],
          },
        }),
      });
      s.expect(HtmlLocator.role("region", { name: "Workflow started: Ship it" }))
        .toExist()
        // apps/web draws the script with no thread: no mention chips.
        .expect(restrictedMarkdown("none"))
        .toHaveCount(1)
        .expect(Locator.text("Write and review the change"))
        .toExist()
        .expect(Locator.text("3 agents · 1 working"))
        .toExist()
        .expect(HtmlLocator.role("region", { name: "Build phase" }))
        .toExist()
        .expect(Locator.text("1/2"))
        .toExist()
        .expect(Locator.text("Lint failed"))
        .toExist()
        .expect(Locator.text("Review"))
        .toExist()
        .expect(Locator.text("Show full script"))
        .toBeAbsent()
        // A script twice the fold's height folds.
        .mounted(MeasureTallEnoughToFold(), true)
        // Find opens a folded script on a match in it.
        .expectMount(RevealOnFindMatch())
        // Only an agent with its own thread opens it.
        .expect(HtmlLocator.role("button", { name: "Open Lint" }))
        .toBeAbsent()
        .click(HtmlLocator.role("button", { name: "Open Write code" }))
        .emitted(
          TimelineRowEvents.RequestedOpenThread({ threadId: childThreadId, intent: "primary" }),
        )
        .click(HtmlLocator.role("button", { name: "Show full script" }))
        .emitted(TimelineRowEvents.ToggledDisclosure())
        .expect(HtmlLocator.role("button", { name: "Show less" }))
        .toExist();
    }),
  );

  it.effect("shows a subagent as apps/web's lifecycle row, which opens its thread", () =>
    Effect.gen(function* () {
      const childThreadId = ThreadId.make("child-1");
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: ThreadRow.Subagent({
          id: "sub-1",
          foldId: null,
          runId: null,
          members: [member("sub-1", "Check the tests", childThreadId)],
        }),
      });
      const row = HtmlLocator.role("button", { name: "Open Check the tests" });
      // apps/web useSideThreadTrigger: the modifier (Cmd on a Mac, Ctrl elsewhere) or a middle
      // click opens it in the place the setting does not name.
      s.expect(HtmlLocator.role("status", { name: "Running" }))
        .toExist()
        .click(row)
        .emitted(
          TimelineRowEvents.RequestedOpenThread({ threadId: childThreadId, intent: "primary" }),
        )
        .fire(row, "click", { ...press, meta: true, ctrl: true })
        .emitted(
          TimelineRowEvents.RequestedOpenThread({ threadId: childThreadId, intent: "alternate" }),
        )
        .fire(row, "mousedown", { ...press, button: 1 })
        .emitted(
          TimelineRowEvents.RequestedOpenThread({ threadId: childThreadId, intent: "alternate" }),
        )
        .expectDefaultPrevented()
        .keydown(row, "Enter", { meta: true, ctrl: true })
        .emitted(
          TimelineRowEvents.RequestedOpenThread({ threadId: childThreadId, intent: "alternate" }),
        );
    }),
  );

  it.effect("a task on a linked machine opens there, as apps/web's remote subagent row", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        environmentId: EnvironmentId.make("here"),
        row: ThreadRow.Subagent({
          id: "sub-1",
          foldId: null,
          runId: null,
          members: [
            {
              ...member("sub-1", "Check the tests", null),
              remoteLabel: "Studio",
              remote: { environmentId: EnvironmentId.make("studio"), threadId: ThreadId.make("t") },
            },
          ],
        }),
      });
      s.loaded(
        "subagentProviders",
        { environmentId: EnvironmentId.make("studio") },
        ServerConfigFixtures.serverConfig(),
      )
        .loaded(
          "remoteOpens",
          {
            viaEnvironmentId: EnvironmentId.make("here"),
            environmentId: EnvironmentId.make("studio"),
          },
          { mode: "linked", label: null },
        )
        .expect(Locator.text("on Studio"))
        .toExist()
        // apps/web useLinkedThreadOpener: read-only through this machine's link.
        .click(HtmlLocator.role("button", { name: "Open Check the tests" }))
        .emitted(
          TimelineRowEvents.RequestedOpenLinkedThread({
            target: {
              viaEnvironmentId: EnvironmentId.make("here"),
              environmentId: EnvironmentId.make("studio"),
              threadId: ThreadId.make("t"),
              label: "Studio",
              title: "Check the tests",
            },
            intent: "primary",
          }),
        );
    }),
  );

  it.effect("a task on a machine this client is connected to opens in place", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        environmentId: EnvironmentId.make("here"),
        row: ThreadRow.Subagent({
          id: "sub-1",
          foldId: null,
          runId: null,
          members: [
            {
              ...member("sub-1", "Check the tests", null),
              remoteLabel: "Studio",
              remote: { environmentId: EnvironmentId.make("studio"), threadId: ThreadId.make("t") },
            },
          ],
        }),
      });
      s.loaded(
        "subagentProviders",
        { environmentId: EnvironmentId.make("studio") },
        ServerConfigFixtures.serverConfig(),
      )
        .loaded(
          "remoteOpens",
          {
            viaEnvironmentId: EnvironmentId.make("here"),
            environmentId: EnvironmentId.make("studio"),
          },
          { mode: "direct", label: "Studio" },
        )
        .fire(HtmlLocator.role("button", { name: "Open Check the tests" }), "click", {
          ...press,
          meta: true,
          ctrl: true,
        })
        .emitted(
          TimelineRowEvents.RequestedOpenRemoteThread({
            environmentId: EnvironmentId.make("studio"),
            threadId: ThreadId.make("t"),
          }),
        );
    }),
  );

  it.effect(
    "lists subagents launched together inline, past its turn's first few, as apps/web (#54172)",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(TimelineRow, {
          ...base,
          row: ThreadRow.Subagent({
            id: "sub-1",
            foldId: null,
            runId: null,
            members: [
              member("sub-1", "Check the tests", ThreadId.make("child-1")),
              member("sub-2", "Check the docs", null),
              member("sub-3", "Check the types", null),
            ],
          }),
          subagentView: {
            hidden: ["sub-3"],
            requests: { "sub-1": "approval" },
            disclosure: { groupId: "agents:run-1", count: 1, expanded: false },
          },
        });
        s.expect(Locator.text("Check the docs"))
          .toExist()
          .expect(Locator.text("Needs approval"))
          .toExist()
          .expect(Locator.text("Check the types"))
          .toBeAbsent()
          .click(HtmlLocator.role("button", { name: "Show 1 more" }))
          .emitted(
            TimelineRowEvents.ToggledAgentDisclosure({ groupId: "agents:run-1", stored: true }),
          );
      }),
  );

  it.effect("folds a running turn's work from its Working row and counts its agents", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: ThreadRow.Working({
          id: "working:run-1",
          startedAt: "2026-01-01T00:00:00.000Z",
          compacting: false,
          agents: 2,
        }),
        workCollapsed: true,
      });
      s.expect(Locator.text("2 active agents"))
        .toExist()
        .click(HtmlLocator.role("button", { expanded: false }))
        .emitted(
          TimelineRowEvents.ToggledAgentDisclosure({
            groupId: "collapsed-work:run-1",
            stored: false,
          }),
        );
    }),
  );

  it.effect("shows the starting provider's logo and step in the Thinking row", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: ThreadRow.Thinking({
          id: "thinking-1",
          starting: { label: "Starting Codex", driver: "codex" },
        }),
      });
      s.expect(Locator.attr("data-provider-icon", "codex"))
        .toExist()
        .expect(Locator.text("Thinking"))
        .toBeAbsent();
      s.expectMount(ObserveVisibleAnimation({}));
    }),
  );

  it.effect(
    "clips the Thinking row's shimmer to its label, so the timeline never scrolls sideways",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(TimelineRow, {
          ...base,
          row: ThreadRow.Thinking({ id: "thinking-1" }),
        });
        // The band runs wider than the label and slides right; only a block holder's overflow
        // clips it (an inline span ignores overflow, which scrolled the timeline sideways).
        const classes = (node: Locator.Node) => node.attrs?.["class"]?.split(/\s+/) ?? [];
        const inlineHolder = Locator.make("an inline span holding the shimmer band", (root) =>
          Locator.elements(root).filter(
            (node) =>
              node.tag === "span" &&
              !classes(node).includes("block") &&
              (node.children ?? []).some((child) => classes(child).includes("live-activity-focus")),
          ),
        );
        s.expect(Locator.className("live-activity-focus"))
          .toExist()
          .expect(inlineHolder)
          .toBeAbsent();
        s.expectMount(ObserveVisibleAnimation({}));
      }),
  );

  it.effect(
    "notes a model switch under the message that made it, by the catalog's names, as apps/web (#53249)",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(TimelineRow, {
          ...base,
          modelNames: { "gpt-5": "GPT-5", "gpt-5-mini": "GPT-5 mini" },
          row: ThreadRow.UserMessage({
            ...steer,
            intent: "user",
            unread: false,
            modelSwitch: {
              kind: "switch",
              from: [{ model: "gpt-5", instanceId: "", effort: "" }],
              to: { model: "gpt-5-mini", instanceId: "", effort: "" },
            },
          }),
        });
        s.expect(Locator.text("GPT-5 → GPT-5 mini"))
          .toExist()
          .expect(Locator.attr("data-timeline-row", "divider"))
          .toBeAbsent();
        s.expectMount(MeasureTallEnoughToFold());
      }),
  );

  it.effect("a context handoff names each model with its provider, centered beside the label", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        modelNames: { "gpt-5": "GPT-5" },
        providerInstances: {
          codex: { driver: "codex", displayName: "Codex" },
          claude: { driver: "claudeAgent", displayName: "Claude" },
        },
        row: ThreadRow.Divider({
          id: "handoff-1",
          foldId: null,
          label: "Context handoff",
          detail: "",
          detailSeparator: false,
          icon: "handoff",
          threadId: null,
          actionLabel: "",
          models: {
            kind: "handoff",
            from: [{ model: "gpt-5", instanceId: "codex", effort: "" }],
            to: { model: "", instanceId: "claude", effort: "" },
          },
        }),
      });
      s.expect(Locator.text("Context handoff"))
        .toExist()
        .expect(Locator.attr("title", "Codex · GPT-5"))
        .toExist()
        .expect(Locator.attr("title", "Claude · Claude"))
        .toExist()
        .expect(Locator.className("items-center").pipe(Locator.and(Locator.className("flex-wrap"))))
        .toExist()
        .expect(Locator.className("h-px"))
        .toBeAbsent();
    }),
  );

  it.effect("a stopped run ends with a line among its work rows, not a ruled divider", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: ThreadRow.Divider({
          id: "interrupt-1",
          foldId: null,
          label: "Run interrupted",
          detail: "Worktree setup cancelled.",
          icon: "stop",
          threadId: null,
          actionLabel: "",
          retryRunId: RunId.make("run-setup"),
          workRow: true,
        }),
      });
      s.expect(Locator.text("Run interrupted Worktree setup cancelled."))
        .toExist()
        .expect(HtmlLocator.role("button", { name: "Retry" }))
        .toExist()
        .expect(Locator.className("h-px"))
        .toBeAbsent();
    }),
  );

  it.effect("says how an agent's request to move the thread ended", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: ThreadRow.HandoffRequest({
          id: "handoff-request-1",
          foldId: null,
          label: "Declined",
          icon: "minus",
          pending: null,
        }),
      });
      s.expect(Locator.text("Move this thread · Declined")).toExist();
    }),
  );

  it.effect("opens a file read in a code viewer with its line numbers and range", () =>
    Effect.gen(function* () {
      const path = "/repo/src/worker.ts";
      const lines = ["const a = 1;", "", "export { a };"];
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: workRow({
          id: "read-1",
          type: "dynamic_tool",
          toolName: "read",
          input: { path },
          output: [
            {
              type: "text",
              text: [
                `Read file ${path}, lines 40-42`,
                ...lines.map((text, index) => `${40 + index}: ${text}`),
              ].join("\n"),
            },
          ],
        }),
      });
      s.click(HtmlLocator.role("button", { name: /^Read / }))
        .emitted(TimelineRowEvents.ToggledDisclosure())
        .expect(HtmlLocator.role("region", { name: "File contents" }))
        .toExist()
        .expect(Locator.text("L40-42", { exact: true }))
        .toExist()
        .expect(Locator.text("export { a };", { exact: true }))
        .toExist()
        .expect(Locator.text("42", { exact: true }))
        .toExist()
        .expect(Locator.text("Read file ", { exact: false }))
        .toBeAbsent();
      s.expectMount(MountFileReadHighlight({ path, appearance: "dark" }));
    }),
  );

  it.effect("loads settled reasoning's full text when it opens, as apps/web (#48506)", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("here");
      const row = workRow({
        id: "thought-1",
        type: "reasoning",
        text: "Checking the clamp",
        textOmitted: true,
        streaming: false,
      });
      const entry = row.entries[0];
      if (entry?.fetch == null) throw new Error("no fetch");
      const s = yield* HtmlScene.make(TimelineRow, { ...base, environmentId, row });
      s.expectMount(MountThoughtPreview({ markdown: "Checking the clamp", fallback: "Thought" }))
        .click(HtmlLocator.role("button", { name: /Checking the clamp/ }))
        .emitted(TimelineRowEvents.ToggledDisclosure())
        .expect(Locator.text("Loading output…", { exact: true }))
        .toExist()
        .loaded("details", { environmentId, ...entry.fetch }, null)
        .expect(Locator.text("Output is no longer available.", { exact: true }))
        .toExist();
    }),
  );

  it.effect("names a one-line read's line once, as apps/web", () =>
    Effect.gen(function* () {
      const path = "/repo/src/worker.ts";
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: workRow({
          id: "read-one",
          type: "dynamic_tool",
          toolName: "read",
          input: { path },
          output: [{ type: "text", text: `Read file ${path}, lines 10-10\n10: const a = 1;` }],
        }),
      });
      s.click(HtmlLocator.role("button", { name: /^Read / }))
        .emitted(TimelineRowEvents.ToggledDisclosure())
        .expect(Locator.text("L10", { exact: true }))
        .toExist()
        .expect(Locator.text("Line 10", { exact: true }))
        .toExist();
      s.expectMount(MountFileReadHighlight({ path, appearance: "dark" }));
    }),
  );

  it.effect("a work row's chevron hides until hover or focus, and stays while open (#53137)", () =>
    Effect.gen(function* () {
      const path = "/repo/src/worker.ts";
      const hiddenChevron = Locator.make("a chevron hidden at rest", (root) =>
        Locator.elements(root).filter(
          (node) =>
            node.attrs?.["data-work-chevron"] !== undefined &&
            (node.attrs["class"]?.split(/\s+/) ?? []).includes("opacity-0"),
        ),
      );
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: workRow({
          id: "read-chevron",
          type: "dynamic_tool",
          toolName: "read",
          input: { path },
          output: [{ type: "text", text: `Read file ${path}, lines 10-10\n10: const a = 1;` }],
        }),
      });
      s.expect(hiddenChevron)
        .toHaveCount(1)
        .click(HtmlLocator.role("button", { name: /^Read / }))
        .emitted(TimelineRowEvents.ToggledDisclosure())
        .expect(Locator.attr("data-work-chevron"))
        .toExist()
        .expect(hiddenChevron)
        .toBeAbsent();
      s.expectMount(MountFileReadHighlight({ path, appearance: "dark" }));
    }),
  );

  it.effect("names a missing read's file from the workspace", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: workRow({
          id: "read-missing",
          type: "dynamic_tool",
          status: "failed",
          toolName: "read",
          input: { path: "src/missing.txt" },
          output: [{ type: "text", text: "File not found: src/missing.txt" }],
        }),
      });
      s.click(HtmlLocator.role("button", { name: /^Read / }))
        .emitted(TimelineRowEvents.ToggledDisclosure())
        .expect(Locator.text("File not found: /repo/src/missing.txt", { exact: true }))
        .toExist();
    }),
  );

  it.effect("previews a thought as inline Markdown, as apps/web's collapsed thoughts", () =>
    Effect.gen(function* () {
      const thought: WorkEntry = {
        id: "t",
        createdAt: "",
        itemType: "reasoning",
        label: "Thinking",
        detail: "",
        command: "",
        status: "completed",
        failed: false,
        action: "",
        output: "Weigh $x^2$ against **the cost**. Then decide.",
        fileName: "",
        diffStr: "",
        oldStr: "",
        newStr: "",
        additions: 0,
        deletions: 0,
        steps: [],
        answer: "",
        qa: [],
        links: [],
        fetch: null,
      };
      const group = (live: boolean) =>
        ThreadRow.WorkGroup({
          id: "group:t",
          foldId: null,
          summary: "Thought",
          hasFailure: false,
          live,
          kind: "other",
          entries: [{ ...thought, id: "u", output: "First." }, thought],
        });
      // The live line: the thought's opening sentence, emphasis resolved, its math still math.
      const live = yield* HtmlScene.make(TimelineRow, { ...base, row: group(true) });
      live
        .expectMount(
          MountThoughtPreview({
            markdown: "Weigh $x^2$ against the cost.",
            fallback: "Thought",
            html: "text",
          }),
        )
        .expectMount(ObserveVisibleAnimation({}));
      // Opened, each collapsed thought previews its whole text.
      const shut = yield* HtmlScene.make(TimelineRow, { ...base, row: group(false) });
      shut
        .click(HtmlLocator.role("button", { expanded: false }))
        .emitted(TimelineRowEvents.ToggledDisclosure())
        .expectMount(MountThoughtPreview({ markdown: "First.", fallback: "Thought" }))
        .expectMount(MountThoughtPreview({ markdown: thought.output, fallback: "Thought" }));
    }),
  );

  it.effect("a find match inside an answered question card opens it, as apps/web", () =>
    Effect.gen(function* () {
      const answered: WorkEntry = {
        id: "q",
        createdAt: "",
        itemType: "user_input_request",
        label: "Which database?",
        detail: "",
        command: "",
        status: "completed",
        failed: false,
        action: "",
        output: "",
        fileName: "",
        diffStr: "",
        oldStr: "",
        newStr: "",
        additions: 0,
        deletions: 0,
        steps: [],
        answer: "Postgres with pgvector",
        qa: [
          {
            question: "Which database?",
            text: "Postgres with pgvector",
            files: [],
            noneSelected: false,
          },
        ],
        links: [],
        fetch: null,
      };
      const row = ThreadRow.WorkGroup({
        id: "group:q",
        foldId: null,
        summary: "Asked a question",
        hasFailure: false,
        live: false,
        kind: "other",
        entries: [answered],
      });
      const shut = yield* HtmlScene.make(TimelineRow, { ...base, row });
      shut.expect(HtmlLocator.role("button", { expanded: false })).toExist();
      const found = yield* HtmlScene.make(TimelineRow, { ...base, row, findQuery: "pgvector" });
      found
        .expect(HtmlLocator.role("button", { expanded: true }))
        .toExist()
        .expect(Locator.attr("data-thread-find-text", "true"))
        .toExist();
    }),
  );

  it.effect("drops a live thought's italic markers around a snake_case name, as apps/web", () =>
    Effect.gen(function* () {
      const thought: WorkEntry = {
        id: "t",
        createdAt: "",
        itemType: "reasoning",
        label: "Thinking",
        detail: "",
        command: "",
        status: "running",
        failed: false,
        action: "",
        output: "Check _read_file_ before *edit_file*.",
        fileName: "",
        diffStr: "",
        oldStr: "",
        newStr: "",
        additions: 0,
        deletions: 0,
        steps: [],
        answer: "",
        qa: [],
        links: [],
        fetch: null,
      };
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: ThreadRow.WorkGroup({
          id: "group:t",
          foldId: null,
          summary: "Thought",
          hasFailure: false,
          live: true,
          kind: "other",
          entries: [thought],
        }),
      });
      s.expectMount(
        MountThoughtPreview({
          markdown: "Check read_file before edit_file.",
          fallback: "Thought",
          html: "text",
        }),
      ).expectMount(ObserveVisibleAnimation({}));
    }),
  );

  it.effect("shows T3's icon for an MCP server's tools whose provider sent none, as apps/web", () =>
    Effect.gen(function* () {
      const icon = "data:image/png;base64,AA==";
      const call = (id: string, fields: Partial<WorkEntry> = {}): WorkEntry => ({
        id,
        createdAt: "",
        itemType: "mcp_tool_call",
        label: `Query ${id}`,
        detail: "",
        command: "",
        status: "completed",
        failed: false,
        action: "",
        output: "",
        fileName: "",
        diffStr: "",
        oldStr: "",
        newStr: "",
        additions: 0,
        deletions: 0,
        steps: [],
        answer: "",
        qa: [],
        links: [],
        fetch: null,
        ...fields,
      });
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        environmentId: EnvironmentId.make("here"),
        row: ThreadRow.WorkGroup({
          id: "group:a",
          foldId: null,
          summary: "Called 3 tools",
          hasFailure: true,
          live: false,
          kind: "other",
          mcpServer: "axiom",
          entries: [
            call("a", { mcpServer: "axiom" }),
            call("b", { mcpServer: "axiom", failed: true, status: "failed" }),
            call("c", { failed: true, status: "failed" }),
          ],
        }),
      });
      const image = Locator.and(Locator.tag("img"), Locator.attr("src", icon));
      // A failed call whose icon can't take the failure's tint ends in an X; a glyph takes it.
      const failureMark = Locator.and(
        Locator.className("text-tool-error-icon/40"),
        Locator.not(Locator.className("size-6")),
      );
      s.loaded("mcpIcons", { axiom: icon })
        // The header's glyph shows while the image loads out of sight.
        .expect(Locator.and(image, Locator.className("hidden")))
        .toHaveCount(1)
        .fire(Locator.and(image, Locator.className("hidden")), "load", {})
        .expectExact(RememberToolIcon.make({ src: icon, loaded: true }))
        .resolve(RememberToolIcon, Component.noop)
        .expect(Locator.and(image, Locator.className("hidden")))
        .toHaveCount(0)
        .expect(image)
        .toHaveCount(1)
        .click(HtmlLocator.role("button", { name: "Called 3 tools, tool call failed" }))
        .emitted(TimelineRowEvents.ToggledDisclosure())
        .expect(image)
        .toHaveCount(3)
        .expect(failureMark)
        .toHaveCount(1);
    }),
  );

  it.effect("a browser tool shows the browser glyph, and a severe failure the red alert", () =>
    Effect.gen(function* () {
      const browserGlyph = Locator.attr("d", /^M8\.5 19H7\.2/);
      const browser = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: workRow({
          id: "tool-1",
          type: "dynamic_tool",
          toolName: "navigate",
          input: {},
          output: "ok",
          toolSurface: "browser",
        }),
      });
      browser.expect(browserGlyph).toHaveCount(1);

      const failure = workRow({
        id: "tool-2",
        type: "dynamic_tool",
        toolName: "navigate",
        input: {},
        output: "ok",
      });
      const severe = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: {
          ...failure,
          entries: failure.entries.map((entry) => ({
            ...entry,
            failed: true,
            destructive: true,
          })),
        },
      });
      severe
        // lucide's CircleAlert in place of the tool's glyph.
        .expect(Locator.and(Locator.tag("circle"), Locator.attr("r", "10")))
        .toHaveCount(1)
        // The glyph keeps the failure's colour; the heading takes the readable foreground.
        .expect(Locator.className("text-destructive"))
        .toHaveCount(1)
        .expect(
          Locator.and(
            Locator.className("font-medium"),
            Locator.className("text-destructive-foreground"),
          ),
        )
        .toHaveCount(1)
        // No faint X: the alert glyph takes the failure's colour.
        .expect(
          Locator.and(
            Locator.className("text-tool-error-icon/40"),
            Locator.not(Locator.className("size-6")),
          ),
        )
        .toHaveCount(0);
    }),
  );

  it.effect("rows pick apps/web's glyph for their tool and colour it by tone", () =>
    Effect.gen(function* () {
      // apps/web workEntryIconName: a JavaScript REPL call is code, not the generic wrench.
      const repl = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: workRow({
          id: "tool-1",
          type: "dynamic_tool",
          toolName: "node_repl.js",
          input: {},
          output: "ok",
        }),
      });
      repl.expect(Locator.attr("d", "m14.5 4-5 16")).toHaveCount(1);

      // A row that isn't a tool call: its tone's glyph and colours.
      const tool = workRow({
        id: "tool-2",
        type: "dynamic_tool",
        toolName: "query",
        input: {},
        output: "ok",
      });
      const info = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: {
          ...tool,
          entries: tool.entries.map((entry) => ({
            ...entry,
            tone: "info" as const,
            icon: "check" as const,
            toolLike: false,
          })),
        },
      });
      info
        .expect(Locator.attr("d", "M20 6 9 17l-5-5"))
        .toHaveCount(1)
        .expect(
          Locator.and(Locator.className("size-6"), Locator.className("text-muted-foreground")),
        )
        .toHaveCount(1)
        .expect(Locator.className("text-foreground/80"))
        .toHaveCount(1);
    }),
  );

  it.effect("an icon the provider sent comes before T3's, in the theme's variant", () =>
    Effect.gen(function* () {
      const row = workRow({
        id: "tool-1",
        type: "dynamic_tool",
        toolName: "query",
        input: {},
        output: "ok",
        toolSource: { key: "mcp:axiom", name: "axiom", kind: "integration" },
        toolIcon: {
          _tag: "themed-logo",
          logoUrl: "https://axiom.example/light.png",
          logoUrlDark: "https://axiom.example/dark.png",
        },
      });
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        environmentId: EnvironmentId.make("here"),
        row,
      });
      s.expect(
        Locator.and(Locator.tag("img"), Locator.attr("src", "https://axiom.example/dark.png")),
      )
        .toHaveCount(1)
        .expect(Locator.attr("src", "https://axiom.example/light.png"))
        .toHaveCount(0);
    }),
  );
});

describe("TimelineRow sent review comment", () => {
  const sentComment = (fields: { readonly sectionId: string; readonly diff: string }) =>
    ThreadRow.UserMessage({
      id: "u1",
      messageId: "u1",
      runId: null,
      text: "Please check\n\n[fix.diff L5 to L6](t3-context://v1/review-comment/review-comment_patch)",
      createdAt: "",
      attachments: [],
      images: [],
      context: [
        {
          id: "review-comment_patch",
          kind: "review-comment",
          label: "fix.diff L5 to L6",
          detail: "",
          threadId: null,
          attachmentId: null,
          screenshot: null,
          annotation: null,
          review: {
            sectionId: fields.sectionId,
            sectionTitle: "File comment",
            filePath: "/repo/patches/fix.diff",
            rangeLabel: "L5 to L6",
            text: "Is this still needed?",
            diff: fields.diff,
            fenceLanguage: "diff",
          },
        },
      ],
      guest: null,
      attribution: null,
      sender: null,
      intent: "turn_start",
      unread: false,
      rewind: null,
    });

  it.effect("a comment chip's details show its card with the quoted lines (#50459)", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: sentComment({
          sectionId: "file:/repo/patches/fix.diff",
          diff: "-const retries = 1;\n+const retries = 3;",
        }),
      });
      s.expectMount(MeasureTallEnoughToFold({}))
        .childEmit(
          ChatMarkdown,
          "markdown",
          ChatMarkdownEvents.PressedContextChip({
            contextId: "review-comment_patch",
            anchorId: "t3-context-chip-1",
          }),
        )
        .expect(Locator.text("patches/fix.diff"))
        .toExist()
        .expect(Locator.text("File comment · L5 to L6"))
        .toExist()
        // A Files panel comment on a `.diff` file quotes its lines as code, not as a patch.
        .expect(Locator.attr("data-review-lines", "fence"))
        .toExist();
    }),
  );

  it.effect(
    "a file excerpt shows as a card of its first lines under the message, as apps/web (#52099)",
    () =>
      Effect.gen(function* () {
        const row = sentComment({
          sectionId: "file:src/retry.ts",
          diff: "const retries = 3;\nconst delay = 10;\nconst cap = 100;",
        });
        const s = yield* HtmlScene.make(TimelineRow, {
          ...base,
          row: {
            ...row,
            text: "Please check [retry.ts L5 to L7](t3-context://v1/review-comment/review-comment_patch)",
            context: row.context.map((chip) => ({
              ...chip,
              label: "retry.ts L5 to L7",
              review:
                chip.review === null
                  ? null
                  : {
                      ...chip.review,
                      rangeLabel: "L5 to L7",
                      text: "",
                      sectionTitle: "File excerpt",
                    },
            })),
          },
        });
        const card = HtmlLocator.role("button", {
          name: "File excerpt, retry.ts L5 to L7. Show details",
        });
        s.expectMount(MeasureTallEnoughToFold({}))
          .expect(Locator.inside(card, Locator.text("const delay = 10;")))
          .toExist()
          .expect(Locator.inside(card, Locator.text("5\n6")))
          .toExist()
          // Only the first two lines show; the card opens the rest.
          .expect(Locator.text("const cap = 100;"))
          .toBeAbsent();
        s.click(card).expect(Locator.text("File excerpt · L5 to L7")).toExist();
      }),
  );

  it.effect("a pull request chip opens its pull request, as apps/web's PullRequestChip", () =>
    Effect.gen(function* () {
      const url = "https://github.com/pingdotgg/t3code/pull/142";
      const row = sentComment({ sectionId: "pull-request:142", diff: "" });
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: {
          ...row,
          context: row.context.map((chip) => ({
            ...chip,
            review:
              chip.review === null
                ? null
                : {
                    ...chip.review,
                    pullRequest: {
                      number: 142,
                      title: "Port the web app",
                      url,
                      headBranch: "t3code/port",
                      baseBranch: "main",
                      state: "merged" as const,
                      isDraft: false,
                    },
                  },
          })),
        },
      });
      s.expectMount(MeasureTallEnoughToFold({}))
        .childEmit(
          ChatMarkdown,
          "markdown",
          ChatMarkdownEvents.PressedContextChip({
            contextId: "review-comment_patch",
            anchorId: "t3-context-chip-1",
          }),
        )
        .emitted(TimelineRowEvents.RequestedOpenChangeRequest({ url }));
    }),
  );
});

describe("TimelineRow sent preview annotation", () => {
  it.effect(
    "an older annotation chip keeps the regions and drawings its summary lists, as apps/web (#50498)",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(TimelineRow, {
          ...base,
          row: ThreadRow.UserMessage({
            id: "u1",
            messageId: "u1",
            runId: null,
            text: "Look [Checkout](t3-context://v1/preview-annotation/preview-annotation_a1)",
            createdAt: "",
            attachments: [],
            images: [],
            context: [
              {
                id: "preview-annotation_a1",
                kind: "preview-annotation",
                label: "Checkout",
                detail: "Make this bigger",
                threadId: null,
                attachmentId: null,
                screenshot: null,
                annotation: {
                  version: 1,
                  contextId: ComposerContextId.make("preview-annotation_a1"),
                  kind: "preview-annotation",
                  label: "Checkout",
                  annotationId: "a1",
                  pageUrl: "http://localhost:3000/checkout",
                  pageTitle: "Checkout",
                  comment: "Make this bigger",
                  // Older records keep their region and drawing counts only here.
                  targetSummary: "1 selected element, 2 marked regions, 3 drawings",
                  styleChanges: [],
                },
                review: null,
              },
            ],
            guest: null,
            attribution: null,
            sender: null,
            intent: "turn_start",
            unread: false,
            rewind: null,
          }),
        });
        s.expectMount(MeasureTallEnoughToFold({}))
          .childEmit(
            ChatMarkdown,
            "markdown",
            ChatMarkdownEvents.PressedContextChip({
              contextId: "preview-annotation_a1",
              anchorId: "t3-context-chip-1",
            }),
          )
          .expect(Locator.text("1 selected element, 2 marked regions, 3 drawings"))
          .toExist();
      }),
  );
});

function workRow(fields: TurnItemFields) {
  const snapshot = projectThreadSnapshot({ ...projection, visibleTurnItems: [item(0, fields)] });
  const row = snapshot.rows.find((candidate) => candidate._tag === "WorkGroup");
  if (row === undefined) throw new Error("no work group");
  return row;
}

function member(id: string, title: string, childThreadId: ThreadId | null) {
  return {
    id,
    title,
    driver: "codex",
    status: "running" as const,
    result: "",
    progress: "",
    startedAt: null,
    completedAt: null,
    childThreadId,
    remoteLabel: null,
    remote: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    origin: "provider_native" as const,
    model: null,
    modelSelection: null,
  };
}
