import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";
import { AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { usagePreferences } from "../../domain/usage/usageModel.ts";
import { issueListPreferencesStore } from "../issue/issueListPreferences.ts";
import { commentFilterStore } from "../pullRequest/conversationItems.ts";
import { pullRequestListPreferencesStore } from "../pullRequest/pullRequestListPreferences.ts";
import {
  StoredSettledShelf,
  StoredSnoozedShelf,
  StoredWorkingShelf,
} from "../sidebar/sidebarStored.ts";

// Layout and view choices this app keeps under apps/web's own keys, in the text apps/web writes
// (its useLocalStorage JSON-encodes through the same Schemas): they must read back unchanged.
const appsWebValues = new Map([
  ["t3code:sidebar:settled-expanded", "true"],
  ["t3code:sidebar:snoozed-expanded", "false"],
  ["t3code:sidebar:working-expanded", "true"],
  ["t3code:pull-request-comment-filter:v1", JSON.stringify({ bots: true, resolved: false })],
  [
    "t3code:usage-page-preferences:v1",
    JSON.stringify({ metric: "tokens", windowDays: 7, hiddenProviders: ["codex"] }),
  ],
  [
    "t3.pullRequests.preferences",
    JSON.stringify({ involvement: "reviewing", state: "open", sort: "newest", labels: ["bug"] }),
  ],
  [
    "t3.issues.preferences",
    JSON.stringify({ who: "assigned", status: "open", hideProjects: [["env-1", "project-1"]] }),
  ],
]);

describe("stores sharing apps/web's keys", () => {
  it("read what apps/web saved", () => {
    vi.stubGlobal("window", {
      localStorage: {
        get length() {
          return appsWebValues.size;
        },
        key: () => null,
        getItem: (key: string) => appsWebValues.get(key) ?? null,
        setItem: () => undefined,
        removeItem: () => undefined,
        clear: () => undefined,
      },
    });
    try {
      const registry = AtomRegistry.make();
      assert.isTrue(registry.get(StoredSettledShelf.atom));
      assert.isFalse(registry.get(StoredSnoozedShelf.atom));
      assert.isTrue(registry.get(StoredWorkingShelf.atom));
      assert.deepStrictEqual(Option.getOrNull(commentFilterStore.read()), {
        bots: true,
        resolved: false,
      });
      assert.deepStrictEqual(Option.getOrNull(usagePreferences.read()), {
        metric: "tokens",
        windowDays: 7,
        hiddenProviders: ["codex"],
      });
      assert.deepStrictEqual(Option.getOrNull(pullRequestListPreferencesStore.read()), {
        involvement: "reviewing",
        state: "open",
        sort: "newest",
        labels: ["bug"],
      });
      assert.deepStrictEqual<unknown>(Option.getOrNull(issueListPreferencesStore.read()), {
        who: "assigned",
        status: "open",
        hideProjects: [["env-1", "project-1"]],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
