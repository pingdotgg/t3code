import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import type {
  KeybindingCommand,
  ProjectAction,
  ProjectId,
  EnvironmentId,
} from "@t3tools/contracts";
import { AuthSettingsWriteScope, EnvironmentAuthorizationError } from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { resolveProjectActions } from "@t3tools/shared/projectScripts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useRef } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  decodeProjectScriptKeybindingRule,
  keybindingValueForCommand,
} from "../../lib/projectScriptKeybindings";
import {
  buildProjectScript,
  commandForProjectScript,
  nextProjectScriptId,
  projectActionsSettingsPatch,
  projectScriptIdFromCommand,
  projectScriptIdsInEnvironment,
  releaseClaimedRoles,
} from "../../projectScripts";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useProjects } from "../../state/entities";
import { type NewProjectScriptInput } from "../ProjectScriptsControl";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Write script settings before reconciling shortcuts in environment keybindings. */
export function useProjectScriptEditing(input: {
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject | null;
  readonly scripts: ReadonlyArray<ProjectAction>;
  readonly settings: UnifiedSettings;
}) {
  const { environmentId, project, scripts, settings } = input;
  const allProjects = useProjects();
  const savingActions = useRef(false);
  const savedCreation = useRef<{
    environmentId: EnvironmentId;
    projectId: ProjectId;
    action: ProjectAction;
  } | null>(null);
  const updateProjectScriptSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const upsertKeybinding = useAtomCommand(serverEnvironment.upsertKeybinding, {
    reportFailure: false,
  });
  const removeKeybinding = useAtomCommand(serverEnvironment.removeKeybinding, {
    reportFailure: false,
  });
  const writeProjectScripts = async (input: {
    projectId: ProjectId;
    previousScripts: ReadonlyArray<ProjectAction>;
    nextScripts: ReadonlyArray<ProjectAction>;
    keybinding: NewProjectScriptInput["keybinding"];
    keybindingCommand: KeybindingCommand | null;
    onSettingsSaved?: () => void;
  }): Promise<AtomCommandResult<void, unknown>> => {
    const serverConfig = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    const supportsPrompts = serverConfig?.environment.capabilities.projectPromptActions === true;
    if (!supportsPrompts && input.nextScripts.some((action) => "prompt" in action)) {
      return AsyncResult.failure(
        Cause.fail(new Error(m(msg("Update this environment to save prompt actions.")))),
      );
    }
    const previousKeybinding = keybindingValueForCommand(
      serverConfig?.keybindings ?? [],
      input.keybindingCommand,
    );
    const isDeletingScript = !input.nextScripts.some(
      (script) => commandForProjectScript(script.id) === input.keybindingCommand,
    );
    const changesKeybinding =
      input.keybinding !== undefined &&
      (input.keybinding?.trim() || null) !== previousKeybinding &&
      (!isDeletingScript || readEnvironmentScope(environmentId, AuthSettingsWriteScope));
    if (changesKeybinding && !readEnvironmentScope(environmentId, AuthSettingsWriteScope)) {
      return AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope: AuthSettingsWriteScope,
            message: m(msg("This connection cannot change keyboard shortcuts.")),
          }),
        ),
      );
    }
    const keybindingRule = changesKeybinding
      ? decodeProjectScriptKeybindingRule({
          keybinding: input.keybinding,
          command: input.keybindingCommand,
        })
      : null;
    const updateResult = mapAtomCommandResult(
      await updateProjectScriptSettings({
        environmentId,
        input: {
          patch: projectActionsSettingsPatch({
            settings,
            projectId: input.projectId,
            current: input.previousScripts,
            next: input.nextScripts,
            legacyProjectSettings:
              serverConfig?.environment.capabilities.projectSettingsOverrides !== true,
          }),
        },
      }),
      () => undefined,
    );
    if (updateResult._tag === "Failure") {
      return updateResult;
    }

    input.onSettingsSaved?.();
    if (!changesKeybinding) return updateResult;
    if (!readEnvironmentScope(environmentId, AuthSettingsWriteScope)) {
      return AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope: AuthSettingsWriteScope,
            message: isDeletingScript
              ? m(
                  msg(
                    "The script was deleted, but its keyboard shortcut could not be removed because permission changed.",
                  ),
                )
              : m(
                  msg(
                    "The script was saved, but this connection can no longer change keyboard shortcuts.",
                  ),
                ),
          }),
        ),
      );
    }

    const scriptId = input.keybindingCommand
      ? projectScriptIdFromCommand(input.keybindingCommand)
      : null;
    if (!keybindingRule && !input.previousScripts.some((script) => script.id === scriptId)) {
      return updateResult;
    }
    const retainedElsewhere =
      !input.nextScripts.some((script) => script.id === scriptId) &&
      (settings.defaultProjectScripts.some((script) => script.id === scriptId) ||
        settings.defaultProjectPrompts?.some((action) => action.id === scriptId) ||
        Object.entries(settings.projectSettingsOverrides).some(
          ([projectId, entry]) =>
            projectId !== input.projectId &&
            (entry.defaultProjectScripts?.some((script) => script.id === scriptId) ||
              entry.defaultProjectPrompts?.some((action) => action.id === scriptId)),
        ) ||
        allProjects.some(
          (other) =>
            other.environmentId === environmentId &&
            other.id !== input.projectId &&
            resolveProjectActions(settings, other).some((script) => script.id === scriptId),
        ));
    if (!keybindingRule && retainedElsewhere) return updateResult;

    const previousRules = (serverConfig?.keybindings ?? []).flatMap((binding) => {
      if (binding.command !== input.keybindingCommand || binding.whenAst) return [];
      const previous = decodeProjectScriptKeybindingRule({
        keybinding: keybindingValueForCommand([binding], input.keybindingCommand),
        command: input.keybindingCommand,
      });
      return previous ? [previous] : [];
    });
    const previous = previousRules.at(-1);
    for (const rule of keybindingRule ? previousRules.slice(0, -1) : previousRules) {
      const result = await removeKeybinding({ environmentId, input: rule });
      if (result._tag === "Failure") return mapAtomCommandResult(result, () => undefined);
    }
    return keybindingRule
      ? mapAtomCommandResult(
          await upsertKeybinding({
            environmentId,
            input:
              previous && previous.key !== keybindingRule.key
                ? { ...keybindingRule, replace: previous }
                : keybindingRule,
          }),
          () => undefined,
        )
      : updateResult;
  };
  const persistProjectScripts = async (
    input: Parameters<typeof writeProjectScripts>[0],
  ): Promise<AtomCommandResult<void, unknown>> => {
    if (savingActions.current) {
      return AsyncResult.failure(Cause.fail(new Error(m(msg("Another action change is saving.")))));
    }
    savingActions.current = true;
    return writeProjectScripts(input).finally(() => {
      savingActions.current = false;
    });
  };
  const saveProjectScript = async (
    input: NewProjectScriptInput,
    onActionCreated?: (scriptId: string) => void,
  ): Promise<AtomCommandResult<void, unknown>> => {
    if (!project) {
      return AsyncResult.success(undefined);
    }
    const nextId = nextProjectScriptId(input.name, [
      ...scripts.map((script) => script.id),
      ...projectScriptIdsInEnvironment(
        settings,
        allProjects.filter((other) => other.environmentId === environmentId),
      ),
    ]);
    const nextScript = buildProjectScript(nextId, input);
    const nextScripts = [
      ...scripts.map((script) => releaseClaimedRoles(script, input)),
      nextScript,
    ];

    return persistProjectScripts({
      projectId: project.id,
      previousScripts: scripts,
      nextScripts,
      keybinding: input.keybinding,
      keybindingCommand: commandForProjectScript(nextId),
      // The editor needs the ID even if writing the shortcut fails.
      onSettingsSaved: () => {
        savedCreation.current = { environmentId, projectId: project.id, action: nextScript };
        onActionCreated?.(nextId);
      },
    });
  };
  const updateProjectScript = async (
    scriptId: string,
    input: NewProjectScriptInput,
    retryingCreation = false,
  ): Promise<AtomCommandResult<void, unknown>> => {
    if (!project) {
      return AsyncResult.success(undefined);
    }
    const created = savedCreation.current;
    const pendingScript =
      retryingCreation &&
      created?.environmentId === environmentId &&
      created.projectId === project.id &&
      created.action.id === scriptId
        ? created.action
        : null;
    const hasScript = scripts.some((script) => script.id === scriptId);
    if (!hasScript && !pendingScript) {
      return AsyncResult.failure(Cause.fail(new Error(m(msg("Script not found.")))));
    }

    const updatedScript = buildProjectScript(scriptId, input);
    // When the settings stream lags, diff against the previously saved kind to remove it on conversion.
    const currentScripts = !hasScript && pendingScript ? [...scripts, pendingScript] : scripts;
    const nextScripts = currentScripts.map((script) =>
      script.id === scriptId ? updatedScript : releaseClaimedRoles(script, input),
    );

    return persistProjectScripts({
      projectId: project.id,
      previousScripts: currentScripts,
      nextScripts,
      keybinding: input.keybinding,
      keybindingCommand: commandForProjectScript(scriptId),
      ...(retryingCreation
        ? {
            onSettingsSaved: () => {
              savedCreation.current = {
                environmentId,
                projectId: project.id,
                action: updatedScript,
              };
            },
          }
        : {}),
    });
  };
  const deleteProjectScript = async (
    scriptId: string,
  ): Promise<AtomCommandResult<void, unknown>> => {
    if (!project) {
      return AsyncResult.success(undefined);
    }
    const nextScripts = scripts.filter((script) => script.id !== scriptId);

    const deletedName = scripts.find((s) => s.id === scriptId)?.name;

    const result = await persistProjectScripts({
      projectId: project.id,
      previousScripts: scripts,
      nextScripts,
      keybinding: null,
      keybindingCommand: commandForProjectScript(scriptId),
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: m(
          msg('Deleted action "{name}"', {
            name:
              deletedName ?? m(msg("Unknown", { $context: "fallback name of a deleted action" })),
          }),
        ),
      });
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not delete action")),
          description: thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred.")),
        }),
      );
    }
    return result;
  };
  return {
    saveProjectScript: useStableCallback(saveProjectScript),
    updateProjectScript: useStableCallback(updateProjectScript),
    deleteProjectScript: useStableCallback(deleteProjectScript),
  };
}
