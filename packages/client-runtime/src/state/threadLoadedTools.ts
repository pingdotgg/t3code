import type { AgentToolsList } from "@t3tools/contracts/agentTools";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

export type ThreadToolSubagent = Pick<
  OrchestrationV2Subagent,
  "providerInstanceId" | "remoteChild"
>;

/** The thread's provider, then each provider that ran a local child or worker. */
function resolveThreadUsedProviderIds(
  providerInstanceId: ProviderInstanceId | null,
  subagents: ReadonlyArray<ThreadToolSubagent>,
): ReadonlyArray<ProviderInstanceId> {
  const providerIds: Array<ProviderInstanceId> = [];
  const seen = new Set<ProviderInstanceId>();
  const add = (instanceId: ProviderInstanceId) => {
    if (seen.has(instanceId)) return;
    seen.add(instanceId);
    providerIds.push(instanceId);
  };
  if (providerInstanceId !== null) add(providerInstanceId);
  for (const subagent of subagents) {
    if (subagent.remoteChild !== undefined) continue;
    add(subagent.providerInstanceId);
  }
  return providerIds;
}

export function deriveThreadLoadedTools(
  list: AgentToolsList | null,
  providerInstanceId: ProviderInstanceId | null,
  subagents: ReadonlyArray<ThreadToolSubagent>,
) {
  const skills = list?.skills.filter((skill) => skill.enabled) ?? [];
  const mcpServers = list?.mcpServers.filter((server) => server.enabled) ?? [];
  const used = resolveThreadUsedProviderIds(providerInstanceId, subagents);
  const ids = used.length ? used : [...new Set(skills.flatMap((skill) => skill.providers))];
  const skillGroups = ids.flatMap((id) => {
    const matches = skills.filter((skill) => skill.providers.includes(id));
    return matches.length ? [{ providerInstanceId: id, skills: matches }] : [];
  });
  return { skillGroups, mcpServers };
}

// Compact sections for the two mobile Agents views.
export function threadToolSections(
  tools: ReturnType<typeof deriveThreadLoadedTools>,
  providerName: (id: ProviderInstanceId) => string,
  labels: { readonly skills: string; readonly mcp: string },
) {
  const sections = tools.skillGroups.map(({ providerInstanceId, skills }) => ({
    key: `skills:${providerInstanceId}`,
    title: `${providerName(providerInstanceId)} · ${labels.skills}`,
    rows: skills.map((skill) => ({ name: skill.name, detail: skill.description })),
  }));
  if (tools.mcpServers.length) {
    sections.push({
      key: "mcp",
      title: labels.mcp,
      rows: tools.mcpServers.map((server) => ({ name: server.name, detail: server.summary })),
    });
  }
  return sections;
}
