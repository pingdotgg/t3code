import { describe, expect, it } from "@effect/vitest";
import {
  buildClaudeGovernanceAdditions,
  buildCodexGovernanceAdditions,
} from "./AdapterGovernance.ts";

describe("AdapterGovernance", () => {
  it("forwards Claude native subagent bounds and isolates WebFetch/WebSearch in workspace-isolated", () => {
    const out = buildClaudeGovernanceAdditions({
      safety: { maxDepth: 3, maxLiveDelegatesPerStretch: 8 },
      sandboxProfile: "workspace-isolated",
      existingEnv: { PATH: "/usr/bin" },
    });
    expect(out.env["CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH"]).toBe("3");
    expect(out.env["CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION"]).toBe("8");
    expect(out.env["PATH"]).toBe("/usr/bin");
    expect(out.sandbox).toEqual({
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [], strictAllowlist: true },
    });
    expect(out.disallowedTools).toEqual(["WebFetch", "WebSearch"]);
  });

  it("omits sandbox on host-full while still forwarding subagent env bounds", () => {
    const out = buildClaudeGovernanceAdditions({
      safety: { maxDepth: 2, maxLiveDelegatesPerStretch: 4 },
      sandboxProfile: "host-full",
    });
    expect(out.sandbox).toBeUndefined();
    expect(out.disallowedTools).toBeUndefined();
    expect(out.env["CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH"]).toBe("2");
  });

  it("maps Codex workspace-isolated to workspaceWrite with networkAccess=false and documented concurrency cap", () => {
    const out = buildCodexGovernanceAdditions({
      safety: { maxLiveDelegatesPerStretch: 6 },
      sandboxProfile: "workspace-isolated",
    });
    expect(out.config["agents.max_concurrent_threads_per_session"]).toBe(6);
    expect(out.sandboxPolicy).toEqual({ type: "workspaceWrite", networkAccess: false });
  });
});
