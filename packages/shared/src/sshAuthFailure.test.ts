import { describe, expect, it } from "vite-plus/test";

import { isSshAuthFailure } from "./sshAuthFailure.ts";

describe("isSshAuthFailure", () => {
  it("detects ssh auth failures from common permission denied messages", () => {
    expect(
      isSshAuthFailure(
        new Error(
          "julius@100.65.180.100: Permission denied (publickey,password,keyboard-interactive).",
        ),
      ),
    ).toBe(true);
    expect(isSshAuthFailure(new Error("Permission denied (publickey)."))).toBe(true);
    expect(isSshAuthFailure(new Error("Connection timed out"))).toBe(false);
    expect(isSshAuthFailure(new Error("mkdir: Permission denied"))).toBe(false);
  });
});
