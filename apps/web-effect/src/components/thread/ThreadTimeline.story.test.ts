import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Html from "effect/ui/html/Html";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";
import * as Story from "effect/ui/testing/Story";

import { snapshotFromDetail, ThreadRow, type WorkEntry } from "../../domain/thread/timeline.ts";
import { I18n } from "../../i18n/I18n.ts";
import { makePlayApp } from "../../../testkit/PlayApp.ts";
import { Confirmations } from "../../ui/Confirmations.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import {
  ThreadTimeline,
  ThreadTimelineEvents,
  ThreadTimelineMessage,
  ThreadTimelineProps,
} from "./ThreadTimeline.ts";
import { TimelineRowEvents } from "./TimelineRow.ts";
import { PrefetchEarlierHistory, TrackTimelineNavigation } from "./mounts.ts";
import { FollowReadAloudTimeline } from "./ReadAloud.ts";
import { agentLayout } from "./timelineAgents.ts";

const threadId = ThreadId.make("thread-1");

const rows = snapshotFromDetail({
  threadId,
  title: "Long thread",
  status: "idle",
  provider: ProviderInstanceId.make("devReplay"),
  model: "showcase",
  interactionMode: "default",
  runtimeMode: "full-access",
  branch: null,
  items: ["m-1", "m-2", "m-3"].map((id) => ({
    _tag: "UserMessage" as const,
    id: TurnItemId.make(id),
    text: `message ${id}`,
    createdAt: "2026-11-01T12:00:00.000Z",
  })),
}).rows;

const props = {
  rows,
  threadId,
  theme: "dark" as const,
  busy: false,
  findQuery: "",
  readOnly: false,
  guestShareId: null,
  hasEarlier: false,
  loadingEarlier: false,
  earlierError: null,
  scrollRequest: { rowId: null, nonce: 4 },
};

const scrolled = (atEnd: boolean, scrolling: boolean) =>
  ThreadTimelineMessage.ScrolledList({ first: 0, atEnd, scrolling });

// A thread shown again builds its timeline anew, and the list takes a few frames to measure its
// rows and reach its target: those frames must not paint, or the rows jump as they settle.
describe("ThreadTimeline", () => {
  it.effect("stays unpainted until the list reports reaching the end", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadTimeline, props);
      assert.strictEqual(s.model.placement, "waiting");

      s.send(scrolled(false, true)).emitted(
        ThreadTimelineEvents.Scrolled({ firstRowId: "m-1", atEnd: false }),
      );
      assert.strictEqual(s.model.placement, "scrolling");
      s.send(scrolled(true, true)).emitted(
        ThreadTimelineEvents.Scrolled({ firstRowId: "m-1", atEnd: true }),
      );
      assert.strictEqual(s.model.placement, "placed");
    }),
  );

  it.effect("shows a list that stops short of its end once its scroll settles", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadTimeline, props);
      s.send(scrolled(false, true)).emitted(
        ThreadTimelineEvents.Scrolled({ firstRowId: "m-1", atEnd: false }),
      );
      s.send(scrolled(false, false)).emitted(
        ThreadTimelineEvents.Scrolled({ firstRowId: "m-1", atEnd: false }),
      );
      assert.strictEqual(s.model.placement, "placed");
    }),
  );

  it.effect("reopens where the reader was, until a newer request", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadTimeline, { ...props, resume: "m-2" });
      assert.deepStrictEqual(s.model.opening, { nonce: 4, rowId: "m-2" });

      // Reaching a row is its placement: the end isn't the target.
      s.send(scrolled(false, false)).emitted(
        ThreadTimelineEvents.Scrolled({ firstRowId: "m-1", atEnd: false }),
      );
      assert.strictEqual(s.model.placement, "placed");
    }),
  );

  it.effect("reports the reader moving away once, until the list reaches the end again", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadTimeline, props);
      s.send(ThreadTimelineMessage.NavigatedUp()).emitted(ThreadTimelineEvents.NavigatedAway());
      // Further wheel ticks of the same gesture say nothing new.
      s.send(ThreadTimelineMessage.NavigatedUp());
      s.send(scrolled(true, false)).emitted(
        ThreadTimelineEvents.Scrolled({ firstRowId: "m-1", atEnd: true }),
      );
      s.send(ThreadTimelineMessage.NavigatedUp()).emitted(ThreadTimelineEvents.NavigatedAway());
    }),
  );

  it.effect(
    "stops following the end from Home until the reader is back there, as apps/web (#55127)",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(ThreadTimeline, props);
        const atEnd = ThreadTimelineEvents.Scrolled({ firstRowId: "m-1", atEnd: true });
        const away = ThreadTimelineEvents.Scrolled({ firstRowId: "m-1", atEnd: false });
        const toStart = ThreadTimelineEvents.RequestedScrollToStart({ loadHistory: false });
        s.send(ThreadTimelineMessage.PressedHome()).emitted(
          ThreadTimelineEvents.NavigatedAway(),
          toStart,
        );
        // The eased scroll still starts at the end, so that first report must not resume following.
        s.send(scrolled(true, false)).emitted(atEnd);
        assert.isNotNull(s.model.toStart);
        s.send(scrolled(false, true)).emitted(away);
        assert.isNotNull(s.model.toStart);
        s.send(scrolled(true, false)).emitted(atEnd);
        assert.isNull(s.model.toStart);

        // A newer scroll request, such as End or a sent message, ends it too.
        s.send(ThreadTimelineMessage.PressedHome()).emitted(
          ThreadTimelineEvents.NavigatedAway(),
          toStart,
        );
        s.props((current) => ({ ...current, scrollRequest: { rowId: null, nonce: 5 } }));
        s.send(scrolled(true, false)).emitted(atEnd);
        assert.isNull(s.model.toStart);
      }),
  );

  it.effect("has nothing to hide when it mounts without rows", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadTimeline, { ...props, rows: [] });
      assert.strictEqual(s.model.placement, "placed");
    }),
  );

  it.effect("keeps a full-screen app's row until it leaves full screen", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadTimeline, props);
      const entered = TimelineRowEvents.ChangedAppFullscreen({ rowId: "m-2", fullscreen: true });
      s.send(ThreadTimelineMessage.EmittedRow({ event: entered })).emitted(
        ThreadTimelineEvents.ChangedAppFullscreen({ rowId: "m-2", fullscreen: true }),
      );
      assert.strictEqual(s.model.fullscreenRowId, "m-2");

      const left = TimelineRowEvents.ChangedAppFullscreen({ rowId: "m-2", fullscreen: false });
      s.send(ThreadTimelineMessage.EmittedRow({ event: left })).emitted(
        ThreadTimelineEvents.ChangedAppFullscreen({ rowId: "m-2", fullscreen: false }),
      );
      assert.isNull(s.model.fullscreenRowId);
    }),
  );

  it.effect("loads a superseded attempt's deferred work when its fold opens", () =>
    Effect.gen(function* () {
      const anchor = TurnItemId.make("old-cmd");
      const s = yield* Story.make(ThreadTimeline, {
        ...props,
        rows: [
          ...rows,
          ThreadRow.AttemptFold({
            id: "attempt-fold:attempt-1",
            foldId: null,
            createdAt: "",
            deferredWork: [anchor],
            workFailed: false,
          }),
        ],
      });
      s.send(
        ThreadTimelineMessage.ToggledFold({ foldId: "attempt-fold:attempt-1", open: true }),
      ).emitted(ThreadTimelineEvents.RequestedFoldWork({ anchorIds: [anchor] }));
      assert.isTrue(s.model.expanded["attempt-fold:attempt-1"]);
    }),
  );

  it.effect(
    "shows a superseded attempt as one muted row named by its reason, as apps/web (#53248)",
    () =>
      Effect.gen(function* () {
        const attempt = (workFailed: boolean) =>
          HtmlScene.make(ThreadTimeline, {
            ...props,
            rows: [
              ...rows,
              ThreadRow.AttemptFold({
                id: "attempt-fold:attempt-1",
                foldId: null,
                createdAt: "",
                deferredWork: [],
                workFailed,
              }),
            ],
          }).pipe(
            Effect.map((s) =>
              s
                .shared(I18n, { locale: "en" })
                .expectMount(
                  TrackTimelineNavigation({
                    scrollContainer: null,
                    hasEarlier: false,
                    startRequest: 0,
                    scrollRequest: 4,
                  }),
                )
                .expectMount(FollowReadAloudTimeline({ threadKey: ":thread-1" }))
                .expectMount(
                  PrefetchEarlierHistory({
                    threadId,
                    scrollContainer: null,
                    edge: {
                      hasEarlier: false,
                      loading: false,
                      error: null,
                      leadingRowId: "m-1",
                      gaps: [],
                      suppressed: true,
                    },
                  }),
                ),
            ),
          );
        const s = yield* attempt(false);
        s.expect(HtmlLocator.role("button", { name: "Superseded attempt" }))
          .toHaveAttribute("aria-describedby", "attempt-fold:attempt-1:reason")
          .expect(Locator.attr("id", "attempt-fold:attempt-1:reason"))
          .toHaveText("Cut off by a steer");
        const failed = yield* attempt(true);
        failed.expect(Locator.attr("id", "attempt-fold:attempt-1:reason")).toBeAbsent();
      }),
  );

  it.effect("loads the page above or the gap the reader scrolls toward, as apps/web (#49827)", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadTimeline, {
        ...props,
        hasEarlier: true,
        historyGaps: [{ seamItemId: "seam-1", rowId: "m-2" }],
      });
      const edge = {
        hasEarlier: true,
        loading: false,
        error: null,
        leadingRowId: "m-1",
        gaps: [{ seamItemId: "seam-1", atEnd: false }],
      };
      s.expectMount(
        TrackTimelineNavigation({
          scrollContainer: null,
          hasEarlier: true,
          startRequest: 0,
          scrollRequest: 4,
        }),
      );
      s.expectMount(FollowReadAloudTimeline({ threadKey: ":thread-1" }));
      // Held while the list places itself, so opening a thread loads nothing of its own.
      s.expectMount(
        PrefetchEarlierHistory({
          threadId,
          scrollContainer: null,
          edge: { ...edge, suppressed: true },
        }),
      );
      s.mounted(PrefetchEarlierHistory, null).emitted(ThreadTimelineEvents.RequestedLoadEarlier());
      s.mounted(PrefetchEarlierHistory, "seam-1").emitted(
        ThreadTimelineEvents.RequestedLoadGap({ seamItemId: "seam-1" }),
      );
    }),
  );

  it.effect(
    "the composer's Home key lets go of the end and asks for the conversation's start, as apps/web (#55127)",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(ThreadTimeline, { ...props, hasEarlier: true });
        s.send(ThreadTimelineMessage.PressedHome()).emitted(
          ThreadTimelineEvents.NavigatedAway(),
          ThreadTimelineEvents.RequestedScrollToStart({ loadHistory: true }),
        );
        assert.isTrue(s.model.released);
      }),
  );

  it.effect("scrolls a reply read aloud back in when Jump to current asks for it", () =>
    Effect.gen(function* () {
      const reply = ThreadRow.AssistantMessage({
        id: "row-reply",
        messageId: "reply-1",
        foldId: null,
        runId: null,
        text: "The answer.",
        streaming: false,
        createdAt: "",
        updatedAt: "",
        status: "completed",
        embedsResult: false,
        canFork: false,
      });
      const s = yield* Story.make(ThreadTimeline, { ...props, rows: [reply, ...rows] });
      s.send(ThreadTimelineMessage.RequestedReadAloudReveal({ messageId: "reply-1" }));
      assert.deepStrictEqual(s.model.readAloudReveal, { rowId: "row-reply", nonce: 1, request: 4 });
      // A reply that is no longer in this thread's rows leaves the list where it is.
      s.send(ThreadTimelineMessage.RequestedReadAloudReveal({ messageId: "gone" }));
      assert.strictEqual(s.model.readAloudReveal?.nonce, 1);
    }),
  );

  it.effect(
    "lists a turn's first three agents, keeps one that needs the user, and folds the turn's work from its Working row, as apps/web (#54172)",
    () =>
      Effect.gen(function* () {
        const agent = (id: string, childThreadId: string | null = null) => ({
          id,
          title: id,
          driver: "codex",
          status: "running" as const,
          result: "",
          progress: "",
          startedAt: null,
          completedAt: null,
          childThreadId: childThreadId === null ? null : ThreadId.make(childThreadId),
          remoteLabel: null,
          remote: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          origin: "provider_native" as const,
          model: null,
          modelSelection: null,
        });
        const command = (id: string, failed: boolean): WorkEntry => ({
          id,
          createdAt: "",
          itemType: "command_execution",
          label: `Ran ${id}`,
          detail: "",
          command: id,
          status: failed ? "failed" : "completed",
          failed,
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
        });
        const runId = RunId.make("run-1");
        const agentRows = [
          ThreadRow.Working({
            id: "working:run-1",
            startedAt: "2026-11-01T12:00:00.000Z",
            compacting: false,
            agents: 5,
          }),
          ThreadRow.Subagent({
            id: "a",
            foldId: null,
            runId,
            members: [agent("a"), agent("b"), agent("c")],
          }),
          ThreadRow.Subagent({
            id: "d",
            foldId: null,
            runId,
            members: [agent("d", "child-d"), agent("e")],
          }),
          ThreadRow.WorkGroup({
            id: "group:ok",
            foldId: null,
            summary: "Ran 2 commands",
            hasFailure: true,
            live: false,
            kind: "command",
            entries: [command("ok", false), command("broke", true)],
          }),
        ];
        const requests = { "child-d": "user_input" as const };
        const shut = agentLayout(agentRows, {}, requests);
        assert.deepStrictEqual(shut.subagents.get("d")?.hidden, ["e"]);
        assert.deepStrictEqual(shut.subagents.get("d")?.disclosure, {
          groupId: "agents:run-1",
          count: 1,
          expanded: false,
        });

        const s = yield* Story.make(ThreadTimeline, { ...props, rows: agentRows });
        s.send(
          ThreadTimelineMessage.EmittedRow({
            event: TimelineRowEvents.ToggledAgentDisclosure({
              groupId: "agents:run-1",
              stored: true,
            }),
          }),
        );
        assert.deepStrictEqual(
          agentLayout(agentRows, s.model.expanded, requests).subagents.get("d")?.hidden,
          [],
        );
        s.send(
          ThreadTimelineMessage.EmittedRow({
            event: TimelineRowEvents.ToggledAgentDisclosure({
              groupId: "collapsed-work:run-1",
              stored: true,
            }),
          }),
        );
        const folded = agentLayout(agentRows, s.model.expanded, requests);
        assert.strictEqual(folded.collapsedWorking, "working:run-1");
        assert.isTrue(folded.hiddenRows.has("a"));
        // A work group with a failure keeps only its failed entry in view.
        const failed = folded.failedOnly.get("group:ok");
        assert.deepStrictEqual(
          failed?._tag === "WorkGroup" ? failed.entries.map((entry) => entry.id) : null,
          ["broke"],
        );
        assert.deepStrictEqual(folded.subagents.get("d")?.hidden, ["e"]);

        // The fold takes the run's work from its message on, even before a wake moved the
        // Working row down, and keeps an answered question, as apps/web's final answer.
        const answered: WorkEntry = {
          ...command("asked", false),
          itemType: "user_input_request",
          qa: [{ question: "Which?", text: "This one", files: [], noneSelected: false }],
        };
        const runRows = [
          ThreadRow.UserMessage({
            id: "prompt",
            messageId: "prompt",
            runId,
            text: "Go",
            createdAt: "2026-11-01T12:00:00.000Z",
            attachments: [],
            images: [],
            context: [],
            guest: null,
            attribution: null,
            sender: null,
            intent: "turn_start",
            rewind: null,
            unread: false,
          }),
          ThreadRow.WorkGroup({
            id: "group:early",
            foldId: null,
            summary: "Ran a command",
            hasFailure: false,
            live: false,
            kind: "command",
            entries: [command("early", false)],
          }),
          ThreadRow.WorkGroup({
            id: "group:asked",
            foldId: null,
            summary: "Asked",
            hasFailure: false,
            live: false,
            kind: "command",
            entries: [command("before", false), answered],
          }),
          ...agentRows,
        ];
        const run = agentLayout(runRows, s.model.expanded, requests);
        assert.isTrue(run.hiddenRows.has("group:early"));
        const kept = run.failedOnly.get("group:asked");
        assert.deepStrictEqual(
          kept?._tag === "WorkGroup" ? kept.entries.map((entry) => entry.id) : null,
          ["asked"],
        );
      }),
  );

  it("counts a turn's running agents first and skips those a shut fold hides, as apps/web (#54172)", () => {
    const agent = (id: string, status: "running" | "completed") => ({
      id,
      title: id,
      driver: "codex",
      status,
      result: "",
      progress: "",
      startedAt: null,
      completedAt: null,
      childThreadId: null,
      remoteLabel: null,
      remote: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      origin: "provider_native" as const,
      model: null,
      modelSelection: null,
    });
    const runId = RunId.make("run-1");
    const layout = (expanded: Readonly<Record<string, boolean>>) =>
      agentLayout(
        [
          ThreadRow.TurnFold({
            id: "fold-1",
            durationMs: null,
            createdAt: "",
            variant: "worked",
            deferredWork: [],
            workFailed: false,
          }),
          ThreadRow.Subagent({
            id: "folded",
            foldId: "fold-1",
            runId,
            members: [agent("f1", "completed"), agent("f2", "completed")],
          }),
          ThreadRow.Subagent({
            id: "a",
            foldId: null,
            runId,
            members: [agent("a", "completed"), agent("b", "completed"), agent("c", "completed")],
          }),
          ThreadRow.Subagent({
            id: "d",
            foldId: null,
            runId,
            members: [agent("d", "running"), agent("e", "running")],
          }),
        ],
        expanded,
        {},
      );
    const shut = layout({});
    assert.deepStrictEqual(shut.subagents.get("a")?.hidden, ["b", "c"]);
    assert.deepStrictEqual(shut.subagents.get("d")?.hidden, []);
    assert.deepStrictEqual(shut.subagents.get("folded")?.hidden, []);
    assert.deepStrictEqual(shut.subagents.get("d")?.disclosure, {
      groupId: "agents:run-1",
      count: 2,
      expanded: false,
    });
    // Opened, the fold's agents count, and the settled ones after the first wait behind the toggle.
    const open = layout({ "fold-1": true });
    assert.deepStrictEqual(open.subagents.get("folded")?.hidden, ["f2"]);
    assert.strictEqual(open.subagents.get("d")?.disclosure?.count, 4);
  });
});

// The timeline takes its footer as a slot, which only a parent can fill.
const HostedTimeline = Html.component({
  name: "HostedTimeline",
  props: ThreadTimelineProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [
            Toast.ScopedOwner(h, {
              props: { scope: null },
              view: () => ThreadTimeline(h, { props: h.props, slots: { footer: null } }),
            }),
          ],
        }),
    }),
});

// A row's state is gone when the virtual list remounts it, so the timeline holds what the reader
// chose for a cited plan.
it.effect("keeps a cited plan the reader collapsed collapsed when its row remounts", () =>
  Effect.gen(function* () {
    const plan = ThreadRow.ProposedPlan({
      id: "plan-1",
      foldId: null,
      markdown: ["# Plan", ...Array.from({ length: 30 }, (_, index) => `- step ${index + 1}`)].join(
        "\n",
      ),
      streaming: false,
      status: "proposed",
    });
    const withRows = (shown: ReadonlyArray<ThreadRow>) => ({
      ...props,
      rows: shown,
      scrollRequest: { rowId: null, nonce: 0 },
      citation: { rowId: plan.id, nonce: 1 },
    });
    const play = yield* HtmlPlay.make(HostedTimeline, withRows([plan]));
    const collapse = HtmlLocator.role("button", { name: "Collapse plan" });
    const expand = HtmlLocator.role("button", { name: "Expand plan" });

    // The citation opens the plan, and the reader closes it again.
    yield* play.click(collapse);
    yield* play.expect(expand).toExist();

    play.root.setProps(withRows([]));
    yield* play.expect(expand).toBeAbsent();
    play.root.setProps(withRows([plan]));
    yield* play.expect(expand).toExist();
    yield* play.expect(collapse).toBeAbsent();
  }).pipe(
    Effect.provide(
      Layer.merge(Confirmations.layer, ImageLightbox.layer).pipe(
        Layer.provideMerge(makePlayApp({ url: "/" })),
      ),
    ),
  ),
);

it.effect("an unread steer below a read one keeps its own label, as apps/web (#69916)", () =>
  Effect.gen(function* () {
    const steer = (id: string, unread: boolean) =>
      ThreadRow.UserMessage({
        id,
        messageId: id,
        runId: null,
        text: `steer ${id}`,
        createdAt: "2026-11-01T12:00:00.000Z",
        attachments: [],
        images: [],
        context: [],
        guest: null,
        attribution: null,
        sender: null,
        intent: "steer",
        rewind: null,
        unread,
      });
    const play = yield* HtmlPlay.make(HostedTimeline, {
      ...props,
      rows: [steer("read", false), steer("pending", true)],
      scrollRequest: { rowId: null, nonce: 0 },
    });
    yield* play.expect(Locator.text("Steer · waiting to be read")).toExist();
  }).pipe(
    Effect.provide(
      Layer.merge(Confirmations.layer, ImageLightbox.layer).pipe(
        Layer.provideMerge(makePlayApp({ url: "/" })),
      ),
    ),
  ),
);
