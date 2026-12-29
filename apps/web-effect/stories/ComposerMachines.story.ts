import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { type DesktopSnapShot, type DesktopSnapShotEvent } from "@t3tools/contracts/ipc";
import { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DESKTOP_WINDOW } from "../testkit/FakeDesktop.ts";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestFiles from "effect/ui/html/testing/TestFiles";
import * as TestMediaQueries from "effect/ui/html/testing/TestMediaQueries";
import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  environmentContextRecord,
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { threadKey } from "@t3tools/client-runtime/state/entities";

import {
  MountPromptEditor,
  type PromptEditorEvent,
} from "../src/components/composer/promptEditor/PromptEditor.ts";
import { THREAD_DRAG_TYPE, THREADS_DRAG_TYPE } from "../src/components/sidebar/SidebarRows.ts";
import * as ComposerApi from "../src/services/ComposerApi.ts";
import * as SettingsCoreApi from "../src/services/SettingsCoreApi.ts";
import { PlayDevice, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import { storedLocally } from "../testkit/FakeBrowser.ts";
import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";

import {
  COPIED_SHOT,
  HostedComposer,
  LAPTOP,
  ONE_PIXEL_PNG,
  SCAN_LOG,
  commandTypes,
  composerApp,
  draftComposerProps,
  edited,
  editorChips,
  editorEditSeq,
  editorValue,
  nextEditReport,
  expectDraft,
  laptopHolding,
  onThisComputer,
  pastedFrom,
  playComposer,
  pngFile,
  scanLog,
  surface,
  threadComposerProps,
  withoutUploads,
} from "../testkit/ComposerHost.ts";

const decodeThreadShell = Schema.decodeSync(OrchestrationV2ThreadShell);

const linkedThreadShell = (id: string, title: string) =>
  decodeThreadShell({
    id,
    projectId: "proj-9",
    title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: DateTime.makeUnsafe("2026-11-01T12:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-11-01T12:00:00.000Z"),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  });

const linkedWork = linkedThreadShell("thread-9", "Linked work");

/** The composer whose server is peer-linked to the saved laptop, which holds `threads`. */
const playComposerLinkedTo = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) =>
  composerApp({
    url: "/threads/thread-1",
    primary: { connections: { peerLinks: [{ environmentId: LAPTOP, label: "Laptop" }] } },
    saved: [{ environmentId: LAPTOP, label: "Laptop", shell: { threads: threads } }],
  });

const caretAt = (value: string, cursor: number, selectionEnd?: number): PromptEditorEvent => ({
  _tag: "Edited",
  seq: nextEditReport(),
  value,
  cursor,
  textChanged: false,
  ...(selectionEnd === undefined ? {} : { selectionEnd }),
});
const limitedToSupervised = {
  runtimeModeLimits: [{ mode: "full-access", reason: "managed-settings" }],
} as const;

// A file the agent could not otherwise get: past the usual cap, which a server with room still takes.
const dump = () => new File([new Uint8Array(PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1)], "dump.bin");
const ROOMY = {
  capabilities: { repositoryIdentity: true, fileAttachments: { maxUploadBytes: 2 * 1024 ** 3 } },
};

const CAPTURE_SOURCE = {
  kind: "snap-shot" as const,
  capturedAt: "2026-12-01T12:00:00.000Z",
  appName: "Safari",
  windowTitle: "Docs",
};
// The desktop app's window captures: it says one started, then that it is ready to read.
const desktopCaptures = () => {
  const listeners = new Set<(event: DesktopSnapShotEvent) => void>();
  const pending: Array<DesktopSnapShot> = [];
  const emit = (event: DesktopSnapShotEvent) => {
    for (const listener of listeners) listener(event);
  };
  return {
    desktop: {
      onSnapShotEvent: (listener: (event: DesktopSnapShotEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      listPendingSnapShots: async () => pending.map(({ dataUrl: _, ...item }) => item),
      readSnapShot: async (id: string) => pending.find((capture) => capture.id === id)!,
      dismissSnapShotAnimation: async () => {},
      acknowledgeSnapShot: async (id: string) => {
        pending.splice(
          pending.findIndex((capture) => capture.id === id),
          1,
        );
      },
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
    },
    capture: (id: string) => {
      emit({ type: "started", id });
      pending.push({
        id,
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: ONE_PIXEL_PNG.length,
        source: CAPTURE_SOURCE,
        dataUrl: `data:image/png;base64,${btoa(String.fromCharCode(...ONE_PIXEL_PNG))}`,
      });
      emit({ type: "ready", id });
    },
  };
};

const COPIED_TERMINAL = {
  version: 1 as const,
  kind: "terminal" as const,
  contextId: ComposerContextId.make("terminal_t-1"),
  label: "Terminal 1 line 3",
  terminalId: "term-1",
  terminalLabel: "Terminal 1",
  lineStart: 3,
  lineEnd: 3,
  text: "npm ERR!",
};

it.effect(
  "the composer says its server is reconnecting after a grace, and Retry now holds the attempt",
  () =>
    Effect.gen(function* () {
      const { host } = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const banner = Locator.text("Local is reconnecting", { exact: false });
      const retry = HtmlLocator.role("button", { name: "Retry now" });

      // The server refuses new sockets after dropping this one.
      host.endpointBehavior().failSocketOpen = true;
      host.dropSockets();
      // A brief reconnect stays quiet for apps/web's 2 s grace.
      yield* play.expect(banner).toBeAbsent();
      yield* TestClock.adjust("1 second");
      yield* play.expect(banner).toBeAbsent();
      yield* TestClock.adjust("1 second");
      yield* play.expect(banner).toExist();

      // Retry now tries at once; the attempt in flight keeps the button in place, disabled.
      host.endpointBehavior().failSocketOpen = false;
      host.endpointBehavior().socketOpenSilent = true;
      const sockets = host.sockets.length;
      yield* play.click(retry);
      assert.strictEqual(host.sockets.length, sockets + 1);
      yield* play.expect(retry).toBeDisabled();

      host.endpointBehavior().socketOpenSilent = false;
      host.sockets.at(-1)?.open();
      yield* play.expect(banner).toBeAbsent();
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "with this device offline, a saved machine's composer says it is offline and Reconnect tries anyway",
  () =>
    Effect.gen(function* () {
      const laptop = (yield* PlayServers).get(LAPTOP);
      const device = yield* PlayDevice;
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        environmentId: LAPTOP,
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();

      yield* device.setNetworkStatus("offline");
      laptop.host.dropSockets();
      yield* play.expect(HtmlLocator.role("alert")).toHaveText(/Laptop is offline/);
      yield* play.expect(Locator.text("This device is offline", { exact: false })).toExist();
      // The platform's offline report can be wrong, so an explicit reconnect still tries.
      yield* play.click(HtmlLocator.role("button", { name: "Reconnect" }));
      yield* play.expect(HtmlLocator.role("alert")).toBeAbsent();
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          saved: [{ environmentId: LAPTOP, label: "Laptop" }],
        }),
      ),
    ),
);

it.effect(
  "a T3 Connect machine whose sign-in never loads offers Reload instead of waiting forever, as apps/web (#56953)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        environmentId: LAPTOP,
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      // client-runtime calls the sign-in missing on the first retry past its 30 s grace.
      yield* TestClock.adjust("1 minute");
      yield* play.expect(HtmlLocator.role("alert")).toHaveText(/T3 Connect sign-in did not load/);
      yield* play.expect(Locator.text("Reload to reconnect Laptop.", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Reload" })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Reconnect" })).toBeAbsent();
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          connectSignInNeverLoads: true,
          saved: [{ environmentId: LAPTOP, label: "Laptop", via: "connect" }],
        }),
      ),
    ),
);

it.effect("a thread from a linked machine dropped on the composer becomes a mention", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), {
      data: { [THREAD_DRAG_TYPE]: threadKey({ environmentId: LAPTOP, threadId: linkedWork.id }) },
    });
    yield* expectDraft(
      play,
      `${formatComposerContextReference(
        threadContextRecord({ environmentId: LAPTOP, threadId: linkedWork.id }, "Linked work"),
      )} `,
    );
    yield* play.expect(Locator.text("Loading thread context…", { exact: false })).toBeAbsent();
  }).pipe(Effect.provide(playComposerLinkedTo([linkedWork]))),
);

it.effect("a thread group heading dropped on the composer adds every member, as apps/web", () => {
  const threads = [
    linkedThreadShell("thread-8", "Launch notes"),
    linkedThreadShell("thread-9", "Launch docs"),
  ];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), {
      data: {
        [THREADS_DRAG_TYPE]: threads
          .map((thread) => threadKey({ environmentId: LAPTOP, threadId: thread.id }))
          .join("\n"),
      },
    });
    yield* expectDraft(
      play,
      `${threads
        .map((thread) =>
          formatComposerContextReference(
            threadContextRecord({ environmentId: LAPTOP, threadId: thread.id }, thread.title),
          ),
        )
        .join(" ")} `,
    );
  }).pipe(Effect.provide(playComposerLinkedTo(threads)));
});

it.effect("a reloaded draft's image goes up again on the new machine from its kept bytes", () =>
  Effect.gen(function* () {
    const laptop = (yield* PlayServers).get(LAPTOP);
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make("upload-image"),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
      environmentId: PRIMARY_ENVIRONMENT_ID,
    };
    const api = yield* ComposerApi.ComposerApi;
    // The draft kept the image's bytes; this page's upload queue has none of them.
    yield* api.saveDraft("draft:draft-1", {
      text: "",
      attachments: [image],
      imageBytes: { [image.id]: "data:image/png;base64,iVBORw==" },
    });
    yield* HtmlPlay.make(HostedComposer, draftComposerProps(LAPTOP));
    assert.deepStrictEqual(
      laptop.attachments.uploads.map((upload) => upload.contentType),
      ["image/png"],
    );
  }).pipe(
    Effect.provide(
      composerApp({ url: "/new", saved: [{ environmentId: LAPTOP, label: "Laptop" }] }),
    ),
  ),
);

it.effect(
  "a draft moved to another machine uploads its kept files there, marks the rest to attach again, and moving back restores them",
  () =>
    Effect.gen(function* () {
      // An earlier visit uploaded lost.txt to this computer; this page has no bytes for it.
      const stored = yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(
          HostedComposer,
          draftComposerProps(PRIMARY_ENVIRONMENT_ID),
        );
        yield* play.drop(surface, {
          files: [new File(["lost"], "lost.txt", { type: "text/plain" })],
        });
        yield* TestClock.adjust("300 millis");
        return yield* storedLocally;
      }).pipe(Effect.scoped, Effect.provide(composerApp({ url: "/new" })));

      yield* Effect.gen(function* () {
        const servers = yield* PlayServers;
        const laptop = servers.get(LAPTOP);
        const api = yield* ComposerApi.ComposerApi;
        const play = yield* HtmlPlay.make(
          HostedComposer,
          draftComposerProps(PRIMARY_ENVIRONMENT_ID),
        );
        yield* play.drop(surface, {
          files: [new File(["data"], "local.txt", { type: "text/plain" })],
        });
        const local = Option.getOrThrow(yield* api.loadDraft("draft:draft-1")).attachments.find(
          (attachment) => attachment.name === "local.txt",
        );
        assert.isDefined(local);
        assert.strictEqual(servers.primary.attachments.uploads.length, 1);

        play.root.setProps(draftComposerProps(LAPTOP));
        yield* play.expect(HtmlLocator.label("Message")).toExist();
        assert.deepStrictEqual(
          laptop.attachments.uploads.map((upload) => upload.size),
          [new File(["data"], "local.txt").size],
        );
        assert.deepInclude(
          (yield* editorChips).find((record) => record.title === "lost.txt"),
          { reattach: true },
        );

        // Back on this computer, the draft takes up the upload it kept here.
        play.root.setProps(draftComposerProps(PRIMARY_ENVIRONMENT_ID));
        yield* play.expect(HtmlLocator.label("Message")).toExist();
        yield* TestClock.adjust("300 millis");
        const back = Option.getOrThrow(yield* api.loadDraft("draft:draft-1"));
        assert.deepInclude(back.attachments, local);
        assert.strictEqual(servers.primary.attachments.uploads.length, 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          composerApp({
            url: "/new",
            storage: stored,
            saved: [{ environmentId: LAPTOP, label: "Laptop" }],
          }),
        ),
      );
    }),
);

it.effect(
  "in full access, a file the server cannot take goes in at the caret as its local path [#49745]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        runtimeMode: "full-access",
      });
      yield* play.mounted(MountPromptEditor, edited("See and"));
      yield* play.mounted(MountPromptEditor, caretAt("See and", 3));
      yield* play.drop(surface, { files: [scanLog()] });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.strictEqual(yield* editorValue, "See [scan.log](/Users/me/scan.log) and");
      assert.lengthOf((yield* PlayServers).primary.attachments.uploads, 0);
    }).pipe(
      Effect.provide(
        Layer.merge(
          composerApp({
            url: "/threads/thread-1",
            primary: withoutUploads,
            ...onThisComputer(SCAN_LOG),
          }),
          TestFiles.layer,
        ),
      ),
    ),
);

it.effect.each([
  { mode: "approval-required" as const, limited: false },
  { mode: "full-access" as const, limited: true },
])(
  "a file the server cannot take is refused when the agent could not read its path ($mode, limited $limited) [#49745]",
  ({ mode, limited }) =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        runtimeMode: mode,
      });
      yield* play.drop(surface, { files: [scanLog()] });
      yield* play
        .expect(Locator.text("This server does not support file attachments.", { exact: false }))
        .toExist();
      assert.strictEqual(yield* editorValue, "");
    }).pipe(
      Effect.provide(
        Layer.merge(
          composerApp({
            url: "/threads/thread-1",
            primary: { ...withoutUploads, ...(limited ? { settings: limitedToSupervised } : {}) },
            ...onThisComputer(SCAN_LOG),
          }),
          TestFiles.layer,
        ),
      ),
    ),
);

it.effect("in full access, a local path replaces the selected text", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      runtimeMode: "full-access",
    });
    yield* play.mounted(MountPromptEditor, edited("See this and"));
    yield* play.mounted(MountPromptEditor, caretAt("See this and", 4, 8));
    yield* play.drop(surface, { files: [scanLog()] });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.strictEqual(yield* editorValue, "See [scan.log](/Users/me/scan.log) and");
  }).pipe(
    Effect.provide(
      Layer.merge(
        composerApp({
          url: "/threads/thread-1",
          primary: withoutUploads,
          ...onThisComputer(SCAN_LOG),
        }),
        TestFiles.layer,
      ),
    ),
  ),
);

it.effect(
  "in full access, a file past the usual cap goes in by path where the disk is shared [#51627]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        runtimeMode: "full-access",
      });
      yield* play.drop(surface, { files: [dump()] });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.strictEqual(yield* editorValue, "[dump.bin](/Users/me/dump.bin) ");
      assert.lengthOf((yield* PlayServers).primary.attachments.uploads, 0);
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          primary: ROOMY,
          ...onThisComputer({ "dump.bin": "/Users/me/dump.bin" }),
        }),
      ),
    ),
);

// A saved loopback address can be a forward to another machine, so its disk is not trusted.
it.effect(
  "in full access, a file past the usual cap uploads to a machine saved at a loopback address [#51627]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        environmentId: LAPTOP,
        runtimeMode: "full-access",
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.drop(surface, { files: [dump()] });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(
        (yield* editorChips).map((chip) => chip.title),
        ["dump.bin"],
      );
      assert.lengthOf((yield* PlayServers).get(LAPTOP).attachments.uploads, 1);
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          saved: [
            { environmentId: LAPTOP, label: "Laptop", origin: "http://127.0.0.1:4000", ...ROOMY },
          ],
          ...onThisComputer({ "dump.bin": "/Users/me/dump.bin" }),
        }),
      ),
    ),
);

it.effect(
  "a file past the usual cap that uploads after all keeps its place in the pick, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        environmentId: LAPTOP,
        runtimeMode: "full-access",
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      // The dump waits on its path before it uploads; the notes around it upload at once.
      yield* play.drop(surface, {
        files: [new File(["a"], "plan.md"), dump(), new File(["hi"], "notes.txt")],
      });
      yield* play.expect(HtmlLocator.role("button", { name: "Submit message" })).toBeEnabled();
      // Its tile and its chip go between the two, where it was picked.
      assert.deepStrictEqual(
        (yield* editorChips).map((chip) => chip.title),
        ["plan.md", "dump.bin", "notes.txt"],
      );
      assert.match(yield* editorValue, /^\[plan\.md\]\(.*\) \[dump\.bin\]\(.*\) \[notes\.txt\]\(/);
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          saved: [
            { environmentId: LAPTOP, label: "Laptop", origin: "http://127.0.0.1:4000", ...ROOMY },
          ],
          ...onThisComputer({ "dump.bin": "/Users/me/dump.bin" }),
        }),
      ),
    ),
);

it.effect(
  "a desktop capture keeps its bytes and window details in the draft and the sent message",
  () => {
    const captures = desktopCaptures();
    return Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const server = (yield* PlayServers).primary;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      yield* core.updateClientSettings({
        snapShotEnabled: true,
        snapShotAnimations: false,
        snapShotPlaySound: false,
      });
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      captures.capture("c0ffee01");
      yield* TestClock.adjust("1 second");
      yield* play.expect(HtmlLocator.role("button", { name: "Preview shot.png" })).toExist();
      const saved = Option.getOrThrow(
        yield* api.loadDraft(
          threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
        ),
      );
      const [attachment] = saved.attachments;
      assert.match(saved.imageBytes?.[attachment!.id] ?? "", /^data:image\/png;base64,/);
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = server.commands.messages();
      assert.deepStrictEqual(
        sent?.attachments.map((sentAttachment) => sentAttachment.id),
        [attachment!.id],
      );
      // The window details go out on the image record, so the sent message keeps them.
      assert.deepInclude(sent?.context?.records[0], { kind: "image", source: CAPTURE_SOURCE });
    }).pipe(Effect.provide(composerApp({ url: "/threads/thread-1", desktop: captures.desktop })));
  },
);

it.effect(
  "a desktop capture taken while an earlier image uploads lands behind it, as apps/web (#65365)",
  () => {
    const captures = desktopCaptures();
    const firstUpload = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      yield* core.updateClientSettings({
        snapShotEnabled: true,
        snapShotAnimations: false,
        snapShotPlaySound: false,
      });
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.drop(surface, { files: [pngFile("first.png")] });
      yield* TestClock.adjust("1 second");
      captures.capture("c0ffee02");
      yield* play.expect(HtmlLocator.role("button", { name: "Preview shot.png" })).toExist();
      yield* TestClock.adjust("1 second");
      // The capture has uploaded while the image before it still uploads.
      assert.lengthOf((yield* PlayServers).primary.attachments.uploads, 2);
      yield* Deferred.succeed(firstUpload, undefined);
      yield* play.expect(HtmlLocator.role("button", { name: "Preview first.png" })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Preview shot.png" })).toExist();
      const saved = Option.getOrThrow(
        yield* api.loadDraft(
          threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
        ),
      );
      assert.deepStrictEqual(
        saved.attachments.map((attachment) => attachment.name),
        ["first.png", "shot.png"],
      );
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          desktop: captures.desktop,
          primary: {
            attachments: {
              upload: (id) =>
                id.endsWith("-1")
                  ? Effect.as(Deferred.await(firstUpload), 200)
                  : Effect.succeed(200),
            },
          },
        }),
      ),
    );
  },
);

it.effect.each([
  { branch: "main" as string | undefined, saved: ["thread.metadata.update", "message.dispatch"] },
  { branch: undefined, saved: ["message.dispatch"] },
])(
  "an ordinary send saves the checkout's branch ($branch) first, and nothing that already matches",
  ({ branch, saved }) =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        runtimeMode: "auto",
        ...(branch === undefined ? {} : { checkoutBranch: branch }),
      });
      yield* play.mounted(MountPromptEditor, edited("Carry on"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.deepStrictEqual(yield* commandTypes, saved);
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "pasted context brings its records back with their chips and reads the picture from its machine",
  () =>
    Effect.gen(function* () {
      const servers = yield* PlayServers;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Hi "));
      yield* play.mounted(MountPromptEditor, pastedFrom("Hi ", [COPIED_SHOT, COPIED_TERMINAL]));
      yield* TestClock.adjust("1 second");
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.match(yield* editorValue, /^Hi !\[shot\.png\]\([^)]+\) and \[Terminal 1 line 3\]/);
      assert.deepStrictEqual(servers.get(LAPTOP).attachments.assetReads, ["att-1"]);
      // Read from the laptop, the picture is attached again on this thread's machine.
      assert.lengthOf(servers.primary.attachments.uploads, 1);
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = servers.primary.commands.messages();
      assert.deepStrictEqual(
        sent?.context?.records.map((record) => record.kind),
        ["image", "terminal"],
      );
    }).pipe(Effect.provide(laptopHolding({ "att-1": ONE_PIXEL_PNG }))),
);

it.effect(
  "`@` names another machine, whose record the draft keeps and the message sends, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const typed = edited("work on @lap");
      yield* play.mounted(MountPromptEditor, typed);
      yield* play.click(HtmlLocator.role("option", { name: /Laptop/ }));
      const record = environmentContextRecord(LAPTOP, "Laptop");
      assert.strictEqual(yield* editorValue, `work on ${formatComposerContextReference(record)} `);
      // The pick carries the number of the edit it followed, so the editor shows it.
      assert.strictEqual(yield* editorEditSeq, typed.seq);
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = (yield* PlayServers).primary.commands.messages();
      assert.deepInclude(sent?.context?.records[0], { kind: "environment", environmentId: LAPTOP });
    }).pipe(Effect.provide(playComposerLinkedTo([]))),
);

it.effect("`@` offers no machines where the composer's environment offers no links", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("work on @lap"));
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* play.expect(HtmlLocator.role("option", { name: /Laptop/ })).toBeAbsent();
    assert.strictEqual(yield* editorValue, "work on @lap");
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/threads/thread-1",
        primary: {
          capabilities: { repositoryIdentity: true },
          connections: { peerLinks: [{ environmentId: LAPTOP, label: "Laptop" }] },
        },
      }),
    ),
  ),
);

it.effect("disconnecting a machine that stayed unreachable hides its threads and goes home", () =>
  Effect.gen(function* () {
    const laptop = (yield* PlayServers).get(LAPTOP);
    const router = yield* Router.Router;
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      environmentId: LAPTOP,
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    laptop.host.endpointBehavior().failSocketOpen = true;
    laptop.host.dropSockets();
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* TestClock.adjust("20 seconds");
    yield* play.click(HtmlLocator.role("button", { name: "Disconnect server" }));
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.strictEqual(router.location().url, "/");
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/threads/thread-1",
        saved: [{ environmentId: LAPTOP, label: "Laptop" }],
      }),
    ),
  ),
);

// A session the page's server wants paired; the desktop app authorizes its shell with a bearer.
const needsPairing = (host: FakeHost) => host.setSessionOverride({ authenticated: false });
const sessionChecks = Effect.map(
  PlayServers,
  (servers) =>
    servers.primary.host.httpRequests.filter((request) => request.pathname === "/api/auth/session")
      .length,
);

it.effect.each([
  { surface: "a browser", desktop: false },
  { surface: "the desktop app", desktop: true },
])(
  "$surface asks to pair only where the page's server needs it, and the desktop never does",
  ({ desktop }) =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const pairing = Locator.text("Pair with this environment", { exact: false });
      if (desktop) {
        yield* play.expect(HtmlLocator.role("button", { name: /^Try Effect UI/ })).toExist();
        yield* play.expect(pairing).toBeAbsent();
      } else {
        yield* play.expect(pairing).toExist();
        assert.isAbove(yield* sessionChecks, 0);
      }
    }).pipe(
      Effect.provide(
        Layer.merge(
          composerApp({
            primary: { transport: needsPairing },
            ...(desktop
              ? {
                  desktop: {
                    ...DESKTOP_WINDOW,
                  },
                }
              : {}),
          }),
          TestMediaQueries.layer,
        ),
      ),
    ),
);

it.effect("a user who navigated away while a machine disconnects stays where they went", () => {
  const held = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const laptop = (yield* PlayServers).get(LAPTOP);
    const device = yield* PlayDevice;
    const router = yield* Router.Router;
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      environmentId: LAPTOP,
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    laptop.host.endpointBehavior().failSocketOpen = true;
    laptop.host.dropSockets();
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* TestClock.adjust("20 seconds");
    // Saving the switched-off connection is still on its way when the user moves on.
    device.storage.beforeRegistrationSetEnabled = () => Deferred.await(held);
    yield* play.click(HtmlLocator.role("button", { name: "Disconnect server" }));
    yield* router.navigate("/settings");
    yield* Deferred.succeed(held, undefined);
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.isTrue(device.storage.disabledEnvs.has(LAPTOP));
    assert.strictEqual(router.location().url, "/settings");
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/threads/thread-1",
        saved: [{ environmentId: LAPTOP, label: "Laptop" }],
      }),
    ),
  );
});
