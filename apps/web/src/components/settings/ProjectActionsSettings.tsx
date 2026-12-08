import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useScopedSettingsWriteAllowed } from "./useScopedSettings";
import { scopedSettingsTargetMember } from "./scopedSettings";
import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { EnvironmentId, type T3ProjectFileScript } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { ChevronDownIcon, PlusIcon, RefreshCwIcon } from "lucide-react";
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
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ProjectActionsList } from "./ProjectActionsList";
import { ProjectActionsSyncDialog } from "./ProjectActionsSyncDialog";
import { projectScriptContentsEqual } from "../../projectScripts";
import { useProjectScriptSettings } from "./useProjectScriptSettings";
import {
  SettingsInertControl,
  SettingsRow,
  SettingsSection,
  useSettingsControlLock,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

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
    (candidate) => !projectScriptContentsEqual(candidate.settings.defaultProjectScripts, scripts),
  );
  const differentIds = targets.some((candidate) =>
    candidate.settings.defaultProjectScripts.some(
      (script, index) => script.id !== scripts[index]?.id,
    ),
  );
  const canWriteSettings = useScopedSettingsWriteAllowed();
  const [request, setRequest] = useState<ProjectScriptEditorRequest | null>(null);
  const [syncOpen, setSyncOpen] = useState(false);
  const syncGroup = scope.kind === "project" || scope.kind === "checkout" ? scope.group : null;
  const canSync =
    syncGroup && new Set(syncGroup.memberProjects.map((member) => member.environmentId)).size > 1;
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
          label: `${settingsScopeEnvironmentLabel(environment, environments)}${member ? ` · ${member.workspaceRoot ?? member.title}` : ""}`,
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
              size="xs"
              variant="ghost"
              disabled={saving || !canWriteSettings}
              type="button"
            />
          }
        >
          <T>Import scripts</T>
          <ChevronDownIcon className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuGroup>
            <MenuGroupLabel>
              <T>Import from t3.json</T>
            </MenuGroupLabel>
            <p className="px-2 pb-2 text-pretty text-sm text-muted-foreground">
              <T>Add actions declared by this checkout without editing them first.</T>
            </p>
          </MenuGroup>
          <MenuSeparator />
          {importableScripts.map((fileScript) => (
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
                <div className="truncate font-mono text-muted-foreground">{fileScript.command}</div>
              </div>
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    ) : null;

  return (
    <SettingsSection
      id="project-actions"
      title={isEnvironmentScope ? gt`Default actions` : gt`Actions`}
      description={
        isEnvironmentScope
          ? gt`Inherited by every project on this environment unless overridden.`
          : undefined
      }
      headerAction={
        importMenu && actionsLock.reason !== undefined ? (
          <SettingsInertControl reason={actionsLock.reason}>{importMenu}</SettingsInertControl>
        ) : (
          importMenu
        )
      }
    >
      {mixed || differentIds ? (
        <SettingsRow
          title={
            mixed ? gt`Different actions across checkouts` : gt`Actions match across checkouts`
          }
          description={gt`Choose a checkout above to edit its actions and shortcuts. Adding an action here adds it to every selected checkout.`}
        />
      ) : (
        <ProjectActionsList
          scripts={scripts}
          keybindings={keybindings}
          disabled={saving || !canWriteSettings}
          onEdit={(script) => setRequest(editorRequestForScript(script, keybindings))}
        />
      )}
      {canSync ? (
        <SettingsRow
          title={gt`Copy actions between environments`}
          description={gt`Choose a source checkout to replace the action lists on this project's other connected environments.`}
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={saving || targets.length === 0}
              onClick={() => setSyncOpen(true)}
            >
              <RefreshCwIcon />
              <T>Sync actions</T>
            </Button>
          }
        />
      ) : null}
      <SettingsRow
        serverScoped
        settingKeys={ACTION_SETTING_KEYS}
        mixed={mixed}
        title={
          <span className="inline-flex items-center gap-2">
            <PlusIcon className="size-3.5 text-muted-foreground" />
            {gt`Add action`}
          </span>
        }
        description={
          isEnvironmentScope
            ? gt`Runs in each project's checkout or worktree, with an optional shortcut.`
            : gt`Runs in this checkout or its worktree, with an optional shortcut.`
        }
        onResetOverride={() => void persist(() => null)}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={saving || !canWriteSettings || targets.length === 0}
            onClick={() => setRequest({ scriptId: null, initial: EMPTY_PROJECT_SCRIPT_INPUT })}
          >
            <PlusIcon className="size-3.5" />
            {gt({ context: "verb, adds a project action" })`Add`}
          </Button>
        }
      />
      {t3File.status === "invalid" ? (
        <SettingsRow
          title={gt`t3.json is invalid`}
          description={gt`A t3.json exists in this checkout but fails to parse, so every action and icon it declares is ignored. Check the JSON syntax and icon values.`}
          className="text-warning"
        />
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
      {syncOpen && syncGroup ? (
        <ProjectActionsSyncDialog
          group={syncGroup}
          initialProjectKey={representativeMember?.physicalProjectKey ?? null}
          onClose={() => setSyncOpen(false)}
        />
      ) : null}
    </SettingsSection>
  );
}
