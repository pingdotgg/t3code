import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect as expectElement } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { AppNoDeps, appHostLayer } from "../App.ts";
import { AppRoute } from "../../routes.ts";
import { thread } from "../../../testkit/FakeServer.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";
import { savedRightPanels } from "../../../testkit/fixtures/RightPanel.ts";

const LINES = 80;
const lines = Array.from(
  { length: LINES },
  (_, index) => `export const line${index + 1} = ${index};`,
);
const files = Array.from({ length: 12 }, (_, index) => ({
  path: `src/f${index}.ts`,
  hunks: `@@ -0,0 +1,${LINES} @@\n${lines.map((line) => `+${line}\n`).join("")}`,
}));

const poll = <A>(read: () => A) => expectElement.poll(read, { timeout: 20_000 });

const row = (path: string, line: number) =>
  document
    .querySelector(`[aria-label="${path}"] diffs-container`)
    ?.shadowRoot?.querySelector<HTMLElement>(`[data-code] [data-line="${line}"]`) ?? null;

it.live(
  "copies a Diff panel selection after its whole file has scrolled away, as apps/web (#64690)",
  () =>
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      container.style.height = "600px";
      yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
      yield* Effect.promise(() =>
        poll(() => document.querySelector('[aria-label="New thread"]')).not.toBeNull(),
      );
      const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
      yield* Effect.promise(() => userEvent.keyboard(`{${mod}>}{Alt>}b{/Alt}{/${mod}}`));
      const diffSurface = () =>
        document.querySelector<HTMLElement>('button[aria-keyshortcuts="D"]');
      yield* Effect.promise(() => poll(diffSurface).not.toBeNull());
      yield* Effect.promise(() => userEvent.click(diffSurface()!));
      yield* Effect.promise(() => poll(() => row("src/f0.ts", 6) !== null).toBe(true));
      // From the end of line 1: the gutter's comment button covers the start of a row.
      yield* Effect.promise(() =>
        userEvent.dragAndDrop(row("src/f0.ts", 1)!, row("src/f0.ts", 6)!, {
          sourcePosition: { x: 400, y: 8 },
          targetPosition: { x: 400, y: 8 },
        }),
      );
      const scroller = document.querySelector<HTMLElement>("[data-diff-scroll]")!;
      yield* Effect.promise(() =>
        poll(() => {
          // In one jump, as End: every drawn file unmounts before the next ones mount.
          scroller.scrollTop = scroller.scrollHeight;
          return document.querySelector('[aria-label="src/f0.ts"]');
        }).toBeNull(),
      );

      const clipboardData = new DataTransfer();
      (document.activeElement ?? document.body).dispatchEvent(
        new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }),
      );
      expect(clipboardData.getData("text/plain")).toBe(`\n${lines.slice(1, 6).join("\n")}`);
    }).pipe(
      Effect.provide(
        makeBrowserApp({
          url: "/local/thread-1",
          storage: { local: { "t3code:client-settings:v1": `{"diffFilesCollapsed":false}` } },
          primary: {
            shell: {
              threads: [
                thread({
                  id: "thread-1",
                  projectId: "proj-1",
                  title: "Try Effect UI",
                  updatedAt: DateTime.makeUnsafe("2026-01-01T03:00:00.000Z"),
                }),
              ],
            },
            review: { branch: { files } },
          },
        }),
      ),
    ),
);

/** How far `path`'s added line sits below the sticky file header; null while it is not drawn. */
const belowHeader = (path: string, line: number) => {
  const list = document.querySelector<HTMLElement>("[data-diff-scroll]");
  const shown = row(path, line);
  if (list === null || shown === null) return null;
  return Math.round(shown.getBoundingClientRect().top - list.getBoundingClientRect().top - 32);
};

const openThread = (title: string) =>
  Effect.promise(async () => {
    const sidebarRow = () =>
      document.querySelector<HTMLElement>(`[data-sidebar-row][aria-label^="${title},"]`);
    await poll(sidebarRow).not.toBeNull();
    await userEvent.click(sidebarRow()!);
  });

// Wrapped lines: the files draw taller than their line counts estimate, so only line 37's own
// row, not the saved offset, finds it once they draw.
const wrapped = (path: string) => ({
  path,
  hunks: `@@ -0,0 +1,${LINES} @@\n${lines.map((line) => `+${line} // ${"wraps ".repeat(30)}\n`).join("")}`,
});

it.live("the Diff comes back to the line it left in its scope, as apps/web (#65788)", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    container.style.cssText = "height: 700px; width: 1400px; display: flex;";
    yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
    const list = () => document.querySelector<HTMLElement>("[data-diff-scroll]");
    yield* Effect.promise(() =>
      poll(() => {
        const offset = belowHeader("src/f1.ts", 36);
        const file = document.querySelector('[aria-label="src/f1.ts"]');
        const scroller = list();
        // A file draws its lines only once it nears the viewport, a frame or more later;
        // scrolling on past it before then would leave it undrawn.
        if (scroller !== null) {
          scroller.scrollTop +=
            offset ??
            (file === null
              ? 300
              : file.getBoundingClientRect().top - scroller.getBoundingClientRect().top);
        }
        return offset;
      }).toBe(0),
    );
    // One row down, then the thread is left in the frame its scroll reports in, well before the
    // scroll settles: only the list's unmount can save line 37.
    const leaving = () =>
      document.querySelector<HTMLElement>('[data-sidebar-row][aria-label^="Port the sidebar,"]');
    yield* Effect.promise(() => poll(leaving).not.toBeNull());
    yield* Effect.promise(async () => {
      list()!.scrollTop += belowHeader("src/f1.ts", 37)!;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      leaving()!.click();
    });
    yield* Effect.promise(() =>
      poll(() => document.querySelector('[aria-label="src/f1.ts"]')).toBeNull(),
    );
    yield* openThread("Try Effect UI");
    yield* Effect.promise(() => poll(() => belowHeader("src/f1.ts", 37)).toBe(0));
  }).pipe(
    Effect.provide(
      makeBrowserApp({
        url: "/local/thread-1",
        primary: {
          shell: {
            threads: [
              thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" }),
              thread({ id: "thread-2", projectId: "proj-1", title: "Port the sidebar" }),
            ],
          },
          review: { branch: { files: ["src/f0.ts", "src/f1.ts", "src/f2.ts"].map(wrapped) } },
        },
        storage: {
          local: {
            "t3code:client-settings:v1": `{"diffFilesCollapsed":false,"wordWrap":true}`,
            ...savedRightPanels({
              "local:thread-1": {
                surfaces: [{ id: "diff", kind: "diff" }],
                activeSurfaceId: "diff",
                isOpen: true,
              },
            }),
          },
        },
      }).pipe(Layer.merge(appHostLayer)),
    ),
  ),
);

it.live("the Diff comes back to the line it left after a scope change, as apps/web (#67408)", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    container.style.cssText = "height: 700px; width: 1400px; display: flex;";
    yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
    const list = () => document.querySelector<HTMLElement>("[data-diff-scroll]");
    const scopeButton = () =>
      document.querySelector<HTMLElement>('button[aria-label^="Diff scope:"]');
    const item = (label: string) =>
      [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(
        (element) => element.textContent?.trim() === label,
      ) ?? null;
    const open = (label: string) =>
      Effect.promise(async () => {
        await poll(scopeButton).not.toBeNull();
        scopeButton()!.click();
        await poll(() => item(label)).not.toBeNull();
      });
    const pick = (label: string, shows: string) =>
      Effect.gen(function* () {
        yield* open(label);
        yield* Effect.sync(() => item(label)!.click());
        yield* Effect.promise(() =>
          poll(() => document.querySelector(`[aria-label="${shows}"]`)).not.toBeNull(),
        );
      });
    // Both scopes loaded once, so switching between them draws no loading state.
    yield* pick("Uncommitted", "src/other.ts");
    yield* pick("Changes", "src/f0.ts");
    yield* Effect.promise(() =>
      poll(() => {
        const offset = belowHeader("src/f1.ts", 36);
        const file = document.querySelector('[aria-label="src/f1.ts"]');
        const scroller = list();
        if (scroller !== null) {
          scroller.scrollTop +=
            offset ??
            (file === null
              ? 300
              : file.getBoundingClientRect().top - scroller.getBoundingClientRect().top);
        }
        return offset;
      }).toBe(0),
    );
    // One row down, then another scope in the frame the scroll reports in, well before it
    // settles: the list stays mounted, so only the scope change can save line 37.
    yield* open("Uncommitted");
    yield* Effect.promise(async () => {
      list()!.scrollTop += belowHeader("src/f1.ts", 37)!;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      item("Uncommitted")!.click();
    });
    yield* Effect.promise(() =>
      poll(() => document.querySelector('[aria-label="src/f1.ts"]')).toBeNull(),
    );
    yield* open("Changes");
    yield* Effect.sync(() => item("Changes")!.click());
    yield* Effect.promise(() => poll(() => belowHeader("src/f1.ts", 37)).toBe(0));
  }).pipe(
    Effect.provide(
      makeBrowserApp({
        url: "/local/thread-1",
        primary: {
          shell: {
            threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
          },
          review: {
            branch: { files: ["src/f0.ts", "src/f1.ts", "src/f2.ts"].map(wrapped) },
            workingTree: { files: [wrapped("src/other.ts")] },
          },
        },
        storage: {
          local: {
            "t3code:client-settings:v1": `{"diffFilesCollapsed":false,"wordWrap":true}`,
            ...savedRightPanels({
              "local:thread-1": {
                surfaces: [{ id: "diff", kind: "diff" }],
                activeSurfaceId: "diff",
                isOpen: true,
              },
            }),
          },
        },
      }).pipe(Layer.merge(appHostLayer)),
    ),
  ),
);
