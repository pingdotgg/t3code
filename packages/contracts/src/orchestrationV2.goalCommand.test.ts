import { describe, expect, it } from "@effect/vitest";

import { parseGoalCommand } from "./orchestrationV2.ts";

describe("parseGoalCommand", () => {
  it("parses bare /goal and /goal edit as show", () => {
    expect(parseGoalCommand({ text: "/goal" })).toEqual({ type: "show" });
    expect(parseGoalCommand({ text: "  /goal  " })).toEqual({ type: "show" });
    expect(parseGoalCommand({ text: "/goal edit" })).toEqual({ type: "show" });
    expect(parseGoalCommand({ text: "/goal EDIT" })).toEqual({ type: "show" });
  });

  it("treats /goal edit followed by whitespace and text as show", () => {
    expect(parseGoalCommand({ text: "/goal edit Add a regression test" })).toEqual({
      type: "show",
    });
    expect(parseGoalCommand({ text: "/goal EDIT something" })).toEqual({ type: "show" });
    expect(parseGoalCommand({ text: "/goal edit\tAdd a regression test" })).toEqual({
      type: "show",
    });
    expect(parseGoalCommand({ text: "/goal edit\nAdd a regression test" })).toEqual({
      type: "show",
    });
    expect(parseGoalCommand({ text: "/goal edit the README" })).toEqual({ type: "show" });
  });

  it("keeps words starting with edit and normal objectives as set", () => {
    expect(parseGoalCommand({ text: "/goal edition notes" })).toEqual({
      type: "set",
      objective: "edition notes",
    });
    expect(parseGoalCommand({ text: "/goal editing the README" })).toEqual({
      type: "set",
      objective: "editing the README",
    });
    expect(parseGoalCommand({ text: "/goal edit-mode cleanup" })).toEqual({
      type: "set",
      objective: "edit-mode cleanup",
    });
    expect(parseGoalCommand({ text: "/goal Ship the feature" })).toEqual({
      type: "set",
      objective: "Ship the feature",
    });
  });

  it("parses control subcommands and ignores non-goal or attachment messages", () => {
    expect(parseGoalCommand({ text: "/goal clear" })).toEqual({ type: "clear" });
    expect(parseGoalCommand({ text: "/goal pause" })).toEqual({ type: "pause" });
    expect(parseGoalCommand({ text: "/goal resume" })).toEqual({ type: "resume" });
    expect(parseGoalCommand({ text: "/goals edit something" })).toBeNull();
    expect(parseGoalCommand({ text: "edit the goal" })).toBeNull();
    expect(parseGoalCommand({ text: "/goal edit", attachments: [{ id: "att-1" }] })).toBeNull();
  });
});
