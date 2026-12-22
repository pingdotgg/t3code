import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthSettingsWriteScope, EnvironmentAuthorizationError } from "@t3tools/contracts";
import { readEnvironmentScope } from "../../state/session";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type ProjectId,
  type ProjectScript,
  type ResolvedKeybindingsConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { type M, useMessages, msg } from "gt-react";
import { useRef, useState } from "react";

import {
  decodeProjectScriptKeybindingRule,
  keybindingValueForCommand,
} from "../../lib/projectScriptKeybindings";
import {
  buildProjectScript,
  commandForProjectScript,
  nextProjectScriptId,
  releaseClaimedRoles,
} from "../../projectScripts";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { NewProjectScriptInput } from "../projectScriptEditor";
import { toastManager } from "../ui/toast";
import { shortcutToKeybindingInput, whenAstToExpression } from "./KeybindingsSettings.logic";

// A dialog can close after settings commit but before shortcut cleanup succeeds.
// Retain that cleanup for the next hook instance in this client session.
const pendingShortcutRemovals = new Map<string, Set<string>>();

function reportScriptFailure(
  result: AtomCommandResult<unknown, unknown>,
  m: M,
  savedTargets: readonly string[] = [],
) {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: m(msg("Failed to save project actions")),
      description: [
        ...(savedTargets.length > 0
          ? [
              m(
                msg`Actions were already saved to ${{ checkouts: savedTargets.join(", ") }}. Retry to finish.`,
              ),
            ]
          : []),
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : m(msg("An error occurred.")),
      ].join(" "),
    });
  }
  return mapAtomCommandResult(result, () => undefined);
}

export function useProjectScriptSettings(
  targets: readonly {
    environmentId: EnvironmentId;
    label: string;
    settings: ServerSettings;
    keybindings: ResolvedKeybindingsConfig;
    project?: { id: ProjectId; scripts: readonly ProjectScript[] };
  }[],
) {
  const m = useMessages();
  const projects = useProjects();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, "project actions update");
  const upsertKeybinding = useAtomCommand(
    serverEnvironment.upsertKeybinding,
    "action shortcut update",
  );
  const removeKeybinding = useAtomCommand(
    serverEnvironment.removeKeybinding,
    "action shortcut removal",
  );

  async function persist(
    transform: (current: readonly ProjectScript[]) => readonly ProjectScript[] | null,
    scriptId?: string,
    keybinding?: string | null,
    onSettingsSaved?: () => void,
  ): Promise<AtomCommandResult<void, unknown>> {
    if (savingRef.current || targets.length === 0) {
      const message = m(msg("No available machine, or another action change is saving."));
      toastManager.add({
        type: "error",
        title: m(msg("Actions not saved")),
        description: message,
      });
      return AsyncResult.failure(Cause.fail(new Error(message)));
    }
    if (
      targets.some(
        ({ environmentId }) => !readEnvironmentScope(environmentId, AuthSettingsWriteScope),
      )
    ) {
      return reportScriptFailure(
        AsyncResult.failure(
          Cause.fail(
            new EnvironmentAuthorizationError({
              requiredScope: AuthSettingsWriteScope,
              message: m(msg("This connection cannot change environment settings.")),
            }),
          ),
        ),
        m,
      );
    }
    savingRef.current = true;
    setSaving(true);
    return writeTargets(transform, scriptId, keybinding, onSettingsSaved).finally(() => {
      savingRef.current = false;
      setSaving(false);
    });
  }

  async function writeTargets(
    transform: (current: readonly ProjectScript[]) => readonly ProjectScript[] | null,
    scriptId: string | undefined,
    keybinding: string | null | undefined,
    onSettingsSaved: (() => void) | undefined,
  ): Promise<AtomCommandResult<void, unknown>> {
    const savedSettings = new Map<EnvironmentId, ServerSettings>();
    const savedTargets: string[] = [];
    for (const { environmentId, label, keybindings, project, settings: snapshot } of targets) {
      let settings = savedSettings.get(environmentId) ?? snapshot;
      const current = project
        ? resolveProjectScripts(settings, project)
        : settings.defaultProjectScripts;
      const nextScripts = transform(current);
      const effectiveScripts = nextScripts ?? settings.defaultProjectScripts;
      const result = await updateSettings({
        environmentId,
        input: {
          patch: project
            ? {
                projectSettingsOverrides: {
                  [project.id]:
                    nextScripts === null
                      ? clearProjectSettingsOverrides(settings, project.id, [
                          "defaultProjectScripts",
                        ])
                      : {
                          ...settings.projectSettingsOverrides[project.id],
                          defaultProjectScripts: nextScripts,
                        },
                },
              }
            : { defaultProjectScripts: nextScripts ?? [] },
        },
      });
      if (result._tag === "Failure") return reportScriptFailure(result, m, savedTargets);
      settings = result.value;
      savedSettings.set(environmentId, settings);
      savedTargets.push(label);
      onSettingsSaved?.();
      const targetKey = JSON.stringify([environmentId, project?.id ?? null]);
      const pendingRemovals = pendingShortcutRemovals.get(targetKey) ?? new Set<string>();
      for (const script of current) {
        if (!effectiveScripts.some((next) => next.id === script.id)) pendingRemovals.add(script.id);
      }
      if (pendingRemovals.size > 0) {
        pendingShortcutRemovals.set(targetKey, pendingRemovals);
      }
      const changedIds = new Set([...pendingRemovals, ...(scriptId ? [scriptId] : [])]);
      for (const id of changedIds) {
        if (
          (id !== scriptId || keybinding === undefined) &&
          effectiveScripts.some((script) => script.id === id)
        ) {
          pendingRemovals.delete(id);
          continue;
        }
        const command = commandForProjectScript(id);
        const previousValue = keybindingValueForCommand(keybindings, command);
        const previous = previousValue
          ? decodeProjectScriptKeybindingRule({ keybinding: previousValue, command })
          : null;
        const next = decodeProjectScriptKeybindingRule({
          keybinding: id === scriptId ? keybinding : undefined,
          command,
        });
        const retainedElsewhere =
          !nextScripts?.some((script) => script.id === id) &&
          ((project && settings.defaultProjectScripts.some((script) => script.id === id)) ||
            Object.entries(settings.projectSettingsOverrides).some(
              ([projectId, entry]) =>
                projectId !== project?.id &&
                entry.defaultProjectScripts?.some((script) => script.id === id),
            ) ||
            projects.some(
              (other) =>
                other.environmentId === environmentId &&
                other.id !== project?.id &&
                resolveProjectScripts(settings, other).some((script) => script.id === id),
            ));
        if (next) {
          const result = await upsertKeybinding({
            environmentId,
            input: previous && previous.key !== next.key ? { ...next, replace: previous } : next,
          });
          if (result._tag === "Failure") return reportScriptFailure(result, m, savedTargets);
        } else if (!retainedElsewhere) {
          // A removed action leaves none of its shortcuts behind, conditional ones included.
          const stale = effectiveScripts.some((script) => script.id === id)
            ? previous
              ? [previous]
              : []
            : keybindings
                .filter((binding) => binding.command === command)
                .map((binding) => ({
                  command: binding.command,
                  key: shortcutToKeybindingInput(binding.shortcut),
                  ...(binding.whenAst ? { when: whenAstToExpression(binding.whenAst) } : {}),
                }));
          for (const rule of stale) {
            const result = await removeKeybinding({ environmentId, input: rule });
            if (result._tag === "Failure") return reportScriptFailure(result, m, savedTargets);
          }
        }
        pendingRemovals.delete(id);
      }
      if (
        pendingRemovals.size === 0 &&
        pendingShortcutRemovals.get(targetKey) === pendingRemovals
      ) {
        pendingShortcutRemovals.delete(targetKey);
      }
    }
    return AsyncResult.success(undefined);
  }

  function submit(
    scriptId: string | null,
    input: NewProjectScriptInput,
    onActionCreated?: (scriptId: string) => void,
    retryingCreation = false,
  ) {
    const existingIds = [
      ...projects.flatMap((project) => project.scripts.map((script) => script.id)),
      ...targets.flatMap(({ settings, project }) =>
        [
          ...settings.defaultProjectScripts,
          ...Object.values(settings.projectSettingsOverrides).flatMap(
            (entry) => entry.defaultProjectScripts ?? [],
          ),
          ...(project?.scripts ?? []),
        ].map((script) => script.id),
      ),
    ];
    const id = scriptId ?? nextProjectScriptId(input.name, existingIds);
    const next = buildProjectScript(id, input);
    const creating = scriptId === null || retryingCreation;
    // Another window may have deleted the action since the editor opened.
    const missing =
      !creating &&
      targets.some(
        ({ settings, project }) =>
          !(
            project ? resolveProjectScripts(settings, project) : settings.defaultProjectScripts
          ).some((script) => script.id === id),
      );
    if (missing) {
      return Promise.resolve(
        reportScriptFailure(
          AsyncResult.failure(Cause.fail(new Error(m(msg("Script not found."))))),
          m,
        ),
      );
    }
    return persist(
      (current) => {
        const updated = current.map((script) =>
          script.id === id ? next : releaseClaimedRoles(script, input),
        );
        // A retried creation may have reached only some targets before failing.
        return creating && !current.some((script) => script.id === id)
          ? [...updated, next]
          : updated;
      },
      id,
      input.keybinding,
      creating ? () => onActionCreated?.(id) : undefined,
    );
  }

  return { saving, persist, submit };
}
