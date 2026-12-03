import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import { ChatAttachmentId, MessageId, RunId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { ThreadView, ThreadViewProps } from "./components/ThreadView.ts";
import { projectThreadSnapshot } from "./domain/thread/timeline.ts";
import { I18n } from "./i18n/I18n.ts";
import * as Timeline from "./domain/thread/timeline.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";
import type * as ThreadApi from "./services/ThreadApi.ts";
import * as ThreadApiFixtures from "./services/ThreadApi.test-fixtures.ts";
import { Confirmations } from "./ui/Confirmations.ts";
import { ImageLightbox } from "./ui/ImageLightbox.ts";
import { Toast } from "./ui/index.ts";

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

const { threadId, projection } = Timeline;

const openThread = HtmlPlay.make(HostedThreadView, {
  threadId,
  environmentId: memoryEnvironmentId,
  projectTitle: "codething-mvp",
  cwd: "",
  modelOptions: [],
  diffPanelOpen: false,
  terminalOpen: false,
  theme: "dark",
});

const testLayer = LayersFixtures.makeTestWith(
  { url: "/" },
  Layer.mergeAll(
    Confirmations.layer,
    ImageLightbox.layer,
    ThreadApiFixtures.makeMemory({
      snapshots: { [threadId]: projectThreadSnapshot(projection) },
    }),
  ),
);

const conversation = HtmlLocator.role("region", { name: "Conversation" });

it.effect("a file dropped on the conversation attaches to the composer", () =>
  Effect.gen(function* () {
    const play = yield* openThread;
    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    yield* play.drop(conversation, { files: [file] });
    yield* play.expect(Locator.text("[notes.txt](t3-context:")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a paste made in the conversation goes into the composer", () =>
  Effect.gen(function* () {
    const play = yield* openThread;
    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    yield* play.fire(conversation, "paste", { text: "from the clipboard", files: [] });
    // The prompt holds the draft's text until its editor loads, which a Play never mounts.
    yield* play.expect(Locator.text("from the clipboard")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

const queuedImage = {
  type: "image" as const,
  id: ChatAttachmentId.make("queued-shot"),
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: 2_048,
};
const queuedNotes = {
  type: "file" as const,
  id: ChatAttachmentId.make("queued-notes"),
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 12,
};

it.effect("editing a queued message keeps, drops and saves its attachments", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<ThreadApi.ThreadApiCall>>([]);
    const play = yield* openThread.pipe(
      Effect.provide(
        ThreadApiFixtures.makeMemory({
          snapshots: { [threadId]: projectThreadSnapshot(projection) },
          calls,
          userMessages: [
            {
              messageId: MessageId.make("msg-queued"),
              runId: "run-2",
              text: "Then write the tests",
              attachments: [queuedImage, queuedNotes],
              context: undefined,
            },
          ],
        }),
      ),
    );
    yield* play.click(HtmlLocator.role("button", { name: "Edit queued message" }));
    const own = HtmlLocator.label("Queued message attachments");
    yield* play.expect(own).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Remove notes.txt" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Remove notes.txt" })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Update queued message" }));

    const edit = (yield* Ref.get(calls)).find((call) => call._tag === "editQueuedRun");
    assert.deepStrictEqual(edit, {
      _tag: "editQueuedRun",
      threadId,
      runId: RunId.make("run-2"),
      text: "Then write the tests",
      edit: {
        messageId: MessageId.make("msg-queued"),
        attachments: [queuedImage],
        context: { version: 1, records: [] },
      },
    });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("Edit from here puts the message's attachments back in the draft", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<ThreadApi.ThreadApiCall>>([]);
    const play = yield* openThread.pipe(
      Effect.provide(
        ThreadApiFixtures.makeMemory({
          snapshots: { [threadId]: projectThreadSnapshot(projection) },
          calls,
          userMessages: [
            {
              messageId: MessageId.make("msg-user"),
              text: "Add a clamp helper",
              attachments: [queuedNotes],
              context: undefined,
            },
          ],
          assetUrls: { [queuedNotes.id]: "data:text/plain;base64,aGVsbG8gd29ybGQh" },
        }),
      ),
    );
    yield* play.click(HtmlLocator.role("button", { name: "Edit from here" }));
    yield* play.click(HtmlLocator.role("button", { name: "Revert and keep changes" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Remove notes.txt" })).toExist();
    assert.isTrue((yield* Ref.get(calls)).some((call) => call._tag === "rewind"));
  }).pipe(Effect.provide(testLayer)),
);
