import { useAtomValue } from "@effect/atom-react";
import type { ProjectRuntimeId } from "@t3tools/contracts";
import * as Result from "effect/Result";
import { PlusIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { ensureLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import type { EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentSessionState } from "../../state/session";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { AddProjectRuntimeDialog } from "./AddProjectRuntimeDialog";
import { ProjectRuntimeEditor } from "./ProjectRuntimeEditor";
import { ProjectRuntimeTest } from "./ProjectRuntimeTest";
import {
  draftFromRuntime,
  runtimeDraftsEqual,
  runtimeEntries,
  runtimeFromDraft,
  type ProjectRuntimeDraft,
} from "./ProjectRuntimesSettings.logic";
import {
  classifyProviderEnvironmentAccess,
  resolveRemoteOperateAccess,
} from "./ProviderSettingsPanel.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsGroup } from "./SettingsGroup";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSaveProjectRuntime } from "./useSaveProjectRuntime";

export function ProjectRuntimesSettingsPanel() {
  const setting = useSearchableSetting();
  const { scope, environment } = useSettingsScope();
  const connected = environment?.connection.phase === "connected";
  return (
    <SettingsPageContainer className="@container/runtimes gap-8">
      {connected &&
      environment.serverConfig !== null &&
      environment.serverConfig.environment.capabilities.projectRuntimeSettings !== true ? (
        <SettingsSection {...setting("runtimes")}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>
              Update T3 Code on <Var>{environment.label}</Var> to set up runtimes.
            </T>
          </p>
        </SettingsSection>
      ) : connected ? (
        <EnvironmentRuntimes
          key={environment.environmentId}
          environment={environment}
          projectScoped={scope.kind === "project" || scope.kind === "checkout"}
        />
      ) : (
        <SettingsSection {...setting("runtimes")}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Connect an environment to set up the runtimes its projects run in.</T>
          </p>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

interface EditState {
  readonly key: string;
  readonly draft: ProjectRuntimeDraft;
  readonly submitted: boolean;
  readonly saveError: string | null;
}

function EnvironmentRuntimes({
  environment,
  projectScoped,
}: {
  readonly environment: EnvironmentPresentation;
  readonly projectScoped: boolean;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const messages = useMessages();
  const environmentId = environment.environmentId;
  const sessionState = useEnvironmentSessionState(environmentId);
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: sessionState.data,
      isPending: sessionState.isPending,
      hasError: sessionState.hasError,
    }),
  });
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const readOnly = access.kind !== "editable" || projectScoped || !canUpdateSettings;
  const runtimes = useEnvironmentSettings(environmentId, (settings) => settings.runtimes);
  const entries = runtimeEntries(runtimes);
  const save = useSaveProjectRuntime(environmentId);

  const [selectedId, setSelectedId] = useState<ProjectRuntimeId | null>(null);
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [edit, setEdit] = useState<EditState | null>(null);

  const selected =
    entries.find(([id]) => id === selectedId) ?? (selectedId === null ? entries[0] : undefined);
  const selectedRuntimeId = selected?.[0];
  const saved = selected?.[1];
  const savedDraft = saved === undefined ? undefined : draftFromRuntime(saved);
  const editKey = `${environmentId}:${selectedRuntimeId}`;
  const current = edit?.key === editKey ? edit : null;
  const draft = current?.draft ?? savedDraft;
  const dirty =
    draft !== undefined && savedDraft !== undefined && !runtimeDraftsEqual(draft, savedDraft);
  const validation = draft === undefined ? null : runtimeFromDraft(draft, messages);
  const issues = validation !== null && Result.isFailure(validation) ? validation.failure : {};

  const confirmDiscard = async () => {
    if (!dirty || saved === undefined) return true;
    return ensureLocalApi().dialogs.confirm(
      gt`Discard unsaved changes to ${{ name: saved.displayName }}?`,
    );
  };

  const select = async (id: ProjectRuntimeId) => {
    if (id === selectedRuntimeId) return;
    if (!(await confirmDiscard())) return;
    setEdit(null);
    setSelectedId(id);
  };

  const onSave = async () => {
    if (selectedRuntimeId === undefined || validation === null) return;
    const submitted = { key: editKey, draft: draft!, submitted: true, saveError: null };
    setEdit(submitted);
    if (Result.isFailure(validation)) return;
    setSaving(true);
    const result = await save(selectedRuntimeId, validation.success);
    setSaving(false);
    if (result.ok) {
      setEdit(null);
    } else if (!result.interrupted) {
      setEdit({ ...submitted, saveError: result.message });
    }
  };

  const onRemove = async () => {
    if (selectedRuntimeId === undefined || saved === undefined) return;
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Remove the ${{ name: saved.displayName }} runtime?\nProjects set to run in it will show it as missing until you pick another Run in.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    const result = await save(selectedRuntimeId, null);
    if (!result.ok && !result.interrupted) {
      toastManager.add({
        type: "error",
        title: gt`Could not remove the runtime`,
        description: result.message,
      });
      return;
    }
    setEdit(null);
    setSelectedId(null);
  };

  const addButton = (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      onClick={() => setAdding(true)}
      aria-label={gt`Add runtime`}
    >
      <PlusIcon />
    </Button>
  );

  return (
    <>
      <SettingsSection
        {...setting("runtimes")}
        variant="plain"
        titleAction={
          readOnly ? null : (
            <SharedTooltipTrigger
              render={addButton}
              label={
                <>
                  <T>Add runtime</T>
                </>
              }
            />
          )
        }
      >
        {projectScoped ? (
          <p className="px-3 text-xs text-muted-foreground sm:px-4">
            <T>Environment-wide setting. Select an environment to change it.</T>
          </p>
        ) : null}
        {readOnly && !projectScoped ? (
          <SettingsGroup divided={false} className="overflow-hidden">
            <SettingsRow
              title={gt`Limited permissions`}
              description={gt`This session can view ${{ environment: environment.label }}'s runtimes but can't change them.`}
            />
          </SettingsGroup>
        ) : null}
        <SettingsGroup
          divided={false}
          className="overflow-hidden @min-[48rem]/runtimes:grid @min-[48rem]/runtimes:h-[42rem] @min-[48rem]/runtimes:grid-cols-[17rem_minmax(0,1fr)]"
        >
          <div className="border-b border-border/60 bg-muted/10 @min-[48rem]/runtimes:flex @min-[48rem]/runtimes:min-h-0 @min-[48rem]/runtimes:flex-col @min-[48rem]/runtimes:border-r @min-[48rem]/runtimes:border-b-0">
            <ScrollArea
              scrollFade
              chainVerticalScroll
              className="@min-[48rem]/runtimes:min-h-0 @min-[48rem]/runtimes:flex-1"
            >
              <div className="divide-y divide-border/50">
                {entries.map(([id, runtime]) => (
                  <button
                    key={id}
                    type="button"
                    aria-current={id === selectedRuntimeId}
                    className={cn(
                      "flex w-full cursor-pointer flex-col gap-0.5 px-3 py-3 text-left outline-none transition-colors hover:bg-muted/25 focus-visible:bg-muted/25 sm:px-4",
                      id === selectedRuntimeId && "bg-muted/40",
                    )}
                    onClick={() => void select(id)}
                  >
                    <span className="truncate text-sm font-medium text-foreground">
                      {runtime.displayName}
                    </span>
                    <span className="truncate font-mono text-xs text-muted-foreground">{id}</span>
                  </button>
                ))}
                {readOnly ? null : (
                  <button
                    type="button"
                    className="flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-left text-sm text-muted-foreground transition-colors outline-none hover:bg-muted/25 hover:text-foreground focus-visible:bg-muted/25 focus-visible:text-foreground sm:px-4"
                    onClick={() => setAdding(true)}
                  >
                    <PlusIcon className="size-4 shrink-0" />
                    <T>Add runtime</T>
                  </button>
                )}
              </div>
            </ScrollArea>
          </div>
          <div className="min-w-0 @min-[48rem]/runtimes:min-h-0">
            {selectedRuntimeId !== undefined && draft !== undefined ? (
              <ScrollArea scrollFade chainVerticalScroll className="@min-[48rem]/runtimes:h-full">
                <ProjectRuntimeEditor
                  key={editKey}
                  runtimeId={selectedRuntimeId}
                  draft={draft}
                  onDraftChange={(next) =>
                    setEdit({
                      key: editKey,
                      draft: next,
                      submitted: current?.submitted ?? false,
                      saveError: null,
                    })
                  }
                  issues={issues}
                  showIssues={current?.submitted ?? false}
                  readOnly={readOnly}
                  dirty={dirty}
                  saving={saving}
                  saveError={current?.saveError ?? null}
                  onSave={() => void onSave()}
                  onDiscard={() => setEdit(null)}
                  onRemove={() => void onRemove()}
                  test={
                    <ProjectRuntimeTest
                      environmentId={environmentId}
                      runtimeId={selectedRuntimeId}
                      dirty={dirty}
                    />
                  }
                />
              </ScrollArea>
            ) : (
              <div className="space-y-3 p-6 text-sm text-muted-foreground">
                <p>
                  <T>No runtimes configured. Add one from a preset.</T>
                </p>
                {readOnly ? null : (
                  <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
                    <PlusIcon className="size-3.5" aria-hidden />
                    <T>Add runtime</T>
                  </Button>
                )}
              </div>
            )}
          </div>
        </SettingsGroup>
      </SettingsSection>
      {adding && !readOnly ? (
        <AddProjectRuntimeDialog
          environmentId={environmentId}
          environmentLabel={environment.label}
          existingIds={new Set(Object.keys(runtimes ?? {}))}
          onClose={() => setAdding(false)}
          onAdded={(id) => {
            setEdit(null);
            setSelectedId(id);
          }}
        />
      ) : null}
    </>
  );
}
