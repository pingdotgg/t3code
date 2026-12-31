import {
  BOT_FULL_ACCESS_GLOB,
  BOT_SHARED_ALLOW_GLOBS,
  type BotKind,
  type BotToolPolicy,
  LEGACY_BOT_OWNER_GATEWAY,
} from "@t3tools/contracts/bots";
import { type OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import { SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";

export const supportsBotToolPolicy = (capabilities: OrchestrationV2ProviderCapabilities) =>
  capabilities.toolPolicy.enforcement === "native";

/** The name T3's own MCP server has in every provider session. */
export const T3_MCP_SERVER_NAME = "t3-code";

/**
 * Tools that start work outside the bot's thread, or answer its approvals, never run for a bot,
 * full access included: that work would escape both the tool policy and the asker's Yes/No.
 * `delegate_task` is not here: its helper inherits the bot's fence (see
 * OrchestratorMcpService.delegateTask).
 */
export const NEVER_FOR_BOTS: ReadonlySet<string> = new Set([
  "Agent",
  "Task",
  "TaskCreate",
  "Workflow",
  "CronCreate",
  "ScheduleWakeup",
  "RemoteTrigger",
  "SendMessage",
  ...[
    // `t3_thread_send`, `t3_thread_launch`, and `create_threads` are not here: a personal bot may
    // message or launch Code threads on its owner's own turn (see BOT_OWNER_THREAD_TOOLS).
    // Attachments stay closed: they would hand the bot's files over.
    "t3_thread_send_attachments",
    "t3_thread_transfer",
    "t3_thread_handoff",
    "t3_queue",
    "t3_worktree_handoff",
    "t3_pending_request",
    // Workflow runs start agents elsewhere and answer their questions; an import starts a run.
    "t3_workflow",
    "t3_thread_import",
    // An owner's lever: a stranger must not prompt a team bot into stopping a bot.
    "t3_bot_kill_switch",
    // Messaging acts as the owner's own person: a bot has its own relay identity and must not
    // read the owner's conversations or speak as them.
    "t3_messaging_admin",
    "t3_messaging_contacts",
    "t3_messaging_send",
    "t3_messaging_read",
    "t3_messaging_search",
    "t3_messaging_inbox",
    "t3_messaging_schedule",
    "t3_messaging_files",
    "t3_messaging_pins",
    "t3_messaging_bookmarks",
    // Desktop control acts as the person at the Mac the server runs on.
  ].map((tool) => mcpToolName(T3_MCP_SERVER_NAME, tool)),
]);

/**
 * What a Personal bot with `configureTruHub` may use to change The Hub for its owner, and only on
 * the owner's own turns and routines: another person's turn drops the ability
 * (`botTurnToolPolicy`), and each handler and the MCP fence check the owner's turn again.
 */
export const BOT_OWNER_CONFIGURE_TOOLS: ReadonlySet<string> = new Set(
  [
    "t3_settings_read",
    "t3_settings_update",
    "t3_connection_start",
    "t3_connection_status",
    "t3_bot_update",
    "t3_keybindings_read",
    "t3_keybinding_upsert",
    "t3_keybinding_remove",
    "t3_mcp_server_update",
    "t3_environment_link",
    "t3_environment_unlink",
    "schedule_task",
    "run_scheduled_task_now",
  ].map((tool) => mcpToolName(T3_MCP_SERVER_NAME, tool)),
);

const configuresTruHub = (policy: BotToolPolicy) => policy.configureTruHub?.enabled === true;

/** Every build-time extension's agent tools (`ext_<id>_*`) on T3's MCP server. */
const EXTENSION_TOOL_PREFIX = `mcp__${T3_MCP_SERVER_NAME}__ext_`;

export function mcpToolName(server: string, tool: string): string {
  return `mcp__${server}__${tool}`;
}

/** Every bot may propose a skill: a proposal changes nothing until the bot's owner accepts it. */
export const BOT_SKILL_PROPOSE_TOOL = mcpToolName(T3_MCP_SERVER_NAME, "t3_bot_skill_propose");

/** Every bot may send a chat message to the user in its current thread, unless denied. */
export const BOT_SEND_TO_USER_TOOL = mcpToolName(T3_MCP_SERVER_NAME, SEND_TO_USER_TOOL_NAME);

/** Every bot may write to its owner's main chat with it, unless its policy denies that. */
export const BOT_MESSAGE_OWNER_TOOL = mcpToolName(T3_MCP_SERVER_NAME, "t3_bot_message_owner");

/** Every bot may ask its owner for a credential through the secret card, unless denied. */
export const BOT_REQUEST_SECRET_TOOL = mcpToolName(T3_MCP_SERVER_NAME, "t3_bot_request_secret");

/**
 * A personal bot may message or launch top-level Code threads only on a turn the owner asked for
 * (in T3 Code or a verified DM). Every other turn denies them, so the model never sees them; the
 * MCP server and handlers check the bot, asker, and target again when called.
 */
export const BOT_THREAD_SEND_TOOL = mcpToolName(T3_MCP_SERVER_NAME, "t3_thread_send");
export const BOT_THREAD_LAUNCH_TOOL = mcpToolName(T3_MCP_SERVER_NAME, "t3_thread_launch");
export const BOT_CREATE_THREADS_TOOL = mcpToolName(T3_MCP_SERVER_NAME, "create_threads");
export const BOT_OWNER_THREAD_TOOLS: ReadonlyArray<string> = [
  BOT_THREAD_SEND_TOOL,
  BOT_THREAD_LAUNCH_TOOL,
  BOT_CREATE_THREADS_TOOL,
];

/** Every bot may read its own current standing instructions, unless denied. */
export const BOT_INSTRUCTIONS_READ_TOOL = mcpToolName(
  T3_MCP_SERVER_NAME,
  "t3_bot_instructions_read",
);

/** Every bot may list the names of the secrets its owner saved for it, unless denied. */
export const BOT_SECRETS_TOOL = mcpToolName(T3_MCP_SERVER_NAME, "bot_secrets");

/** Personal Slack tools: personal bots only, owner turns & opted-in routines (never team bots). */
export const BOT_PERSONAL_SLACK_READ_TOOLS: ReadonlySet<string> = new Set(
  [
    "slack_get_status",
    "slack_list_conversations",
    "slack_read_history",
    "slack_read_replies",
    "slack_search_messages",
  ].map((tool) => mcpToolName(T3_MCP_SERVER_NAME, tool)),
);

/** Sending personal Slack messages: live owner-asked turns only, never routines. */
export const BOT_PERSONAL_SLACK_SEND_TOOL = mcpToolName(T3_MCP_SERVER_NAME, "slack_send_message");

export const BOT_PERSONAL_SLACK_TOOLS: ReadonlySet<string> = new Set([
  ...BOT_PERSONAL_SLACK_READ_TOOLS,
  BOT_PERSONAL_SLACK_SEND_TOOL,
]);

const memoryPermission = new Map([
  [mcpToolName(T3_MCP_SERVER_NAME, "t3_bot_recall"), "Read"],
  [mcpToolName(T3_MCP_SERVER_NAME, "t3_bot_remember"), "Write"],
  [mcpToolName(T3_MCP_SERVER_NAME, "t3_bot_forget"), "Write"],
]);

/** The plugin name a bot's skills load under; Claude names them `bot-skills:<name>`. */
export const BOT_SKILLS_PLUGIN = "bot-skills";

/** The Skill tool runs only the bot's own accepted skills this turn loaded, never another. */
export function botSkillInvocationAllowed(
  names: ReadonlyArray<string>,
  input: Readonly<Record<string, unknown>>,
): boolean {
  const requested = input["skill"];
  if (typeof requested !== "string") return false;
  const name = requested.startsWith(`${BOT_SKILLS_PLUGIN}:`)
    ? requested.slice(BOT_SKILLS_PLUGIN.length + 1)
    : requested;
  return names.includes(name);
}

const globCache = new Map<string, RegExp>();
function globMatches(glob: string, name: string): boolean {
  let pattern = globCache.get(glob);
  if (pattern === undefined) {
    const source = glob
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    pattern = new RegExp(`^${source}$`);
    globCache.set(glob, pattern);
  }
  return pattern.test(name);
}

/** The code a refused hard-no call carries, so the bot's audit can name it. */
export const BOT_HARD_NO_CODE = "BOT_HARD_NO";

// Truly Free's Agent Access and Permissions Standard, section 5 (Sentinel's mcp_hub HARD_NO): no
// bot reaches HR or payroll systems, or commits the company to a payment, contract or purchase.
const HARD_NO_SYSTEMS = new Set([
  "payroll",
  "paychex",
  "gusto",
  "rippling",
  "justworks",
  "trinet",
  "adp",
  "workday",
  "hris",
  "hiring",
  "salary",
  "salaries",
  "compensation",
  "payslip",
  "paystub",
]);
const HARD_NO_ACTIONS: ReadonlyArray<readonly [ReadonlyArray<string>, ReadonlyArray<string>]> = [
  [
    ["sign", "create", "execute"],
    ["contract", "contracts"],
  ],
  [
    ["create", "send", "make", "initiate", "execute", "submit", "approve"],
    ["payment", "payments", "payout", "payouts"],
  ],
  [["pay"], ["invoice", "invoices", "bill", "bills"]],
  [
    ["approve", "submit"],
    ["expense", "expenses"],
  ],
  [
    ["create", "submit", "approve"],
    ["purchase", "purchases"],
  ],
  [["place"], ["order", "orders"]],
];

const nameWords = (name: string) =>
  name
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");

/**
 * Whether an MCP tool is one no bot may call, whatever its policy allows or its mode: any tool of
 * an HR or payroll system, and any that pays, signs or buys. Built-in tools are never hard nos.
 */
export function botToolHardNo(toolName: string): boolean {
  const match = /^mcp__(.+?)__(.+)$/su.exec(toolName);
  if (match === null) return false;
  const words = [...nameWords(match[1]!), ...nameWords(match[2]!)];
  if (words.some((word) => HARD_NO_SYSTEMS.has(word) || word.startsWith("bamboo"))) return true;
  const toolWords = new Set(nameWords(match[2]!));
  return HARD_NO_ACTIONS.some(
    ([verbs, nouns]) =>
      verbs.some((verb) => toolWords.has(verb)) && nouns.some((noun) => toolWords.has(noun)),
  );
}

/**
 * A tool runs only when no hard no forbids it, its MCP server is attached, an allow glob matches it
 * and no deny glob does.
 */
export function botToolAllowed(policy: BotToolPolicy, toolName: string): boolean {
  if (botToolHardNo(toolName)) return false;
  if (NEVER_FOR_BOTS.has(toolName)) return false;
  if (BOT_OWNER_CONFIGURE_TOOLS.has(toolName) && !configuresTruHub(policy)) return false;
  // Extension tools act as the environment's person, as Messaging does.
  if (toolName.startsWith(EXTENSION_TOOL_PREFIX)) return false;
  const server = /^mcp__(.+?)__/su.exec(toolName)?.[1];
  if (server !== undefined && !botMcpServerAllowed(policy, server)) return false;
  if (toolName === BOT_SKILL_PROPOSE_TOOL) return true;
  if (policy.deny.some((glob) => globMatches(glob, toolName))) return false;
  if (
    toolName === BOT_SEND_TO_USER_TOOL ||
    toolName === BOT_MESSAGE_OWNER_TOOL ||
    toolName === BOT_THREAD_SEND_TOOL ||
    toolName === BOT_THREAD_LAUNCH_TOOL ||
    toolName === BOT_CREATE_THREADS_TOOL ||
    toolName === BOT_REQUEST_SECRET_TOOL ||
    toolName === BOT_SECRETS_TOOL ||
    toolName === BOT_INSTRUCTIONS_READ_TOOL
  ) {
    return true;
  }
  // Discover a destination only when delegation is enabled. The MCP fence also checks
  // that this is the personal bot owner's turn, including on older bots.
  if (
    toolName === mcpToolName(T3_MCP_SERVER_NAME, "t3_environment_links") ||
    toolName === mcpToolName(T3_MCP_SERVER_NAME, "t3_project_list")
  ) {
    return botToolAllowed(policy, mcpToolName(T3_MCP_SERVER_NAME, "delegate_task"));
  }
  // Memory follows the brain file controls, including on bots created before the tools existed.
  const permission = memoryPermission.get(toolName);
  if (permission !== undefined && botToolAllowed(policy, permission)) return true;
  return policy.allow.some((glob) => globMatches(glob, toolName));
}

/** The tools that run commands: Monitor runs one too, and PowerShell is the shell on Windows. */
export const BOT_SHELL_TOOLS: ReadonlyArray<string> = ["Bash", "PowerShell", "Monitor"];

/**
 * Full access is for the owner's turns and routines. Anyone else gets the policy's other allow
 * globs, else the pre-full-access default; a team bot's operator also gets the shell, still asked
 * before each call. A policy the owner narrowed applies as written to every turn.
 */
export function botTurnToolPolicy(
  policy: BotToolPolicy,
  input: {
    readonly ownerTurn: boolean;
    readonly operator?: boolean;
    /** A personal bot's turn its owner asked for: it may message or launch Code threads. */
    readonly threadSend?: boolean;
  },
): BotToolPolicy {
  const turn = turnPolicyFor(policy, input);
  if (input.threadSend === true) return turn;
  const missing = BOT_OWNER_THREAD_TOOLS.filter((tool) => !turn.deny.includes(tool));
  return missing.length === 0 ? turn : { ...turn, deny: [...turn.deny, ...missing] };
}

function turnPolicyFor(
  policy: BotToolPolicy,
  input: { readonly ownerTurn: boolean; readonly operator?: boolean },
): BotToolPolicy {
  if (input.ownerTurn) return policy;
  // Configuring The Hub is for the owner alone, whatever the bot's allow list says.
  const { configureTruHub: _ownerOnly, ...rest } = policy;
  const shared = policy.configureTruHub === undefined ? policy : rest;
  if (!policy.allow.includes(BOT_FULL_ACCESS_GLOB)) return shared;
  const kept = policy.allow.filter((glob) => glob !== BOT_FULL_ACCESS_GLOB);
  const allow = kept.length > 0 ? kept : [...BOT_SHARED_ALLOW_GLOBS];
  return {
    ...shared,
    allow: input.operator === true ? [...new Set([...allow, ...BOT_SHELL_TOOLS])] : allow,
  };
}

export function botMcpServerAllowed(policy: BotToolPolicy, server: string): boolean {
  return server === T3_MCP_SERVER_NAME || policy.mcpServers.includes(server);
}

/** Whether deny globs take a whole server away, so inheriting it would only widen a denial. */
const serverDenied = (policy: BotToolPolicy, server: string) =>
  policy.deny.some(
    (glob) => glob === `mcp__${server}` || globMatches(glob, mcpToolName(server, "*")),
  );

/** Whether the policy already says which of a server's tools run, so it keeps those rules. */
const serverConfigured = (policy: BotToolPolicy, server: string) =>
  policy.mcpServers.includes(server) ||
  policy.allow.some((glob) => glob.startsWith(`mcp__${server}__`));

/**
 * Lays the owner's MCP gateway over a Personal bot's turn policy when it inherits it (new bots do,
 * older bots only once their owner opts in): every gateway server, all tools allowed, unless
 * excluded, wholly denied, already configured, T3's own or `reserved`. Only owner or routine turns
 * get it unless shared. Deny globs, hard nos and NEVER_FOR_BOTS still refuse calls.
 */
export function withOwnerGateway(
  policy: BotToolPolicy,
  input: {
    readonly kind: BotKind;
    /** The owner's enabled gateway servers, the project's overrides applied. */
    readonly gatewayServers: ReadonlyArray<string>;
    readonly ownerTurn: boolean;
    readonly reserved?: ReadonlyArray<string>;
  },
): BotToolPolicy {
  // A bot made before the setting existed keeps only its own servers until its owner opts in.
  const gateway = policy.ownerGateway ?? LEGACY_BOT_OWNER_GATEWAY;
  if (input.kind !== "personal" || !gateway.inherit) return policy;
  if (!input.ownerTurn && !gateway.shareWithOthers) return policy;
  const inherited = [...new Set(input.gatewayServers)].filter(
    (server) =>
      server !== T3_MCP_SERVER_NAME &&
      !(input.reserved ?? []).includes(server) &&
      !gateway.exclude.includes(server) &&
      !serverDenied(policy, server),
  );
  const added = inherited.filter((server) => !policy.mcpServers.includes(server));
  const opened = inherited.filter((server) => !serverConfigured(policy, server));
  if (added.length === 0 && opened.length === 0) return policy;
  return {
    ...policy,
    mcpServers: [...policy.mcpServers, ...added],
    allow: [...policy.allow, ...opened.map((server) => mcpToolName(server, "*"))],
  };
}

/** The built-in tools a bot's session is offered at all. */
export function botBuiltInTools(
  policy: BotToolPolicy,
  builtIns: ReadonlyArray<string>,
): Array<string> {
  return builtIns.filter((tool) => botToolAllowed(policy, tool));
}

/**
 * Claude deny rules remove tools from the model's context. Whole servers outside the policy, exact
 * denied names and `mcp__<server>__*` can be written as rules; other globs are refused when called.
 */
export function claudeDisallowedToolsForBot(
  policy: BotToolPolicy,
  mcpServers: ReadonlyArray<string>,
): Array<string> {
  const servers = mcpServers
    .filter((server) => !botMcpServerAllowed(policy, server))
    .map((server) => `mcp__${server}`);
  const exact = [
    ...policy.deny,
    ...NEVER_FOR_BOTS,
    ...(configuresTruHub(policy) ? [] : BOT_OWNER_CONFIGURE_TOOLS),
  ].filter((name) => /^mcp__[^*]+$/.test(name) || /^mcp__[^*]+?__\*$/.test(name));
  return Array.from(new Set([...servers, ...exact]));
}
