import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { htmlRenderCitation } from "@t3tools/client-runtime/html-render-citation";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { AppNoDeps } from "../src/components/App.ts";
import { MountPromptEditor } from "../src/components/composer/promptEditor/PromptEditor.ts";
import { CiteSelectionReport, WatchCiteSelection } from "../src/components/thread/mounts.ts";
import { HtmlRenderEvent, MountHtmlRender } from "../src/components/thread/frames.ts";
import { AppRoute } from "../src/routes.ts";
import * as ComposerApi from "../src/services/ComposerApi.ts";
import { thread } from "../testkit/FakeServer.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import { threadApp } from "../testkit/ThreadHost.ts";

const THREAD = "thread-1";
const { thread: _clampThread, ...clampTurn } = Turns.projection;

/** "clamp" selected in the answer "Added clamp to src/math.ts." */
const citation: AssistantCitation = {
  version: 1,
  environmentId: PRIMARY_ENVIRONMENT_ID,
  threadId: ThreadId.make(THREAD),
  messageId: MessageId.make("msg-answer"),
  text: "clamp",
  start: 6,
  end: 11,
  prefix: "Added ",
  suffix: " to src/math.ts.",
};
const placement = {
  bounds: { left: 0, top: 0, right: 800, bottom: 600 },
  selectionTop: 120,
  selectionBottom: 140,
  anchorLeft: 40,
};
const quoted = serializeAssistantCitation({ ...citation, comment: "Why here?" });

const clampApp = threadApp({
  url: `/local/${THREAD}`,
  primary: {
    shell: { threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })] },
    // Only the finished turn: a queued message would hold the sends back.
    threads: {
      timelines: {
        [THREAD]: {
          projection: {
            ...clampTurn,
            runs: [Turns.run("run-1", 1, "completed", "msg-user")],
            messages: clampTurn.messages.filter((message) => message.id === "msg-user"),
          },
        },
      },
    },
  },
});

it.effect(
  "a response's selection is cited with a comment and sent, by keyboard and by the Send button [#51933]",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const sent = () =>
        server.commands.log.flatMap((command) =>
          command.type === "message.dispatch" ? [command.text] : [],
        );
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      const comment = HtmlLocator.label("Comment on selected text");
      // TestHost has no DOM selection: the watcher reports one, and the reader presses Cite. The
      // prompt editor then draws the quote's chip, which the comment editor anchors to.
      const cite = Effect.gen(function* () {
        yield* play.mounted(
          WatchCiteSelection,
          CiteSelectionReport.Selected({ citation, placement }),
        );
        yield* play.click(HtmlLocator.role("button", { name: "Cite selection in composer" }));
        yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
        yield* play.type(comment, "Why here?");
      });

      yield* cite;
      // Alt+Enter and Mod+Alt+Enter insert a line instead of submitting.
      yield* play.keydown(comment, "Enter", { alt: true });
      yield* play.expectIgnored();
      yield* play.keydown(comment, "Enter", { meta: true, alt: true });
      yield* play.expectIgnored();
      assert.deepStrictEqual(sent(), []);
      // A held Escape or Enter, or a modified Escape, leaves the comment as it is.
      yield* play.keydown(comment, "Escape", { repeat: true });
      yield* play.keydown(comment, "Escape", { shift: true });
      yield* play.keydown(comment, "Enter", { repeat: true });
      yield* play.expect(comment).toExist();
      assert.deepStrictEqual(sent(), []);
      yield* play.keydown(comment, "Enter", { meta: true });
      yield* play.expect(comment).toBeAbsent();
      assert.deepStrictEqual(sent(), [quoted]);

      yield* cite;
      yield* play.click(HtmlLocator.role("button", { name: "Send" }));
      yield* play.expect(comment).toBeAbsent();
      assert.deepStrictEqual(sent(), [quoted, quoted]);
    }).pipe(Effect.provide(clampApp)),
);

it.effect("a response's selection starts a side chat with the quote left in its draft", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
    yield* play.mounted(WatchCiteSelection, CiteSelectionReport.Selected({ citation, placement }));
    yield* play.click(HtmlLocator.role("button", { name: "Ask in side chat" }));
    yield* play.expect(HtmlLocator.role("toolbar", { name: "Selection actions" })).toBeAbsent();

    const forks = server.commands.log.flatMap((command) =>
      command.type === "thread.fork" ? [command] : [],
    );
    assert.deepStrictEqual(
      forks.map((fork) => [fork.sourceThreadId, fork.sideChat]),
      [[ThreadId.make(THREAD), true]],
    );
    const draft = yield* (yield* ComposerApi.ComposerApi).loadDraft(
      threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: forks[0]!.targetThreadId }),
    );
    assert.strictEqual(Option.getOrNull(draft)?.text, `${serializeAssistantCitation(citation)} `);
    // Nothing is sent: the question is the reader's to write.
    assert.isFalse(server.commands.log.some((command) => command.type === "message.dispatch"));
  }).pipe(Effect.provide(clampApp)),
);

const pageApp = threadApp({
  url: `/local/${THREAD}`,
  primary: {
    shell: { threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })] },
    threads: {
      timelines: {
        [THREAD]: {
          projection: {
            ...clampTurn,
            runs: [Turns.run("run-1", 1, "completed", "msg-user")],
            messages: clampTurn.messages.filter((message) => message.id === "msg-user"),
            visibleTurnItems: [
              ...clampTurn.visibleTurnItems,
              Turns.item(clampTurn.visibleTurnItems.length, {
                id: "page-1",
                type: "dynamic_tool",
                toolName: "mcp__t3-code__html_render",
                input: {},
                output: { htmlRender: { attachmentId: "report", title: "Report", height: 240 } },
              }),
            ],
          },
        },
      },
    },
  },
});

it.effect(
  "text selected in a published page starts a side chat with the quote in its draft, as apps/web (#64466)",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      yield* play.mounted(
        MountHtmlRender,
        HtmlRenderEvent.ChangedSelection({
          selection: { text: "Quarterly revenue", left: 10, top: 20, bottom: 40 },
        }),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Ask in side chat" }));
      yield* play.expect(HtmlLocator.role("toolbar", { name: "Selection actions" })).toBeAbsent();

      const forks = server.commands.log.flatMap((command) =>
        command.type === "thread.fork" ? [command] : [],
      );
      assert.deepStrictEqual(
        forks.map((fork) => [fork.sourceThreadId, fork.sideChat]),
        [[ThreadId.make(THREAD), true]],
      );
      const draft = yield* (yield* ComposerApi.ComposerApi).loadDraft(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: forks[0]!.targetThreadId }),
      );
      assert.strictEqual(
        Option.getOrNull(draft)?.text,
        `${serializeAssistantCitation(
          htmlRenderCitation(
            { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(THREAD) },
            "page-1",
            "Quarterly revenue",
          ),
        )} `,
      );
    }).pipe(Effect.provide(pageApp)),
);
