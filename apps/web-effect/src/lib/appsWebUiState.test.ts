import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { lastMergeMethodStore } from "../components/pullRequest/PullRequestDetailHeader.ts";
import { defaultEndpointKey } from "../components/settings/connections/pairingShare.ts";
import {
  parseUiState,
  readTabProjectScopeKeys,
  reorderedProjectOrder,
  UpdateUiState,
} from "./appsWebUiState.ts";

/** Runs `body` with `entries` in localStorage, as apps/web left them on this origin. */
const withStorage = (entries: ReadonlyArray<readonly [string, string]>) => {
  const values = new Map(entries);
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    },
  });
  return values;
};

// As apps/web's uiStateStore persistState writes it.
const uiState = {
  projectExpandedById: { "env:/repo": false },
  projectOrder: ["env:/repo"],
  threadLastVisitedAtById: { "env:thread": "2026-12-01T00:00:00.000Z" },
  defaultAdvertisedEndpointKey: "tailscale:magicdns:https",
  sidebarProjectScopeKeys: ["env:/repo"],
  sidebarProjectScopeKey: "env:/repo",
  sidebarExcludedEnvironmentIds: ["studio"],
  pullRequestMergeMethod: "squash",
};

describe("apps/web's UI state, shared", () => {
  it("gives the last merge method and the default endpoint apps/web saved", () => {
    withStorage([["t3code:ui-state:v1", JSON.stringify(uiState)]]);
    try {
      assert.strictEqual(lastMergeMethodStore.read(), "squash");
      assert.strictEqual(defaultEndpointKey.read(), "tailscale:magicdns:https");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reads an older renderer-state file, and a junk merge method as apps/web's default", () => {
    withStorage([
      ["t3code:renderer-state:v8", JSON.stringify({ pullRequestMergeMethod: "rebase" })],
    ]);
    try {
      assert.strictEqual(lastMergeMethodStore.read(), "rebase");
    } finally {
      vi.unstubAllGlobals();
    }
    withStorage([["t3code:ui-state:v1", JSON.stringify({ pullRequestMergeMethod: "octopus" })]]);
    try {
      assert.strictEqual(lastMergeMethodStore.read(), "merge");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reads the hidden machines, dropping blank and repeated ids, as apps/web", () => {
    const parsed = parseUiState(
      JSON.stringify({
        sidebarExcludedEnvironmentIds: ["studio", "", " ", "offline-host", "studio"],
      }),
    );
    assert.deepStrictEqual<ReadonlyArray<string>>(parsed.sidebarExcludedEnvironmentIds, [
      "studio",
      "offline-host",
    ]);
  });

  it.effect("saves as apps/web does: the whole file in its key, every other field kept", () =>
    Effect.gen(function* () {
      const values = withStorage([["t3code:renderer-state:v8", JSON.stringify(uiState)]]);
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      yield* lastMergeMethodStore.save("rebase").effect;
      yield* defaultEndpointKey.save(null).effect;
      assert.deepStrictEqual(JSON.parse(values.get("t3code:ui-state:v1") ?? ""), {
        ...uiState,
        defaultAdvertisedEndpointKey: null,
        pullRequestMergeMethod: "rebase",
      });
      // apps/web clears the older files once its own key holds their content.
      assert.isFalse(values.has("t3code:renderer-state:v8"));
    }).pipe(Effect.scoped),
  );
});

it.effect("restores each tab's own project filter after a reload, as apps/web (#64035)", () =>
  Effect.gen(function* () {
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const shared = new Map<string, string>();
    const area = (values: Map<string, string>) => ({
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    });
    const tabA = { localStorage: area(shared), sessionStorage: area(new Map()) };
    const tabB = { localStorage: area(shared), sessionStorage: area(new Map()) };
    const scopeIn = (tab: typeof tabA, keys: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        vi.stubGlobal("window", tab);
        readTabProjectScopeKeys();
        yield* UpdateUiState.make({ change: { _tag: "SetProjectScopeKeys", keys } }).effect;
      });
    const reload = (tab: typeof tabA) => {
      vi.stubGlobal("window", tab);
      return readTabProjectScopeKeys();
    };

    yield* scopeIn(tabA, ["project-a"]);
    yield* scopeIn(tabB, ["project-b"]);
    assert.deepStrictEqual(reload(tabB), ["project-b"]);
    assert.deepStrictEqual(reload(tabA), ["project-a"]);
    // A new tab starts from the filter saved last.
    assert.deepStrictEqual(
      reload({ localStorage: area(shared), sessionStorage: area(new Map()) }),
      ["project-b"],
    );
  }),
);

describe("reorderedProjectOrder", () => {
  it("moves a group, upgrades saved path keys and keeps an offline project's slot, as apps/web", () => {
    const a = ["env:a", "path:a"];
    const b = ["env:b", "path:b"];
    const c = ["env:c", "path:c"];
    assert.deepStrictEqual(
      reorderedProjectOrder(["path:a", "env:offline", "env:b"], [a, b, c], 2, 0),
      ["env:c", "env:offline", "env:a", "env:b"],
    );
    assert.deepStrictEqual(reorderedProjectOrder(["env:a"], [a, b], 1, 1), ["env:a"]);
  });
});
