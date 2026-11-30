import type { AgentSafetyConfig, AgentSandboxProfile } from "@t3tools/contracts";

export type ClaudeSandboxSettingsShape = {
  enabled: boolean;
  failIfUnavailable: boolean;
  autoAllowBashIfSandboxed: boolean;
  allowUnsandboxedCommands: boolean;
  network?: {
    allowedDomains: string[];
    strictAllowlist?: boolean;
  };
};

export interface ClaudeGovernanceAdditions {
  readonly env: Record<string, string | undefined>;
  readonly sandbox?: ClaudeSandboxSettingsShape;
  readonly disallowedTools?: readonly string[];
}

export interface CodexSandboxPolicyShape {
  readonly type: "workspaceWrite" | "dangerFullAccess";
  readonly networkAccess?: boolean;
  readonly writableRoots?: readonly string[];
}

export interface CodexGovernanceAdditions {
  readonly config: Readonly<Record<string, number | boolean | string>>;
  readonly sandboxPolicy?: CodexSandboxPolicyShape;
}

const CLAUDE_NETWORK_BYPASS_TOOLS = ["WebFetch", "WebSearch"] as const;

/**
 * Translates AgentSafetyConfig + AgentSandboxProfile into Claude Agent SDK options.
 * Explicitly blocks WebFetch/WebSearch in `workspace-isolated` because Claude SDK
 * `strictAllowlist` notes that in-process WebFetch is not gated by command sandboxing.
 */
export function buildClaudeGovernanceAdditions(input: {
  readonly safety?: Pick<AgentSafetyConfig, "maxDepth" | "maxLiveDelegatesPerStretch">;
  readonly sandboxProfile?: AgentSandboxProfile;
  readonly allowAutoBash?: boolean;
  readonly existingEnv?: Readonly<Record<string, string | undefined>>;
  readonly existingDisallowedTools?: readonly string[];
}): ClaudeGovernanceAdditions {
  const env: Record<string, string | undefined> = { ...input.existingEnv };
  const autoAllowBash = input.allowAutoBash === true;
  if (input.safety !== undefined) {
    env["CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH"] = String(input.safety.maxDepth);
    env["CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION"] = String(input.safety.maxLiveDelegatesPerStretch);
  }

  if (input.sandboxProfile === "workspace-isolated") {
    const disallowed = new Set<string>(input.existingDisallowedTools ?? []);
    for (const tool of CLAUDE_NETWORK_BYPASS_TOOLS) {
      disallowed.add(tool);
    }
    return {
      env,
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        autoAllowBashIfSandboxed: autoAllowBash,
        allowUnsandboxedCommands: false,
        network: {
          allowedDomains: [],
          strictAllowlist: true,
        },
      },
      disallowedTools: Array.from(disallowed),
    };
  }

  if (input.sandboxProfile === "workspace-network") {
    return {
      env,
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        autoAllowBashIfSandboxed: autoAllowBash,
        allowUnsandboxedCommands: false,
      },
      ...(input.existingDisallowedTools === undefined
        ? {}
        : { disallowedTools: input.existingDisallowedTools }),
    };
  }

  return {
    env,
    ...(input.existingDisallowedTools === undefined
      ? {}
      : { disallowedTools: input.existingDisallowedTools }),
  };
}

/**
 * Translates AgentSafetyConfig + AgentSandboxProfile into Codex per-thread config & sandbox policy.
 * Uses documented `agents.max_concurrent_threads_per_session` (does not rely on undocumented `max_depth`).
 */
export function buildCodexGovernanceAdditions(input: {
  readonly safety?: Pick<AgentSafetyConfig, "maxLiveDelegatesPerStretch">;
  readonly sandboxProfile?: AgentSandboxProfile;
}): CodexGovernanceAdditions {
  const config: Record<string, number | boolean | string> = {};
  if (input.safety !== undefined) {
    config["agents.max_concurrent_threads_per_session"] = input.safety.maxLiveDelegatesPerStretch;
  }
  if (input.sandboxProfile === "workspace-isolated") {
    return {
      config,
      sandboxPolicy: {
        type: "workspaceWrite",
        networkAccess: false,
      },
    };
  }
  if (input.sandboxProfile === "workspace-network") {
    return {
      config,
      sandboxPolicy: {
        type: "workspaceWrite",
        networkAccess: true,
      },
    };
  }
  return { config };
}
