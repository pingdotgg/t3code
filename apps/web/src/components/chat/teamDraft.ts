import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SwarmTeam } from "@t3tools/contracts/composerContext";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { randomUUID } from "../../lib/utils";

export type TeamDraft = SwarmTeam & { readonly context: "current" | "new" };

// Use fresh request keys even for a reused preset. The server uses these for idempotency.
export function teamForSend(team: SwarmTeam): SwarmTeam {
  if (team.mode === "forum") return team;
  return {
    ...team,
    helpers: team.helpers.map((helper) => ({ ...helper, id: randomUUID() })),
  };
}

export function teamSources(
  settings: UnifiedSettings,
  projectId: ProjectId | null,
  provider: ServerProvider | null,
) {
  const overrides = projectId
    ? settings.projectSettingsOverrides[projectId]?.mcpServers
    : undefined;
  const failed = new Set(
    provider?.mcpStartupFailures
      ?.filter((f) => !f.projectId || f.projectId === projectId)
      .map((f) => f.name),
  );
  const names = Object.entries({ ...settings.mcpServers, ...overrides })
    .filter(
      ([name, config]) =>
        config.enabled &&
        !failed.has(name) &&
        (config.transport || Object.hasOwn(settings.mcpServers, name)),
    )
    .map(([name]) => name.toLowerCase());
  const sources = ["Files"];
  if (
    provider?.driver === "codex" ||
    names.some((name) => /^(web[-_]?search|brave[-_]?search|tavily|exa|fetch)$/.test(name))
  )
    sources.push("Web");
  if (names.some((name) => /^(twitter|x|x-twitter|twitter-mcp)$/.test(name))) sources.push("X");
  if (names.some((name) => /^(instagram|instagram-mcp)$/.test(name))) sources.push("Instagram");
  if (names.some((name) => /^(facebook|facebook-mcp)$/.test(name))) sources.push("Facebook");
  return sources;
}
