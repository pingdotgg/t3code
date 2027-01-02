import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { AssetAttachmentNotFoundError } from "@t3tools/contracts/assets";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestFiles from "effect/ui/html/testing/TestFiles";
import * as TestMediaQueries from "effect/ui/html/testing/TestMediaQueries";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";

import {
  collectComposerContextReferences,
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
} from "@t3tools/shared/composerContextReferences";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { AppNoDeps } from "../src/components/App.ts";
import { ComposerEvents } from "../src/components/Composer.ts";
import { AppRoute } from "../src/routes.ts";
import { ComposerAsk } from "../src/components/composer/composerState.ts";
import { MAX_COMPRESSIBLE_SOURCE_BYTES } from "../src/lib/imageCompression.ts";
import { attachmentContextId, attachmentReference } from "../src/domain/composer/composerLogic.ts";

import {
  MountPromptEditor,
  type PromptEditorEvent,
} from "../src/components/composer/promptEditor/PromptEditor.ts";
import { PreviewComposerInbox } from "../src/components/preview/PreviewComposerInbox.ts";
import { THREAD_DRAG_TYPE } from "../src/components/sidebar/SidebarRows.ts";
import * as ComposerApi from "../src/services/ComposerApi.ts";
import { ImageLightbox } from "../src/ui/ImageLightbox.ts";
import * as SettingsCoreApi from "../src/services/SettingsCoreApi.ts";
import { PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import { storedLocally } from "../testkit/FakeBrowser.ts";
import { thread, refusal } from "../testkit/FakeServer.ts";

import {
  advertiseFileLimit,
  BUILD_FAILURE,
  COPIED_SHOT,
  HostedComposer,
  ONE_PIXEL_PNG,
  composerApp,
  draftComposerProps,
  edited,
  editorChips,
  editorValue,
  expectDraft,
  laptopHolding,
  longPaste,
  modelOptions,
  pastedFrom,
  placePrompt,
  playComposer,
  pngFile,
  sentMessages,
  submitRequested,
  surface,
  threadComposerProps,
} from "../testkit/ComposerHost.ts";

const copiedFile = (attachmentId: string) => ({
  version: 1 as const,
  kind: "file" as const,
  contextId: ComposerContextId.make(`file_${attachmentId}`),
  label: "notes.txt",
  attachmentId,
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
});

it.effect("composer fits images to the provider's byte limit before uploading them", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      threadId: ThreadId.make("thread-1"),
      environmentId: PRIMARY_ENVIRONMENT_ID,
      cwd: "/workspace/codething-mvp",
      isRunning: false,
      isSending: false,
      provider: ProviderInstanceId.make("codex"),
      model: "gpt-5",
      interactionMode: "default",
      modelOptions,
      sendsDirectly: true,
      projectId: ProjectId.make("proj-1"),
    });
    // Without a canvas to re-encode on, an image over the limit must stay off the server.
    const oversized = new File(
      [new Uint8Array(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1)],
      "big.png",
      {
        type: "image/png",
      },
    );
    yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
    yield* TestFiles.choose([oversized]);
    yield* play
      .expect(
        Locator.text("'big.png' is too large to attach, even after compression.", { exact: false }),
      )
      .toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Remove big.png" })).toBeAbsent();
  }).pipe(Effect.provide(Layer.merge(playComposer(), TestFiles.layer))),
);

it.effect.each([true, false])(
  "an image over 2000px is resized before upload only while resizing is on: %s, as apps/web [#52130]",
  (resize) => {
    const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
    // A PNG signature and IHDR for 3024x1964.
    const header = [
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      ...u32(13),
      0x49,
      0x48,
      0x44,
      0x52,
      ...u32(3024),
      ...u32(1964),
      8,
      6,
      0,
      0,
      0,
    ];
    const original = new File([new Uint8Array([...header, ...new Uint8Array(2048)])], "shot.png", {
      type: "image/png",
    });
    return Effect.gen(function* () {
      vi.stubGlobal("createImageBitmap", async () => ({
        width: 3024,
        height: 1964,
        close: () => {},
      }));
      vi.stubGlobal(
        "OffscreenCanvas",
        class {
          getContext() {
            return { fillRect: () => {}, drawImage: () => {} };
          }
          async convertToBlob(options: { type: string }) {
            return new Blob([new Uint8Array(1000)], { type: options.type });
          }
        },
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      yield* core.updateDevicePreferences({ resizeImageAttachments: resize });
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
      yield* TestFiles.choose([original]);
      yield* play.expect(HtmlLocator.role("button", { name: "Remove shot.png" })).toExist();
      const uploads = (yield* PlayServers).primary.attachments.uploads;
      assert.strictEqual(uploads.length, 1);
      assert.strictEqual(uploads[0]?.size === original.size, !resize);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(playComposer(), TestFiles.layer)));
  },
);

it.effect("a failed upload stays as its chip, and Send uploads it again", () => {
  let attempts = 0;
  return Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), { files: [file] });
    // apps/web: a file shown inline has no tile; its chip reads "upload failed".
    yield* play
      .expect(HtmlLocator.role("button", { name: "Retry upload for notes.txt" }))
      .toBeAbsent();
    yield* play.expect(Locator.text("[notes.txt](t3-context:", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    assert.strictEqual(server.attachments.uploads.length, 2);
    assert.strictEqual(server.commands.messages()[0]?.attachments.length, 1);
  }).pipe(
    // The first upload fails, as a dropped connection would; the retry goes through.
    Effect.provide(
      playComposer({
        attachments: { upload: () => Effect.sync(() => (attempts++ === 0 ? 503 : 200)) },
      }),
    ),
  );
});

it.effect("two long pastes attach under their own names", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const long = "x".repeat(40_000);
    const paste = (): PromptEditorEvent => ({
      _tag: "PastedLongText",
      text: long,
      selection: { start: 0, end: 0 },
    });
    yield* play.mounted(MountPromptEditor, paste());
    yield* play.mounted(MountPromptEditor, paste());
    yield* play.expect(Locator.text("[pasted-text.txt](t3-context:", { exact: false })).toExist();
    yield* play.expect(Locator.text("[pasted-text-2.txt](t3-context:", { exact: false })).toExist();
    yield* play
      .expect(Locator.text("Large paste attached as pasted-text.txt", { exact: false }))
      .toExist();
    yield* play.expect(Locator.text("to keep a large paste inline", { exact: false })).toExist();
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a long paste's toast suggests no paste-as-text keys bound to another command, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, {
        _tag: "PastedLongText",
        text: "x".repeat(40_000),
        selection: { start: 0, end: 0 },
      });
      yield* play
        .expect(Locator.text("Large paste attached as pasted-text.txt", { exact: false }))
        .toExist();
      yield* play
        .expect(Locator.text("to keep a large paste inline", { exact: false }))
        .toBeAbsent();
    }).pipe(
      Effect.provide(
        playComposer({
          serverConfig: {
            keybindings: [
              ...DEFAULT_RESOLVED_KEYBINDINGS,
              ...compileResolvedKeybindingsConfig([
                { key: "mod+shift+v", command: "terminal.toggle" },
              ]),
            ],
          },
        }),
      ),
    ),
);

it.effect(
  "a long paste's toast suggests no paste-as-text keys a project script has, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, {
        _tag: "PastedLongText",
        text: "x".repeat(40_000),
        selection: { start: 0, end: 0 },
      });
      yield* play
        .expect(Locator.text("Large paste attached as pasted-text.txt", { exact: false }))
        .toExist();
      yield* play
        .expect(Locator.text("to keep a large paste inline", { exact: false }))
        .toBeAbsent();
    }).pipe(
      Effect.provide(
        playComposer({
          serverConfig: {
            keybindings: [
              ...DEFAULT_RESOLVED_KEYBINDINGS,
              ...compileResolvedKeybindingsConfig([
                { key: "mod+shift+v", command: "script.dev.run" },
              ]),
            ],
          },
        }),
      ),
    ),
);

it.effect("a rewound file uploads again and goes with the send, not as unavailable context", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const sent = {
      type: "file" as const,
      id: ChatAttachmentId.make("att-sent"),
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
    };
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      request: {
        seq: 1,
        ask: ComposerAsk.Insert({
          text: `Read ${attachmentReference(sent)}`,
          restore: [
            {
              file: new File(["hello"], "notes.txt", { type: "text/plain" }),
              replaces: [attachmentContextId(sent)],
            },
          ],
        }),
      },
    });
    yield* play.expect(Locator.text("[notes.txt](t3-context:", { exact: false })).toExist();
    assert.strictEqual(server.attachments.uploads.length, 1);
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    const [message] = yield* sentMessages;
    assert.deepStrictEqual(
      message?.attachments.map((attachment) => attachment.name),
      ["notes.txt"],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a draft voice note whose URL can't be minted reads Unavailable at once, as apps/web [#55091]",
  () =>
    Effect.gen(function* () {
      const voice = {
        type: "file" as const,
        id: ChatAttachmentId.make("upload-voice"),
        name: "recording-1765000000000.wav",
        mimeType: "audio/wav",
        sizeBytes: 44 + 32_000 * 3,
        environmentId: PRIMARY_ENVIRONMENT_ID,
      };
      const api = yield* ComposerApi.ComposerApi;
      yield* api.saveDraft(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
        { text: attachmentReference(voice), attachments: [voice] },
      );
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const contextId = attachmentContextId(voice);
      const chip = Effect.map(editorChips, (chips) =>
        chips.find((record) => record.contextId === contextId),
      );
      assert.deepInclude(yield* chip, { voiceSeconds: 3, previewUnavailable: false });
      yield* play.mounted(MountPromptEditor, { _tag: "RequestedVoiceSource", contextId });
      assert.deepInclude(yield* chip, { previewUrl: null, previewUnavailable: true });
    }).pipe(
      Effect.provide(
        playComposer({
          answers: {
            [WS_METHODS.assetsCreateUrl]: () =>
              Effect.fail(
                new AssetAttachmentNotFoundError({
                  resource: { _tag: "attachment", attachmentId: "upload-voice" },
                }),
              ),
          },
        }),
      ),
    ),
);

it.effect(
  "an image pasted over selected text takes its place as a chip, as apps/web [#51660]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Draft"));
      yield* play.mounted(MountPromptEditor, {
        _tag: "PastedFiles",
        files: [pngFile("shot.png")],
        selection: { start: 0, end: 5 },
      });
      yield* TestClock.adjust("300 millis");
      const api = yield* ComposerApi.ComposerApi;
      const draft = Option.getOrThrow(
        yield* api.loadDraft(
          threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
        ),
      );
      assert.notInclude(draft.text, "Draft");
      assert.strictEqual(collectComposerContextReferences(draft.text).length, 1);
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a picked image keeps its uploaded bytes in the saved draft", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
    yield* TestFiles.choose([pngFile("shot.png")]);
    yield* TestClock.adjust("1 second");
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    const api = yield* ComposerApi.ComposerApi;
    const draft = Option.getOrThrow(
      yield* api.loadDraft(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
      ),
    );
    const uploaded = server.attachments.uploads[0]?.attachmentId ?? "";
    assert.match(draft.imageBytes?.[uploaded] ?? "", /^data:image\/png;base64,/);
  }).pipe(Effect.provide(Layer.merge(playComposer(), TestFiles.layer))),
);

it.effect("a draft saved while its file was uploading reopens with that file to attach again", () =>
  Effect.gen(function* () {
    const stored = yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.drop(surface, {
        files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
      });
      yield* TestClock.adjust("300 millis");
      return yield* storedLocally;
    }).pipe(
      Effect.scoped,
      // The upload never lands before the page reloads.
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          primary: { attachments: { upload: () => Effect.never } },
        }),
      ),
    );
    yield* Effect.gen(function* () {
      yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const chips = yield* editorChips;
      assert.deepInclude(
        chips.find((record) => record.title === "notes.txt"),
        { reattach: true },
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(composerApp({ url: "/threads/thread-1", storage: stored })),
    );
  }),
);

it.effect(
  "a draft saved while its image was uploading reopens with that image uploading again",
  () =>
    Effect.gen(function* () {
      const held = { primary: { attachments: { upload: () => Effect.never } } } as const;
      const stored = yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
        // With text in the prompt the image gets its own chip, as in apps/web.
        yield* play.mounted(MountPromptEditor, edited("Look "));
        yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
        yield* TestFiles.choose([pngFile("shot.png")]);
        yield* TestClock.adjust("1 second");
        return yield* storedLocally;
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(composerApp({ url: "/threads/thread-1", ...held }), TestFiles.layer),
        ),
      );
      yield* Effect.gen(function* () {
        const server = (yield* PlayServers).primary;
        yield* HtmlPlay.make(HostedComposer, threadComposerProps);
        const chip = (yield* editorChips).find((record) => record.title === "shot.png");
        assert.deepInclude(chip, { upload: "uploading" });
        assert.isNotNull(chip?.previewUrl ?? null);
        assert.strictEqual(server.attachments.uploads.length, 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(composerApp({ url: "/threads/thread-1", storage: stored, ...held })),
      );
    }),
);

it.effect("a drawing saved over a draft image takes its chip and is sent in its place", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const shot = {
      type: "image" as const,
      id: ChatAttachmentId.make("att-shot"),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      request: {
        seq: 1,
        ask: ComposerAsk.Insert({
          text: `Look at ${attachmentReference(shot)}`,
          attachments: [shot],
        }),
      },
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    const lightbox = yield* ImageLightbox;
    yield* lightbox.saveEdit({ key: shot.id, file: pngFile("shot.png") });
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    const [message] = yield* sentMessages;
    assert.strictEqual(server.attachments.uploads.length, 1);
    assert.deepStrictEqual(
      message?.attachments.map((attachment) => attachment.id),
      [server.attachments.uploads[0]?.attachmentId],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect("an image too large to compress does not take the last attachment slot [#52411]", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.drop(surface, {
      files: Array.from(
        { length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 },
        (_, index) => new File(["x"], `held-${index}.txt`, { type: "text/plain" }),
      ),
    });
    yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
    yield* TestFiles.choose([
      new File([new Uint8Array(MAX_COMPRESSIBLE_SOURCE_BYTES + 1)], "huge.png", {
        type: "image/png",
      }),
      new File(["notes"], "notes.txt", { type: "text/plain" }),
    ]);
    yield* TestClock.adjust("1 second");
    assert.strictEqual(server.attachments.uploads.length, PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
    yield* play.expect(Locator.text("[notes.txt](t3-context:", { exact: false })).toExist();
  }).pipe(Effect.provide(Layer.merge(playComposer(), TestFiles.layer))),
);

it.effect("a failed send comes back after what was typed since, its files too, as apps/web", () => {
  const refused = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.drop(surface, {
      files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
    });
    yield* play.mounted(MountPromptEditor, edited(`Ship it ${yield* editorValue}`));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    // The send is in flight while more is typed.
    yield* play.mounted(MountPromptEditor, edited("And the tests"));
    yield* Deferred.succeed(refused, undefined);
    yield* TestClock.adjust("300 millis");
    const api = yield* ComposerApi.ComposerApi;
    const draft = Option.getOrThrow(
      yield* api.loadDraft(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
      ),
    );
    assert.isTrue(draft.text.startsWith("And the tests\n\n"));
    assert.deepStrictEqual(
      draft.attachments.map((attachment) => attachment.name),
      ["notes.txt"],
    );
  }).pipe(
    Effect.provide(
      playComposer({
        commands: {
          decide: (command) =>
            Deferred.await(refused).pipe(
              Effect.andThen(Effect.fail(refusal(command, "offline", "dispatch"))),
            ),
        },
      }),
    ),
  );
});

it.effect(
  "a failed send's files that no longer fit are named, not dropped silently, as apps/web",
  () => {
    const refused = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.drop(surface, {
        files: [
          new File(["a"], "returning-1.txt", { type: "text/plain" }),
          new File(["b"], "returning-2.txt", { type: "text/plain" }),
        ],
      });
      yield* TestClock.adjust("1 second");
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      // While the send is in flight the draft fills up to one short of the limit.
      yield* play.drop(surface, {
        files: Array.from(
          { length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 },
          (_, index) => new File(["x"], `newer-${index}.txt`, { type: "text/plain" }),
        ),
      });
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(refused, undefined);
      yield* TestClock.adjust("300 millis");
      yield* play.expect(Locator.text("Some attachments were not restored")).toExist();
      yield* play
        .expect(Locator.text("returning-2.txt could not be restored", { exact: false }))
        .toExist();
      const api = yield* ComposerApi.ComposerApi;
      const draft = Option.getOrThrow(
        yield* api.loadDraft(
          threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
        ),
      );
      assert.lengthOf(draft.attachments, PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
      assert.notInclude(draft.text, "[returning-2.txt]");
    }).pipe(
      Effect.provide(
        playComposer({
          commands: {
            decide: (command) =>
              Deferred.await(refused).pipe(
                Effect.andThen(Effect.fail(refusal(command, "offline", "dispatch"))),
              ),
          },
        }),
      ),
    );
  },
);

it.effect(
  "a linked prompt asks before replacing an image-only draft, and Replace clears the image",
  () =>
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.drop(surface, { files: [pngFile("shot.png")] });
      yield* TestClock.adjust("1 second");
      yield* play.expect(HtmlLocator.role("button", { name: "Preview shot.png" })).toExist();
      play.root.setProps({ ...threadComposerProps, request: placePrompt(1, 0) });
      yield* play.expect(Locator.text("Linked prompt ready", { exact: false })).toExist();
      play.root.setProps({ ...threadComposerProps, request: placePrompt(2, 0, true) });
      yield* play.expect(HtmlLocator.role("button", { name: "Preview shot.png" })).toBeAbsent();
      yield* expectDraft(play, "Review the diff");
      const saved = Option.getOrThrow(
        yield* api.loadDraft(
          threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
        ),
      );
      assert.lengthOf(saved.attachments, 0);
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a draft's send while an image uploads is held until it lands, and an edit calls it off",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, draftComposerProps(PRIMARY_ENVIRONMENT_ID));
      yield* play.mounted(MountPromptEditor, edited("Look at this"));
      yield* play.drop(surface, { files: [pngFile("shot.png")] });
      yield* TestClock.adjust("1 second");
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      assert.isFalse(play.root.emitted.some((event) => event._tag === "SubmittedPrompt"));
      yield* play.mounted(MountPromptEditor, edited(`${yield* editorValue} please`));
      yield* Deferred.succeed(uploaded, undefined);
      yield* play.expect(HtmlLocator.role("button", { name: "Preview shot.png" })).toExist();
      assert.isFalse(play.root.emitted.some((event) => event._tag === "SubmittedPrompt"));
    }).pipe(
      Effect.provide(
        playComposer({ attachments: { upload: () => Effect.as(Deferred.await(uploaded), 200) } }),
      ),
    );
  },
);

it.effect("an empty image is refused without a broken tile", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.drop(surface, { files: [new File([], "empty.png", { type: "image/png" })] });
    yield* TestClock.adjust("1 second");
    yield* play
      .expect(Locator.text("'empty.png' could not be read as an image.", { exact: false }))
      .toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Preview empty.png" })).toBeAbsent();
    assert.lengthOf((yield* PlayServers).primary.attachments.uploads, 0);
    assert.deepStrictEqual(yield* editorChips, []);
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a send retries a failed upload once, then keeps the draft until it is retried or removed",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("See notes "));
      yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
      yield* play.expect(Locator.text("[notes.txt](t3-context:", { exact: false })).toExist();
      assert.lengthOf(server.attachments.uploads, 1);
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* play
        .expect(Locator.text("Retry or remove failed uploads before sending.", { exact: false }))
        .toExist();
      assert.lengthOf(server.attachments.uploads, 2);
      assert.lengthOf(server.commands.messages(), 0);
      assert.isTrue((yield* editorValue).startsWith("See notes"));
    }).pipe(Effect.provide(playComposer({ attachments: { upload: () => Effect.succeed(503) } }))),
);

it.effect(
  "a thread's send while a file uploads clears the draft and goes once the file lands",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Ship it "));
      yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      // apps/web's held send: the composer is free at once, and the send carries the file.
      assert.isTrue(play.root.emitted.some((event) => event._tag === "SentPrompt"));
      assert.strictEqual(yield* editorValue, "");
      yield* expectDraft(play, "");
      assert.lengthOf(server.commands.messages(), 0);
      yield* Deferred.succeed(uploaded, undefined);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      const [sent] = server.commands.messages();
      assert.deepStrictEqual(
        sent?.attachments.map((attachment) => attachment.name),
        ["notes.txt"],
      );
      assert.match(sent?.text ?? "", /^Ship it \[notes\.txt\]/);
    }).pipe(
      Effect.provide(
        playComposer({ attachments: { upload: () => Effect.as(Deferred.await(uploaded), 200) } }),
      ),
    );
  },
);

it.effect(
  "a held send whose upload failed comes back after what was typed since, its file too",
  () => {
    const failed = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Ship it "));
      yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      assert.strictEqual(yield* editorValue, "");
      yield* play.mounted(MountPromptEditor, edited("Typed since"));
      yield* Deferred.succeed(failed, undefined);
      yield* play.expect(Locator.text("Upload rejected (500)", { exact: false })).toExist();
      const value = yield* editorValue;
      assert.match(value, /^Typed since\n\nShip it \[notes\.txt\]\(t3-context:[^)]*\)$/);
      assert.deepStrictEqual(
        (yield* editorChips).map((chip) => chip.title),
        ["notes.txt"],
      );
    }).pipe(
      Effect.provide(
        playComposer({ attachments: { upload: () => Effect.as(Deferred.await(failed), 500) } }),
      ),
    );
  },
);

it.effect(
  "a file the server refuses as too large says to try a smaller one, as apps/web (#61151)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(
        (yield* editorChips).map((chip) => chip.uploadError),
        ["File too large. Try a smaller file."],
      );
    }).pipe(Effect.provide(playComposer({ attachments: { upload: () => Effect.succeed(413) } }))),
);

it.effect("removing a file while it uploads lets a draft's held send go without it", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, draftComposerProps(PRIMARY_ENVIRONMENT_ID));
    yield* play.mounted(MountPromptEditor, edited("Ship it"));
    yield* play.drop(surface, { files: [pngFile("shot.png")] });
    yield* TestClock.adjust("1 second");
    yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
    yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
    assert.isFalse(play.root.emitted.some((event) => event._tag === "SubmittedPrompt"));
    yield* play.click(HtmlLocator.role("button", { name: "Remove shot.png" }));
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "SubmittedPrompt"),
      [ComposerEvents.SubmittedPrompt({ text: "Ship it" })],
    );
    assert.lengthOf(server.attachments.uploads, 1);
  }).pipe(Effect.provide(playComposer({ attachments: { upload: () => Effect.never } }))),
);

it.effect(
  "a file the server's new limit doesn't take stops uploading and blocks Send, and uploads once it fits, as apps/web",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Ship it"));
      yield* play.drop(surface, {
        files: [new File(["twenty bytes of text"], "notes.txt", { type: "text/plain" })],
      });
      yield* TestClock.adjust("1 second");
      assert.lengthOf(server.attachments.uploads, 1);

      yield* advertiseFileLimit(10);
      yield* TestClock.adjust("1 second");
      yield* play
        .expect(
          HtmlLocator.role("button", {
            name: "'notes.txt' exceeds the 10 bytes attachment limit.",
          }),
        )
        .toExist();
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      yield* TestClock.adjust("1 second");
      assert.isFalse(play.root.emitted.some((event) => event._tag === "SubmittedPrompt"));
      assert.lengthOf(server.attachments.uploads, 1);

      yield* advertiseFileLimit(50 * 1024 * 1024);
      yield* TestClock.adjust("1 second");
      yield* play
        .expect(
          HtmlLocator.role("button", {
            name: "'notes.txt' exceeds the 10 bytes attachment limit.",
          }),
        )
        .toBeAbsent();
      assert.lengthOf(server.attachments.uploads, 2);
    }).pipe(Effect.provide(playComposer({ attachments: { upload: () => Effect.never } }))),
);

it.effect(
  "an image tile shows its picture while it uploads and opens it at full size after",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const lightbox = yield* ImageLightbox;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.drop(surface, { files: [pngFile("shot.png")] });
      yield* TestClock.adjust("1 second");
      const tile = HtmlLocator.role("button", { name: "Preview shot.png" });
      yield* play.expect(Locator.inside(tile, Locator.attr("src", /^blob:/))).toExist();
      yield* Deferred.succeed(uploaded, undefined);
      yield* play.click(tile);
      const gallery = Option.getOrThrow(yield* Stream.runHead(lightbox.galleries));
      assert.match(gallery.items[0]?.src ?? "", /^blob:/);
    }).pipe(
      Effect.provide(
        playComposer({ attachments: { upload: () => Effect.as(Deferred.await(uploaded), 200) } }),
      ),
    );
  },
);

it.effect(
  "a held send shows its video's first frame in the thread while it uploads, as apps/web [#57782]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const prompt = Locator.attr("data-composer-prompt", "true");
      yield* play.expect(prompt).toExist();
      yield* play.mounted(MountPromptEditor, edited("Watch this "));
      yield* play.drop(surface, { files: [new File(["clip"], "clip.mp4", { type: "video/mp4" })] });
      yield* TestClock.adjust("1 second");
      yield* play.keydown(prompt, "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      const held = Locator.attr("data-held-send");
      yield* play
        .expect(Locator.inside(held, Locator.text("Watch this", { exact: false })))
        .toExist();
      yield* play.expect(Locator.inside(held, Locator.attr("src", /^blob:.*#t=0\.001$/))).toExist();
    }).pipe(
      Effect.provide(
        Layer.merge(
          composerApp({
            url: "/local/thread-1",
            primary: { attachments: { upload: () => Effect.never } },
          }),
          TestMediaQueries.layer,
        ),
      ),
    ),
);

// A chip's text grows when its upload lands (the pending id becomes the server's longer one), and
// the caret must move with it: Add to chat stages the next file without focusing the editor.
it.effect("a file added after another landed goes after its chip, not inside it", () =>
  Effect.gen(function* () {
    const inbox = yield* PreviewComposerInbox;
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      // The thread's view offers its composer to preview tools' Add to chat.
      previewFiles: {
        threadId: ThreadId.make("thread-1"),
        offered: true,
        operate: true,
        ready: true,
      },
      request: { seq: 1, ask: ComposerAsk.Insert({ text: "see " }) },
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* inbox.attachPreviewFile("thread-1", Effect.succeed(new File(["one"], "notes.txt")));
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* inbox.attachPreviewFile("thread-1", Effect.succeed(new File(["two"], "more.txt")));
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.match(yield* editorValue, /^see \[notes\.txt\]\([^)]+\) \[more\.txt\]\([^)]+\) $/);
  }).pipe(Effect.provide(playComposer({ idPrefix: "1f0c2e7a-91ee-411d-bab7-815216e56743" }))),
);

it.effect(
  "a file matching a held file restored without its bytes uploads, as a pasted chip's copy does, as apps/web [#61041]",
  () => {
    const imported = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const servers = yield* PlayServers;
      // A reloaded draft's notes.txt, whose bytes this page never read.
      yield* api.saveDraft(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
        {
          text: "",
          attachments: [
            {
              type: "file",
              id: ChatAttachmentId.make("att-notes"),
              name: "notes.txt",
              mimeType: "text/plain",
              sizeBytes: 5,
              environmentId: PRIMARY_ENVIRONMENT_ID,
            },
          ],
        },
      );
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("See "));
      // A chip pasted from a message whose notes.txt was edited to the same size.
      yield* play.mounted(MountPromptEditor, pastedFrom("See ", [copiedFile("att-edited")]));
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      const notes = () => new File(["hello"], "notes.txt", { type: "text/plain" });
      yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
      yield* TestFiles.choose([
        notes(),
        notes(),
        new File(["other file"], "other.txt", { type: "text/plain" }),
      ]);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      // The held file's bytes are unknown, so nothing can show the picks repeat it.
      assert.deepStrictEqual(
        servers.primary.attachments.uploads.map((upload) => upload.size).toSorted(),
        [10, 5, 5],
      );
      yield* Deferred.succeed(imported, undefined);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      // The pasted chip's notes.txt, read from the laptop, uploads as its own copy.
      assert.deepStrictEqual(
        servers.primary.attachments.uploads.map((upload) => upload.size).toSorted(),
        [10, 5, 5, 5],
      );
    }).pipe(
      Effect.provide(
        Layer.merge(
          laptopHolding({ "att-edited": Effect.as(Deferred.await(imported), "HELLO") }),
          TestFiles.layer,
        ),
      ),
    );
  },
);

it.effect(
  "a chosen file with a held file's name, type and size is kept when its bytes differ, as apps/web [#58010]",
  () =>
    Effect.gen(function* () {
      const servers = yield* PlayServers;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const notes = (text: string) => new File([text], "notes.txt", { type: "text/plain" });
      yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
      yield* TestFiles.choose([notes("hello")]);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
      yield* TestFiles.choose([notes("hello"), notes("world")]);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = servers.primary.commands.messages();
      // The copy with the held bytes goes once; the edit with new bytes goes too.
      assert.lengthOf(sent?.attachments ?? [], 2);
    }).pipe(Effect.provide(Layer.merge(playComposer(), TestFiles.layer))),
);

it.effect(
  "a re-pasted file with the held file's bytes points its chip at the held one, as apps/web [#52922]",
  () =>
    Effect.gen(function* () {
      const servers = yield* PlayServers;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
      yield* TestFiles.choose([new File(["hello"], "notes.txt", { type: "text/plain" })]);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.mounted(MountPromptEditor, edited("See "));
      yield* play.mounted(
        MountPromptEditor,
        pastedFrom("See ", [copiedFile("att-same"), copiedFile("att-edit")]),
      );
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = servers.primary.commands.messages();
      const attachmentIds = (sent?.attachments ?? []).map((attachment) => attachment.id);
      // The same bytes point at the file already attached; the edit is its own attachment.
      assert.lengthOf(attachmentIds, 2);
      assert.deepStrictEqual(collectComposerContextReferences(sent?.text ?? "").length, 2);
    }).pipe(
      Effect.provide(
        Layer.merge(laptopHolding({ "att-same": "hello", "att-edit": "world" }), TestFiles.layer),
      ),
    ),
);

it.effect(
  "a cut draft pasted back keeps its text and its file when the text lost the file's chip, as apps/web (#70563)",
  () =>
    Effect.gen(function* () {
      const servers = yield* PlayServers;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      // The pasted text names no chip for the file it carries.
      yield* play.mounted(
        MountPromptEditor,
        Object.assign(pastedFrom("", [copiedFile("att-notes")]), { text: "Ship it" }),
      );
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.match(yield* editorValue, /^Ship it \[notes\.txt\]\(t3-context:[^)]*\) ?$/);
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = servers.primary.commands.messages();
      assert.deepStrictEqual(
        sent?.attachments.map((attachment) => attachment.name),
        ["notes.txt"],
      );
      assert.match(sent?.text ?? "", /^Ship it \[notes\.txt\]/);
    }).pipe(Effect.provide(laptopHolding({ "att-notes": "hello" }))),
);

it.effect(
  "a re-pasted picture's chip points at the copy the draft holds, as apps/web [#52456]",
  () =>
    Effect.gen(function* () {
      const servers = yield* PlayServers;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.drop(surface, { files: [pngFile("shot.png")] });
      yield* TestClock.adjust("1 second");
      yield* play.mounted(MountPromptEditor, edited(`${yield* editorValue}again `));
      yield* play.mounted(MountPromptEditor, pastedFrom(yield* editorValue, [COPIED_SHOT]));
      yield* TestClock.adjust("1 second");
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = servers.primary.commands.messages();
      assert.lengthOf(sent?.attachments ?? [], 1);
    }).pipe(Effect.provide(laptopHolding({ "att-1": ONE_PIXEL_PNG }))),
);

it.effect(
  "folded pastes start at pasted-text.txt again once their chips are removed, as apps/web [#53533]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, longPaste());
      yield* play.mounted(MountPromptEditor, longPaste());
      yield* play
        .expect(Locator.text("[pasted-text-2.txt](t3-context:", { exact: false }))
        .toExist();
      // Each chip opens its file, whose Remove from draft takes it out.
      for (const chip of yield* editorChips) {
        yield* play.mounted(MountPromptEditor, {
          _tag: "PressedAttachment",
          contextId: chip.contextId,
        });
        yield* play.click(HtmlLocator.role("button", { name: "Remove from draft" }));
      }
      assert.deepStrictEqual(yield* editorChips, []);
      yield* play.mounted(MountPromptEditor, longPaste());
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(
        (yield* editorChips).map((chip) => chip.title),
        ["pasted-text.txt"],
      );
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a side chat's generated title starts from its message, or names its picture", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/side Why this way?"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.drop(surface, { files: [pngFile("shot.png")] });
    yield* TestClock.adjust("1 second");
    yield* play.mounted(MountPromptEditor, edited(`/side ${yield* editorValue}`));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    assert.deepStrictEqual(
      server.commands.messages().map((message) => message.titleSeed),
      ["Why this way?", "Attached image"],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a send with a picture but no text goes as apps/web sends it: a prompt, the picture, and its record",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
      yield* TestFiles.choose([pngFile("Screenshot.png")]);
      yield* TestClock.adjust("1 second");
      // An image outlives its deleted chip, as apps/web's draft images do.
      yield* play.mounted(MountPromptEditor, edited(""));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = server.commands.messages();
      assert.strictEqual(sent?.text, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT);
      const [image, ...rest] = sent?.attachments ?? [];
      assert.isDefined(image);
      assert.deepInclude(image, { type: "image", name: "Screenshot.png" });
      assert.deepStrictEqual(rest, []);
      // The picture has no chip in the text, yet its record goes and names its attachment, as
      // apps/web's buildMessageContext.
      assert.deepStrictEqual(
        sent?.context?.records.map((record) => [
          record.kind,
          "attachmentId" in record ? record.attachmentId : null,
        ]),
        [["image", image!.id]],
      );
    }).pipe(Effect.provide(Layer.merge(playComposer(), TestFiles.layer))),
);

it.effect("a reloaded draft still holds the terminal excerpt and thread its chips cite", () =>
  Effect.gen(function* () {
    const threads = [
      thread({ id: "thread-1", projectId: "proj-1" }),
      thread({ id: "thread-notes", projectId: "proj-1", title: "Release notes" }),
    ];
    const stored = yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const inbox = yield* PreviewComposerInbox;
      yield* inbox.deliverTerminal(ThreadId.make("thread-1"), BUILD_FAILURE);
      yield* play.drop(surface, {
        data: {
          [THREAD_DRAG_TYPE]: threadKey({
            environmentId: PRIMARY_ENVIRONMENT_ID,
            threadId: ThreadId.make("thread-notes"),
          }),
        },
      });
      yield* TestClock.adjust("300 millis");
      return yield* storedLocally;
    }).pipe(Effect.scoped, Effect.provide(playComposer({ shell: { threads: threads } })));
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited(`${yield* editorValue}see`));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = (yield* PlayServers).primary.commands.messages();
      assert.sameMembers(sent?.context?.records.map((record) => record.kind) ?? [], [
        "terminal",
        "thread",
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          storage: stored,
          primary: { shell: { threads: threads } },
        }),
      ),
    );
  }),
);

it.effect(
  "a folded paste whose chip text is deleted leaves the draft and the send, and undo brings it back, as apps/web",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, longPaste());
      yield* play.expect(Locator.text("[pasted-text.txt](t3-context:", { exact: false })).toExist();
      const withChip = `Review this ${yield* editorValue}`;
      yield* play.mounted(MountPromptEditor, edited(withChip));
      // Deleting the chip's text takes the file out of the draft: no tile is left behind.
      yield* play.mounted(MountPromptEditor, edited("Review this "));
      const tile = Locator.inside(
        Locator.attr("data-chat-composer-surface", "true"),
        Locator.text("pasted-text.txt", { exact: false }),
      );
      yield* play.expect(tile).toBeAbsent();
      // Undo puts the chip's text back, and its file with it.
      yield* play.mounted(MountPromptEditor, edited(withChip));
      yield* play.mounted(MountPromptEditor, edited("Review this "));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* play.mounted(MountPromptEditor, edited(withChip));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.deepStrictEqual(
        server.commands.messages().map((message) => message.attachments.map((file) => file.name)),
        [[], ["pasted-text.txt"]],
      );
    }).pipe(Effect.provide(playComposer())),
);
