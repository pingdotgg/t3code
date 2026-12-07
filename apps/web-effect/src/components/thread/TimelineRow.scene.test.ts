import { EnvironmentId, ProviderInstanceId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { projectThreadSnapshot, ThreadRow } from "../../domain/thread/timeline.ts";
import { item, projection } from "../../domain/thread/timeline.test-fixtures.ts";
import type { TurnItemFields } from "../../services/ThreadProjection.test-fixtures.ts";
import { MountFileReadHighlight } from "../../lib/fileReadHighlight.ts";
import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";
import type { WorkflowMember } from "../../domain/thread/workflowOpening.ts";
import { ObserveVisibleAnimation } from "../../lib/visibleAnimation.ts";
import { ChatMarkdown, ChatMarkdownEvents } from "../../lib/wordsMarkdown.ts";
import {
  MeasureTallEnoughToFold,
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

describe("TimelineRow", () => {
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

  it.effect("asks for approval in the work log and answers from its inline actions", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, { ...base, row: approval });
      s.expect(Locator.text("Waiting for approval"))
        .toExist()
        .click(HtmlLocator.role("button", { name: "Approve" }))
        .emitted(TimelineRowEvents.DecidedApproval({ requestId, decision: "accept" }))
        // "Always allow this session" waits behind the "More" menu, as apps/web's.
        .expect(HtmlLocator.role("button", { name: "Always allow this session" }))
        .toBeAbsent();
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
          members: [member("sub-1", "Check the tests", childThreadId)],
        }),
      });
      const row = HtmlLocator.role("button", { name: "Open Check the tests" });
      // apps/web useSideThreadTrigger: the modifier (Cmd on a Mac, Ctrl elsewhere) or a middle
      // click opens it in the place the setting does not name.
      s.expect(Locator.text("Running"))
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

  it.effect("groups subagents launched together and lists them when opened", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        row: ThreadRow.Subagent({
          id: "sub-1",
          foldId: null,
          members: [
            member("sub-1", "Check the tests", null),
            member("sub-2", "Check the docs", null),
          ],
        }),
      });
      s.expect(Locator.text("2 working"))
        .toExist()
        .expect(Locator.text("Check the docs"))
        .toBeAbsent()
        .click(HtmlLocator.role("button", { name: "2 subagents" }))
        .emitted(TimelineRowEvents.ToggledDisclosure())
        .expect(Locator.text("Check the docs"))
        .toExist();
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

  it.effect("names a model switch's models from the catalog", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TimelineRow, {
        ...base,
        modelNames: { "gpt-5": "GPT-5", "gpt-5-mini": "GPT-5 mini" },
        row: ThreadRow.Divider({
          id: "model-switch:u1",
          foldId: null,
          label: "gpt-5 → gpt-5-mini",
          detail: "",
          icon: "none",
          threadId: null,
          actionLabel: "",
          models: {
            kind: "switch",
            from: [{ model: "gpt-5", instanceId: "", effort: "" }],
            to: { model: "gpt-5-mini", instanceId: "", effort: "" },
          },
        }),
      });
      s.expect(Locator.text("GPT-5 → GPT-5 mini")).toExist();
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
      s.click(HtmlLocator.role("button", { name: /Checking the clamp/ }))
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
          heading: "",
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
