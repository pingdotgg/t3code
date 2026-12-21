import { describe, expect, it } from "@effect/vitest";

import { parseGoalCommand } from "./orchestrationV2.ts";

describe("parseGoalCommand", () => {
  it("shows the goal for /goal edit followed by text instead of replacing it", () => {
    expect(parseGoalCommand({ text: "/goal edit Add a regression test" })).toEqual({
      type: "show",
    });
    expect(parseGoalCommand({ text: "/goal EDIT\nAdd a regression test" })).toEqual({
      type: "show",
    });
  });

  it("keeps objectives that only start with edit as set", () => {
    expect(parseGoalCommand({ text: "/goal editing the README" })).toEqual({
      type: "set",
      objective: "editing the README",
    });
    expect(parseGoalCommand({ text: "/goal edit-mode cleanup" })).toEqual({
      type: "set",
      objective: "edit-mode cleanup",
    });
  });
});
