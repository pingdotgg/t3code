import {
  type ProjectActionCommands,
  type ProjectActionTarget,
  submitProjectAction,
  writeProjectActions,
} from "@t3tools/client-runtime/project-actions";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthSettingsWriteScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { ProjectScript } from "@t3tools/contracts/project";
import { readEnvironmentScope } from "../../state/session";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type M, useMessages, msg } from "gt-react";
import { useRef, useState } from "react";

import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { NewProjectScriptInput } from "../projectScriptEditor";
import { toastManager } from "../ui/toast";

function reportScriptFailure(result: AtomCommandResult<unknown, unknown>, m: M) {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: m(msg("Failed to save project actions")),
      description:
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : m(msg("An error occurred.")),
    });
  }
  return mapAtomCommandResult(result, () => undefined);
}

export function useProjectScriptSettings(targets: ReadonlyArray<ProjectActionTarget>) {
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
  const commands: ProjectActionCommands = {
    updateSettings: (environmentId, patch) => updateSettings({ environmentId, input: { patch } }),
    upsertKeybinding: (environmentId, input) => upsertKeybinding({ environmentId, input }),
    removeKeybinding: (environmentId, input) => removeKeybinding({ environmentId, input }),
  };

  /** Runs `write` unless a save is running or a machine can't be written, and reports why. */
  async function guarded(
    write: () => Promise<AtomCommandResult<void, unknown>>,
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
    return write()
      .then((result) => reportScriptFailure(result, m))
      .finally(() => {
        savingRef.current = false;
        setSaving(false);
      });
  }

  const persist = (
    transform: (current: readonly ProjectScript[]) => readonly ProjectScript[] | null,
    scriptId?: string,
    keybinding?: string | null,
  ) =>
    guarded(() =>
      writeProjectActions({ targets, projects, commands, transform, scriptId, keybinding }),
    );

  const submit = (
    scriptId: string | null,
    input: NewProjectScriptInput,
    onActionCreated?: (scriptId: string) => void,
    retryingCreation = false,
  ) =>
    guarded(() =>
      submitProjectAction({
        targets,
        projects,
        commands,
        scriptId,
        action: input,
        onActionCreated,
        retryingCreation,
      }),
    );

  return { saving, persist, submit };
}
