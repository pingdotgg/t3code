import {
  DEFAULT_AGENT_RULES_SETTINGS,
  getResolvedAgentRuleText,
  isAgentRuleEnabled,
  type AgentFeedbackMode,
  type AgentRulesSettings,
} from "@t3tools/contracts";

import type { ProviderAdapterRuntimePolicy } from "./ProviderAdapter.ts";

/** Omit feedback instructions when the tool is disabled. */
export const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `mn_feedback` only when the user asks you to send T3 feedback.",
  auto: "`mn_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

export function buildPullRequestLinkingInstructions(
  agentRules: AgentRulesSettings = DEFAULT_AGENT_RULES_SETTINGS,
): string {
  const body = getResolvedAgentRuleText("5.1", agentRules);
  if (body === undefined) return "";
  return `<pull_request_linking>\n${body}\n</pull_request_linking>`;
}

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = buildPullRequestLinkingInstructions(
  DEFAULT_AGENT_RULES_SETTINGS,
);

/** Omit model and effort when the harness can change them without resending this text. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly agentRules?: AgentRulesSettings | undefined;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  /** Adds the folder list of a multi-folder thread. */
  readonly runtimePolicy?: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace"> | undefined;
}): string {
  const rules = runtime.agentRules ?? DEFAULT_AGENT_RULES_SETTINGS;
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && !isUnnamedSetting(model) ? `, as ${modelLabel}` : "";
  const effortInfo = effort && !isUnnamedSetting(effort) ? ` with ${effort} reasoning effort` : "";
  const appLabel = rules.strictMode ? "T3 Code" : "mncode";
  const runtimeRuleBody = getResolvedAgentRuleText("6.1", rules);
  const runtimeInfo =
    runtimeRuleBody === undefined
      ? ""
      : `<runtime_info>In case you're asked: you are running in ${appLabel} through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. ${runtimeRuleBody}</runtime_info>`;

  const feedbackEnabled = isAgentRuleEnabled("6.2", rules);
  const customFeedbackText = rules.overrides["6.2"]?.customText?.trim();
  const feedbackLine = !feedbackEnabled
    ? ""
    : customFeedbackText
      ? customFeedbackText
      : AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";

  const workspace =
    runtime.runtimePolicy === undefined || !isAgentRuleEnabled("6.3", rules)
      ? ""
      : buildWorkspaceInstructions(runtime.runtimePolicy, rules);

  const prLinking =
    runtime.pullRequestLinking === false ? "" : buildPullRequestLinkingInstructions(rules);

  const coreParts = [runtimeInfo, prLinking].filter((part) => part.length > 0);
  const linked = coreParts.join("\n\n");
  const head = `${linked}${feedback}`.trim();
  return [head, ...(workspace === "" ? [] : [workspace])]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

const isUnnamedSetting = (value: string) => /^(auto|default)$/i.test(value);

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace">,
  agentRules: AgentRulesSettings = DEFAULT_AGENT_RULES_SETTINGS,
): string {
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const intro =
    getResolvedAgentRuleText("6.3", agentRules) ??
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.";
  const head = [
    "<workspace_folders>",
    intro,
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = ["</workspace_folders>"];
  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}
