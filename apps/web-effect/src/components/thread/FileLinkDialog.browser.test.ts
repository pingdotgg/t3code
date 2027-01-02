import { AuthFilesystemWriteScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect as expectElement } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { AppNoDeps, appHostLayer } from "../App.ts";
import { AppRoute } from "../../routes.ts";
import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";
import { thread } from "../../../testkit/FakeServer.ts";
import * as Turns from "../../../testkit/fixtures/Turns.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";

const THREAD = "thread-1";
const { thread: _clampThread, ...clampTurn } = Turns.projection;
const items = clampTurn.visibleTurnItems.map((row) =>
  row.sourceItemId === "answer-1"
    ? {
        ...row,
        item: {
          ...row.item,
          text: "Added a needle to [math.ts](/workspace/codething-mvp/src/math.ts) and [logo.png](/workspace/codething-mvp/logo.png).",
        } as typeof row.item,
      }
    : row,
);

const layerFor = (options: { readonly readOnly: boolean }) =>
  makeBrowserApp({
    url: `/local/${THREAD}`,
    primary: {
      // A session without write access sees every file read-only, as on a read-only connection.
      ...(options.readOnly
        ? {
            transport: (host: FakeHost) =>
              host.setSessionOverride({
                authenticated: true,
                permissions: AuthStandardClientScopes.filter(
                  (scope) => scope !== AuthFilesystemWriteScope,
                ),
              }),
          }
        : {}),
      serverConfig: { threadFind: true },
      shell: { threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })] },
      threads: {
        timelines: {
          [THREAD]: {
            projection: {
              ...clampTurn,
              runs: [Turns.run("run-1", 1, "completed", "msg-user")],
              visibleTurnItems: items,
              turnItems: items.map((row) => row.item),
            },
          },
        },
      },
      workspace: {
        // A chat link to a file in the thread's folder reads it by its path in that folder.
        files: {
          "src/math.ts": "export const needle = 1;\nexport const hay = 2;\n",
          "logo.png": "\u0089PNG",
        },
      },
    },
  }).pipe(Layer.merge(appHostLayer));
const layer = layerFor({ readOnly: false });

const poll = <A>(read: () => A, timeout = 20_000) => expectElement.poll(read, { timeout });
const step = <A>(run: () => Promise<A>) => Effect.promise(run);

const dialog = () => document.querySelector<HTMLElement>('[data-slot="dialog-popup"]');
const viewer = () => dialog()?.querySelector("diffs-container") ?? null;
const searchPanel = () => viewer()?.shadowRoot?.querySelector("[data-search-panel]") ?? null;
const findInThread = () => document.querySelector('[aria-label="Find in thread"]');
const link = (name: string) =>
  [...document.querySelectorAll("a")].find((a) => a.textContent === name) ?? null;
const mountApp = Effect.gen(function* () {
  const container = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement("div"))),
    (container) => Effect.sync(() => container.remove()),
  );
  yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
});
const findInput = () => {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active instanceof HTMLInputElement ? active : null;
};

it.live(
  "Ctrl+F in a file opened from the chat searches that file, and Escape closes the search before the file, as apps/web (#63893)",
  () =>
    Effect.gen(function* () {
      yield* mountApp;
      yield* step(() => poll(() => link("math.ts")).not.toBeNull());
      link("math.ts")!.click();
      yield* step(() =>
        poll(
          () => viewer()?.shadowRoot?.querySelector("[data-content][contenteditable]")?.textContent,
        ).toContain("needle"),
      );

      // Escape in the code lets go of it and leaves the file open, with focus on the dialog.
      const code = () => viewer()?.shadowRoot?.querySelector<HTMLElement>("[data-line]") ?? null;
      yield* step(() => userEvent.click(code()!));
      yield* step(() => poll(() => viewer()?.shadowRoot?.activeElement ?? null).not.toBeNull());
      yield* step(() => userEvent.keyboard("{Escape}"));
      expect(document.activeElement).toBe(dialog());

      // Focus is on the dialog, not in the code: the Find key still opens the code's search.
      yield* step(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
      yield* step(() => poll(findInput).not.toBeNull());
      expect(searchPanel()).not.toBeNull();
      expect(findInThread()).toBeNull();
      yield* step(() => userEvent.keyboard("needle"));
      yield* step(() =>
        poll(() => Array.from(CSS.highlights.get("diffs-search-current") ?? [], String)).toEqual([
          "needle",
        ]),
      );

      // Escape in the search closes the search, and the file stays open.
      yield* step(() => userEvent.keyboard("{Escape}"));
      yield* step(() => poll(searchPanel).toBeNull());
      expect(dialog()).not.toBeNull();

      // The next Escape closes the file, and the Find key is the thread's again.
      yield* step(() => userEvent.keyboard("{Escape}"));
      yield* step(() => poll(dialog).toBeNull());
      yield* step(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
      yield* step(() => poll(() => findInThread()).not.toBeNull());
    }).pipe(Effect.provide(layer)),
);

it.live(
  "the Find key in a file dialog with no code to search is not the thread's behind it, as apps/web (#63893)",
  () =>
    Effect.gen(function* () {
      yield* mountApp;
      yield* step(() => poll(() => link("logo.png")).not.toBeNull());
      link("logo.png")!.click();
      yield* step(() => poll(() => dialog()?.contains(document.activeElement)).toBe(true));
      yield* step(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
      // Thread find opens in the same task as the key press.
      expect(findInThread()).toBeNull();
      yield* step(() => userEvent.keyboard("{Escape}"));
      yield* step(() => poll(dialog).toBeNull());
    }).pipe(Effect.provide(layer)),
);

it.live(
  "Ctrl+F in a read-only file opened from the chat searches that file, and a selection offers Quote, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* mountApp;
      yield* step(() => poll(() => link("math.ts")).not.toBeNull());
      link("math.ts")!.click();
      const line = (n: number) =>
        viewer()?.shadowRoot?.querySelector<HTMLElement>(`[data-content] [data-line="${n}"]`) ??
        null;
      yield* step(() => poll(() => line(1)?.textContent).toContain("needle"));
      yield* step(() => poll(() => line(1)?.textContent).toContain("needle"));
      // Once write access is known to be missing, nothing in it is editable.
      yield* step(() =>
        poll(() => viewer()?.shadowRoot?.querySelector("[contenteditable]") ?? null).toBeNull(),
      );
      yield* step(() => poll(() => line(1)?.textContent).toContain("needle"));

      // apps/web's CodeView find: the Find key anywhere in the dialog opens the file's search.
      // The dialog takes focus a frame after it opens, and only keys inside it reach the file.
      yield* step(() => poll(() => dialog()?.contains(document.activeElement)).toBe(true));
      yield* step(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
      yield* step(() => poll(findInput).not.toBeNull());
      expect(findInThread()).toBeNull();
      yield* step(() => userEvent.keyboard("hay"));
      yield* step(() =>
        poll(() => Array.from(CSS.highlights.get("diffs-search-current") ?? [], String)).toEqual([
          "hay",
        ]),
      );
      yield* step(() => userEvent.keyboard("{Escape}"));
      yield* step(() => poll(findInput).toBeNull());
      expect(dialog()).not.toBeNull();

      // A selection offers Quote, and no Comment, as apps/web's read-only source.
      yield* step(() => userEvent.tripleClick(line(2)!));
      const quote = () => document.querySelector('[aria-label="Quote selection in composer"]');
      yield* step(() => poll(quote).not.toBeNull());
      expect(document.querySelector('[aria-label="Comment on selection"]')).toBeNull();
      (quote() as HTMLElement).click();
      yield* step(() => poll(dialog).toBeNull());
      // The quote waits in the composer as the second line of the file.
      yield* step(() => poll(() => document.body.textContent).toContain("math.ts L2"));
    }).pipe(Effect.provide(layerFor({ readOnly: true }))),
);
