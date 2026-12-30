import { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import { type PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import type * as DesktopPreviewHost from "../src/services/desktop/DesktopPreviewHost.ts";
import { storedLocally } from "../testkit/FakeBrowser.ts";
import { project, thread } from "../testkit/FakeServer.ts";
import {
  makePlayApp,
  type PlayAppOptions,
  PlayServers,
  PRIMARY_ENVIRONMENT_ID,
} from "../testkit/PlayApp.ts";

const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });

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
        pickedAt: "2026-01-01T00:00:00.000Z",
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
  createdAt: "2026-01-01T00:00:00.000Z",
};

/** The desktop drawing thread-1's tab in a webview; a pick ends as `submission`. */
const desktopHost = (
  submission: "attach" | "send",
  voices: Array<DesktopPreviewHost.AnnotationVoice | undefined> = [],
): NonNullable<PlayAppOptions["desktopPreview"]> => ({
  desktop: true,
  hostsEnvironment: () => Effect.succeed(true),
  hosting: () => Effect.succeed(true),
  pickElement: (_threadId, _tabId, _sendEnabled, voice) =>
    Effect.sync(() => {
      voices.push(voice);
      return { annotation, submission } as const;
    }),
  captureScreenshot: (_threadId, tabId) =>
    Effect.succeed({
      id: "shot-1",
      tabId,
      path: "/captures/shot-1.png",
      mimeType: "image/png",
      sizeBytes: 3,
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  readArtifact: () => Effect.succeed(new Uint8Array([1, 2, 3])),
  pictureInPicture: () => Stream.make({ available: true, open: false }),
});

/** thread-1 with a page loaded in a tab the server holds. */
const previewApp = (desktopPreview: NonNullable<PlayAppOptions["desktopPreview"]>) =>
  Layer.mergeAll(
    makePlayApp({
      url: "/local/thread-1",
      desktopPreview,
      primary: {
        shell: {
          threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
        },
        previews: {
          sessions: [
            {
              threadId: "thread-1",
              tabId: "tab-1",
              navStatus: { _tag: "Success", url: "http://localhost:5173/", title: "Dashboard" },
              canGoBack: false,
              canGoForward: false,
              runtime: "server",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        },
      },
    }),
    TestGlobalEvents.layer,
  );

it.effect(
  "annotating and capturing a desktop preview hand both to the thread's composer, and Mod+F finds in it",
  () => {
    const voices: Array<DesktopPreviewHost.AnnotationVoice | undefined> = [];
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.press("b", { ...mod(), alt: true });
      const annotate = HtmlLocator.role("button", { name: "Annotate preview" });
      yield* play.click(annotate);
      yield* play.expect(annotate).toHaveAttribute("aria-pressed", "false");
      // The pick lands in the draft as a citation; its screenshot stays behind the chip.
      const cited = Locator.inside(
        Locator.attr("data-workspace-area", "composer"),
        Locator.text("[Make this button primary]", { exact: false }),
      );
      yield* play.expect(cited).toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Remove preview-annotation-annotation-1.png" }))
        .toBeAbsent();
      // The annotation editor gets dictation, keyed by its own session.
      assert.match(voices[0]?.config.sessionId ?? "", /^[0-9a-f-]{36}$/);

      yield* play.click(HtmlLocator.role("button", { name: "Capture screenshot" }));
      yield* play.expect(Locator.text("Screenshot saved", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Attach to chat" }));
      yield* play.expect(Locator.text("Unable to add to chat", { exact: false })).toBeAbsent();
      yield* play.expect(HtmlLocator.role("button", { name: "Remove shot-1.png" })).toExist();

      // Mod+F finds in the page the desktop draws, and Escape closes it.
      yield* play.keydown(HtmlLocator.role("button", { name: "Refresh" }), "f", mod());
      const find = HtmlLocator.role("search", { name: "Find in page" });
      yield* play.expect(find).toExist();
      yield* play.keydown(HtmlLocator.role("searchbox", { name: "Find in page" }), "Escape");
      yield* play.expect(find).toBeAbsent();
    }).pipe(Effect.provide(previewApp(desktopHost("attach", voices))));
  },
);

it.effect("annotate and screenshot wait until the desktop's webview has a page", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.press("b", { ...mod(), alt: true });
    yield* play.expect(HtmlLocator.role("button", { name: "Capture screenshot" })).toBeDisabled();
    yield* play
      .expect(HtmlLocator.role("button", { name: "Annotate preview" }))
      .toHaveAttribute("aria-disabled", "true");
  }).pipe(
    Effect.provide(
      previewApp({
        ...desktopHost("attach"),
        pictureInPicture: () => Stream.make({ available: false, open: false }),
      }),
    ),
  ),
);

it.effect(
  "an annotation's Send cites it and sends its record with its screenshot behind the chip",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const { primary } = yield* PlayServers;
      yield* play.press("b", { ...mod(), alt: true });
      yield* play.click(HtmlLocator.role("button", { name: "Annotate preview" }));
      yield* play.expect(Locator.text("Make this button primary", { exact: false })).toExist();
      const [sent] = primary.commands.messages();
      assert.include(sent?.text, "[Make this button primary]");
      assert.notInclude(sent?.text, "preview-annotation-annotation-1.png");
      assert.strictEqual(sent?.attachments.length, 1);
      const record = sent?.context?.records.find((entry) => entry.kind === "preview-annotation");
      assert.strictEqual(
        record !== undefined && "screenshotContextId" in record
          ? record.screenshotContextId
          : undefined,
        `image_${sent?.attachments[0]?.id}`,
      );
    }).pipe(Effect.provide(previewApp(desktopHost("send")))),
);

it.effect("closing the browser panel closes the DevTools its tabs opened", () => {
  const closed: Array<string> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.press("b", { ...mod(), alt: true });
    yield* play.expect(HtmlLocator.role("button", { name: "Refresh" })).toExist();
    assert.deepStrictEqual(closed, []);
    yield* play.press("b", { ...mod(), alt: true });
    yield* play.expect(HtmlLocator.role("button", { name: "Refresh" })).toBeAbsent();
    assert.deepStrictEqual(closed, ["thread-1"]);
  }).pipe(
    Effect.provide(
      previewApp({
        ...desktopHost("attach"),
        closeThreadDevTools: (threadId) => Effect.sync(() => void closed.push(threadId)),
      }),
    ),
  );
});

it.effect(
  "beside a headless tab, the desktop's own tab says its profile lives in the desktop app, and the headless one says the server's",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.press("b", { ...mod(), alt: true });
      // Both run under Default, but the desktop and the server keep separate cookies.
      yield* play.expect(HtmlLocator.role("button", { name: "Default, Desktop app" })).toExist();
      yield* play.click(HtmlLocator.role("tab", { name: /Logs/ }));
      yield* play.expect(HtmlLocator.role("button", { name: "Default, Server" })).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/local/thread-1",
            desktopPreview: desktopHost("attach"),
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
              },
              previews: {
                sessions: [
                  {
                    threadId: "thread-1",
                    tabId: "tab-1",
                    navStatus: {
                      _tag: "Success",
                      url: "http://localhost:5173/",
                      title: "Dashboard",
                    },
                    canGoBack: false,
                    canGoForward: false,
                    runtime: "server",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                  },
                  {
                    threadId: "thread-1",
                    tabId: "tab-2",
                    navStatus: {
                      _tag: "Success",
                      url: "http://localhost:5173/logs",
                      title: "Logs",
                    },
                    canGoBack: false,
                    canGoForward: false,
                    runtime: "server",
                    headless: true,
                    updatedAt: "2026-01-01T00:00:00.000Z",
                  },
                ],
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

const favicon = {
  dataUrl: "data:image/png;base64,iVBORw0KGgo=",
  pageUrl: "http://localhost:5173/",
  capturedAt: 1_000,
};
const viteServer = Schema.decodeSync(DiscoveredLocalServer)({
  host: "localhost",
  port: 5173,
  url: "http://localhost:5173/",
  processName: "node",
  pid: 4242,
  terminal: null,
});
const acme = {
  canonicalKey: "github.com/acme/app",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "git@github.com:acme/app.git",
  },
  displayName: "acme/app",
};
const storedFavicons = Effect.map(storedLocally, (storage) =>
  Object.keys(
    (
      JSON.parse(storage.local?.["t3code:browser-favicons:v1"] ?? "{}") as {
        state?: { byKey?: Record<string, unknown> };
      }
    ).state?.byKey ?? {},
  ),
);

it.effect(
  "a page's captured favicon shows on its tab and is kept by the thread's or draft's project; a blank tab lists the project's recent pages",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.press("b", { ...mod(), alt: true });
      yield* play.click(HtmlLocator.role("button", { name: /^Browser/ }));
      // apps/web's tabs visited these pages for the project's repository.
      yield* play.expect(Locator.text("Recently used", { exact: false })).toExist();
      yield* play.expect(Locator.text("Acme dashboard", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("listitem", { name: "localhost:5173" }));
      yield* play.expect(Locator.attr("src", favicon.dataUrl)).toExist();
      // Kept by the thread's project at once, without waiting on the thread's links.
      assert.include(yield* storedFavicons, "local:proj-1 http://localhost:5173");
      // A new blank tab shows the kept favicon on the page's recent row.
      yield* play.click(HtmlLocator.role("button", { name: "Add panel surface" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: /^Browser/ }));
      yield* play
        .expect(
          Locator.inside(
            Locator.make("the Acme dashboard's recent row", (root) =>
              Locator.all(root, HtmlLocator.role("listitem")).filter((row) =>
                Locator.textOf(row).startsWith("Acme dashboard"),
              ),
            ),
            Locator.attr("src", favicon.dataUrl),
          ),
        )
        .toExist();

      // A draft has no thread on the server yet: its panel keeps it by the draft's project.
      yield* router.push(
        AppRoute.NewThread({
          search: { env: PRIMARY_ENVIRONMENT_ID, project: ProjectId.make("proj-2") },
        }),
      );
      yield* play.press("b", { ...mod(), alt: true });
      yield* play.click(HtmlLocator.role("button", { name: /^Browser/ }));
      yield* play.click(HtmlLocator.role("listitem", { name: "localhost:5173" }));
      yield* play.expect(Locator.attr("src", favicon.dataUrl)).toExist();
      assert.include(yield* storedFavicons, "local:proj-2 http://localhost:5173");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/local/thread-1",
            desktopPreview: {
              ...desktopHost("attach"),
              favicons: () => Stream.make(favicon),
              tabFavicon: () => Stream.make(favicon),
            },
            storage: {
              local: {
                "t3code:browser-history:v1": JSON.stringify({
                  state: {
                    byProjectKey: {
                      [acme.canonicalKey]: [
                        {
                          url: "http://localhost:5173/",
                          lastVisitedAt: 100,
                          title: "Acme dashboard",
                        },
                      ],
                    },
                    projectKeyByThreadKey: {},
                  },
                  version: 1,
                }),
              },
            },
            primary: {
              shell: {
                projects: [
                  project({ id: "proj-1", title: "acme-app", repositoryIdentity: acme }),
                  project({
                    id: "proj-2",
                    title: "other-app",
                    workspaceRoot: "/workspace/other-app",
                  }),
                ],
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
              },
              previews: { localServers: [viteServer] },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);
