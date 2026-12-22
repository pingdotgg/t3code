import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthSettingsWriteScope, EnvironmentAuthorizationError } from "@t3tools/contracts";
import { readEnvironmentScope } from "../../state/session";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { type ProjectScript } from "@t3tools/contracts";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import {
  writeProjectScripts,
  type ProjectScriptWriteTarget,
} from "@t3tools/client-runtime/state/project-actions";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { type M, useMessages, msg } from "gt-react";
import { useRef, useState } from "react";

import { decodeProjectScriptKeybindingRule } from "../../lib/projectScriptKeybindings";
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

export function useProjectScriptSettings(targets: readonly ProjectScriptWriteTarget[]) {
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
    const shortcut =
      scriptId === undefined || keybinding === undefined
        ? undefined
        : decodeProjectScriptKeybindingRule({
            keybinding,
            command: commandForProjectScript(scriptId),
          });
    const { result, savedTargets } = await writeProjectScripts<unknown>({
      targets,
      projects,
      transform,
      scriptId,
      shortcut,
      onSettingsSaved,
      commands: { updateSettings, upsertKeybinding, removeKeybinding },
    });
    if (result._tag === "Failure") reportScriptFailure(result, m, savedTargets);
    return result;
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
