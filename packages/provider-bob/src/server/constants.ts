import {
  ProviderDriverKind,
  type OrchestrationV2ProviderCapabilities,
  type RuntimeMode,
} from "@t3tools/contracts";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";

export const BOB_DRIVER_KIND = ProviderDriverKind.make("bob");

/** T3's slug for Bob's own model choice. Bob has no model selection over ACP. */
export const BOB_DEFAULT_MODEL_SLUG = "default";

/**
 * Bob's `team` session option switches the account's active team for every
 * Bob session on the machine and stops a running turn, so T3 never writes it.
 */
export const BOB_TEAM_CONFIG_ID = "team";

/**
 * Bob asks before each tool call, or runs with `--auto-approve`. T3's
 * Supervised and Full access select those; any other mode runs Supervised.
 */
export const BOB_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

/** A mode Bob advertises: built in, or one of the user's or a package's custom modes. */
export interface BobMode {
  readonly id: string;
  readonly name: string;
  readonly description?: string | undefined;
}

/** Bob Shell 2.1.0's built-in modes, shown until a session reports the full list. */
export const BOB_BUILT_IN_MODES: ReadonlyArray<BobMode> = [
  { id: "agent", name: "Agent", description: "Take your idea, or plan, and bring it to life" },
  {
    id: "plan",
    name: "Plan",
    description: "Plans tasks: analyzes requirements, researches and designs implementation steps",
  },
  { id: "ask", name: "Ask", description: "Ask questions and get explanations" },
];

export const BobProviderCapabilities = {
  ...AcpProviderCapabilities,
  tools: {
    ...AcpProviderCapabilities.tools,
    supportsMcpTools: true,
  },
  // One `spawn_subagent` call per subagent; see extractBobSubagentUpdate.
  subagents: {
    ...AcpProviderCapabilities.subagents,
    supportsSubagents: true,
    emitsSubagentLifecycle: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;
