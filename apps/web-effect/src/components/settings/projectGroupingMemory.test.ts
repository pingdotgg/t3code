import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { lastEnabledGroupingMode, rememberEnabledGrouping } from "./projectGroupingMemory.ts";

const withStored = (value: string | null, body: () => void) => {
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) =>
        key === "t3code:last-enabled-project-grouping-mode" ? value : null,
    },
  });
  try {
    body();
  } finally {
    vi.unstubAllGlobals();
  }
};

describe("the Project grouping switch's memory", () => {
  it("turns back on the grouping apps/web last had on, as its raw value", () => {
    withStored("repository_path", () =>
      assert.strictEqual(lastEnabledGroupingMode(), "repository_path"),
    );
    withStored("separate", () => assert.strictEqual(lastEnabledGroupingMode(), "repository"));
    withStored(null, () => assert.strictEqual(lastEnabledGroupingMode(), "repository"));
  });

  it("remembers an enabled grouping in apps/web's key and shape, never Separate", () => {
    assert.deepStrictEqual(
      rememberEnabledGrouping({ sidebarProjectGroupingMode: "repository_path" }).map(
        (command) => command.args,
      ),
      [{ key: "t3code:last-enabled-project-grouping-mode", value: "repository_path" }],
    );
    assert.deepStrictEqual(rememberEnabledGrouping({ sidebarProjectGroupingMode: "separate" }), []);
    assert.deepStrictEqual(rememberEnabledGrouping({ timestampFormat: "24-hour" }), []);
  });
});
