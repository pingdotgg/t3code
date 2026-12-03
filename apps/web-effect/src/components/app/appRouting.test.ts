import { assert, describe, it } from "@effect/vitest";

import { windowTitle } from "./appRouting.ts";

describe("windowTitle", () => {
  const base = { appName: "T3 Code", projectTitle: "acme", threadTitle: "Fix login" };

  it("names the project and thread, with the app only in a browser tab, as apps/web", () => {
    assert.strictEqual(windowTitle({ ...base, desktop: false }), "acme / Fix login - T3 Code");
    assert.strictEqual(windowTitle({ ...base, desktop: true }), "acme / Fix login");
    assert.strictEqual(windowTitle({ ...base, threadTitle: null, desktop: true }), "T3 Code");
  });

  it("leads with the thread's status, then thread, then project, for a screen reader", () => {
    assert.strictEqual(
      windowTitle({ ...base, screenReader: { threadStatus: "Working" }, desktop: false }),
      "Working: Fix login - acme - T3 Code",
    );
    assert.strictEqual(
      windowTitle({ ...base, screenReader: { threadStatus: null }, desktop: true }),
      "Fix login - acme",
    );
  });
});
