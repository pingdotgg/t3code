import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import * as Cause from "effect/Cause";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { alert, impactHaptic, prompt } from "../../ui/uikit.ts";

export function canRenameProjectScope(projects: readonly EnvironmentProject[]): boolean {
  return (
    projects.length > 0 &&
    projects.every((project) =>
      readEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope),
    )
  );
}

/** Renames every checkout in a project scope, stopping at the first failure. */
export async function renameProjectScope(input: {
  readonly title: string;
  readonly projects: readonly EnvironmentProject[];
}) {
  if (!canRenameProjectScope(input.projects)) {
    alert(
      m(msg("Could not rename project")),
      m(msg("This connection cannot change projects in this environment.")),
    );
    return;
  }
  const entered = await prompt({
    title: m(msg("Rename project")),
    initialValue: input.title,
    confirmText: m(msg({ context: "verb, confirms renaming a project" })`Rename`),
  });
  if (entered === undefined) return;
  const title = entered.trim();
  if (!title) {
    alert(m(msg("Could not rename project")), m(msg("Project title cannot be empty.")));
    return;
  }
  const targets = input.projects.filter(
    (project) => project.title !== title || project.hasCustomTitle !== true,
  );
  if (targets.length === 0) return;
  if (!canRenameProjectScope(targets)) {
    alert(
      m(msg("Could not rename project")),
      m(msg("This connection cannot change projects in this environment.")),
    );
    return;
  }
  impactHaptic();
  for (const member of targets) {
    if (!readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope)) {
      alert(
        m(msg("Could not rename project")),
        m(msg("This connection cannot change projects in this environment.")),
      );
      return;
    }
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.update,
      { environmentId: member.environmentId, input: { projectId: member.id, title } },
      { reportFailure: false },
    );
    if (result._tag === "Failure") {
      if (Cause.hasInterruptsOnly(result.cause)) return;
      const error = Cause.squash(result.cause);
      alert(
        m(msg("Could not rename project")),
        (error instanceof Error ? errorDisplayMessage(error, m) : null) ??
          m(msg("An error occurred.")),
      );
      return;
    }
  }
}
