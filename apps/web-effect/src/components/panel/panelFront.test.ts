import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { savePullRequestGuidePanel } from "./panelFront.ts";
import { pullRequestTab } from "./panelSurface.ts";

describe("savePullRequestGuidePanel", () => {
  it.effect("names the pull request's tab as the thread's own panel does, so one tab opens", () =>
    Effect.gen(function* () {
      const saved = new Map<string, string>();
      vi.stubGlobal("window", {
        localStorage: {
          getItem: (key: string) => saved.get(key) ?? null,
          setItem: (key: string, value: string) => void saved.set(key, value),
          removeItem: (key: string) => void saved.delete(key),
        },
      });
      // A guide ask's pull request carries no project; the draft's thread is in project-1.
      const link = { host: "github.com", repository: "pingdotgg/t3code", number: 142 };
      yield* savePullRequestGuidePanel("thread-1", link, "project-1", "env-1");
      const stored = [...saved.values()].map((raw) => JSON.parse(raw));
      vi.unstubAllGlobals();

      assert.strictEqual(stored.length, 1);
      assert.strictEqual(stored[0].activeId, pullRequestTab(link, "project-1").id);
      assert.strictEqual(stored[0].surfaces[0].id, pullRequestTab(link, "project-1").id);
      // Stopping a device finds the panel's environment.
      assert.strictEqual(stored[0].environmentId, "env-1");
    }),
  );
});
