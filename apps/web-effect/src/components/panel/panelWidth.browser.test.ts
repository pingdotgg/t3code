import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { commands, page } from "vite-plus/test/browser";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

import { AppNoDeps, appHostLayer } from "../App.ts";
import { AppRoute } from "../../routes.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";

const widthKey = `t3code:preview-panel-width:${scopedThreadKey({
  environmentId: LOCAL_ENVIRONMENT_ID,
  threadId: ThreadId.make("thread-1"),
})}`;

const poll = <A>(read: () => A) => expect.poll(read, { timeout: 30_000 });
const step = <A>(run: () => Promise<A>) => Effect.promise(run);

const panel = () => document.querySelector<HTMLElement>("[data-layout-panel]");
const panelWidth = () => Math.round(panel()?.getBoundingClientRect().width ?? 0);
const handle = () =>
  document.querySelector<HTMLElement>('[role="separator"][aria-label="Resize workspace panel"]');
/** The width the app last rendered, as opposed to one the browser's CSS caps alone. */
const shownByApp = () => Number(handle()?.getAttribute("aria-valuenow"));
/** The thread row the panel shares with the chat. */
const rowWidth = () => {
  let row = panel()?.parentElement ?? null;
  while (row !== null && getComputedStyle(row).display === "contents") row = row.parentElement;
  return Math.floor(row?.getBoundingClientRect().width ?? 0);
};

it.live(
  "the right panel leaves the chat its room, a drag may take it, and a narrowed width stays as the window grows, as apps/web (#67956)",
  () =>
    Effect.gen(function* () {
      yield* step(() => page.viewport(1800, 900));
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
      yield* step(async () => {
        // The panel is keyed by the thread's workspace: opened before the project loads, it would
        // mount again under the drag once the workspace is known.
        await poll(() => document.title).toContain("codething-mvp");
        await poll(() =>
          document.querySelector('button[aria-label^="Toggle right panel"]'),
        ).not.toBeNull();
        document.querySelector<HTMLElement>('button[aria-label^="Toggle right panel"]')!.click();
        // The saved 1000px would leave the chat less than 640px.
        await poll(() => rowWidth() - panelWidth()).toBe(640);
      });
      expect(panelWidth()).toBeLessThan(1000);

      // A drag far into the chat stops where the chat keeps 360px, saved past the soft cap.
      const softCap = panelWidth();
      yield* step(async () => {
        const box = handle()!.getBoundingClientRect();
        const y = box.top + box.height / 2;
        await commands.dragPointer({ x: box.left + box.width / 2, y }, { x: 10, y }, 10);
        await poll(() => rowWidth() - panelWidth()).toBe(360);
      });
      const dragged = panelWidth();
      expect(JSON.parse(localStorage.getItem(widthKey) ?? "null")).toEqual({
        width: dragged,
        overshoot: dragged - softCap,
      });

      // Narrower, the width is capped again; wider, that width stays instead of the dragged one.
      yield* step(async () => {
        await page.viewport(1400, 900);
        // The window's 70vw cap narrows the panel before the app has measured the smaller row.
        await poll(() => shownByApp() === panelWidth() && panelWidth() < dragged).toBe(true);
      });
      const narrowed = panelWidth();
      const narrowRow = rowWidth();
      yield* step(async () => {
        await page.viewport(1800, 900);
        await poll(() => rowWidth()).toBeGreaterThan(narrowRow);
        await poll(
          () => (JSON.parse(localStorage.getItem(widthKey) ?? "null") as { width: number }).width,
        ).toBe(narrowed);
      });
      expect(panelWidth()).toBe(narrowed);
    }).pipe(
      Effect.provide(
        makeBrowserApp({
          url: "/local/thread-1",
          storage: {
            local: {
              "t3code:client-settings:v1": `{"panelAnimationDurationMs":0}`,
              [widthKey]: "1000",
            },
          },
        }).pipe(Layer.merge(appHostLayer)),
      ),
    ),
);
