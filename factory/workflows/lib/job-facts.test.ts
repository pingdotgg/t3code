import { describe, expect, it } from "vite-plus/test";

import { deriveJobCrew, deriveJobProject, deriveJobRunKey, deriveJobSeat } from "./job-facts.ts";

describe("B. Jobs", () => {
  it("checklist 5: every crew family resolves to a fixed crew name", () => {
    expect(deriveJobCrew("claude-sonnet", null)).toBe("claude");
    expect(deriveJobCrew("x-ai/grok", null)).toBe("grok");
    expect(deriveJobCrew("opencode", "opencode/large")).toBe("opencode");
    expect(deriveJobCrew("openai/codex", null)).toBe("codex");
    expect(deriveJobCrew("github/copilot", null)).toBe("copilot");
    expect(deriveJobCrew("google/antigravity", null)).toBe("antigravity");
  });

  it("checklist 6: project, seat and run facts stay bounded and verifiable", () => {
    const projects = [{ key: "almanac", name: "Almanac", repo: "example/almanac" }];
    expect(deriveJobProject("/Users/work/almanac/wren", projects)).toBe("almanac");
    expect(deriveJobSeat("Senior 3: Ledger build")).toBe("Senior 3");
    expect(deriveJobSeat("Reviewer A: PR review")).toBe("Reviewer A");
    expect(deriveJobSeat("Junior 2")).toBe("Junior 2");
    expect(deriveJobSeat("Integrator")).toBe("Integrator");
    expect(deriveJobSeat("Anonymous teammate")).toBeNull();
    expect(deriveJobRunKey("run-a")).toMatch(/^[a-f0-9]{12}$/);
  });

  it("checklist 9: the free lane resolves opencode from model ids", () => {
    expect(deriveJobCrew("unknown", "opencode/big-pickle")).toBe("opencode");
    expect(deriveJobCrew("unknown", "qwen-free")).toBe("opencode");
  });
});
