import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import * as Cause from "effect/Cause";
import { type M, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope } from "../../state/session";

export function canRenameProjectScope(projects: readonly EnvironmentProject[]): boolean {
  return (
    projects.length > 0 &&
    projects.every((project) =>
      readEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope),
    )
  );
}

/** Renames every checkout in a project scope, stopping at the first failure. */
export function renameProjectScope(
  input: {
    readonly title: string;
    readonly projects: readonly EnvironmentProject[];
  },
  m: M,
) {
  if (!canRenameProjectScope(input.projects)) {
    Dialog.alert(
      m(msg("Could not rename project")),
      m(msg("This connection cannot change projects in this environment.")),
    );
    return;
  }
  Dialog.prompt({
    title: m(msg("Rename project")),
    initialValue: input.title,
    confirmText: m(msg({ context: "verb, confirms renaming a project" })`Rename`),
    onConfirm: (value) => {
      const title = value.trim();
      if (!title) {
        Dialog.alert(m(msg("Could not rename project")), m(msg("Project title cannot be empty.")));
        return;
      }
      if (!canRenameProjectScope(input.projects)) {
        Dialog.alert(
          m(msg("Could not rename project")),
          m(msg("This connection cannot change projects in this environment.")),
        );
        return;
      }
      const targets = input.projects.filter(
        (project) => project.title !== title || project.hasCustomTitle !== true,
      );
      if (targets.length === 0) return;
      void (async () => {
        for (const member of targets) {
          if (!readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope)) {
            Dialog.alert(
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
            Dialog.alert(
              m(msg("Could not rename project")),
              (error instanceof Error ? errorDisplayMessage(error, m) : null) ??
                m(msg("An error occurred.")),
            );
            return;
          }
        }
      })();
    },
  });
}
