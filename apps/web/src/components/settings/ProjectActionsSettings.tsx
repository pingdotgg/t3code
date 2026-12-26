import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useScopedSettingSource, useScopedSettingsWriteAllowed } from "./useScopedSettings";
import { scopedSettingsTargetMember } from "./scopedSettings";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { T3ProjectFileScript } from "@t3tools/contracts/t3ProjectFile";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { useMessages, T, useGT } from "gt-react";
import { useState } from "react";
import { useT3ProjectFileState } from "../../hooks/useT3ProjectFileScripts";
import { textDirection } from "../../textDirection";
import { useEnvironments } from "../../state/environments";
import {
  EMPTY_PROJECT_SCRIPT_INPUT,
  editorRequestForScript,
  ProjectScriptEditorDialog,
  ScriptIcon,
  type NewProjectScriptInput,
  type ProjectScriptEditorRequest,
} from "../projectScriptEditor";
import { Button } from "../ui/button";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { ProjectActionsList } from "./ProjectActionsList";
import { useProjectScriptSettings } from "./useProjectScriptSettings";
import {
  SettingResetButton,
  SettingsInertControl,
  SettingsSection,
  useSettingsControlLock,
} from "./settingsLayout";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsNote } from "./SettingsNote";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsEnvironmentPicker } from "./SettingsScopeSentence";

const ACTION_SETTING_KEYS = ["defaultProjectScripts"] as const;

export function ProjectActionsSettings() {
  const m = useMessages();
  const gt = useGT();
  const { scope, targets, target } = useSettingsScope();
  const { environments } = useEnvironments();
  const representativeConfig = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
        ?.serverConfig
    : undefined;
  const scripts = target?.settings.defaultProjectScripts ?? [];
  const keybindings = representativeConfig?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS;
  const mixed = targets.some(
    (candidate) =>
      JSON.stringify(candidate.settings.defaultProjectScripts) !== JSON.stringify(scripts),
  );
  const source = useScopedSettingSource(ACTION_SETTING_KEYS);
  const canWriteSettings = useScopedSettingsWriteAllowed();
  const [request, setRequest] = useState<ProjectScriptEditorRequest | null>(null);
  const { saving, persist, submit } = useProjectScriptSettings(
    targets.flatMap((candidate) => {
      const environment = environments.find(
        (entry) => entry.environmentId === candidate.environmentId,
      );
      if (!environment?.serverConfig) return [];
      const member = scopedSettingsTargetMember(scope, candidate);
      return [
        {
          environmentId: candidate.environmentId,
          settings: environment.serverConfig.settings,
          keybindings: environment.serverConfig.keybindings,
          ...(member ? { project: member } : {}),
        },
      ];
    }),
  );

  const representativeMember = target ? scopedSettingsTargetMember(scope, target) : undefined;
  const t3File = useT3ProjectFileState(
    representativeMember?.environmentId ?? EnvironmentId.make("none"),
    representativeMember?.workspaceRoot ?? null,
  );
  const importableScripts = t3File.scripts.filter(
    (fileScript) =>
      !scripts.some(
        (script) =>
          script.command === fileScript.command ||
          script.name.toLowerCase() === fileScript.name.toLowerCase(),
      ),
  );
  const importFileScript = async (fileScript: T3ProjectFileScript) => {
    const payload: NewProjectScriptInput = {
      name: fileScript.name,
      command: fileScript.command,
      icon: fileScript.icon ?? "play",
      runOnWorktreeCreate: fileScript.runOnWorktreeCreate ?? false,
      waitForSetup: fileScript.runOnWorktreeCreate === true && fileScript.async === false,
      runOnSettle: fileScript.runOnSettle ?? false,
      stopOnSettle: fileScript.stopOnSettle ?? false,
      keybinding: null,
      previewUrl: fileScript.previewUrl ?? null,
      autoOpenPreview: fileScript.previewUrl ? (fileScript.autoOpenPreview ?? false) : false,
    };
    let createdScriptId: string | undefined;
    const result = await submit(null, payload, (id) => {
      createdScriptId = id;
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setRequest({
        scriptId: null,
        initial: payload,
        ...(createdScriptId ? { createdScriptId } : {}),
        error:
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Failed to import action.`,
      });
    }
  };

  const isEnvironmentScope = scope.kind !== "project" && scope.kind !== "checkout";
  const actionsLock = useSettingsControlLock({
    serverScoped: true,
    settingKeys: ACTION_SETTING_KEYS,
  });
  const importMenu =
    importableScripts.length > 0 ? (
      <Menu>
        <MenuTrigger
          render={
            <Button
              id="import-scripts"
              size="sm"
              variant="ghost"
              disabled={saving || !canWriteSettings}
              type="button"
            />
          }
        >
          <T>Import</T>
          <ChevronDownIcon className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuGroup>
            <MenuGroupLabel>
              <T>Import from t3.json</T>
            </MenuGroupLabel>
          </MenuGroup>
          {importableScripts.map((fileScript) => {
            const runs = [
              ...(fileScript.runOnWorktreeCreate ? [gt`Runs in new worktrees`] : []),
              ...(fileScript.runOnSettle ? [gt`Runs on settle`] : []),
              ...(fileScript.previewUrl ? [gt`Opens a preview`] : []),
            ];
            return (
              <MenuItem
                key={`${fileScript.name} ${fileScript.command}`}
                onClick={() => void importFileScript(fileScript)}
              >
                <ScriptIcon icon={fileScript.icon ?? "play"} className="size-4 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div
                    dir={textDirection(fileScript.name)}
                    className="w-fit max-w-full truncate font-medium"
                  >
                    {fileScript.name}
                  </div>
                  <div className="truncate font-mono text-muted-foreground">
                    {fileScript.command}
                  </div>
                  {runs.length > 0 ? (
                    <div className="text-xs text-muted-foreground">{runs.join(", ")}</div>
                  ) : null}
                </div>
              </MenuItem>
            );
          })}
        </MenuPopup>
      </Menu>
    ) : null;

  const ownList = !isEnvironmentScope && (source === "project" || source === "mixed");
  const controls = (
    <div className="flex items-center gap-2">
      {importMenu}
      <Button
        size="sm"
        variant="outline"
        disabled={saving || !canWriteSettings || targets.length === 0}
        onClick={() => setRequest({ scriptId: null, initial: EMPTY_PROJECT_SCRIPT_INPUT })}
      >
        <PlusIcon />
        <T>Add action</T>
      </Button>
    </div>
  );

  return (
    <SettingsSection
      id="project-actions"
      title={isEnvironmentScope ? gt`Actions for every project` : gt`Actions`}
      titleAction={
        ownList && actionsLock.writable ? (
          <SettingResetButton
            ariaLabel={gt`Reset actions to default`}
            tooltip={gt`Use the shared actions again`}
            onClick={() => void persist(() => null)}
          />
        ) : isEnvironmentScope ? (
          <SettingsEnvironmentPicker offerAll />
        ) : undefined
      }
      description={
        isEnvironmentScope
          ? gt`Commands to run from the top bar or a shortcut, like a dev server. A project can have its own list instead.`
          : ownList || mixed || scripts.length === 0
            ? undefined
            : source === "t3.json"
              ? gt`From the repository's t3.json. A change here gives this project its own list.`
              : gt`Shared with every project. A change here gives this project its own list.`
      }
      headerAction={
        actionsLock.reason !== undefined ? (
          <SettingsInertControl reason={actionsLock.reason}>{controls}</SettingsInertControl>
        ) : (
          controls
        )
      }
    >
      {mixed ? (
        <SettingsEmpty>
          {isEnvironmentScope ? (
            <T>Your machines have different lists. Adding an action here adds it to all of them.</T>
          ) : (
            <T>
              The checkouts have different lists. Open one below to edit its own. Adding an action
              here adds it to all of them.
            </T>
          )}
        </SettingsEmpty>
      ) : (
        <ProjectActionsList
          shared={isEnvironmentScope}
          scripts={scripts}
          keybindings={keybindings}
          disabled={saving || actionsLock.reason !== undefined}
          onEdit={(script) => setRequest(editorRequestForScript(script, keybindings))}
        />
      )}
      {t3File.status === "invalid" ? (
        <div className="py-3">
          <SettingsNote tone="warning" title={gt`t3.json is invalid`}>
            <T>
              Its actions and icon are ignored until it can be read. Check the JSON syntax and the
              icon names.
            </T>
          </SettingsNote>
        </div>
      ) : null}
      {target && (
        <ProjectScriptEditorDialog
          environmentId={target.environmentId}
          editScope={AuthSettingsWriteScope}
          request={request}
          scripts={scripts}
          onSubmit={submit}
          onDelete={(id) =>
            void persist((current) => current.filter((script) => script.id !== id), id, null)
          }
          onClose={() => setRequest(null)}
        />
      )}
    </SettingsSection>
  );
}
