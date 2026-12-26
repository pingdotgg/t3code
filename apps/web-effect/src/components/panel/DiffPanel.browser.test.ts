import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect as expectElement } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { AppNoDeps } from "../App.ts";
import { AppRoute } from "../../routes.ts";
import { thread } from "../../../testkit/FakeServer.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";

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
          scroller.scrollTop += 2000;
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
