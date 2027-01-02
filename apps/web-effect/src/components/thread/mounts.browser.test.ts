import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { expect as expectBrowser } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import * as Router from "effect/ui/Router";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { htmlRenderCitation } from "@t3tools/client-runtime/html-render-citation";

import { AppNoDeps, appHostLayer } from "../App.ts";
import { AppRoute } from "../../routes.ts";
import { findRangesIn } from "../../lib/findRuns.ts";
import { citationPath } from "../../lib/markdown/citations.ts";
import { resolveFindMath } from "../../lib/markdown/findMath.ts";
import { thread } from "../../../testkit/FakeServer.ts";
import * as Turns from "../../../testkit/fixtures/Turns.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";
import { I18n } from "../../i18n/I18n.ts";
import { ChatMarkdown } from "../../lib/wordsMarkdown.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import {
  FocusOnEnter,
  HighlightFindMatches,
  LockSelectionDuringTimelineDrag,
  TIMELINE_SELECTION_DRAG_LOCK_CLASS,
  TitleWhenCutOff,
  TrackTimelineNavigation,
} from "./mounts.ts";

const HostMessage = UiSchema.TaggedEnum({ NavigatedUp: {} });

const navigationArgs = {
  scrollContainer: "[data-test-scroller]",
  hasEarlier: false,
  startRequest: 0,
  scrollRequest: 0,
};

let navigations = 0;

const nextFrame = Effect.promise(() => new Promise((resolve) => requestAnimationFrame(resolve)));

const Host = Html.component({
  name: "TimelineNavigationHost",
  model: Schema.Struct({}),
  message: HostMessage,
}).make({
  init: () => ({}),
  update: {
    NavigatedUp: ($) => {
      navigations++;
      return $.model;
    },
  },
  view: (h) =>
    h.div
      .attr("data-test-scroller", "")
      .style({ height: "100px", overflowY: "auto" })
      .children(
        h.div
          .onMount(
            TrackTimelineNavigation(navigationArgs).pipe(
              Mount.map(() => HostMessage.NavigatedUp()),
            ),
          )
          .children(
            Array.from({ length: 40 }, (_, index) =>
              h.p.key(String(index)).children(`Line ${index}`),
            ),
          ),
      ),
});

it.live("a text selection dragged past the top lets go of the live end, as apps/web (#51103)", () =>
  Effect.gen(function* () {
    navigations = 0;
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (element) => Effect.sync(() => element.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, {}, container));
    const scroller = yield* Effect.promise(async () => {
      await expectBrowser
        .poll(() => container.querySelector("[data-test-scroller] p"))
        .not.toBe(null);
      const element = container.querySelector<HTMLElement>("[data-test-scroller]");
      if (element === null) throw new Error("no scroller");
      return element;
    });
    scroller.scrollTop = scroller.scrollHeight;
    yield* nextFrame;

    // The mouse is pressed on a line and a selection grows from it, then the list scrolls up.
    scroller.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, pointerType: "mouse", bubbles: true }),
    );
    const line = scroller.querySelectorAll("p")[30]?.firstChild;
    if (line) document.getSelection()?.setBaseAndExtent(line, 0, line, 4);
    scroller.scrollTop -= 40;
    yield* Effect.promise(() =>
      expectBrowser.poll(() => navigations, { timeout: 2_000 }).toBeGreaterThan(0),
    );

    // Released, the list's own scrolling does not count.
    window.dispatchEvent(new PointerEvent("pointerup", { button: 0, pointerType: "mouse" }));
    navigations = 0;
    scroller.scrollTop -= 40;
    // Scroll events go out with the next frame.
    yield* nextFrame;
    yield* nextFrame;
    expect(navigations).toBe(0);
    document.getSelection()?.removeAllRanges();
  }),
);

const HomeMessage = UiSchema.TaggedEnum({ PressedHome: {}, Navigated: {} });

let homes = 0;

const HomeHost = Html.component({
  name: "ComposerHomeHost",
  model: Schema.Struct({ startRequest: Schema.Number }),
  message: HomeMessage,
  props: Schema.Struct({ lines: Schema.Number, hasEarlier: Schema.Boolean, draft: Schema.String }),
}).make({
  init: () => ({ startRequest: 0 }),
  update: {
    PressedHome: ($) => {
      homes++;
      return $.evolve({ startRequest: (count) => count + 1 });
    },
    Navigated: ($) => $.model,
  },
  view: (h, model) =>
    h.div.attr("data-thread-view", "").children(
      h.div
        .attr("data-test-scroller", "")
        .style({ height: "200px", overflowY: "auto" })
        .children(
          h.div
            .onMount(
              TrackTimelineNavigation({
                ...navigationArgs,
                hasEarlier: h.props.hasEarlier,
                startRequest: model.startRequest,
              }).pipe(
                Mount.map((navigation) =>
                  navigation === "home" ? HomeMessage.PressedHome() : HomeMessage.Navigated(),
                ),
              ),
            )
            .children(
              Array.from({ length: h.props.lines }, (_, index) =>
                h.p.key(String(index)).children(`Line ${index}`),
              ),
            ),
        ),
      h.div
        .attr("data-chat-composer-surface", "true")
        .children(
          h.div
            .attr("contenteditable", "true")
            .attr("data-test-prompt", "")
            .children(h.props.draft),
        ),
    ),
});

const mountHomeHost = ({
  draft = "",
  ...rest
}: {
  lines: number;
  hasEarlier: boolean;
  draft?: string;
}) =>
  Effect.gen(function* () {
    const props = { ...rest, draft };
    homes = 0;
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (element) => Effect.sync(() => element.remove()),
    );
    yield* Layer.build(BrowserHost.mount(HomeHost, props, container));
    return yield* Effect.promise(async () => {
      await expectBrowser
        .poll(() => container.querySelector("[data-test-scroller] p"))
        .not.toBe(null);
      const scroller = container.querySelector<HTMLElement>("[data-test-scroller]");
      const prompt = container.querySelector<HTMLElement>("[data-test-prompt]");
      if (scroller === null || prompt === null) throw new Error("no scroller");
      prompt.focus();
      const home = () => {
        const event = new KeyboardEvent("keydown", {
          key: "Home",
          bubbles: true,
          cancelable: true,
        });
        prompt.dispatchEvent(event);
        return event.defaultPrevented;
      };
      return { scroller, home };
    });
  });

it.live("Home in the composer eases the timeline to its start, as apps/web (#55127)", () =>
  Effect.gen(function* () {
    const { scroller, home } = yield* mountHomeHost({ lines: 200, hasEarlier: false });
    scroller.scrollTop = scroller.scrollHeight;
    yield* nextFrame;
    const end = scroller.scrollTop;
    expect(home()).toBe(true);
    const passed: Array<number> = [];
    yield* Effect.promise(() =>
      expectBrowser
        .poll(
          () => {
            passed.push(scroller.scrollTop);
            return scroller.scrollTop;
          },
          { timeout: 3_000, interval: 16 },
        )
        .toBe(0),
    );
    expect(homes).toBe(1);
    // A jump would go straight from the end to the top.
    expect(passed.some((top) => top > 0 && top < end)).toBe(true);
  }),
);

it.live(
  "Home in the composer asks for older history when the timeline can't scroll yet, and else leaves it to the prompt, as apps/web (#55127)",
  () =>
    Effect.gen(function* () {
      const settled = yield* mountHomeHost({ lines: 2, hasEarlier: false });
      expect(settled.home()).toBe(false);
      const loadable = yield* mountHomeHost({ lines: 2, hasEarlier: true });
      expect(loadable.home()).toBe(true);
      yield* Effect.promise(() => expectBrowser.poll(() => homes, { timeout: 2_000 }).toBe(1));
    }),
);

const DragLockHost = Html.component({
  name: "TimelineDragLockHost",
  model: Schema.Struct({}),
  message: HostMessage,
}).make({
  init: () => ({}),
  update: { NavigatedUp: ($) => $.model },
  view: (h) =>
    h.div
      .attr("data-thread-view", "")
      .children(
        h.div.attr("data-thread-timeline", "").children(h.p.children("An answer to select")),
        h.div
          .attr("data-test-composer", "")
          .onMount(LockSelectionDuringTimelineDrag({}))
          .class(TIMELINE_SELECTION_DRAG_LOCK_CLASS)
          .children(h.p.attr("contenteditable", "true").children("A draft")),
      ),
});

it.live(
  "a drag that starts in the timeline can't select the composer until it lets go, as apps/web (#61869)",
  () =>
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (element) => Effect.sync(() => element.remove()),
      );
      yield* Layer.build(BrowserHost.mount(DragLockHost, {}, container));
      const [answer, draft] = yield* Effect.promise(async () => {
        await expectBrowser
          .poll(() => container.querySelector("[data-test-composer] p"))
          .not.toBe(null);
        return [
          container.querySelector<HTMLElement>("[data-thread-timeline] p")!,
          container.querySelector<HTMLElement>("[data-test-composer] p")!,
        ] as const;
      });
      const selectable = () => getComputedStyle(draft).userSelect !== "none";
      const press = (target: HTMLElement) =>
        target.dispatchEvent(
          new PointerEvent("pointerdown", {
            button: 0,
            isPrimary: true,
            pointerType: "mouse",
            bubbles: true,
          }),
        );
      expect(selectable()).toBe(true);
      press(answer);
      expect(selectable()).toBe(false);
      window.dispatchEvent(new PointerEvent("pointerup", { button: 0, isPrimary: true }));
      expect(selectable()).toBe(true);
      // A press in the composer itself leaves its text selectable.
      press(draft);
      expect(selectable()).toBe(true);
    }),
);

const FindHost = Html.component({
  name: "ThreadFindFormulaHost",
  props: Schema.Struct({ query: Schema.String, activeRowId: Schema.NullOr(Schema.String) }),
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            children: [
              h.div
                .onMount(
                  HighlightFindMatches({
                    active: true,
                    query: h.props.query,
                    activeRowId: h.props.activeRowId,
                    activeOccurrence: 0,
                    navigation: "",
                  }),
                )
                .children(
                  h.div.attr("data-timeline-row-id", "answer").children(
                    ChatMarkdown(h, {
                      props: {
                        markdown: "Energy $E=mc^2$ and $**x**$ here.",
                        theme: "light",
                        className: "t3-words-markdown t3-chat-markdown",
                        findText: true,
                      },
                    }),
                  ),
                ),
            ],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

it.live(
  "Find in Thread reads a formula as the server does, Markdown inside it included, and tints it whole, as apps/web (#62421)",
  () =>
    Effect.gen(function* () {
      const services = yield* Layer.build(makeBrowserApp());
      const mountFind = (props: typeof FindHost.props.Type) =>
        Effect.gen(function* () {
          const container = yield* Effect.acquireRelease(
            Effect.sync(() => document.body.appendChild(document.createElement("div"))),
            (element) => Effect.sync(() => element.remove()),
          );
          yield* Layer.build(BrowserHost.mount(FindHost, props, container));
          const formulas = () => [
            ...container.querySelectorAll<HTMLElement>("[data-markdown-math]"),
          ];
          yield* Effect.promise(() => expectBrowser.poll(() => formulas().length).toBe(2));
          return () => formulas().map((formula) => formula.dataset.threadFindMatch ?? null);
        }).pipe(Effect.provide(services));

      // With math off, the server reads `$**x**$` as "$x$", which its TeX never holds.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const tints = yield* mountFind({ query: "$x$", activeRowId: "answer" });
          yield* Effect.promise(() => expectBrowser.poll(tints).toEqual([null, "active"]));
        }),
      );
      // A formula holding a match that is not the current one takes the plain match tint.
      const tints = yield* mountFind({ query: "mc^2", activeRowId: null });
      yield* Effect.promise(() => expectBrowser.poll(tints).toEqual(["match", null]));
    }),
);

const INSIGHT_REPLY =
  "Done.\n\n★ Insight ─────────────────────────────────────\nWe sum \\(a*b\nc*d\\) here\n─────────────────────────────────────────────────";
const { thread: _clampThread, ...clampTurn } = Turns.projection;
const insightItems = clampTurn.visibleTurnItems.map((row) =>
  row.sourceItemId === "answer-1"
    ? { ...row, item: { ...row.item, text: INSIGHT_REPLY } as typeof row.item }
    : row,
);

it.live(
  "a reply with an insight breaks at single newlines, so find reads a formula across lines as the server does, as apps/web",
  () =>
    Effect.gen(function* () {
      const layer = makeBrowserApp({
        url: "/local/thread-1",
        primary: {
          shell: { threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Insight" })] },
          threads: {
            timelines: {
              "thread-1": {
                projection: {
                  ...clampTurn,
                  runs: [Turns.run("run-1", 1, "completed", "msg-user")],
                  visibleTurnItems: insightItems,
                  turnItems: insightItems.map((row) => row.item),
                },
              },
            },
          },
        },
      }).pipe(Layer.merge(appHostLayer));
      yield* Effect.gen(function* () {
        const container = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("div"))),
          (element) => Effect.sync(() => element.remove()),
        );
        yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
        const formula = () => container.querySelector("[data-markdown-math]");
        yield* Effect.promise(() =>
          expectBrowser.poll(formula, { timeout: 20_000 }).not.toBe(null),
        );
        const scope = formula()!.closest("[data-thread-find-text]")!;
        resolveFindMath(scope);
        const server = searchableMessageSegments({
          role: "assistant",
          text: INSIGHT_REPLY,
          streaming: false,
        })!;
        for (const query of ["ab cd", "ab", "cd", "sum (ab"]) {
          const counted = server.reduce(
            (sum, text) => sum + countThreadSearchOccurrences(text, query),
            0,
          );
          expect([query, findRangesIn(scope, query, true).length]).toEqual([query, counted]);
        }
      }).pipe(Effect.provide(layer));
    }),
);

const WIDE_ITEM_REPLY = "Steps:\n\n-       Area is $a *b* c$ here\n-       then **done**";
const wideItems = clampTurn.visibleTurnItems.map((row) =>
  row.sourceItemId === "answer-1"
    ? { ...row, item: { ...row.item, text: WIDE_ITEM_REPLY } as typeof row.item }
    : row,
);

it.live(
  "a wide-indented list item renders as a list, so find reads its formula as the server does, as apps/web",
  () =>
    Effect.gen(function* () {
      const layer = makeBrowserApp({
        url: "/local/thread-1",
        primary: {
          shell: { threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Wide" })] },
          threads: {
            timelines: {
              "thread-1": {
                projection: {
                  ...clampTurn,
                  runs: [Turns.run("run-1", 1, "completed", "msg-user")],
                  visibleTurnItems: wideItems,
                  turnItems: wideItems.map((row) => row.item),
                },
              },
            },
          },
        },
      }).pipe(Layer.merge(appHostLayer));
      yield* Effect.gen(function* () {
        const container = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("div"))),
          (element) => Effect.sync(() => element.remove()),
        );
        yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
        const formula = () => container.querySelector("li [data-markdown-math]");
        yield* Effect.promise(() =>
          expectBrowser.poll(formula, { timeout: 20_000 }).not.toBe(null),
        );
        const scope = formula()!.closest("[data-thread-find-text]")!;
        expect(scope.querySelector("pre")).toBe(null);
        expect([...scope.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
          expect.stringContaining("Area is"),
          "then done",
        ]);
        resolveFindMath(scope);
        const server = searchableMessageSegments({
          role: "assistant",
          text: WIDE_ITEM_REPLY,
          streaming: false,
        })!;
        for (const query of ["a b c", "a *b*", "Area is", "then done"]) {
          const counted = server.reduce(
            (sum, text) => sum + countThreadSearchOccurrences(text, query),
            0,
          );
          expect([query, findRangesIn(scope, query, true).length]).toEqual([query, counted]);
        }
      }).pipe(Effect.provide(layer));
    }),
);

it.live(
  "a quote from a published page jumps to the page and finishes there, as apps/web (#64466)",
  () =>
    Effect.gen(function* () {
      const quote = htmlRenderCitation(
        { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("thread-1") },
        "page-1",
        "Quarterly revenue",
      );
      const layer = makeBrowserApp({
        url: citationPath(quote),
        primary: {
          shell: { threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Page" })] },
          threads: {
            timelines: {
              "thread-1": {
                projection: {
                  ...clampTurn,
                  runs: [Turns.run("run-1", 1, "completed", "msg-user")],
                  visibleTurnItems: [
                    ...clampTurn.visibleTurnItems,
                    Turns.item(clampTurn.visibleTurnItems.length, {
                      id: "page-1",
                      type: "dynamic_tool",
                      toolName: "mcp__t3-code__html_render",
                      input: {},
                      output: {
                        htmlRender: { attachmentId: "report", title: "Report", height: 240 },
                      },
                    }),
                  ],
                },
              },
            },
          },
        },
      }).pipe(Layer.merge(appHostLayer));
      yield* Effect.gen(function* () {
        // The app reads a quote to reveal from the window's own location.
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const before = location.href;
            history.replaceState(history.state, "", citationPath(quote));
            return before;
          }),
          (before) => Effect.sync(() => history.replaceState(history.state, "", before)),
        );
        const container = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("div"))),
          (element) => Effect.sync(() => element.remove()),
        );
        yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
        yield* Effect.promise(() =>
          expectBrowser
            .poll(() => container.querySelector("[data-timeline-row='html-render']"), {
              timeout: 20_000,
            })
            .not.toBe(null),
        );
        // The quote is in the frame, out of reach, so the jump ends at the page itself.
        const revealing = () => container.querySelector("[data-thread-timeline] > span[hidden]");
        yield* Effect.promise(() => expectBrowser.poll(revealing).toBe(null));
      }).pipe(Effect.provide(layer));
    }),
);

/** "clamp" in the answer "Added clamp to src/math.ts.", or the same span of another message. */
const clampQuote = (messageId: string): AssistantCitation => ({
  version: 1,
  environmentId: EnvironmentId.make("local"),
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make(messageId),
  text: "clamp",
  start: 6,
  end: 11,
  prefix: "Added ",
  suffix: " to src/math.ts.",
});

it.live(
  "a quote opened while another is still being revealed is revealed in turn, as apps/web",
  () =>
    Effect.gen(function* () {
      // The user's message has a row but no quotable text, so its reveal keeps waiting for it.
      const waiting = clampQuote("msg-user");
      const answer = clampQuote("msg-answer");
      const layer = makeBrowserApp({
        url: citationPath(waiting),
        primary: {
          shell: { threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Clamp" })] },
          threads: {
            timelines: {
              "thread-1": {
                projection: {
                  ...clampTurn,
                  runs: [Turns.run("run-1", 1, "completed", "msg-user")],
                },
              },
            },
          },
        },
      }).pipe(Layer.merge(appHostLayer));
      yield* Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const before = location.href;
            history.replaceState(history.state, "", citationPath(waiting));
            return before;
          }),
          (before) => Effect.sync(() => history.replaceState(history.state, "", before)),
        );
        const container = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("div"))),
          (element) => Effect.sync(() => element.remove()),
        );
        yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
        const revealing = () => container.querySelector("[data-thread-timeline] > span[hidden]");
        yield* Effect.promise(() =>
          expectBrowser.poll(revealing, { timeout: 20_000 }).not.toBe(null),
        );
        yield* Effect.promise(() =>
          expectBrowser
            .poll(() => container.querySelector("[data-assistant-citation-source='msg-answer']"))
            .not.toBe(null),
        );

        history.pushState(history.state, "", citationPath(answer));
        window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
        // The answer's quote is on screen, so its reveal finishes and lets go.
        yield* Effect.promise(() => expectBrowser.poll(revealing).toBe(null));
      }).pipe(Effect.provide(layer));
    }),
);

const longThread = (() => {
  const turns = Array.from({ length: 80 }, (_, index) => index);
  return {
    ...clampTurn,
    runs: turns.map((index) => Turns.run(`run-${index}`, index + 1, "completed", `msg-${index}`)),
    messages: turns.map((index) =>
      Turns.message(`msg-${index}`, `run-${index}`, `Question ${index}`),
    ),
    visibleTurnItems: turns.flatMap((index) => [
      Turns.item(index * 2, {
        id: `user-${index}`,
        runId: `run-${index}`,
        type: "user_message",
        messageId: `msg-${index}`,
        inputIntent: "turn_start",
        text: `Question ${index}`,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      }),
      Turns.item(index * 2 + 1, {
        id: `answer-${index}`,
        runId: `run-${index}`,
        type: "assistant_message",
        messageId: `msg-answer-${index}`,
        text: `Marker[${index}] reply`,
        streaming: false,
      }),
    ]),
  };
})();

it.live(
  "a selection keeps its start when Shift-click extends it across rows scrolled out of view, as apps/web (#66290)",
  () =>
    Effect.gen(function* () {
      const layer = makeBrowserApp({
        url: "/local/thread-1",
        primary: {
          shell: { threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Long" })] },
          threads: {
            timelines: {
              "thread-1": {
                projection: {
                  ...longThread,
                  turnItems: longThread.visibleTurnItems.map((row) => row.item),
                },
              },
            },
          },
        },
      }).pipe(Layer.merge(appHostLayer));
      yield* Effect.gen(function* () {
        const container = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const element = document.body.appendChild(document.createElement("div"));
            element.style.height = "600px";
            return element;
          }),
          (element) => Effect.sync(() => element.remove()),
        );
        yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
        const reply = (index: number) =>
          [...container.querySelectorAll("p")].find(
            (paragraph) => paragraph.textContent === `Marker[${index}] reply`,
          ) ?? null;
        // The reader selects once the timeline shows its rows.
        yield* Effect.promise(async () => {
          await expectBrowser.poll(() => reply(79), { timeout: 20_000 }).not.toBe(null);
          await expectBrowser.element(reply(79)!, { timeout: 20_000 }).toBeVisible();
        });
        const start = reply(79)!.firstChild!;
        const selection = getSelection()!;
        // As the press that starts a selection does, focus the conversation, which also keeps
        // entering the thread from focusing the composer, and the selection with it, later.
        container.querySelector<HTMLElement>('[data-workspace-area="conversation"]')!.focus();
        // The browser queues `selectionchange` and may scroll first, so hold every report until the
        // top is drawn: the timeline must keep the selected row without one.
        const holdReport = (event: Event) => event.stopImmediatePropagation();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            window.addEventListener("selectionchange", holdReport, { capture: true }),
          ),
          () =>
            Effect.sync(() =>
              window.removeEventListener("selectionchange", holdReport, { capture: true }),
            ),
        );
        selection.setBaseAndExtent(start, 12, start, 4);

        const scroller = container.querySelector<HTMLElement>("[data-thread-timeline]")!;
        yield* Effect.promise(async () => {
          // Each scroll renders the rows around its new offset, so step up until the top is drawn.
          await expectBrowser
            .poll(
              () => {
                scroller.scrollTop = 0;
                return reply(1) !== null && reply(40) === null;
              },
              { timeout: 20_000 },
            )
            .toBe(true);
          expect(selection.anchorNode).toBe(start);
          window.removeEventListener("selectionchange", holdReport, { capture: true });
          await userEvent.click(reply(1)!, { modifiers: ["Shift"], position: { x: 20, y: 8 } });
          await expectBrowser.poll(() => reply(40)).not.toBe(null);
        });
        expect(selection.anchorNode).toBe(start);
        expect(selection.anchorOffset).toBe(12);
        expect(reply(1)!.contains(selection.focusNode)).toBe(true);
        for (const index of [2, 40, 78]) expect(String(selection)).toContain(`Marker[${index}]`);
      }).pipe(Effect.provide(layer));
    }),
);

const SwapMessage = UiSchema.TaggedEnum({ Swapped: {} });

const SwapOnEvent = Mount.makeStream("SwapOnEvent", { args: {} }, (node: HTMLElement) =>
  Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const swap = () => Queue.offerUnsafe(queue, undefined);
        node.addEventListener("swap", swap);
        return swap;
      }),
      (swap) => Effect.sync(() => node.removeEventListener("swap", swap)),
    ),
  ),
);

const SwapHost = Html.component({
  name: "SelectionMoveHost",
  model: Schema.Struct({ swapped: Schema.Boolean }),
  message: SwapMessage,
}).make({
  init: () => ({ swapped: false }),
  update: { Swapped: ($) => $.evolve({ swapped: !$.model.swapped }) },
  view: (h, model) =>
    h.div
      .onMount(SwapOnEvent({}).pipe(Mount.map(() => SwapMessage.Swapped())))
      .children(
        (model.swapped ? ["b", "a"] : ["a", "b"]).map((key) => h.p.key(key).children(`Row ${key}`)),
      ),
});

it.live("a selection keeps its ends when the rows holding them move, as apps/web (#66290)", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (element) => Effect.sync(() => element.remove()),
    );
    yield* Layer.build(BrowserHost.mount(SwapHost, {}, container));
    const rows = () => [...container.querySelectorAll("p")];
    yield* Effect.promise(() => expectBrowser.poll(() => rows().length).toBe(2));
    const [a, b] = rows().map((row) => row.firstChild!);
    const selection = getSelection()!;
    // Whichever row the swap moves holds an end.
    selection.setBaseAndExtent(a!, 1, b!, 3);
    container.firstElementChild!.dispatchEvent(new Event("swap"));
    yield* Effect.promise(() => expectBrowser.poll(() => rows()[0]?.textContent).toBe("Row b"));
    expect([selection.anchorNode, selection.anchorOffset]).toEqual([a, 1]);
    expect([selection.focusNode, selection.focusOffset]).toEqual([b, 3]);
  }),
);

const EnterHost = Html.component({
  name: "FocusOnEnterHost",
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.div
      .onMount(FocusOnEnter({ onScreen: true, reentries: 0 }))
      .children(
        h.div
          .attr("data-workspace-area", "composer")
          .children(h.div.attr("data-composer-prompt", "").attr("contenteditable", "true")),
        h.div.attr("data-terminal-owner", "drawer").children(h.textarea.class("t3-ghostty-input")),
      ),
});

it.live(
  "entering a thread with its terminal open, as after a reload, focuses the composer, as apps/web (#66021)",
  () =>
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (element) => Effect.sync(() => element.remove()),
      );
      (document.activeElement as HTMLElement | null)?.blur();
      yield* Layer.build(BrowserHost.mount(EnterHost, {}, container));
      yield* Effect.promise(() =>
        expectBrowser
          .poll(() => document.activeElement?.hasAttribute("data-composer-prompt"))
          .toBe(true),
      );
    }),
);

/** A cut-off project name, which a button renames. */
const CutOffNameHost = Html.component({
  name: "CutOffNameHost",
  model: Schema.String,
  message: Schema.String,
}).make({
  init: () => "A project with a long name",
  update: ($, name) => $.set(name),
  view: (h, name) =>
    h.div.children(
      h.button.on("click", "A renamed project with a long name").children("Rename"),
      h.span
        .style({ display: "block", width: "40px", overflow: "hidden", whiteSpace: "nowrap" })
        .attr("data-test-name", "")
        .onMount(TitleWhenCutOff({ text: name }))
        .children(name),
    ),
});

it.live("a renamed project's cut-off name shows its new name on hover, as apps/web", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(CutOffNameHost, {}, container));
    const title = () => container.querySelector("[data-test-name]")?.getAttribute("title");
    yield* Effect.promise(() => expectBrowser.poll(title).toBe("A project with a long name"));
    container.querySelector("button")!.click();
    yield* Effect.promise(() =>
      expectBrowser.poll(title).toBe("A renamed project with a long name"),
    );
  }).pipe(Effect.scoped),
);

const SENT = "Can you also check the mobile build";
const findingsTail = Array.from({ length: 12 }, (_, index) =>
  Turns.item(index + 1, {
    id: `finding-${index}`,
    type: "assistant_message",
    messageId: `msg-finding-${index}`,
    text: `Finding ${index}\n\n${"detail line\n\n".repeat(4)}`,
    streaming: false,
  }),
);

/**
 * A thread opened at its tail of findings, which the earlier page's first message started when
 * `withHistory`; without it, no user message comes before the one the reader sends.
 */
const sendBelowFindings = (withHistory: boolean) =>
  Effect.gen(function* () {
    const layer = makeBrowserApp({
      url: "/local/thread-1",
      primary: {
        shell: { threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Findings" })] },
        threads: {
          timelines: {
            "thread-1": {
              projection: {
                ...clampTurn,
                runs: [Turns.run("run-1", 1, "completed", "msg-user")],
                messages: [Turns.message("msg-user", "run-1", "Audit the app")],
                visibleTurnItems: findingsTail,
                turnItems: findingsTail.map((row) => row.item),
              },
              ...(withHistory
                ? {
                    earlier: [
                      {
                        items: [
                          Turns.item(0, {
                            id: "user-1",
                            type: "user_message",
                            messageId: "msg-user",
                            inputIntent: "turn_start",
                            text: "Audit the app",
                            attachments: [],
                            createdBy: "user",
                            creationSource: "web",
                          }),
                        ],
                      },
                    ],
                  }
                : {}),
            },
          },
        },
      },
    }).pipe(Layer.merge(appHostLayer));
    return yield* Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const element = document.body.appendChild(document.createElement("div"));
          element.style.height = "600px";
          return element;
        }),
        (element) => Effect.sync(() => element.remove()),
      );
      yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
      const scroller = () => container.querySelector<HTMLElement>("[data-thread-timeline]");
      const distanceFromEnd = () => {
        const viewport = scroller()!;
        return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
      };
      yield* Effect.promise(async () => {
        await expectBrowser.poll(scroller, { timeout: 20_000 }).not.toBe(null);
        await expectBrowser
          .poll(() => scroller()!.scrollTop > 200 && distanceFromEnd() < 2, { timeout: 20_000 })
          .toBe(true);
      });
      const editor = container.querySelector<HTMLElement>("[contenteditable]")!;
      yield* Effect.promise(async () => {
        await userEvent.click(editor);
        await userEvent.keyboard(`${SENT}{Enter}`);
      });
      const sentRow = () =>
        [...container.querySelectorAll<HTMLElement>("[data-key]")].find(
          (row) => row.textContent?.includes(SENT) && row.querySelector("[data-key]") === null,
        ) ?? null;
      yield* Effect.promise(() => expectBrowser.poll(sentRow, { timeout: 20_000 }).not.toBe(null));
      // The anchored end space and its scroll land a frame or two after the row.
      for (let frame = 0; frame < 4; frame++) yield* nextFrame;
      return { scroller: scroller()!, sentRow: sentRow()!, distanceFromEnd };
    }).pipe(Effect.provide(layer));
  });

it.live(
  "a message sent in a thread opened at its tail stays at the end, as apps/web (#67245)",
  () =>
    Effect.gen(function* () {
      const { scroller, sentRow, distanceFromEnd } = yield* sendBelowFindings(true);
      yield* Effect.promise(() =>
        expectBrowser
          .poll(() => {
            const spaceUnderSent =
              scroller.getBoundingClientRect().bottom - sentRow.getBoundingClientRect().bottom;
            return spaceUnderSent + distanceFromEnd() < scroller.clientHeight / 2;
          })
          .toBe(true),
      );
      expect(distanceFromEnd()).toBeLessThan(2);
    }),
);

it.live("a thread's first user message is held near the top, as apps/web", () =>
  Effect.gen(function* () {
    const { scroller, sentRow } = yield* sendBelowFindings(false);
    yield* Effect.promise(() =>
      expectBrowser
        .poll(
          () => sentRow.getBoundingClientRect().top - scroller.getBoundingClientRect().top < 100,
        )
        .toBe(true),
    );
  }),
);

const LONG_REPLY = Array.from({ length: 30 }, (_, index) =>
  index === 15 ? "Marker line." : "Filler words that wrap across several lines. ".repeat(8).trim(),
).join("\n\n");
const longItems = clampTurn.visibleTurnItems.map((row) =>
  row.sourceItemId === "answer-1"
    ? { ...row, item: { ...row.item, text: LONG_REPLY } as typeof row.item }
    : row,
);

it.live("narrowing the window keeps the line the reader was on in the timeline, as apps/web", () =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.viewport(1400, 800));
    const layer = makeBrowserApp({
      url: "/local/thread-1",
      primary: {
        shell: { threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Long" })] },
        threads: {
          timelines: {
            "thread-1": {
              projection: {
                ...clampTurn,
                runs: [Turns.run("run-1", 1, "completed", "msg-user")],
                visibleTurnItems: longItems,
                turnItems: longItems.map((row) => row.item),
              },
            },
          },
        },
      },
    }).pipe(Layer.merge(appHostLayer));
    yield* Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const element = document.body.appendChild(document.createElement("div"));
          element.style.height = "600px";
          return element;
        }),
        (element) => Effect.sync(() => element.remove()),
      );
      yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
      const scroller = () => container.querySelector<HTMLElement>("[data-thread-timeline]");
      const marker = () =>
        [...container.querySelectorAll("[data-thread-timeline] p")].find(
          (paragraph) => paragraph.textContent === "Marker line.",
        )?.firstChild ?? null;
      yield* Effect.promise(() => expectBrowser.poll(marker, { timeout: 20_000 }).not.toBe(null));
      const markerTop = () => {
        const range = document.createRange();
        range.setStart(marker()!, 0);
        range.collapse(true);
        return range.getBoundingClientRect().top - scroller()!.getBoundingClientRect().top;
      };
      // The reader scrolls up from the end, which lets go of following it, to the marker.
      const timeline = scroller()!;
      timeline.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      yield* nextFrame;
      yield* nextFrame;
      timeline.scrollTop += markerTop() - 40;
      timeline.dispatchEvent(new Event("scroll"));
      yield* nextFrame;
      yield* nextFrame;
      timeline.dispatchEvent(new Event("scroll"));
      const before = markerTop();
      expect(Math.abs(before - 40)).toBeLessThan(2);
      yield* Effect.promise(() => page.viewport(900, 800));
      yield* Effect.promise(() =>
        expectBrowser
          .poll(() => timeline.getBoundingClientRect().width < 900, { timeout: 5_000 })
          .toBe(true),
      );
      yield* nextFrame;
      yield* nextFrame;
      yield* nextFrame;
      expect(Math.abs(markerTop() - before)).toBeLessThan(2);
    }).pipe(Effect.provide(layer));
  }),
);

const LONG_BODY = Array.from({ length: 60 }, (_, line) => `Line ${line + 1}`).join("\n");
const ScrollFindHost = Html.component({
  name: "ThreadFindScrollHost",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.div
      .attr("data-thread-timeline", "")
      .attr("style", "height:400px;overflow:auto")
      .children(
        h.div
          .onMount(
            HighlightFindMatches({
              active: true,
              query: "Line 58",
              activeRowId: "message",
              activeOccurrence: 0,
              navigation: "find-1",
            }),
          )
          .children(
            h.div
              .attr("data-timeline-row-id", "message")
              .children(
                h.div
                  .attr("data-thread-find-scroll", "")
                  .attr("data-thread-find-text", "true")
                  .attr(
                    "style",
                    "max-height:120px;overflow:auto;white-space:pre-wrap;line-height:20px",
                  )
                  .children(LONG_BODY),
              ),
          ),
      ),
});

it.live(
  "Find in Thread scrolls a long message to its match instead of expanding it, as apps/web (#70673)",
  () =>
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (element) => Effect.sync(() => element.remove()),
      );
      yield* Layer.build(BrowserHost.mount(ScrollFindHost, {}, container));
      const body = () => container.querySelector<HTMLElement>("[data-thread-find-scroll]")!;
      // The body keeps its height limit and brings the match into its own view.
      yield* Effect.promise(() => expectBrowser.poll(() => body().scrollTop > 0).toBe(true));
      expect(body().clientHeight).toBe(120);
      const match = document.createRange();
      const text = body().firstChild!;
      const start = LONG_BODY.indexOf("Line 58");
      match.setStart(text, start);
      match.setEnd(text, start + "Line 58".length);
      const rect = match.getBoundingClientRect();
      const box = body().getBoundingClientRect();
      expect(rect.top).toBeGreaterThanOrEqual(box.top);
      expect(rect.bottom).toBeLessThanOrEqual(box.bottom);
    }),
);
