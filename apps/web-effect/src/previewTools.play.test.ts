import {
  type DesktopPreviewFavicon,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAnnotationPayload,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import { Component, Router } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { AppNoDeps } from "./components/App.ts";
import { Composer, ComposerProps } from "./components/Composer.ts";
import { AppRoute } from "./routes.ts";
import { DiffView, DiffViewProps } from "./components/DiffView.ts";
import type { SendPromptInput } from "./domain/composer/composerSchemas.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "./lib/keybindings.ts";
import * as DesktopPreviewHost from "./services/desktop/DesktopPreviewHost.ts";
import { previewAnnotationContextRecord } from "./components/preview/previewAnnotation.ts";
import {
  PreviewComposerInbox,
  type PreviewDelivery,
} from "./components/preview/PreviewComposerInbox.ts";
import { faviconStateAtom } from "./components/preview/browserFavicons.ts";
import { PreviewSurface, PreviewSurfaceProps } from "./components/preview/PreviewSurface.ts";
import { I18n } from "./i18n/I18n.ts";
import { Confirmations } from "./ui/Confirmations.ts";
import { ImageLightbox } from "./ui/ImageLightbox.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";
import { Toast } from "./ui/index.ts";
import * as ComposerApiFixtures from "./services/ComposerApi.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

const threadId = ThreadId.make("thread-preview");

const annotation: PreviewAnnotationPayload = {
  id: "annotation-1",
  pageUrl: "http://localhost:5173/",
  pageTitle: "Dashboard",
  comment: "Make this button primary",
  elements: [
    {
      id: "element-1",
      element: {
        pageUrl: "http://localhost:5173/",
        pageTitle: "Dashboard",
        tagName: "BUTTON",
        selector: "#save",
        htmlPreview: "<button id=save>Save</button>",
        componentName: "SaveButton",
        source: null,
        stack: [],
        styles: "color: gray",
        pickedAt: "2026-11-30T00:00:00.000Z",
      },
      rect: { x: 0, y: 0, width: 80, height: 24 },
    },
  ],
  regions: [],
  strokes: [],
  styleChanges: [],
  // A 1×1 PNG, as the desktop crops the annotated area.
  screenshot: {
    dataUrl:
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    width: 1,
    height: 1,
    cropRect: { x: 0, y: 0, width: 1, height: 1 },
  },
  createdAt: "2026-11-30T00:00:00.000Z",
};

// The desktop bridge's preview calls, for a tab this window draws in a webview. `pickVoices`
// keeps the dictation each element pick was handed.
const fakeHost = (
  pickVoices: Array<DesktopPreviewHost.AnnotationVoice | undefined> = [],
  favicon: DesktopPreviewFavicon | null = null,
) =>
  Layer.succeed(
    DesktopPreviewHost.DesktopPreviewHost,
    DesktopPreviewHost.DesktopPreviewHost.of({
      hostsEnvironment: () => Effect.succeed(true),
      hosting: () => Effect.succeed(true),
      ensure: () => Effect.void,
      present: () => Effect.void,
      run: () => Effect.void,
      openDevTools: () => Effect.void,
      pickElement: (_threadId, _tabId, _sendEnabled, voice) =>
        Effect.sync(() => {
          pickVoices.push(voice);
          return { annotation, submission: "attach" } as const;
        }),
      captureScreenshot: (_threadId, tabId) =>
        Effect.succeed({
          id: "shot-1",
          tabId,
          path: "/captures/shot-1.png",
          mimeType: "image/png",
          sizeBytes: 3,
          createdAt: "2026-11-30T00:00:00.000Z",
        }),
      revealArtifact: () => Effect.void,
      readArtifact: () => Effect.succeed(new Uint8Array([1, 2, 3])),
      startRecording: () => Effect.void,
      stopRecording: () => Effect.succeed(null),
      recording: () => Stream.make(false),
      pictureInPicture: () => Stream.make({ available: true, open: false }),
      favicons: () => (favicon === null ? Stream.empty : Stream.make(favicon)),
      tabFavicon: () => Stream.make(favicon),
      setPictureInPicture: () => Effect.void,
    }),
  );

const HostedPreview = Html.component({
  name: "HostedPreview",
  props: PreviewSurfaceProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () => Toast.Provider(h, { children: [PreviewSurface(h, { props: h.props })] }),
    }),
});

const HostedPanel = Html.component({
  name: "HostedPanel",
  props: DiffViewProps,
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
              Toast.ScopedOwner(h, {
                props: { scope: null },
                view: () => DiffView(h, { props: h.props }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer, ImageLightbox.layer]));

it.effect(
  "a draft's browser keeps its captured favicon by the draft's project and shows it on the tab",
  () => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    const capture = { dataUrl, pageUrl: "http://localhost:5173/", capturedAt: 1_000 };
    const values = new Map<string, string>();
    return Effect.gen(function* () {
      vi.stubGlobal("window", {
        ...globalThis.window,
        // The spread drops prototype methods; the right panel listens for other tabs' writes.
        addEventListener: () => {},
        removeEventListener: () => {},
        localStorage: {
          get length() {
            return values.size;
          },
          key: (index: number) => [...values.keys()][index] ?? null,
          getItem: (key: string) => values.get(key) ?? null,
          setItem: (key: string, value: string) => void values.set(key, value),
          removeItem: (key: string) => void values.delete(key),
          clear: () => values.clear(),
        },
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const play = yield* HtmlPlay.make(HostedPanel, {
        cwd: "/repo/acme",
        files: [],
        theme: "dark",
        threadId: ThreadId.make("thread-draft-favicon"),
        environmentId: memoryEnvironmentId,
        // A draft has no thread on the server yet: its panel knows the draft's project.
        projectId: ProjectId.make("project-draft"),
      });
      yield* play.click(HtmlLocator.role("button", { name: /^Browser/ }));
      yield* play.click(Locator.text("localhost:5173"));
      // apps/web's tab strip shows the desktop's capture for the page.
      yield* play.expect(Locator.attr("src", dataUrl)).toExist();
      // Kept as apps/web keeps it, under the draft's project rather than waiting on the thread.
      // The environment's own host is kept as an alias, as apps/web's faviconStorageLocation.
      assert.deepStrictEqual(JSON.parse(values.get("t3code:browser-favicons:v1") ?? "null"), {
        state: {
          byKey: {
            [`${memoryEnvironmentId}:project-draft http://localhost:5173`]: {
              dataUrl,
              capturedAt: 1_000,
              aliases: ["memory.test"],
            },
          },
        },
        version: 1,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(LayersFixtures.makeTestWith({ url: "/" }, fakeHost([], capture))),
    );
  },
);

const HostedComposer = Html.component({
  name: "HostedComposer",
  props: ComposerProps,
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
              Toast.ScopedOwner(h, {
                props: { scope: null },
                view: () => Composer(h, { props: h.props }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer, ImageLightbox.layer]));

it.effect("annotating and capturing a desktop preview hand both to that thread's composer", () => {
  const pickVoices: Array<DesktopPreviewHost.AnnotationVoice | undefined> = [];
  return Effect.gen(function* () {
    const inbox = yield* PreviewComposerInbox;
    const deliveries: Array<PreviewDelivery> = [];
    // Stands in for the thread's composer.
    yield* inbox.receive(threadId).pipe(
      Stream.runForEach((delivery) => Effect.sync(() => deliveries.push(delivery))),
      Effect.forkScoped({ startImmediately: true }),
    );
    const snapshot: PreviewSessionSnapshot = {
      threadId,
      tabId: "tab-1",
      navStatus: { _tag: "Success", url: "http://localhost:5173/", title: "Dashboard" },
      canGoBack: false,
      canGoForward: false,
      runtime: "server",
      updatedAt: "2026-11-30T00:00:00.000Z",
    };
    const play = yield* HtmlPlay.make(HostedPreview, {
      threadId,
      snapshot,
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    });

    yield* play.click(HtmlLocator.role("button", { name: "Annotate preview" }));
    yield* play
      .expect(HtmlLocator.role("button", { name: "Annotate preview" }))
      .toHaveAttribute("aria-pressed", "false");
    assert.strictEqual(deliveries.length, 1);
    assert.strictEqual(deliveries[0]?.annotation?.comment, "Make this button primary");
    assert.deepStrictEqual(deliveries[0]?.annotation?.elementIds, ["element-1"]);
    assert.strictEqual(deliveries[0]?.files[0]?.name, "preview-annotation-annotation-1.png");
    assert.strictEqual(deliveries[0]?.send, false);
    // The annotation editor gets dictation, keyed by its own session.
    assert.match(pickVoices[0]?.config.sessionId ?? "", /^[0-9a-f-]{36}$/);

    yield* play.click(HtmlLocator.role("button", { name: "Capture screenshot" }));
    yield* play.expect(Locator.text("Screenshot saved")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Attach to chat" }));
    yield* play.expect(Locator.text("Unable to add to chat")).toBeAbsent();
    assert.strictEqual(deliveries.length, 2);
    assert.strictEqual(deliveries[1]?.files[0]?.name, "shot-1.png");
    assert.strictEqual(deliveries[1]?.files[0]?.type, "image/png");
  }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/" }, fakeHost(pickVoices))));
});

it.effect("a preview annotation's Send cites it in the draft and sends its record", () => {
  const sent: Array<SendPromptInput> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      threadId,
      environmentId: memoryEnvironmentId,
      cwd: "/workspace/codething-mvp",
      isRunning: false,
      isSending: false,
      provider: ProviderInstanceId.make("codex"),
      model: "gpt-5",
      interactionMode: "default",
      modelOptions: [],
      sendsDirectly: true,
      projectId: ProjectId.make("proj-1"),
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    const inbox = yield* PreviewComposerInbox;
    const record = previewAnnotationContextRecord(annotation);
    assert.isTrue(yield* inbox.deliver(threadId, { files: [], annotation: record, send: true }));

    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.strictEqual(sent.length, 1);
    assert.include(sent[0]?.text, "[Make this button primary]");
    assert.deepStrictEqual(sent[0]?.annotations, [record]);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        ComposerApiFixtures.makeMemory({ onSend: (input) => sent.push(input) }),
      ),
    ),
  );
});

it.effect("an annotation's screenshot stays behind its chip and sends with it", () => {
  const sent: Array<SendPromptInput> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      threadId,
      environmentId: memoryEnvironmentId,
      cwd: "/workspace/codething-mvp",
      isRunning: false,
      isSending: false,
      provider: ProviderInstanceId.make("codex"),
      model: "gpt-5",
      interactionMode: "default",
      modelOptions: [],
      sendsDirectly: true,
      projectId: ProjectId.make("proj-1"),
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    const inbox = yield* PreviewComposerInbox;
    const record = previewAnnotationContextRecord(annotation);
    const screenshot = new File([new Uint8Array(8)], "preview-annotation-annotation-1.png", {
      type: "image/png",
    });
    yield* inbox.deliver(threadId, { files: [screenshot], annotation: record, send: false });
    yield* play
      .expect(HtmlLocator.role("button", { name: "Remove preview-annotation-annotation-1.png" }))
      .toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    assert.notInclude(sent[0]?.text, "preview-annotation-annotation-1.png");
    assert.strictEqual(sent[0]?.attachments.length, 1);
    const sentRecord = sent[0]?.annotations?.[0];
    assert.strictEqual(
      sentRecord?.kind === "preview-annotation" ? sentRecord.screenshotContextId : undefined,
      `image_${sent[0]?.attachments[0]?.id}`,
    );
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        ComposerApiFixtures.makeMemory({ onSend: (input) => sent.push(input) }),
      ),
    ),
  );
});

it.effect("Mod+F opens find in a desktop-drawn preview, and Escape closes it", () =>
  Effect.gen(function* () {
    const snapshot: PreviewSessionSnapshot = {
      threadId,
      tabId: "tab-1",
      navStatus: { _tag: "Success", url: "http://localhost:5173/", title: "Dashboard" },
      canGoBack: false,
      canGoForward: false,
      runtime: "server",
      updatedAt: "2026-11-30T00:00:00.000Z",
    };
    const play = yield* HtmlPlay.make(HostedPreview, {
      threadId,
      snapshot,
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    });
    yield* play.keydown(HtmlLocator.role("button", { name: "Refresh" }), "f", { meta: true });
    const find = HtmlLocator.role("searchbox", { name: "Find in page" });
    yield* play.expect(HtmlLocator.role("search", { name: "Find in page" })).toExist();
    yield* play.keydown(find, "Escape");
    yield* play.expect(HtmlLocator.role("search", { name: "Find in page" })).toBeAbsent();
  }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/" }, fakeHost()))),
);

// apps/web's readThreadProjectRef reads the thread shell's project at once; the thread's links
// (which never arrive here) are not waited for.
it.effect("a thread's browser keeps its captured favicon by the thread's project at once", () => {
  const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
  const capture = { dataUrl, pageUrl: "http://localhost:5173/", capturedAt: 1_000 };
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("How does Effect UI feel?")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Toggle right panel" }));
    yield* play.click(HtmlLocator.role("button", { name: /^Browser/ }));
    yield* play.click(Locator.text("localhost:5173"));
    yield* play.expect(Locator.attr("src", dataUrl)).toExist();
    const registry = yield* AtomRegistry.AtomRegistry;
    assert.deepStrictEqual(Object.keys(registry.get(faviconStateAtom).byKey), [
      `${memoryEnvironmentId}:proj-1 http://localhost:5173`,
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(LayersFixtures.makeTestWith({ url: "/local/thread-1" }, fakeHost([], capture))),
  );
});
