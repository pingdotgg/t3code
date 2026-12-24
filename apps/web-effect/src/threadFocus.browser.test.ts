import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps, appHostLayer } from "./components/App.ts";
import { AppRoute } from "./routes.ts";
import { makeBrowserApp } from "../testkit/PlayApp.ts";
import { savedRightPanels } from "../testkit/fixtures/RightPanel.ts";

const SETUP = { timeout: 30_000 };

const mountApp = Effect.gen(function* () {
  const container = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement("div"))),
    (container) => Effect.sync(() => container.remove()),
  );
  yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
});

const step = <A>(run: () => Promise<A>) => Effect.promise(run);

const composerEditor = () =>
  document.querySelector<HTMLElement>('[data-workspace-area="composer"] [contenteditable="true"]');

const pressMod = (target: Element, key: string, extra: KeyboardEventInit = {}) => {
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  target.dispatchEvent(
    new KeyboardEvent("keydown", {
      key,
      code: `Key${key.toUpperCase()}`,
      bubbles: true,
      cancelable: true,
      ...(mac ? { metaKey: true } : { ctrlKey: true }),
      ...extra,
    }),
  );
};

it.live(
  "closing the panel while its desktop page holds focus returns typing to the composer, as apps/web (#64246)",
  () =>
    Effect.gen(function* () {
      yield* mountApp;
      yield* step(() =>
        expect
          .poll(() => document.querySelector('[data-preview-tab="tab-1"]'), SETUP)
          .not.toBeNull(),
      );
      // The desktop's webview for the tab, parked and still focused once the panel closes.
      const page = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const element = document.body.appendChild(document.createElement("webview"));
          element.tabIndex = 0;
          element.dataset.previewServerTab = "tab-1";
          return element;
        }),
        (element) => Effect.sync(() => element.remove()),
      );
      page.focus();
      pressMod(page, "b", { altKey: true });
      yield* step(() => expect.poll(() => document.activeElement).toBe(composerEditor()));
    }).pipe(
      Effect.provide(
        makeBrowserApp({
          url: "/local/thread-1",
          primary: {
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
          storage: {
            local: savedRightPanels({
              "local:thread-1": {
                surfaces: [{ id: "browser:tab-1", kind: "preview", resourceId: "tab-1" }],
                activeSurfaceId: "browser:tab-1",
                isOpen: true,
              },
            }),
          },
        }).pipe(Layer.merge(appHostLayer)),
      ),
    ),
);
