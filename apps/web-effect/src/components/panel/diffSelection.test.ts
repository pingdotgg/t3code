import { assert, describe, it } from "@effect/vitest";

import { appsWebPersistedState } from "./appsWebPanels.ts";
import { diffSelectionFromAppsWeb } from "./diffSelection.ts";

// As apps/web's diffPanelStore saves it (version 2), one thread per selection kind.
const state = appsWebPersistedState(
  JSON.stringify({
    state: {
      byThreadKey: {
        "env:branch": { kind: "branch", baseRef: "origin/main" },
        "env:commit": { kind: "commit", sha: "abc123", baseRef: null },
        "env:tool": { kind: "tool-call", threadId: "t", itemId: "item-1", revision: "r" },
        "env:turn": { kind: "turn", turnId: "run-1", filePath: null, revealRequestId: 0 },
        "env:junk": { kind: "newer-kind" },
      },
      branchBaseRefByThreadKey: { "env:commit": "origin/dev", "env:turn": "origin/dev" },
      gitRepositoryPathByThreadKey: { "env:branch": "/repo/packages/inner" },
    },
    version: 2,
  }),
);

describe("apps/web's Diff selection", () => {
  it("becomes this panel's scope, base and repository", () => {
    assert.deepStrictEqual(diffSelectionFromAppsWeb(state, "env:branch"), {
      scope: "branch",
      baseRef: "origin/main",
      gitRepository: "/repo/packages/inner",
    });
    assert.deepStrictEqual(diffSelectionFromAppsWeb(state, "env:commit"), {
      scope: "commit:abc123",
      baseRef: "origin/dev",
      gitRepository: null,
    });
    assert.deepStrictEqual(diffSelectionFromAppsWeb(state, "env:tool"), {
      scope: "tool-call:item-1",
      baseRef: "",
      gitRepository: null,
    });
  });

  it("a turn is kept by its run, for the panel to place; an unreadable selection brings nothing", () => {
    assert.deepStrictEqual(diffSelectionFromAppsWeb(state, "env:turn"), {
      scope: "run:run-1",
      baseRef: "origin/dev",
      gitRepository: null,
    });
    assert.isNull(diffSelectionFromAppsWeb(state, "env:junk"));
    assert.isNull(diffSelectionFromAppsWeb(state, "env:none"));
    assert.isNull(diffSelectionFromAppsWeb(null, "env:branch"));
  });
});
