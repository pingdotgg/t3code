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
import { makeBrowserApp, PlayServers } from "../../../testkit/PlayApp.ts";
import { project } from "../../../testkit/FakeServer.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";

const widthKey = `t3code:preview-panel-width:${scopedThreadKey({
  environmentId: LOCAL_ENVIRONMENT_ID,
  threadId: ThreadId.make("thread-1"),
})}`;

/** A page with no right panel open, as each test leaves it: the panel's store is apps/web's. */
const closedPanels = {
  "t3code:right-panel-state:v2": JSON.stringify({
    state: { byThreadKey: {}, threadPanelVisibilityByThreadKey: {} },
    version: 17,
  }),
  "t3code:client-settings:v1": `{"panelAnimationDurationMs":0}`,
};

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
            local: { ...closedPanels, [widthKey]: "1000" },
          },
        }).pipe(Layer.merge(appHostLayer)),
      ),
    ),
);

it.live(
  "a drag of the right panel's edge survives the thread's project arriving, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* step(() => page.viewport(1800, 900));
      const server = (yield* PlayServers).primary;
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
      // The shell lists the thread but not yet its project, so the panel opens with no workspace.
      yield* step(async () => {
        await poll(() =>
          document.querySelector('button[aria-label^="Toggle right panel"]'),
        ).not.toBeNull();
        document.querySelector<HTMLElement>('button[aria-label^="Toggle right panel"]')!.click();
        // Measured: the app has capped the handle to the row the panel shares with the chat.
        await poll(() => panelWidth() > 0 && shownByApp() === panelWidth()).toBe(true);
        await poll(() => Number(handle()?.getAttribute("aria-valuemax")) <= rowWidth()).toBe(true);
      });
      expect(document.title).not.toContain("codething-mvp");
      const start = panelWidth();
      const held = handle()!;
      const box = held.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      yield* step(async () => {
        await commands.movePointer(x, y, 1);
        await commands.holdPointer();
        await commands.movePointer(x - 100, y, 5);
        await poll(() => panelWidth()).toBe(start + 100);
      });
      yield* Effect.sync(() => server.shell.setProject(project({ id: "proj-1" })));
      yield* step(async () => {
        await poll(() => document.title).toContain("codething-mvp");
        await commands.movePointer(x - 200, y, 5);
        await commands.releasePointer();
        await poll(() => panelWidth()).toBe(start + 200);
      });
      expect(handle()).toBe(held);
      expect(JSON.parse(localStorage.getItem(widthKey) ?? "null")).toBe(start + 200);
    }).pipe(
      Effect.provide(
        makeBrowserApp({
          url: "/local/thread-1",
          primary: { shell: { projects: [] } },
          storage: { local: closedPanels },
        }).pipe(Layer.merge(appHostLayer)),
      ),
    ),
);

it.live("a press on the right panel's edge as the panel appears starts a drag, as apps/web", () =>
  Effect.gen(function* () {
    yield* step(() => page.viewport(1800, 900));
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
    const toggle = () =>
      document.querySelector<HTMLElement>('button[aria-label^="Toggle right panel"]');
    yield* step(() => poll(toggle).not.toBeNull());
    // The press lands as the handle is added to the page, before the panel has painted.
    const pressed = yield* step(
      () =>
        new Promise<{ readonly x: number; readonly start: number }>((resolve) => {
          const observer = new MutationObserver(() => {
            const edge = handle();
            if (edge === null) return;
            observer.disconnect();
            const box = edge.getBoundingClientRect();
            const x = box.left + box.width / 2;
            const at = { pointerId: 1, pointerType: "mouse", bubbles: true, clientY: box.top };
            edge.dispatchEvent(
              new PointerEvent("pointerdown", { ...at, button: 0, cancelable: true, clientX: x }),
            );
            resolve({ x, start: Math.round(edge.parentElement!.getBoundingClientRect().width) });
          });
          observer.observe(document.body, { childList: true, subtree: true });
          toggle()!.click();
        }),
    );
    const edge = handle()!;
    const at = { pointerId: 1, pointerType: "mouse", bubbles: true, clientY: 0, buttons: 1 };
    edge.dispatchEvent(new PointerEvent("pointermove", { ...at, clientX: pressed.x - 100 }));
    edge.dispatchEvent(new PointerEvent("pointerup", { ...at, clientX: pressed.x - 100 }));
    yield* step(() =>
      poll(() => JSON.parse(localStorage.getItem(widthKey) ?? "null")).toBe(pressed.start + 100),
    );
    expect(panelWidth()).toBe(pressed.start + 100);
  }).pipe(
    Effect.provide(
      makeBrowserApp({ url: "/local/thread-1", storage: { local: closedPanels } }).pipe(
        Layer.merge(appHostLayer),
      ),
    ),
  ),
);
