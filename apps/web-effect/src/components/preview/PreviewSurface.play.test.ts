import {
  ThreadId,
  type PreviewSessionSnapshot,
  type PreviewViewportSetting,
} from "@t3tools/contracts";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import { I18n } from "../../i18n/I18n.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "../../lib/keybindings.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { Toast } from "../../ui/index.ts";
import * as DesktopPreviewHost from "../../services/desktop/DesktopPreviewHost.ts";
import * as PreviewApi from "../../services/PreviewApi.ts";
import { PreviewSurface, PreviewSurfaceProps } from "./PreviewSurface.ts";

const threadId = ThreadId.make("thread-preview-surface");

const HostedPreview = Html.component({
  name: "HostedPreviewSurface",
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

const tab = (navStatus: PreviewSessionSnapshot["navStatus"]): PreviewSessionSnapshot => ({
  threadId,
  tabId: "tab-1",
  navStatus,
  canGoBack: false,
  canGoForward: false,
  runtime: "server",
  updatedAt: "2026-12-01T00:00:00.000Z",
});

it.effect("an unreachable page names its error in words, with what to try under Details", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedPreview, {
      threadId,
      snapshot: tab({
        _tag: "LoadFailed",
        url: "http://localhost:5173/",
        title: "",
        code: -102,
        description: "ERR_CONNECTION_REFUSED",
      }),
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    });
    yield* play.expect(Locator.text("This site can’t be reached")).toExist();
    yield* play.expect(Locator.text(": Connection refused.")).toExist();
    yield* play.expect(Locator.text("Checking your connection")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Details" }));
    yield* play.expect(Locator.text("Checking your connection")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Hide details" }));
    yield* play.expect(Locator.text("Checking your connection")).toBeAbsent();
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/" }))),
);

it.effect(
  "the device toolbar's size fields resize the page, with the ratio locked from its button",
  () =>
    Effect.gen(function* () {
      const resized: Array<PreviewViewportSetting> = [];
      const recording = Layer.effect(
        PreviewApi.PreviewApi,
        Effect.map(PreviewApi.PreviewApi, (api) =>
          PreviewApi.PreviewApi.of({
            ...api,
            resize: ({ viewport }) => Effect.sync(() => void resized.push(viewport)),
          }),
        ),
      );
      const play = yield* HtmlPlay.make(HostedPreview, {
        threadId,
        snapshot: {
          ...tab({ _tag: "Idle" }),
          viewport: { _tag: "freeform", width: 1280, height: 720 },
        },
        keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      }).pipe(Effect.provide(recording));
      yield* play.click(HtmlLocator.role("button", { name: "Preview menu" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Show device toolbar" }));
      const width = HtmlLocator.label("Viewport width");
      yield* play.expect(width).toHaveValue("1280");
      yield* play.type(width, "900");
      yield* play.submit(width);
      assert.deepStrictEqual(resized, [{ _tag: "freeform", width: 900, height: 720 }]);

      yield* play.click(HtmlLocator.role("button", { name: "Lock viewport aspect ratio" }));
      yield* play
        .expect(HtmlLocator.role("button", { name: "Unlock viewport aspect ratio" }))
        .toExist();
      yield* play.type(width, "640");
      yield* play.expect(HtmlLocator.label("Viewport height")).toHaveValue("360");
    }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/" }))),
);

it.effect("a blank tab offers the live local servers to open", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedPreview, {
      threadId,
      snapshot: tab({ _tag: "Idle" }),
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    });
    yield* play.expect(Locator.text("Local servers")).toExist();
    yield* play.expect(Locator.text("No preview yet")).toBeAbsent();
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/" }))),
);

it.effect("Float preview stays off until a tab loads a page, as apps/web (#60451)", () =>
  Effect.gen(function* () {
    const float = HtmlLocator.role("button", { name: "Float preview over chat" });
    const idle = yield* HtmlPlay.make(HostedPreview, {
      threadId,
      snapshot: tab({ _tag: "Idle" }),
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    });
    yield* idle.expect(float).toBeDisabled();
    const loaded = yield* HtmlPlay.make(HostedPreview, {
      threadId,
      snapshot: tab({ _tag: "Success", url: "http://localhost:3000/", title: "App" }),
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    });
    yield* loaded.expect(float).toBeDisabled(false);
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/" }))),
);

it.effect("a blank tab offers the pages apps/web's tabs visited for the thread's project", () =>
  Effect.gen(function* () {
    // As apps/web's browserHistoryStore left it in localStorage (where IndexedDB is denied).
    const values = new Map([
      [
        "t3code:browser-history:v1",
        JSON.stringify({
          state: {
            byProjectKey: {
              "github.com/acme/app": [
                { url: "http://localhost:5173/", lastVisitedAt: 100, title: "Acme dashboard" },
              ],
            },
            projectKeyByThreadKey: {},
          },
          version: 1,
        }),
      ],
    ]);
    vi.stubGlobal("window", {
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
    const play = yield* HtmlPlay.make(HostedPreview, {
      threadId,
      // Kept by the thread's project group, which apps/web's other threads recorded into.
      historyProjectKey: "github.com/acme/app",
      snapshot: tab({ _tag: "Idle" }),
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    });
    yield* play.expect(Locator.text("Recently used")).toExist();
    yield* play.expect(Locator.text("Acme dashboard")).toExist();
  }).pipe(Effect.scoped, Effect.provide(LayersFixtures.makeTest({ url: "/" }))),
);

it.effect(
  "a favicon the desktop captured shows on the page's recent row, kept as apps/web keeps it",
  () =>
    Effect.gen(function* () {
      const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
      const values = new Map([
        [
          "t3code:browser-history:v1",
          JSON.stringify({
            state: {
              byProjectKey: {
                "github.com/acme/app": [
                  { url: "http://localhost:5173/", lastVisitedAt: 100, title: "Acme dashboard" },
                ],
              },
              projectKeyByThreadKey: {},
            },
            version: 1,
          }),
        ],
      ]);
      vi.stubGlobal("window", {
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
      // The desktop's preview bridge reports the page's favicon with the tab's state.
      const capturingHost = Layer.effect(
        DesktopPreviewHost.DesktopPreviewHost,
        Effect.map(DesktopPreviewHost.DesktopPreviewHost, (host) =>
          DesktopPreviewHost.DesktopPreviewHost.of({
            ...host,
            favicons: () =>
              Stream.make({ dataUrl, pageUrl: "http://localhost:5173/", capturedAt: 1_000 }),
          }),
        ),
      );
      const play = yield* HtmlPlay.make(HostedPreview, {
        threadId,
        historyProjectKey: "github.com/acme/app",
        faviconProjectKey: "local:project-acme",
        snapshot: tab({ _tag: "Idle" }),
        keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      }).pipe(Effect.provide(capturingHost));
      yield* play.expect(Locator.attr("src", dataUrl)).toExist();
      assert.include(
        values.get("t3code:browser-favicons:v1"),
        JSON.stringify({
          "local:project-acme http://localhost:5173": { dataUrl, capturedAt: 1_000 },
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(LayersFixtures.makeTest({ url: "/" }))),
);
