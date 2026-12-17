import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { resolveDelegateRolePrompt } from "@t3tools/shared/delegateRoles";
import { describe, expect, it } from "vite-plus/test";
import { taskPrompt } from "./delegatedTaskModes.ts";

const input = { task: "Do the work.", role: "reviewer" } as const;

describe("resolveDelegateRolePrompt", () => {
  it("returns null when no custom prompt is configured for a role", () => {
    expect(resolveDelegateRolePrompt(DEFAULT_SERVER_SETTINGS, null, "reviewer")).toBeNull();
    expect(resolveDelegateRolePrompt(DEFAULT_SERVER_SETTINGS, null, "advisor")).toBeNull();
    expect(resolveDelegateRolePrompt(DEFAULT_SERVER_SETTINGS, null, undefined)).toBeNull();
    expect(resolveDelegateRolePrompt(DEFAULT_SERVER_SETTINGS, null, "constructor")).toBeNull();
  });

  it("injects no prompt when a role is configured as null or an empty string", () => {
    for (const value of [null, ""]) {
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        delegateRoles: { reviewer: { prompt: value } },
      };
      expect(resolveDelegateRolePrompt(settings, null, "reviewer")).toBeNull();
      expect(taskPrompt(input, null)).toBe(input.task);
    }
  });

  it("uses a configured prompt prefix verbatim", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      delegateRoles: { reviewer: { prompt: "Review only the diff." } },
    };
    const prefix = resolveDelegateRolePrompt(settings, null, "reviewer");
    expect(prefix).toBe("Review only the diff.\n\n");
    expect(taskPrompt(input, prefix)).toBe("Review only the diff.\n\nDo the work.");
  });

  it("honors a configured custom prompt for the advisor role", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      delegateRoles: { advisor: { prompt: "Advise on architecture." } },
    };
    const prefix = resolveDelegateRolePrompt(settings, null, "advisor");
    expect(prefix).toBe("Advise on architecture.\n\n");
    expect(taskPrompt({ task: "Do the work.", role: "advisor" }, prefix)).toBe(
      "Advise on architecture.\n\nDo the work.",
    );
  });
});

describe("taskPrompt", () => {
  it("passes the task verbatim when no custom prompt prefix is supplied", () => {
    expect(taskPrompt({ task: "x", role: "reviewer" })).toBe("x");
  });
});
