import type { ServerProvider } from "@t3tools/contracts/server";

export type ComposerTaskCommand = "plan" | "swarm" | "orchestrate";

export function parseComposerTaskCommand(prompt: string) {
  const match = /^\/(plan|swarm|orchestrate)(?:\s+([\s\S]*))?$/iu.exec(prompt.trim());
  return match
    ? { name: match[1]!.toLowerCase() as ComposerTaskCommand, task: match[2] ?? "" }
    : null;
}

/** Matches the provider's interaction-mode picker contract, including older snapshots. */
export function offersPlanMode(
  provider: Pick<ServerProvider, "showInteractionModeToggle"> | undefined,
) {
  return provider !== undefined && provider.showInteractionModeToggle !== false;
}

export function nativeTaskCommand(
  command: ComposerTaskCommand,
  planModeAvailable: boolean,
  providerCommands: ReadonlyArray<{ readonly name: string }>,
) {
  return (
    !(command === "plan" && planModeAvailable) &&
    providerCommands.some((entry) => entry.name.toLowerCase() === command)
  );
}

export function delegationPrompt(command: "swarm" | "orchestrate", task: string) {
  const request =
    command === "swarm"
      ? "Use the provider's native swarm if available. Otherwise use T3 Code's delegate_task to delegate this task."
      : "Use T3 Code's delegate_task to delegate work on this task.";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Provider instructions carry the user's task to the selected model.
  return `${request} Coordinate the workers and integrate their results. If delegation is unavailable, report the blocker.\n\n${task}`;
}
