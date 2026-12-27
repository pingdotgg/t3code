// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import type { ServerProvider } from "@t3tools/contracts/server";
import { connected } from "./planner.ts";

export function swarmPrompt(text: string, providers: readonly ServerProvider[]) {
  const catalog = providers.filter(connected).map((p) => ({
    instanceId: p.instanceId,
    provider: p.driver,
    models: p.models.slice(0, 8).map((model) => model.slug),
  }));
  return [
    "The user requested a swarm plan. Inspect the project and split the objective into independent tasks, each in its own Git worktree. Call swarm_propose once with self-contained prompts. Do not implement, start workers or delegate. The user approves in the plan card.",
    "Respect requested model assignments and usage limits. Mark representative probe tasks first. If requested, select a verifier from a different provider than every worker. If the objective or a requested target is missing, ask the user.",
    "Connected instances and sample model IDs (use orchestrator_capabilities with search for additional models): " +
      JSON.stringify(catalog),
    text.trim().slice("/swarm".length).trim(),
  ].join("\n\n");
}
