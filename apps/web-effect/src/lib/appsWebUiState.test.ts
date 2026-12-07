import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { lastMergeMethodStore } from "../components/pullRequest/PullRequestDetailHeader.ts";
import { defaultEndpointKey } from "../components/settings/connections/pairingShare.ts";

/** Runs `body` with `entries` in localStorage, as apps/web left them on this origin. */
const withStorage = (entries: ReadonlyArray<readonly [string, string]>, body: () => void) => {
  const values = new Map(entries);
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => values.get(key) ?? null } });
  try {
    body();
  } finally {
    vi.unstubAllGlobals();
  }
};

// As apps/web's uiStateStore persistState writes it.
const uiState = JSON.stringify({
  projectExpandedById: {},
  projectOrder: [],
  threadLastVisitedAtById: {},
  defaultAdvertisedEndpointKey: "tailscale:magicdns:https",
  sidebarProjectScopeKeys: [],
  sidebarProjectScopeKey: null,
  pullRequestMergeMethod: "squash",
});

describe("apps/web's UI state", () => {
  it("gives the last merge method and the default endpoint until this app saves its own", () => {
    withStorage([["t3code:ui-state:v1", uiState]], () => {
      assert.strictEqual(lastMergeMethodStore.readOr("merge"), "squash");
      assert.strictEqual(defaultEndpointKey.readOr(null), "tailscale:magicdns:https");
    });
    withStorage(
      [
        ["t3code:ui-state:v1", uiState],
        ["t3code.pullRequestMergeMethod", "rebase"],
        ["t3code:default-advertised-endpoint:v1", "null"],
      ],
      () => {
        assert.strictEqual(lastMergeMethodStore.readOr("merge"), "rebase");
        assert.isNull(defaultEndpointKey.readOr("unset"));
      },
    );
  });

  it("is read from the renderer-state file an older apps/web left, and ignores junk", () => {
    withStorage(
      [["t3code:renderer-state:v8", JSON.stringify({ pullRequestMergeMethod: "rebase" })]],
      () => assert.strictEqual(lastMergeMethodStore.readOr("merge"), "rebase"),
    );
    withStorage(
      [["t3code:ui-state:v1", JSON.stringify({ pullRequestMergeMethod: "octopus" })]],
      () => assert.strictEqual(lastMergeMethodStore.readOr("merge"), "merge"),
    );
  });
});
