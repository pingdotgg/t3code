import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import {
  GuestStreamEvent,
  GuestShareId,
  MessageId,
  ThreadId,
  type AssistantCitation,
} from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";

import type { SendPromptInput } from "./domain/composer/composerSchemas.ts";
import { CiteSelectionReport, WatchCiteSelection } from "./components/thread/mounts.ts";
import { ThreadTimeline, ThreadTimelineProps } from "./components/thread/ThreadTimeline.ts";
import { projectThreadSnapshot, ThreadRow } from "./domain/thread/timeline.ts";
import { GuestView } from "./components/auth/GuestView.ts";
import { ThreadView, ThreadViewProps } from "./components/ThreadView.ts";
import { I18n } from "./i18n/I18n.ts";
import { Toast } from "./ui/index.ts";
import * as ComposerApi from "./services/ComposerApi.ts";
import { MountPromptEditor } from "./components/composer/promptEditor/PromptEditor.ts";
import * as ThreadApiFixtures from "./services/ThreadApi.test-fixtures.ts";
import * as OnboardingApiFixtures from "./services/OnboardingApi.test-fixtures.ts";
import * as ComposerApiFixtures from "./services/ComposerApi.test-fixtures.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";
import * as Timeline from "../testkit/fixtures/Turns.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { Confirmations } from "./ui/Confirmations.ts";
import { ImageLightbox } from "./ui/ImageLightbox.ts";

// ThreadView's panels read the UI locale from the I18n owner App puts above them.
const HostedThreadView = Html.component({
  name: "HostedThreadView",
  props: ThreadViewProps,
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
              view: () => ThreadView(h, { props: h.props }),
            }),
          ],
        }),
    }),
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

// App renders every page, the guest's included, under its language and toast owners.
const HostedGuestView = Html.component({
  name: "HostedGuestView",
  props: GuestView.props,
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
              view: () => GuestView(h, { props: h.props }),
            }),
          ],
        }),
    }),
});

const testLayer = LayersFixtures.makeTestWith(
  { url: "/" },
  Layer.mergeAll(Confirmations.layer, ImageLightbox.layer),
);
/** `testLayer`, with `override` in place of one of its memory services, such as ThreadApi. */
const threadTestLayer = <A, E, R>(override: Layer.Layer<A, E, R>) =>
  LayersFixtures.makeTestWith(
    { url: "/" },
    Layer.mergeAll(Confirmations.layer, ImageLightbox.layer, override),
  );

const decodeGuestEvent = Schema.decodeSync(GuestStreamEvent);
const { threadId, projection } = Timeline;

it.effect("shows a guest the read-only timeline with their waiting message", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedGuestView, {
      entry: { shareId: GuestShareId.make("share-1"), credential: "share-1.signature" },
    });

    yield* play.type(HtmlLocator.label("Your name"), "Ada");
    yield* play.click(HtmlLocator.role("button", { name: "Join" }));

    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Load earlier turns" })).toExist();
    yield* play.expect(Locator.text("Can you add tests too?")).toExist();
    yield* play.expect(Locator.text("Waiting for approval")).toExist();
    // A guest cannot act on the thread, so no control offers to.
    yield* play
      .expect(HtmlLocator.role("button", { name: "Fork from this response" }))
      .toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: "Edit from here" })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: "Reply to this response" })).toBeAbsent();
  }).pipe(
    Effect.provide(
      threadTestLayer(
        OnboardingApiFixtures.makeMemory({
          ...OnboardingApiFixtures.defaultOnboardingMemoryState,
          guest: {
            credential: "share-1.signature",
            events: [
              decodeGuestEvent({
                type: "view",
                view: {
                  shareId: "share-1",
                  title: "Timeline thread",
                  guestName: "Ada",
                  expiresAt: "2099-01-01T00:00:00.000Z",
                  model: { driver: null, name: "Showcase" },
                  messages: [
                    {
                      id: "guest-msg-1",
                      text: "Can you add tests too?",
                      status: "pending",
                      submittedAt: "2026-11-01T12:01:00.000Z",
                    },
                  ],
                },
              }),
              {
                type: "thread",
                item: {
                  kind: "snapshot",
                  snapshotSequence: 1,
                  projection,
                  hasMoreHistory: true,
                  historyCursor: "cursor-1",
                },
              },
            ],
          },
        }),
      ),
    ),
  ),
);

const answerCitation: AssistantCitation = {
  version: 1,
  environmentId: memoryEnvironmentId,
  threadId,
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

it.effect(
  "cites a response's selection in the composer, comments on it and sends the quote",
  () => {
    const sent: Array<SendPromptInput> = [];
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedThreadView, {
        threadId,
        environmentId: memoryEnvironmentId,
        projectTitle: "codething-mvp",
        cwd: "",
        modelOptions: [],
        diffPanelOpen: false,
        terminalOpen: false,
        theme: "dark",
      });
      yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();

      const citation = answerCitation;
      // TestHost has no DOM selection: the watcher reports one, and the reader presses Cite.
      yield* play.mounted(
        WatchCiteSelection,
        CiteSelectionReport.Selected({ citation, placement }),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Cite selection in composer" }));
      // The prompt editor draws the quote's chip and marks it for the comment editor to anchor to.
      yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
      const comment = HtmlLocator.label("Comment on selected text");
      yield* play.type(comment, "Why here?");
      // Alt+Enter and Mod+Alt+Enter insert a line instead of submitting.
      yield* play.keydown(comment, "Enter", { alt: true });
      yield* play.expectIgnored();
      yield* play.keydown(comment, "Enter", { meta: true, alt: true });
      yield* play.expectIgnored();
      assert.strictEqual(sent.length, 0);
      yield* play.keydown(comment, "Enter", { meta: true });

      yield* play.expect(HtmlLocator.label("Message Timeline thread")).toExist();
      assert.strictEqual(
        sent[0]?.text,
        serializeAssistantCitation({ ...citation, comment: "Why here?" }),
      );
    }).pipe(
      Effect.provide(
        threadTestLayer(
          Layer.mergeAll(
            ThreadApiFixtures.makeMemory({
              snapshots: { [threadId]: projectThreadSnapshot(projection) },
            }),
            ComposerApiFixtures.makeMemory({ onSend: (input) => sent.push(input) }),
          ),
        ),
      ),
    );
  },
);

it.effect(
  "the citation comment editor's Send button saves the comment and sends, as apps/web (#51933)",
  () => {
    const sent: Array<SendPromptInput> = [];
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedThreadView, {
        threadId,
        environmentId: memoryEnvironmentId,
        projectTitle: "codething-mvp",
        cwd: "",
        modelOptions: [],
        diffPanelOpen: false,
        terminalOpen: false,
        theme: "dark",
      });
      yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
      yield* play.mounted(
        WatchCiteSelection,
        CiteSelectionReport.Selected({ citation: answerCitation, placement }),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Cite selection in composer" }));
      yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
      yield* play.type(HtmlLocator.label("Comment on selected text"), "Why here?");
      yield* play.click(HtmlLocator.role("button", { name: "Send" }));
      yield* play.expect(HtmlLocator.label("Message Timeline thread")).toExist();
      assert.strictEqual(
        sent[0]?.text,
        serializeAssistantCitation({ ...answerCitation, comment: "Why here?" }),
      );
    }).pipe(
      Effect.provide(
        threadTestLayer(
          Layer.mergeAll(
            ThreadApiFixtures.makeMemory({
              snapshots: { [threadId]: projectThreadSnapshot(projection) },
            }),
            ComposerApiFixtures.makeMemory({ onSend: (input) => sent.push(input) }),
          ),
        ),
      ),
    );
  },
);

it.effect("a response's selection starts a side chat with the quote left in its draft", () => {
  const forked: Array<string> = [];
  const sent: Array<SendPromptInput> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedThreadView, {
      threadId,
      environmentId: memoryEnvironmentId,
      projectTitle: "codething-mvp",
      cwd: "",
      modelOptions: [],
      diffPanelOpen: false,
      terminalOpen: false,
      theme: "dark",
    });
    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    yield* play.mounted(
      WatchCiteSelection,
      CiteSelectionReport.Selected({ citation: answerCitation, placement }),
    );
    yield* play
      .expect(HtmlLocator.role("button", { name: "Cite selection in composer" }))
      .toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Ask in side chat" }));
    yield* play.expect(HtmlLocator.role("toolbar", { name: "Selection actions" })).toBeAbsent();
    assert.deepStrictEqual(forked, [threadId]);
    const draft = yield* (yield* ComposerApi.ComposerApi).loadDraft(
      threadKey({ environmentId: memoryEnvironmentId, threadId: ThreadId.make("thread-side-1") }),
    );
    assert.strictEqual(
      Option.getOrNull(draft)?.text,
      `${serializeAssistantCitation(answerCitation)} `,
    );
    // Nothing is sent: the question is the reader's to write.
    assert.strictEqual(sent.length, 0);
  }).pipe(
    Effect.provide(
      threadTestLayer(
        Layer.mergeAll(
          ServerConfigFixtures.makeMemory(
            ServerConfigFixtures.serverConfig({
              environment: { capabilities: { sideChats: true } },
            }),
          ),
          ThreadApiFixtures.makeMemory({
            snapshots: { [threadId]: projectThreadSnapshot(projection) },
          }),
          ComposerApiFixtures.makeMemory({
            onForkSideChat: (id) => forked.push(id),
            onSend: (input) => sent.push(input),
          }),
        ),
      ),
    ),
  );
});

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
    const props = (rows: ReadonlyArray<ThreadRow>) => ({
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
      scrollRequest: { rowId: null, nonce: 0 },
      citation: { rowId: plan.id, nonce: 1 },
    });
    const play = yield* HtmlPlay.make(HostedTimeline, props([plan]));
    const collapse = HtmlLocator.role("button", { name: "Collapse plan" });
    const expand = HtmlLocator.role("button", { name: "Expand plan" });

    // The citation opens the plan, and the reader closes it again.
    yield* play.click(collapse);
    yield* play.expect(expand).toExist();

    play.root.setProps(props([]));
    yield* play.expect(expand).toBeAbsent();
    play.root.setProps(props([plan]));
    yield* play.expect(expand).toExist();
    yield* play.expect(collapse).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);
