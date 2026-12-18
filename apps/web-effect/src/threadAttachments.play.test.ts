import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  RunId,
} from "@t3tools/contracts";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { PreviewComposerInbox } from "./components/preview/PreviewComposerInbox.ts";
import { ThreadShortcutContext } from "./components/threadShortcutContext.ts";
import * as ComposerApiFixtures from "./services/ComposerApi.test-fixtures.ts";
import { ThreadView, ThreadViewProps } from "./components/ThreadView.ts";
import { projectThreadSnapshot } from "./domain/thread/timeline.ts";
import { I18n } from "./i18n/I18n.ts";
import * as Timeline from "./domain/thread/timeline.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";
import type * as ThreadApi from "./services/ThreadApi.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";
import * as ThreadApiFixtures from "./services/ThreadApi.test-fixtures.ts";
import { Confirmations } from "./ui/Confirmations.ts";
import { ImageLightbox, ImageLightboxRelay } from "./ui/ImageLightbox.ts";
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
            ImageLightboxRelay(h, {}),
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

it.effect("a file pasted in the conversation attaches to the composer, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* openThread;
    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    yield* play.fire(conversation, "paste", { text: "", files: [file] });
    yield* play.expect(Locator.text("[notes.txt](t3-context:")).toExist();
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

// The PNG signature, served as a generic type: Add to chat types it by its bytes, as apps/web.
const pngUrl = "data:application/octet-stream;base64,iVBORw0KGgo=";

it.effect("Add to chat in a timeline image's preview stages it in the draft", () =>
  Effect.gen(function* () {
    const play = yield* openThread.pipe(
      Effect.provide(
        Layer.mergeAll(
          // As apps/web, files are added only once the server's config is known.
          ServerConfigFixtures.makeMemory(ServerConfigFixtures.serverConfig()),
          ThreadApiFixtures.makeMemory({
            snapshots: { [threadId]: projectThreadSnapshot(Timeline.attachmentMessage) },
            assetUrls: { a: pngUrl, b: pngUrl },
          }),
        ),
      ),
    );
    const preview = HtmlLocator.role("button", { name: "Preview b.png" });
    yield* play.expect(preview).toExist();
    yield* play.click(preview);
    yield* play.expect(Locator.text("b.png (2/2)")).toExist();
    const addToChat = HtmlLocator.role("button", { name: "Add to chat" });
    yield* play.expect(addToChat).toExist();
    yield* play.click(addToChat);
    yield* play.expect(HtmlLocator.role("button", { name: "Remove b.png" })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a previewed file on its way holds the send, then lands in the draft", () =>
  Effect.gen(function* () {
    const play = yield* openThread.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfigFixtures.makeMemory(ServerConfigFixtures.serverConfig()),
          ThreadApiFixtures.makeMemory({
            snapshots: { [threadId]: projectThreadSnapshot(projection) },
          }),
        ),
      ),
    );
    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    yield* play.fire(conversation, "paste", { text: "see the notes", files: [] });
    const inbox = yield* PreviewComposerInbox;
    // The composer takes previewed files once the thread's config and access are known.
    yield* inbox.acceptingPreviewFiles(threadId).pipe(
      Stream.filter((accepting) => accepting),
      Stream.runHead,
    );
    const read = yield* Deferred.make<File>();
    yield* inbox.attachPreviewFile(threadId, Deferred.await(read)).pipe(Effect.forkChild);
    // The fixture's run is live, so sending steers it.
    const send = HtmlLocator.role("button", { name: "Steer message" });
    yield* play.expect(send).toExist();
    yield* play.click(send);
    yield* play
      .expect(Locator.text("Still bringing attached context into this message."))
      .toExist();
    yield* Deferred.succeed(read, new File(["hello"], "notes.txt", { type: "text/plain" }));
    yield* play.expect(Locator.text("[notes.txt](t3-context:")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

// A guest's waiting message carries a screenshot and notes, as apps/web's GuestPendingMessages.
const guestShot = {
  type: "image" as const,
  id: ChatAttachmentId.make("guest-shot"),
  name: "guest.png",
  mimeType: "image/png",
  sizeBytes: 8,
};
const withGuestMessage = (() => {
  const snapshot = projectThreadSnapshot(projection);
  return {
    ...snapshot,
    meta: {
      ...snapshot.meta,
      guestShare: {
        id: GuestShareId.make("share-1"),
        host: "guest.example.test",
        createdAt: "2026-12-01T00:00:00.000Z",
        expiresAt: "2026-12-31T00:00:00.000Z",
        guestName: "Sam",
        messages: [
          {
            id: GuestMessageId.make("guest-1"),
            text: "Look at this",
            status: "pending" as const,
            submittedAt: "2026-12-01T00:00:00.000Z",
            attachments: [guestShot, queuedNotes],
          },
        ],
      },
    },
  };
})();

it.effect("a waiting guest message's image previews and adds to chat, as the timeline's", () =>
  Effect.gen(function* () {
    const play = yield* openThread.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfigFixtures.makeMemory(ServerConfigFixtures.serverConfig()),
          ThreadApiFixtures.makeMemory({
            snapshots: { [threadId]: withGuestMessage },
            assetUrls: { [guestShot.id]: pngUrl },
          }),
        ),
      ),
    );
    yield* play.expect(HtmlLocator.role("button", { name: "Preview notes.txt" })).toExist();
    const preview = HtmlLocator.role("button", { name: "Preview guest.png" });
    yield* play.expect(preview).toExist();
    yield* play.click(preview);
    const addToChat = HtmlLocator.role("button", { name: "Add to chat" });
    yield* play.expect(addToChat).toExist();
    yield* play.click(addToChat);
    yield* play.expect(HtmlLocator.role("button", { name: "Remove guest.png" })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

// A user's rule that acts on the thread only while the composer holds nothing, as apps/web's
// Ctrl+Enter Send now default does with `composerEmpty`.
const whileComposerEmpty = compileResolvedKeybindingsConfig([
  { key: "mod+alt+y", command: "threadPanel.toggle", when: "composerEmpty" },
]);

it.effect("a shortcut gated on composerEmpty runs only while the composer holds nothing", () =>
  Effect.gen(function* () {
    const play = yield* openThread.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfigFixtures.makeMemory(
            ServerConfigFixtures.serverConfig({ keybindings: whileComposerEmpty }),
          ),
          ThreadApiFixtures.makeMemory({
            snapshots: { [threadId]: projectThreadSnapshot(projection) },
          }),
        ),
      ),
    );
    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    const details = HtmlLocator.role("button", { name: "Toggle thread details panel" });
    yield* play.expect(details).toHaveAttribute("aria-pressed", "false");
    yield* play.press("y", { meta: true, alt: true });
    yield* play.expect(details).toHaveAttribute("aria-pressed", "true");

    yield* play.fire(conversation, "paste", { text: "a draft", files: [] });
    yield* play.expect(Locator.text("a draft")).toExist();
    yield* play.press("y", { meta: true, alt: true });
    yield* play.expectIgnored();
    // The draft holds text, so the rule no longer applies.
    yield* play.expect(details).toHaveAttribute("aria-pressed", "true");
  }).pipe(Effect.provide(testLayer)),
);

// apps/web's getShortcutContext is one context for the whole chat: what the thread view knows
// (its terminal drawer) reaches the composer's shortcuts, and what the right panel knows (its
// preview) reaches the thread's.
const openThreadWith = (terminalOpen: boolean) =>
  HtmlPlay.make(HostedThreadView, {
    threadId,
    environmentId: memoryEnvironmentId,
    projectTitle: "codething-mvp",
    cwd: "",
    modelOptions: [],
    diffPanelOpen: false,
    terminalOpen,
    theme: "dark",
  });

const pickerWhileTerminalOpen = LayersFixtures.makeTestWith(
  { url: "/" },
  Layer.mergeAll(
    Confirmations.layer,
    ImageLightbox.layer,
    ThreadApiFixtures.makeMemory({ snapshots: { [threadId]: projectThreadSnapshot(projection) } }),
    ComposerApiFixtures.makeMemory({
      catalog: {
        ...ComposerApiFixtures.MEMORY_COMPOSER_CATALOG,
        keybindings: [
          ...DEFAULT_RESOLVED_KEYBINDINGS,
          ...compileResolvedKeybindingsConfig([
            { key: "mod+alt+y", command: "modelPicker.toggle", when: "terminalOpen" },
          ]),
        ],
      },
    }),
  ),
);

it.effect("the thread's terminal drawer reaches the composer's shortcut context", () =>
  Effect.gen(function* () {
    const picker = HtmlLocator.label("Search models");
    const closed = yield* openThreadWith(false);
    yield* closed.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    yield* closed.press("y", { meta: true, alt: true });
    yield* closed.expectIgnored();
    yield* closed.expect(picker).toBeAbsent();

    const open = yield* openThreadWith(true);
    yield* open.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    yield* open.press("y", { meta: true, alt: true });
    yield* open.expect(picker).toExist();
  }).pipe(Effect.provide(pickerWhileTerminalOpen)),
);

it.effect("the right panel's preview reaches the thread's shortcut context", () =>
  Effect.gen(function* () {
    const play = yield* openThread.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfigFixtures.makeMemory(
            ServerConfigFixtures.serverConfig({
              keybindings: compileResolvedKeybindingsConfig([
                { key: "mod+alt+y", command: "threadPanel.toggle", when: "previewOpen" },
              ]),
            }),
          ),
          ThreadApiFixtures.makeMemory({
            snapshots: { [threadId]: projectThreadSnapshot(projection) },
          }),
        ),
      ),
    );
    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    const details = HtmlLocator.role("button", { name: "Toggle thread details panel" });
    yield* play.press("y", { meta: true, alt: true });
    yield* play.expectIgnored();
    yield* play.expect(details).toHaveAttribute("aria-pressed", "false");

    // The right panel says it shows a preview, as DiffView does for an active preview tab.
    const store = yield* ThreadShortcutContext;
    yield* store
      .publish(threadId, "panel", { previewOpen: true })
      .pipe(Stream.runDrain, Effect.forkChild);
    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    yield* play.press("y", { meta: true, alt: true });
    yield* play.expect(details).toHaveAttribute("aria-pressed", "true");
  }).pipe(Effect.provide(testLayer)),
);
