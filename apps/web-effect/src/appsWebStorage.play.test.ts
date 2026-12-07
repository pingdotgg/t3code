import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { AppRoute } from "./routes.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

/**
 * Loads the app's modules with `entries` in localStorage, as apps/web left them on this origin.
 * The stores read storage once, when their module loads; the rest of the test runs without it,
 * as the unit tests do.
 */
const loadAppWith = (entries: ReadonlyArray<readonly [string, string]>) =>
  Effect.promise(async () => {
    const values = new Map(entries);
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
    try {
      await import("./components/panel/closedViews.ts");
    } finally {
      vi.unstubAllGlobals();
    }
    const { AppNoDeps } = await import("./components/App.ts");
    return { AppNoDeps, values };
  });

it.effect("Reopen Closed Tab brings back a tab closed in apps/web", () =>
  Effect.gen(function* () {
    const { AppNoDeps, values } = yield* loadAppWith([
      [
        "t3code:closed-views:v2",
        JSON.stringify({
          state: {
            entries: [
              {
                id: "closed-readme",
                kind: "panel-tab",
                threadRef: { environmentId: "local", threadId: "thread-1" },
                surface: {
                  id: "file:README.md",
                  kind: "file",
                  relativePath: "README.md",
                  revealLine: null,
                  revealRequestId: 1,
                },
              },
            ],
          },
          version: 3,
        }),
      ],
    ]);
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const readme = HtmlLocator.role("tab", { name: /README\.md/ });

    yield* router.push(AppRoute.Usage());
    yield* play.press("t", { meta: true, shift: true });
    yield* play.expect(readme).toExist();
    assert.strictEqual(router.location().url, "/local/thread-1");
    // Saved as this app's; apps/web's own list stays for a user who goes back to it.
    assert.include(values.get("t3code:web-effect:closed-views:v1"), "file:README.md");
    assert.include(values.get("t3code:closed-views:v2"), "closed-readme");
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/" }))),
);
