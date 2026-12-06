import { useAtomValue } from "@effect/atom-react";
import { withoutBots } from "@t3tools/client-runtime/state/bots";
import {
  MAX_BOT_NOTES_CHARS,
  type Bot,
  type EnvironmentId,
  isGroupBot,
  type ModelSelection,
  resolveBotProjectId,
} from "@t3tools/contracts";
import { pickModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { randomUUID } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useProjects } from "../../state/entities";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { resolveDefaultModelSettingsPresentation } from "./ProjectDefaultsSettings.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function BotsSettingsPanel() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { target } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["bots", "botFolders"]);
  const projects = useProjects();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const representative = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const defaultSelection = resolveDefaultModelSettingsPresentation(
    { entries, providers, settings, projectId: null },
    m,
  ).selection;
  const modelDisabledReason = useScopedModelDisabledReason(settings, entries);
  const bots = settings.bots;
  const soloBots = bots.filter((bot) => !isGroupBot(bot));
  const groups = bots.filter(isGroupBot);
  const environmentId = representative?.environmentId ?? null;

  const setBotNotes = useAtomCommand(serverEnvironment.setBotNotes);
  const save = (next: ReadonlyArray<Bot>) => updateSettings({ bots: next });
  const replace = (next: Bot) => save(bots.map((bot) => (bot.id === next.id ? next : bot)));
  const folders = settings.botFolders;
  const lastFolderId = bots.at(-1)?.folderId;
  const inLastFolder = lastFolderId === undefined ? {} : { folderId: lastFolderId };
  const lastProjectId = resolveBotProjectId(folders, inLastFolder);
  const addBot = () =>
    save([...bots, { id: randomUUID(), name: gt`New bot`, role: "", ...inLastFolder }]);
  const addGroup = () =>
    save([
      ...bots,
      {
        id: randomUUID(),
        name: gt`New group`,
        role: "",
        ...inLastFolder,
        members: soloBots
          .filter((bot) => resolveBotProjectId(folders, bot) === lastProjectId)
          .slice(0, 2)
          .map((bot) => bot.id),
      },
    ]);
  const remove = (removed: Bot) => {
    save(withoutBots(bots, new Set([removed.id])));
    if (environmentId !== null && !isGroupBot(removed))
      void setBotNotes({ environmentId, input: { botId: removed.id, notes: "" } });
  };
  const openProviderSetup = (instanceId: ModelSelection["instanceId"]) => {
    if (environmentId !== null)
      void navigate({ to: "/settings/providers", search: { environmentId, instanceId } });
  };
  const projectTitle = (projectId: string) =>
    projects.find((project) => project.environmentId === environmentId && project.id === projectId)
      ?.title ?? projectId;
  const rowProps = {
    folders: folders.map((folder) => ({
      id: folder.id,
      projectId: folder.projectId,
      label: `${projectTitle(folder.projectId)} / ${folder.name}`,
    })),
    entries,
    providers,
    defaultSelection,
    modelDisabledReason,
    environmentId,
    onChange: replace,
    onOpenProviderSetup: openProviderSetup,
  };

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="bots"
        title={gt`Bots`}
        headerAction={
          <Button size="xs" variant="outline" disabled={mixed} onClick={addBot}>
            <PlusIcon />
            <T>Add bot</T>
          </Button>
        }
      >
        {mixed ? (
          <SettingsRow
            serverScoped
            settingKeys={["bots"]}
            mixed
            title={gt`Bots differ`}
            description={gt`The selected environments have different bots. Select one environment to edit its bots.`}
          />
        ) : soloBots.length === 0 ? (
          <SettingsRow
            serverScoped
            settingKeys={["bots"]}
            title={gt`No bots yet`}
            description={gt`A bot has a name, a role and a model. Each one keeps an ongoing chat with you in the sidebar, inside its folder.`}
          />
        ) : (
          soloBots.map((bot) => (
            <BotRow key={bot.id} bot={bot} onRemove={() => remove(bot)} {...rowProps} />
          ))
        )}
      </SettingsSection>
      {!mixed ? (
        <SettingsSection
          id="bot-groups"
          title={gt`Group chats`}
          headerAction={
            <Button size="xs" variant="outline" disabled={soloBots.length === 0} onClick={addGroup}>
              <PlusIcon />
              <T>Add group chat</T>
            </Button>
          }
        >
          {groups.length === 0 ? (
            <SettingsRow
              serverScoped
              settingKeys={["bots"]}
              title={gt`No group chats yet`}
              description={gt`Give a group a task: its lead hands members their parts and tells you what they report back.`}
            />
          ) : (
            groups.map((group) => (
              <BotRow
                key={group.id}
                bot={group}
                soloBots={soloBots}
                onRemove={() => remove(group)}
                {...rowProps}
              />
            ))
          )}
        </SettingsSection>
      ) : null}
    </SettingsPageContainer>
  );
}

function BotRow(props: {
  readonly bot: Bot;
  /** Set for a group chat: the bots it may include. */
  readonly soloBots?: ReadonlyArray<Bot>;
  readonly folders: ReadonlyArray<{
    readonly id: string;
    readonly projectId: string;
    readonly label: string;
  }>;
  readonly entries: ReturnType<typeof providerInstanceEntriesFor>;
  readonly providers: Parameters<typeof getCustomModelOptionsByInstance>[1];
  readonly defaultSelection: ModelSelection | null;
  readonly modelDisabledReason: ReturnType<typeof useScopedModelDisabledReason>;
  readonly environmentId: EnvironmentId | null;
  readonly onChange: (next: Bot) => void;
  readonly onRemove: () => void;
  readonly onOpenProviderSetup: (instanceId: ModelSelection["instanceId"]) => void;
}) {
  const gt = useGT();
  const settings = useScopedSettings();
  const { bot, soloBots } = props;
  const isGroup = soloBots !== undefined;
  const ownModel = bot.modelSelection ?? null;
  const shownModel = ownModel ?? props.defaultSelection;
  const fieldId = (field: string) => `bot-${bot.id}-${field}`;
  const folderId = bot.folderId ?? "";
  const projectId = props.folders.find((folder) => folder.id === folderId)?.projectId ?? null;
  const setFolder = (next: string) => {
    const { folderId: _previous, ...rest } = bot;
    props.onChange(next === "" ? rest : { ...rest, folderId: next });
  };
  const setModel = (modelSelection: ModelSelection | null) => {
    const { modelSelection: _previous, ...rest } = bot;
    props.onChange(modelSelection === null ? rest : { ...rest, modelSelection });
  };
  const members = bot.members ?? [];
  const toggleMember = (id: string) => {
    const next = members.includes(id)
      ? members.filter((member) => member !== id)
      : [...members, id];
    if (next.length > 0) props.onChange({ ...bot, members: next });
  };
  const role = bot.role.trim();

  return (
    <SettingsRow
      serverScoped
      settingKeys={["bots"]}
      title={bot.name}
      description={role === "" ? null : role}
      control={
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Delete ${{ bot: bot.name }}`}
          onClick={props.onRemove}
        >
          <Trash2Icon />
        </Button>
      }
    >
      <div className="grid gap-3 pt-3 pb-2 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor={fieldId("name")}>
            <T>Name</T>
          </Label>
          <DraftInput
            id={fieldId("name")}
            size="sm"
            maxLength={64}
            value={bot.name}
            onCommit={(next) => {
              const name = next.trim();
              if (name !== "") props.onChange({ ...bot, name });
            }}
          />
        </div>
        <div className="grid gap-1.5">
          <Label>
            <T>Folder</T>
          </Label>
          <Select
            value={folderId}
            onValueChange={(value) => {
              if (value !== null) setFolder(value);
            }}
          >
            <SelectTrigger aria-label={gt`Folder for ${{ bot: bot.name }}`} size="sm">
              <SelectValue>
                {props.folders.find((folder) => folder.id === folderId)?.label ?? gt`No folder`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="">
                <T>No folder</T>
              </SelectItem>
              {props.folders.map((folder) => (
                <SelectItem key={folder.id} value={folder.id}>
                  {folder.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <div className="grid gap-1.5 sm:col-span-2">
          <Label htmlFor={fieldId("role")}>{isGroup ? <T>Purpose</T> : <T>Role</T>}</Label>
          <DraftInput
            id={fieldId("role")}
            size="sm"
            maxLength={2000}
            placeholder={
              isGroup
                ? gt`For example: Friday launch`
                : gt`For example: team lead, builder, research, email assistant`
            }
            value={bot.role}
            onCommit={(next) => props.onChange({ ...bot, role: next.trim() })}
          />
        </div>
        {isGroup ? (
          <div className="grid gap-1.5 sm:col-span-2">
            <span className="text-sm">
              <T>Members</T>
            </span>
            <div className="flex flex-wrap gap-1.5">
              {soloBots
                .filter(
                  (candidate) =>
                    members.includes(candidate.id) ||
                    (props.folders.find((folder) => folder.id === candidate.folderId)?.projectId ??
                      null) === projectId,
                )
                .map((candidate) => {
                  const index = members.indexOf(candidate.id);
                  return (
                    <Button
                      key={candidate.id}
                      size="xs"
                      variant={index === -1 ? "outline" : "secondary"}
                      aria-pressed={index !== -1}
                      onClick={() => toggleMember(candidate.id)}
                    >
                      {candidate.name}
                      {index === 0 ? (
                        <span className="text-muted-foreground">
                          <T>· lead</T>
                        </span>
                      ) : null}
                    </Button>
                  );
                })}
            </div>
            <p className="text-xs text-muted-foreground">
              <T>The first member you add leads the chat and answers you.</T>
            </p>
          </div>
        ) : (
          <>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:col-span-2">
              <span className="text-sm">
                <T>Model</T>
              </span>
              {shownModel ? (
                <ProviderModelPicker
                  environmentId={props.environmentId}
                  activeInstanceId={shownModel.instanceId}
                  model={shownModel.model}
                  lockedProvider={null}
                  instanceEntries={props.entries}
                  modelOptionsByInstance={getCustomModelOptionsByInstance(
                    settings,
                    props.providers,
                    shownModel.instanceId,
                    shownModel.model,
                  )}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  triggerAriaLabel={gt`Model for ${{ bot: bot.name }}`}
                  {...(ownModel === null ? { triggerLabel: gt`Default model` } : {})}
                  getModelDisabledReason={props.modelDisabledReason}
                  onOpenProviderSetup={props.onOpenProviderSetup}
                  onInstanceModelChange={(instanceId, model) => {
                    const reason = props.modelDisabledReason(instanceId, model);
                    if (reason) {
                      toastManager.add({
                        type: "error",
                        title: gt`Bot model not saved`,
                        description: reason,
                      });
                      return;
                    }
                    setModel(pickModelSelection(ownModel, instanceId, model));
                  }}
                />
              ) : (
                <span className="text-sm text-muted-foreground">
                  <T>No providers available</T>
                </span>
              )}
              {ownModel !== null ? (
                <SettingResetButton
                  ariaLabel={gt`Use the default model for ${{ bot: bot.name }}`}
                  onClick={() => setModel(null)}
                />
              ) : null}
            </div>
            {props.environmentId ? (
              <BotNotesField environmentId={props.environmentId} bot={bot} />
            ) : null}
          </>
        )}
      </div>
    </SettingsRow>
  );
}

function BotNotesField(props: { readonly environmentId: EnvironmentId; readonly bot: Bot }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, bot } = props;
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    serverEnvironment.botNotes({ environmentId, input: { botId: bot.id } }),
    m,
  );
  const canEdit = useAtomValue(serverEnvironment.setBotNotes.permissionAtom(environmentId));
  const setNotes = useAtomCommand(serverEnvironment.setBotNotes);
  const [draft, setDraft] = useState<string | null>(null);
  const saved = data?.notes ?? "";
  const shown = draft ?? saved;
  const dirty = draft !== null && draft !== saved;
  const fieldId = `bot-${bot.id}-notes`;
  const save = async (notes: string) => {
    const result = await setNotes({ environmentId, input: { botId: bot.id, notes } });
    if (result._tag !== "Success") return;
    setDraft(null);
    refresh();
  };

  return (
    <div className="grid gap-1.5 sm:col-span-2">
      <Label htmlFor={fieldId}>
        <T>Notes</T>
      </Label>
      <Textarea
        id={fieldId}
        size="sm"
        rows={3}
        maxLength={MAX_BOT_NOTES_CHARS}
        value={shown}
        disabled={!canEdit || isPending}
        placeholder={gt`${{ bot: bot.name }} saves here what its later chats should know.`}
        onChange={(event) => setDraft(event.target.value)}
      />
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      {canEdit && (dirty || shown !== "") ? (
        <div className="flex justify-end gap-1.5">
          {shown !== "" ? (
            <Button size="xs" variant="ghost" onClick={() => setDraft("")}>
              <T>Clear</T>
            </Button>
          ) : null}
          {dirty ? (
            <>
              <Button size="xs" variant="ghost" onClick={() => setDraft(null)}>
                <T>Cancel</T>
              </Button>
              <Button size="xs" onClick={() => void save(draft)}>
                <T>Save notes</T>
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
