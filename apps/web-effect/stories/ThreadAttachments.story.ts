import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import * as TestClock from "effect/testing/TestClock";
import * as TestHost from "effect/ui/testing/TestHost";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { AppNoDeps } from "../src/components/App.ts";
import { DrawChatMarkdown } from "../src/lib/wordsMarkdown.ts";
import { PreviewComposerInbox } from "../src/components/preview/PreviewComposerInbox.ts";
import { ThreadShortcutContext } from "../src/components/threadShortcutContext.ts";
import { AppRoute } from "../src/routes.ts";
import { editorValue } from "../testkit/ComposerHost.ts";
import { project, thread } from "../testkit/FakeServer.ts";
import { type PlayHost, PlayServers } from "../testkit/PlayApp.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { HostedThreadView, threadApp, threadViewProps } from "../testkit/ThreadHost.ts";

const THREAD = "thread-1";
/** The PNG signature, which Add to chat types an image by. */
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const { thread: _clampThread, ...clampTurn } = Turns.projection;
const { thread: _attachmentsThread, ...attachmentsTurn } = Turns.attachmentMessage;
const conversation = HtmlLocator.role("region", { name: "Conversation" });
const details = HtmlLocator.role("button", { name: "Toggle thread details panel" });
const openApp = HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

type Timeline = NonNullable<NonNullable<PlayHost["threads"]>["timelines"]>[string];
type Keybindings = Parameters<typeof compileResolvedKeybindingsConfig>[0];

/** The app open on thread-1, holding `timeline`, with `keybindings` added to the defaults. */
const appOn = (
  timeline: Timeline,
  options: {
    keybindings?: Keybindings;
    held?: Record<string, Uint8Array<ArrayBuffer> | Effect.Effect<Uint8Array<ArrayBuffer>>>;
  } = {},
) =>
  threadApp({
    url: `/local/${THREAD}`,
    primary: {
      serverConfig: {
        keybindings: [
          ...DEFAULT_RESOLVED_KEYBINDINGS,
          ...compileResolvedKeybindingsConfig(options.keybindings ?? []),
        ],
      },
      shell: { threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })] },
      threads: { timelines: { [THREAD]: timeline } },
      ...(options.held ? { attachments: { held: options.held } } : {}),
    },
  });

it.effect(
  "what reaches the conversation (a drop, a paste, a pasted file) goes into the composer",
  () =>
    Effect.gen(function* () {
      const play = yield* openApp;
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      yield* play.drop(conversation, {
        files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
      });
      yield* play.expect(Locator.text("[notes.txt](t3-context:", { exact: false })).toExist();
      yield* play.fire(conversation, "paste", { text: "from the clipboard", files: [] });
      yield* play.expect(Locator.text("from the clipboard", { exact: false })).toExist();
      yield* play.fire(conversation, "paste", {
        text: "",
        files: [new File(["more"], "more.txt", { type: "text/plain" })],
      });
      yield* play.expect(Locator.text("[more.txt](t3-context:", { exact: false })).toExist();
    }).pipe(Effect.provide(appOn({ projection: clampTurn }))),
);

it.effect("a paste aimed at an unfocused composer button goes into the composer", () =>
  Effect.gen(function* () {
    const play = yield* openApp;
    yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
    yield* play.fire(HtmlLocator.role("button", { name: "Attach files" }), "paste", {
      text: "from the footer",
      files: [],
    });
    assert.strictEqual(yield* editorValue, "from the footer");
  }).pipe(Effect.provide(appOn({ projection: clampTurn }))),
);

it.effect("a paste outside the composer after a divider or code block starts on a new line", () =>
  Effect.gen(function* () {
    const play = yield* openApp;
    yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
    yield* play.fire(conversation, "paste", { text: "notes\n---", files: [] });
    yield* play.fire(conversation, "paste", { text: "after", files: [] });
    assert.strictEqual(yield* editorValue, "notes\n---\nafter");
    // A deleted line in a diff is not a divider.
    yield* play.fire(conversation, "paste", { text: "\n@@ -1 +1 @@\n---", files: [] });
    yield* play.fire(conversation, "paste", { text: "x", files: [] });
    assert.strictEqual(yield* editorValue, "notes\n---\nafter\n@@ -1 +1 @@\n---x");
  }).pipe(Effect.provide(appOn({ projection: clampTurn }))),
);

it.effect("Add to chat in a timeline image's preview stages it in the draft", () =>
  Effect.gen(function* () {
    const play = yield* openApp;
    const preview = HtmlLocator.role("button", { name: "Preview b.png" });
    yield* play.expect(preview).toExist();
    yield* play.click(preview);
    yield* play.expect(Locator.text("b.png (2/2)", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Add to chat" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Remove b.png" })).toExist();
  }).pipe(
    Effect.provide(
      appOn({ projection: attachmentsTurn }, { held: { a: PNG_BYTES, b: PNG_BYTES } }),
    ),
  ),
);

it.effect("Add to chat on one picture leaves the gallery's other pictures addable", () =>
  Effect.gen(function* () {
    const play = yield* openApp;
    const preview = HtmlLocator.role("button", { name: "Preview b.png" });
    yield* play.expect(preview).toExist();
    yield* play.click(preview);
    yield* play.expect(Locator.text("b.png (2/2)", { exact: false })).toExist();
    // b.png's read never finishes, so its Add to chat stays busy.
    yield* play.click(HtmlLocator.role("button", { name: "Add to chat" }));
    yield* play.click(HtmlLocator.role("button", { name: "Previous media" }));
    yield* play.expect(Locator.text("a.png (1/2)", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Add to chat" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Remove a.png" })).toExist();
  }).pipe(
    Effect.provide(
      appOn(
        { projection: attachmentsTurn },
        { held: { a: PNG_BYTES, b: Effect.never.pipe(Effect.as(PNG_BYTES)) } },
      ),
    ),
  ),
);

it.effect("a previewed file on its way holds a steer, then lands in the draft", () =>
  Effect.gen(function* () {
    const play = yield* openApp;
    yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
    yield* play.fire(conversation, "paste", { text: "see the notes", files: [] });
    const inbox = yield* PreviewComposerInbox;
    // The composer takes previewed files once the thread's config and access are known.
    yield* inbox.acceptingPreviewFiles(ThreadId.make(THREAD)).pipe(
      Stream.filter((accepting) => accepting),
      Stream.runHead,
    );
    const read = yield* Deferred.make<File>();
    yield* inbox.attachPreviewFile(THREAD, Deferred.await(read)).pipe(Effect.forkChild);
    const steer = HtmlLocator.role("button", { name: "Steer message" });
    yield* play.expect(steer).toExist();
    yield* play.click(steer);
    yield* play
      .expect(Locator.text("Still bringing attached context into this message.", { exact: false }))
      .toExist();
    yield* Deferred.succeed(read, new File(["hello"], "notes.txt", { type: "text/plain" }));
    yield* play.expect(Locator.text("[notes.txt](t3-context:", { exact: false })).toExist();
  }).pipe(
    Effect.provide(
      appOn({
        projection: {
          ...clampTurn,
          runs: [Turns.run("run-1", 1, "running", "msg-user", { completedAt: null })],
        },
      }),
    ),
  ),
);

it.effect("a shortcut gated on composerEmpty runs only while the composer holds nothing", () =>
  Effect.gen(function* () {
    const play = yield* openApp;
    yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
    yield* play.expect(details).toHaveAttribute("aria-pressed", "false");
    yield* play.press("y", { meta: true, alt: true });
    yield* play.expect(details).toHaveAttribute("aria-pressed", "true");

    yield* play.fire(conversation, "paste", { text: "a draft", files: [] });
    yield* play.expect(Locator.text("a draft", { exact: false })).toExist();
    yield* play.press("y", { meta: true, alt: true });
    yield* play.expectIgnored();
    yield* play.expect(details).toHaveAttribute("aria-pressed", "true");
  }).pipe(
    Effect.provide(
      appOn(
        { projection: clampTurn },
        {
          keybindings: [{ key: "mod+alt+y", command: "threadPanel.toggle", when: "composerEmpty" }],
        },
      ),
    ),
  ),
);

// apps/web's getShortcutContext is one context for the whole chat: what the thread view knows
// (its terminal drawer) reaches the composer's shortcuts, and what the right panel knows (its
// preview) reaches the thread's.
it.effect("the thread's terminal drawer reaches the composer's shortcut context", () =>
  Effect.gen(function* () {
    const picker = HtmlLocator.label("Search models");
    const closed = yield* HtmlPlay.make(HostedThreadView, threadViewProps);
    yield* closed.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
    yield* closed.press("y", { meta: true, alt: true });
    yield* closed.expectIgnored();
    yield* closed.expect(picker).toBeAbsent();

    const open = yield* HtmlPlay.make(HostedThreadView, { ...threadViewProps, terminalOpen: true });
    yield* open.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
    yield* open.press("y", { meta: true, alt: true });
    yield* open.expect(picker).toExist();
  }).pipe(
    Effect.provide(
      appOn(
        { projection: clampTurn },
        {
          keybindings: [{ key: "mod+alt+y", command: "modelPicker.toggle", when: "terminalOpen" }],
        },
      ),
    ),
  ),
);

it.effect("the right panel's preview reaches the thread's shortcut context", () =>
  Effect.gen(function* () {
    const play = yield* openApp;
    yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
    yield* play.press("y", { meta: true, alt: true });
    yield* play.expectIgnored();
    yield* play.expect(details).toHaveAttribute("aria-pressed", "false");

    // The right panel says it shows a preview, as DiffView does for an active preview tab.
    const store = yield* ThreadShortcutContext;
    yield* store
      .publish(ThreadId.make(THREAD), "panel", { previewOpen: true })
      .pipe(Stream.runDrain, Effect.forkChild);
    yield* play.press("y", { meta: true, alt: true });
    yield* play.expect(details).toHaveAttribute("aria-pressed", "true");
  }).pipe(
    Effect.provide(
      appOn(
        { projection: clampTurn },
        { keybindings: [{ key: "mod+alt+y", command: "threadPanel.toggle", when: "previewOpen" }] },
      ),
    ),
  ),
);

const LAPTOP = EnvironmentId.make("laptop");
const notes = {
  type: "file" as const,
  id: ChatAttachmentId.make("clamp-notes"),
  name: "clamp.txt",
  mimeType: "text/plain",
  sizeBytes: 12,
};
/** The clamp turn, its prompt carrying a file. */
const clampTurnWithNotes = {
  ...clampTurn,
  messages: clampTurn.messages.map((message) =>
    message.id === "msg-user" ? { ...message, attachments: [notes] } : message,
  ),
  visibleTurnItems: clampTurn.visibleTurnItems.map((row) =>
    row.sourceItemId === "user-1" ? { ...row, item: { ...row.item, attachments: [notes] } } : row,
  ),
};

it.effect(
  "Edit from here on another machine's thread brings its files back from that machine",
  () =>
    Effect.gen(function* () {
      const laptop = (yield* PlayServers).get(LAPTOP);
      const play = yield* openApp;
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Edit from here" }));
      yield* play.click(HtmlLocator.role("button", { name: "Revert and keep changes" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Remove clamp.txt" })).toExist();
      assert.deepStrictEqual(laptop.attachments.assetReads, ["clamp-notes"]);
    }).pipe(
      Effect.provide(
        threadApp({
          url: `/${LAPTOP}/${THREAD}`,
          saved: [
            {
              environmentId: LAPTOP,
              label: "Laptop",
              shell: {
                threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
              },
              threads: { timelines: { [THREAD]: { projection: clampTurnWithNotes } } },
              attachments: { held: { "clamp-notes": "hello world!" } },
            },
          ],
        }),
      ),
    ),
);

it.effect("a sent file opens in the right panel in its own tab, with its attachment header", () =>
  Effect.gen(function* () {
    const play = yield* openApp;
    yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Preview clamp.txt" }));
    yield* play.expect(HtmlLocator.role("tab", { name: /clamp\.txt/ })).toExist();
    yield* play.expect(Locator.text("Attachment", { exact: false })).toExist();
    yield* play.expect(Locator.text("12 B", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Save file" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Close clamp.txt" }));
    yield* play.expect(HtmlLocator.role("tab", { name: /clamp\.txt/ })).toBeAbsent();
  }).pipe(
    Effect.provide(
      appOn(
        { projection: clampTurnWithNotes },
        { held: { "clamp-notes": new TextEncoder().encode("hello world!") } },
      ),
    ),
  ),
);

const page = {
  ...notes,
  id: ChatAttachmentId.make("clamp-page"),
  name: "clamp.html",
  mimeType: "text/html",
};
const clampTurnWithPage = {
  ...clampTurn,
  messages: clampTurn.messages.map((message) =>
    message.id === "msg-user" ? { ...message, attachments: [page] } : message,
  ),
  visibleTurnItems: clampTurn.visibleTurnItems.map((row) =>
    row.sourceItemId === "user-1" ? { ...row, item: { ...row.item, attachments: [page] } } : row,
  ),
};
const pageFrame = Locator.and(Locator.tag("iframe"), Locator.attr("title", "clamp.html"));

it.effect(
  "a sent HTML page stays open while the connection is away and loads again once it is back, as apps/web (#63166)",
  () =>
    Effect.gen(function* () {
      const play = yield* openApp;
      const { host } = (yield* PlayServers).primary;
      yield* play.click(HtmlLocator.role("button", { name: "Preview clamp.html" }));
      yield* play.expect(pageFrame).toExist();
      const before = Locator.query(play.root.container, pageFrame);
      host.endpointBehavior().failSocketOpen = true;
      host.dropSockets();
      yield* TestClock.adjust("1 second");
      yield* play.expect(pageFrame).toExist();
      assert.strictEqual(Locator.query(play.root.container, pageFrame), before);
      host.endpointBehavior().failSocketOpen = false;
      yield* TestClock.adjust("10 seconds");
      yield* play.expect(pageFrame).toExist();
      assert.notStrictEqual(Locator.query(play.root.container, pageFrame), before);
    }).pipe(
      Effect.provide(
        appOn(
          { projection: clampTurnWithPage },
          { held: { "clamp-page": new TextEncoder().encode("<p>hi</p>") } },
        ),
      ),
    ),
);

/** Opens the file menu of a chip in the reply that names src/math.ts. */
const openChipMenu = Effect.gen(function* () {
  const play = yield* openApp;
  yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
  yield* play.mounted(
    Locator.and(
      Locator.className("t3-chat-markdown"),
      Locator.text("Added clamp", { exact: false }),
    ),
    DrawChatMarkdown,
    {
      _tag: "chip",
      target: {
        anchorId: "t3-chat-file-link-1",
        path: "/workspace/codething-mvp/src/math.ts",
        targetPath: "/workspace/codething-mvp/src/math.ts",
        line: null,
        column: null,
        isDirectory: false,
        relativePath: "src/math.ts",
        media: null,
      },
      gesture: "menu",
      x: 0,
      y: 0,
    },
  );
  yield* play.expect(HtmlLocator.role("menuitem", { name: "Download" })).toExist();
  return play;
});

const chipApp = (desktop: boolean) =>
  threadApp({
    url: `/local/${THREAD}`,
    ...(desktop ? { desktop: { copyFile: async () => "copied" as const } } : {}),
    primary: {
      shell: { threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })] },
      threads: { timelines: { [THREAD]: { projection: clampTurn } } },
    },
  });

it.effect("a chat file chip offers Copy file on desktop, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* openChipMenu;
    yield* play.expect(HtmlLocator.role("menuitem", { name: "Copy file" })).toExist();
  }).pipe(Effect.provide(chipApp(true))),
);

it.effect("a chat file chip offers no Copy file in a browser, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* openChipMenu;
    yield* play.expect(HtmlLocator.role("menuitem", { name: "Copy file" })).toBeAbsent();
  }).pipe(Effect.provide(chipApp(false))),
);

it.effect(
  "a chat link to a file in the thread's folder opens it by its path in that folder, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* openApp;
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      yield* play.mounted(
        Locator.and(
          Locator.className("t3-chat-markdown"),
          Locator.text("Added clamp", { exact: false }),
        ),
        DrawChatMarkdown,
        {
          _tag: "chip",
          target: {
            anchorId: "t3-chat-file-link-1",
            path: "/workspace/codething-mvp/src/math.ts",
            targetPath: "/workspace/codething-mvp/src/math.ts",
            line: null,
            column: null,
            isDirectory: false,
            relativePath: "src/math.ts",
            media: null,
          },
          gesture: "open",
          x: 0,
          y: 0,
        },
      );
      // The server reads `src/math.ts` in the thread's folder, as the explorer asks for it.
      const dialog = HtmlLocator.role("dialog");
      yield* play.expect(Locator.inside(dialog, Locator.text("src/math.ts"))).toExist();
      yield* play
        .expect(Locator.inside(dialog, Locator.text("export const clamp", { exact: false })))
        .toExist();
    }).pipe(
      Effect.provide(
        threadApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: { timelines: { [THREAD]: { projection: clampTurn } } },
            workspace: { files: { "src/math.ts": "export const clamp = 1;\n" } },
          },
        }),
      ),
    ),
);

// apps/web's primaryServerKeybindingsAtom: the app's shortcuts follow this machine's keymap on
// every thread, whichever machine runs it.
it.effect("another machine's thread takes the app's shortcuts from this machine's keymap", () =>
  Effect.gen(function* () {
    const play = yield* openApp;
    yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
    yield* play.expect(details).toHaveAttribute("aria-pressed", "false");
    // The laptop's own binding is not the app's.
    yield* play.press("u", { meta: true, alt: true });
    yield* play.expectIgnored();
    yield* play.expect(details).toHaveAttribute("aria-pressed", "false");
    yield* play.press("y", { meta: true, alt: true });
    yield* play.expect(details).toHaveAttribute("aria-pressed", "true");
    // The composer's shortcuts follow the same keymap.
    yield* play.press("j", { meta: true, alt: true });
    yield* play.expect(HtmlLocator.label("Search models")).toExist();
  }).pipe(
    Effect.provide(
      threadApp({
        url: `/${LAPTOP}/${THREAD}`,
        primary: {
          serverConfig: {
            keybindings: [
              ...DEFAULT_RESOLVED_KEYBINDINGS,
              ...compileResolvedKeybindingsConfig([
                { key: "mod+alt+y", command: "threadPanel.toggle" },
                { key: "mod+alt+j", command: "modelPicker.toggle" },
              ]),
            ],
          },
        },
        saved: [
          {
            environmentId: LAPTOP,
            label: "Laptop",
            serverConfig: {
              keybindings: [
                ...DEFAULT_RESOLVED_KEYBINDINGS,
                ...compileResolvedKeybindingsConfig([
                  { key: "mod+alt+u", command: "threadPanel.toggle" },
                ]),
              ],
            },
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: { timelines: { [THREAD]: { projection: clampTurn } } },
          },
        ],
      }),
    ),
  ),
);

// apps/web ChatView's scriptKeybindings: a thread's script shortcuts are its own machine's.
it.effect("another machine's thread runs a script by that machine's shortcut for it", () => {
  const writes: Array<string> = [];
  return Effect.gen(function* () {
    const play = yield* openApp;
    yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
    yield* play.press("r", { meta: true, alt: true });
    yield* TestHost.settle;
    assert.deepStrictEqual(writes, ["bun dev\r"]);
  }).pipe(
    Effect.provide(
      threadApp({
        url: `/${LAPTOP}/${THREAD}`,
        saved: [
          {
            environmentId: LAPTOP,
            label: "Laptop",
            serverConfig: {
              keybindings: [
                ...DEFAULT_RESOLVED_KEYBINDINGS,
                ...compileResolvedKeybindingsConfig([
                  { key: "mod+alt+r", command: "script.dev.run" },
                ]),
              ],
            },
            shell: {
              projects: [
                project({
                  id: "proj-1",
                  scripts: [
                    {
                      id: "dev",
                      name: "Dev",
                      command: "bun dev",
                      icon: "play",
                      runOnWorktreeCreate: false,
                    },
                  ],
                }),
              ],
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: { timelines: { [THREAD]: { projection: clampTurn } } },
            answers: {
              [WS_METHODS.terminalWrite]: ({ data }) => {
                writes.push(data);
              },
            },
          },
        ],
      }),
    ),
  );
});

// apps/web ChatView on a draft: the app's shortcuts follow this machine's keymap there too.
it.effect("a draft on another machine toggles its right panel by this machine's shortcut", () =>
  Effect.gen(function* () {
    const play = yield* openApp;
    const panel = HtmlLocator.role("complementary", { name: "Workspace panel" });
    yield* play.expect(panel).toBeAbsent();
    // The laptop's own binding is not the app's.
    yield* play.press("u", { meta: true, alt: true });
    yield* play.expectIgnored();
    yield* play.expect(panel).toBeAbsent();
    yield* play.press("y", { meta: true, alt: true });
    yield* play.expect(panel).toExist();
  }).pipe(
    Effect.provide(
      threadApp({
        url: `/new?env=${LAPTOP}&project=proj-box`,
        primary: {
          serverConfig: {
            keybindings: [
              ...DEFAULT_RESOLVED_KEYBINDINGS,
              ...compileResolvedKeybindingsConfig([
                { key: "mod+alt+y", command: "rightPanel.toggle" },
              ]),
            ],
          },
        },
        saved: [
          {
            environmentId: LAPTOP,
            label: "Laptop",
            serverConfig: {
              keybindings: [
                ...DEFAULT_RESOLVED_KEYBINDINGS,
                ...compileResolvedKeybindingsConfig([
                  { key: "mod+alt+u", command: "rightPanel.toggle" },
                ]),
              ],
            },
            shell: {
              projects: [project({ id: "proj-box", title: "infra", workspaceRoot: "/srv/infra" })],
            },
          },
        ],
      }),
    ),
  ),
);
