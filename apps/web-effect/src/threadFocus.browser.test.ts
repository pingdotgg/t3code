import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import { expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { page, userEvent } from "vite-plus/test/browser";

import { AppNoDeps, appHostLayer } from "./components/App.ts";
import { AppRoute } from "./routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import { makeBrowserApp } from "../testkit/PlayApp.ts";
import { savedRightPanels } from "../testkit/fixtures/RightPanel.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import * as Timeline from "../testkit/fixtures/Timeline.ts";
import { NodeId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";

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
      yield* step(() =>
        expect
          .poll(
            () => document.activeElement !== null && document.activeElement === composerEditor(),
          )
          .toBe(true),
      );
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

const SIDE = "side-1";
const PROMPT = '[data-workspace-area="composer"] [contenteditable="true"]';
const sideChatPrompt = () =>
  document.querySelector<HTMLElement>(`[data-side-chat-pane="${SIDE}"] ${PROMPT}`);
/** A click on the thread's sidebar row, which takes focus as the user's does. */
const openThread = (title: string) =>
  step(async () => {
    const row = () =>
      document.querySelector<HTMLElement>(`[data-sidebar-row][aria-label^="${title},"]`);
    await expect.poll(row, SETUP).not.toBeNull();
    await userEvent.click(row()!);
  });

it.live(
  "returning to a thread puts focus back in its side chat's composer, as apps/web (#63478)",
  () =>
    Effect.gen(function* () {
      yield* mountApp;
      // The editor replaces the prompt's host once it loads.
      yield* step(() =>
        expect
          .poll(
            () =>
              document.querySelector(
                `[data-side-chat-pane="${SIDE}"] [data-composer-prompt][data-editor-loaded]`,
              ),
            SETUP,
          )
          .not.toBeNull(),
      );
      sideChatPrompt()?.focus();
      expect(document.activeElement).toBe(sideChatPrompt());
      yield* openThread("Other thread");
      yield* step(() =>
        expect
          .poll(() => document.activeElement?.closest("[data-side-chat-pane]") ?? null)
          .toBeNull(),
      );
      yield* openThread("Timeline thread");
      yield* step(() =>
        expect
          .poll(
            () => document.activeElement !== null && document.activeElement === sideChatPrompt(),
          )
          .toBe(true),
      );
    }).pipe(
      Effect.provide(
        makeBrowserApp({
          url: "/local/thread-1",
          primary: {
            shell: {
              threads: [
                thread({ id: "thread-1", projectId: "proj-1", title: "Timeline thread" }),
                thread({ id: "thread-2", projectId: "proj-1", title: "Other thread" }),
                thread({
                  id: SIDE,
                  projectId: "proj-1",
                  title: "Side chat",
                  lineage: {
                    rootThreadId: "thread-1",
                    parentThreadId: "thread-1",
                    relationshipToParent: "fork",
                    sideChat: true,
                  },
                }),
              ],
            },
          },
          storage: {
            local: savedRightPanels({
              "local:thread-1": {
                surfaces: [{ id: `thread:${SIDE}`, kind: "thread", threadId: SIDE }],
                activeSurfaceId: `thread:${SIDE}`,
                isOpen: true,
              },
            }),
          },
        }).pipe(Layer.merge(appHostLayer)),
      ),
    ),
);

const { thread: _clampThread, ...clampTurn } = Turns.projection;

it.live(
  "a custom Cmd+E binding runs while conversation text is selected, as apps/web (#66085)",
  () =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel")),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      yield* mountApp;
      const words = () => {
        const timeline = document.querySelector('[data-thread-timeline="thread-1"]');
        if (!timeline) return undefined;
        const walker = document.createTreeWalker(timeline, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          if (walker.currentNode.textContent?.includes("clamp")) return walker.currentNode;
        }
        return undefined;
      };
      yield* step(() => expect.poll(words, SETUP).toBeDefined());
      const details = () =>
        document
          .querySelector('[aria-label="Toggle thread details panel"]')
          ?.getAttribute("aria-pressed");
      // The card opens inline once the canvas is measured, after the timeline draws.
      yield* step(() => expect.poll(details, SETUP).toBe("true"));

      yield* step(() => userEvent.dblClick(words()!.parentElement!));
      expect(document.getSelection()?.toString()).toBe("clamp");
      pressMod(document.body, "e");
      yield* step(() => expect.poll(details).toBe("false"));
    }).pipe(
      Effect.provide(
        makeBrowserApp({
          url: "/local/thread-1",
          primary: {
            serverConfig: {
              keybindings: [
                ...DEFAULT_RESOLVED_KEYBINDINGS,
                ...compileResolvedKeybindingsConfig([
                  { key: "mod+e", command: "threadPanel.toggle" },
                ]),
              ],
            },
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: { timelines: { "thread-1": { projection: clampTurn } } },
          },
        }).pipe(Layer.merge(appHostLayer)),
      ),
    ),
);

const panelOpenOnLauncher = makeBrowserApp({
  url: "/local/thread-1",
  primary: {
    shell: {
      threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Timeline thread" })],
    },
    threads: { timelines: { "thread-1": { projection: clampTurn } } },
  },
  storage: {
    local: savedRightPanels({
      "local:thread-1": { surfaces: [], activeSurfaceId: null, isOpen: true },
    }),
  },
}).pipe(Layer.merge(appHostLayer));

const rightPanel = () => document.querySelector<HTMLElement>("[data-layout-panel]");
const panelButton = () =>
  Array.from(rightPanel()?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
    (button) => !button.matches('[aria-label^="Toggle right panel"]') && button.tabIndex >= 0,
  );
const closePanelFromItsToggle = () =>
  step(() =>
    userEvent.click(
      rightPanel()!.querySelector<HTMLElement>('button[aria-label^="Toggle right panel"]')!,
    ),
  );

it.live("closing the panel returns focus to the control focus entered it from, as apps/web", () =>
  Effect.gen(function* () {
    yield* mountApp;
    const sidebarRow = () =>
      document.querySelector<HTMLElement>('[data-sidebar-row][aria-label^="Timeline thread,"]');
    yield* step(() => expect.poll(() => sidebarRow() && panelButton(), SETUP).toBeTruthy());
    sidebarRow()!.focus();
    panelButton()!.focus();
    yield* closePanelFromItsToggle();
    yield* step(() => expect.poll(() => rightPanel()?.hasAttribute("inert")).toBe(true));
    yield* step(() => expect.poll(() => document.activeElement).toBe(sidebarRow()));
  }).pipe(Effect.provide(panelOpenOnLauncher)),
);

it.live(
  "on a phone the open sidebar keeps the panel's New shortcut from opening its menu behind it, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* step(() => page.viewport(390, 800));
      yield* Effect.addFinalizer(() => step(() => page.viewport(1280, 800)));
      yield* mountApp;
      const sheet = () => document.querySelector("dialog[data-sheet]");
      yield* step(() => expect.poll(sheet, SETUP).not.toBeNull());
      const backdrop = () => document.querySelector("[data-phone-sidebar-backdrop]");
      const menu = () => document.querySelector('[data-slot="menu-popup"][data-open]');
      // A panel already open when the sidebar opens stays under it.
      pressMod(document.body, "b");
      yield* step(() => expect.poll(backdrop).not.toBeNull());
      pressMod(document.body, "t");
      yield* step(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      expect(menu()).toBeNull();
      pressMod(document.body, "b");
      yield* step(() => expect.poll(backdrop).toBeNull());
      pressMod(document.body, "t");
      yield* step(() => expect.poll(menu).not.toBeNull());
    }).pipe(
      Effect.provide(
        makeBrowserApp({
          url: "/local/thread-1",
          primary: {
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Timeline thread" })],
            },
          },
          storage: {
            local: savedRightPanels({
              "local:thread-1": {
                surfaces: [{ id: "files", kind: "files" }],
                activeSurfaceId: "files",
                isOpen: true,
              },
            }),
          },
        }).pipe(Layer.merge(appHostLayer)),
      ),
    ),
);

it.live(
  "a digit pressed while the command palette first loads leaves a question's options alone, as apps/web (#70045)",
  () =>
    Effect.gen(function* () {
      yield* mountApp;
      const sqlite = () =>
        [...document.querySelectorAll<HTMLElement>("button[aria-pressed]")].find((button) =>
          button.textContent?.startsWith("SQLite"),
        );
      yield* step(() =>
        expect.poll(() => sqlite()?.getAttribute("aria-pressed"), SETUP).toBe("false"),
      );
      (document.activeElement as HTMLElement | null)?.blur();
      pressMod(document.body, "k");
      // Before the palette's module has loaded.
      yield* step(() => userEvent.keyboard("1"));
      yield* step(() =>
        expect
          .poll(() => document.querySelector('input[placeholder^="Search commands"]'), SETUP)
          .not.toBeNull(),
      );
      expect(sqlite()?.getAttribute("aria-pressed")).toBe("false");
    }).pipe(
      Effect.provide(
        makeBrowserApp({
          url: "/local/thread-1",
          primary: {
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Asking thread" })],
            },
            threads: {
              timelines: {
                "thread-1": {
                  projection: {
                    runtimeRequests: [
                      {
                        id: RuntimeRequestId.make("req-open"),
                        nodeId: NodeId.make("node-question"),
                        providerTurnId: null,
                        nativeRequestRef: null,
                        kind: "user_input" as const,
                        status: "pending" as const,
                        responseCapability: { type: "message" as const },
                        createdAt: Timeline.at(1),
                        resolvedAt: null,
                      },
                    ],
                    visibleTurnItems: [
                      Timeline.item("thread-1", 1, {
                        id: "question-card",
                        type: "user_input_request",
                        status: "running",
                        completedAt: null,
                        requestId: RuntimeRequestId.make("req-open"),
                        questions: [
                          {
                            id: "db",
                            header: "Database",
                            question: "Which database?",
                            options: [{ label: "SQLite", description: "Local" }],
                            allowCustomAnswer: true,
                          },
                        ],
                      }),
                    ],
                  },
                },
              },
            },
          },
        }).pipe(Layer.merge(appHostLayer)),
      ),
    ),
);
