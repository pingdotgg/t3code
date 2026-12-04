import { describe, expect, it } from "vite-plus/test";

import { sandboxEnvironmentIdForUser } from "./sandboxEnvironmentId.ts";

describe("sandboxEnvironmentIdForUser", () => {
  it("gives one stable id per account", () => {
    expect(sandboxEnvironmentIdForUser("user_1")).toBe(sandboxEnvironmentIdForUser("user_1"));
    expect(sandboxEnvironmentIdForUser("user_1")).toMatch(/^env-[0-9a-f]{24}$/u);
    expect(sandboxEnvironmentIdForUser("user_1")).not.toBe(sandboxEnvironmentIdForUser("user_2"));
  });
});
