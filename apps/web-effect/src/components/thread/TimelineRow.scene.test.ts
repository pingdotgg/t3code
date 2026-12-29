import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { EnvironmentId, RuntimeRequestId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
// oxlint-disable-next-line no-restricted-imports -- a scene stands in for the approval menu's kit child
import { Menu, MenuEvents } from "effect/ui/kit";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";

import { projectThreadSnapshot, ThreadRow } from "../../domain/thread/timeline.ts";
import { item, projection } from "../../../testkit/fixtures/Turns.ts";
import type { TurnItemFields } from "../../../testkit/fixtures/Timeline.ts";
import { MountFileReadHighlight } from "../../lib/fileReadHighlight.ts";
import { ReadAloudRoot } from "./ReadAloud.ts";
import { MountThoughtPreview } from "../../lib/markdown/thoughtPreview.ts";
import { I18n } from "../../i18n/I18n.ts";
import { ObserveVisibleAnimation } from "../../lib/visibleAnimation.ts";
import { ChatMarkdown, ChatMarkdownEvents } from "../../lib/wordsMarkdown.ts";
import {
  MeasureTallEnoughToFold,
  RevealOnFindMatch,
  TimelineRow,
  TimelineRowEvents,
} from "./TimelineRow.ts";

const threadId = ThreadId.make("thread-1");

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
          .expect(Locator.text("Request timed out", { exact: false }))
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
          .expect(Locator.text("הסקירה הסתיימה", { exact: false }))
          .toHaveAttribute("dir", "rtl");
        s.expectMount(RevealOnFindMatch({}));
        s.expectMount(MeasureTallEnoughToFold());
      }),
  );

  it.effect(
    "asks for approval in one card and answers from its actions, as apps/web (#53224)",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(TimelineRow, { ...base, row: approval });
        s.expect(Locator.text("Command approval", { exact: false }))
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

  it.effect(
    "Space scrolls a focused approval's command instead of typing into the composer, as apps/web (#67888)",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(TimelineRow, { ...base, row: approval });
        s.expect(
          Locator.and(
            Locator.attr("data-approval-detail"),
            Locator.attr("aria-keyshortcuts", "Space Shift+Space"),
          ),
        ).toExist();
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
        .expect(Locator.text("·", { exact: false }))
        .toBeAbsent();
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
        s.expect(Locator.text("Check the docs", { exact: false }))
          .toExist()
          .expect(Locator.text("Needs approval", { exact: false }))
          .toExist()
          .expect(Locator.text("Check the types", { exact: false }))
          .toBeAbsent()
          .click(HtmlLocator.role("button", { name: "Show 1 more" }))
          .emitted(
            TimelineRowEvents.ToggledAgentDisclosure({ groupId: "agents:run-1", stored: true }),
          );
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
        s.expect(Locator.text("GPT-5 → GPT-5 mini", { exact: false }))
          .toExist()
          .expect(Locator.attr("data-timeline-row", "divider"))
          .toBeAbsent();
        s.expectMount(MeasureTallEnoughToFold());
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
        .expect(Locator.text("Loading output…"))
        .toExist()
        .loaded("details", { environmentId, ...entry.fetch }, null)
        .expect(Locator.text("Output is no longer available."))
        .toExist();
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
        .expect(Locator.text("patches/fix.diff", { exact: false }))
        .toExist()
        .expect(Locator.text("File comment · L5 to L6", { exact: false }))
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
          .expect(Locator.inside(card, Locator.text("const delay = 10;", { exact: false })))
          .toExist()
          .expect(Locator.inside(card, Locator.text("5\n6", { exact: false })))
          .toExist()
          // Only the first two lines show; the card opens the rest.
          .expect(Locator.text("const cap = 100;", { exact: false }))
          .toBeAbsent();
        s.click(card)
          .expect(Locator.text("File excerpt · L5 to L7", { exact: false }))
          .toExist();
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
          .expect(
            Locator.text("1 selected element, 2 marked regions, 3 drawings", { exact: false }),
          )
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
