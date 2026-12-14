import { useAtomValue } from "@effect/atom-react";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import { isBotsProject } from "@t3tools/client-runtime/state/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { Bot, BotAvatarId, EnvironmentId } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { useNavigate } from "@tanstack/react-router";
import {
  ChevronDownIcon,
  NotebookPenIcon,
  MailIcon,
  ListChecksIcon,
  UserRoundIcon,
  UsersRoundIcon,
} from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { NO_PROVIDER_MODEL_SELECTION, providerInstanceEntriesFor } from "../../providerInstances";
import { botsEnvironment } from "../../state/bots";
import { useProjects } from "../../state/entities";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import { scheduledTaskDefaultModel } from "../settings/scheduledTasksSettings.logic";
import { botProviderAccess } from "./botGuardrails.logic";
import { BOT_MASCOTS, buildBotRouteParams, BotAvatar, resolveBotAvatarId } from "./botPresentation";
import { toastManager } from "../ui/toast";
import { botToolState, botUpsertInput, type BotDraft } from "./botEditor.logic";
import { BotEditorSections } from "./BotEditorSections";

function newBotDraft(initial: BotDraft): BotDraft {
  if (initial.id !== null || initial.avatar !== null) return initial;
  const mascot = BOT_MASCOTS[Math.floor(Math.random() * BOT_MASCOTS.length)]!;
  return { ...initial, avatar: mascot.id, name: initial.name || mascot.name };
}

function BotCharacterPicker({
  draft,
  canOperate,
  onSelect,
}: {
  readonly draft: BotDraft;
  readonly canOperate: boolean;
  readonly onSelect: (avatar: BotAvatarId) => void;
}) {
  const messages = useMessages();
  const [hoveredMascot, setHoveredMascot] = useState<BotAvatarId | null>(null);
  const selectedAvatar: BotAvatarId =
    draft.avatar ?? (draft.id !== null ? resolveBotAvatarId(null, draft.id) : "pip");

  return (
    <div className="space-y-2">
      <p id="bot-mascot-label" className="text-sm font-medium text-foreground">
        <T>Character</T>
      </p>
      <div
        role="group"
        aria-labelledby="bot-mascot-label"
        className="grid grid-cols-4 gap-2 @min-[36rem]/bot-editor:grid-cols-8"
      >
        {BOT_MASCOTS.map((mascot) => {
          const selected = selectedAvatar === mascot.id;
          return (
            <SharedTooltipTrigger
              key={mascot.id}
              label={messages(mascot.tagline)}
              side="top"
              render={
                <button
                  type="button"
                  aria-pressed={selected}
                  disabled={!canOperate}
                  onClick={() => onSelect(mascot.id)}
                  onPointerEnter={() => setHoveredMascot(mascot.id)}
                  onPointerLeave={() =>
                    setHoveredMascot((current) => (current === mascot.id ? null : current))
                  }
                  className={cn(
                    "flex cursor-pointer flex-col items-center gap-1.5 rounded-xl px-2 py-2.5 text-center outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                    selected
                      ? "bg-accent/60 text-foreground ring-2 ring-inset ring-ring"
                      : "bg-muted/35 text-muted-foreground ring-1 ring-inset ring-border/60 hover:bg-accent/40 hover:text-foreground",
                  )}
                />
              }
            >
              <BotAvatar
                seed={mascot.id}
                avatar={mascot.id}
                size="lg"
                state={selected || hoveredMascot === mascot.id ? "ready" : "idle"}
                animated={false}
                interactive
              />
              <span className="text-xs leading-tight font-medium">{mascot.name}</span>
            </SharedTooltipTrigger>
          );
        })}
      </div>
    </div>
  );
}

function InstructionExamples({
  value,
  disabled,
  onChange,
}: {
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (instructions: string) => void;
}) {
  const gt = useGT();
  const examples = [
    {
      icon: NotebookPenIcon,
      title: gt`Summarize notes`,
      text: gt`Turn my meeting notes into a short summary. List who agreed to do what and when.`,
    },
    {
      icon: MailIcon,
      title: gt`Draft replies`,
      text: gt`Help me write short, friendly replies to messages I share. Ask me for any missing details.`,
    },
    {
      icon: ListChecksIcon,
      title: gt`Plan my day`,
      text: gt`Help me pick my three most important tasks and make a plan that leaves time for breaks.`,
    },
  ];
  return (
    <div className="flex flex-wrap gap-2">
      {examples.map(({ icon: Icon, title, text }) => (
        <Button
          key={title}
          size="lg"
          variant="outline"
          disabled={disabled || value.endsWith(text)}
          onClick={() => {
            const replace =
              value.trim() === "" || examples.some((example) => value === example.text);
            onChange(replace ? text : value + "\n" + text);
          }}
        >
          <Icon aria-hidden />
          {title}
        </Button>
      ))}
    </div>
  );
}

/** Shared create/edit form for a bot, reused across Settings, Comms, and the Bots workspace. */
export function BotEditorForm({
  environmentId,
  initial,
  onClose,
  onSaved,
  saveLabel,
  showCancel = true,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly initial: BotDraft;
  readonly onClose?: () => void;
  readonly onSaved?: (bot: Bot) => void;
  readonly saveLabel?: string;
  readonly showCancel?: boolean;
  readonly className?: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const creating = initial.id === null;
  const [draft, setDraft] = useState(() => newBotDraft(initial));
  const [saving, setSaving] = useState(false);
  const [savedNote, setSavedNote] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const canOperate = useAtomValue(botsEnvironment.upsert.permissionAtom(environmentId));
  const upsert = useAtomCommand(botsEnvironment.upsert, {
    label: "save bot",
    reportFailure: false,
  });
  const settings = useEnvironmentSettings(environmentId);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const allProjects = useProjects();
  const projects = allProjects.filter(
    (project) =>
      project.environmentId === environmentId &&
      !isBotsProject(project, serverConfig?.botsWorkspaceRoot) &&
      (project.archivedAt == null || project.id === initial.projectId),
  );

  const selectedProject =
    draft.workspaceMode === "project"
      ? draft.projectId === ""
        ? projects[0]
        : projects.find((project) => project.id === draft.projectId)
      : undefined;
  const configuredMcpNames = Array.from(
    new Set([
      ...Object.keys(settings.mcpServers ?? {}),
      ...Object.keys(
        selectedProject
          ? (settings.projectSettingsOverrides[selectedProject.id]?.mcpServers ?? {})
          : {},
      ),
    ]),
  ).toSorted();
  const instanceEntries = providerInstanceEntriesFor(
    providers,
    settings,
    selectedProject?.id ?? null,
  );
  const botProviders = instanceEntries.filter(
    (entry) => botProviderAccess(entry.snapshot, draft.kind) !== "disabled",
  );
  const unsupported = gt`This provider cannot enforce bot tool permissions.`;
  const picked = draft.modelSelection;
  const selection =
    picked === null
      ? scheduledTaskDefaultModel(settings, selectedProject ?? null, botProviders)
      : botProviders.some((entry) => entry.enabled && entry.instanceId === picked.instanceId)
        ? picked
        : null;
  const activeProvider = botProviders.find((entry) => entry.instanceId === selection?.instanceId);
  const ownerOnly =
    activeProvider && botProviderAccess(activeProvider.snapshot, draft.kind) === "owner-only";
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId ?? null,
    selection?.model ?? "",
  );
  const set = (patch: Partial<BotDraft>) => {
    setSavedNote(false);
    setDraft((current) => ({ ...current, ...patch }));
  };

  const tools = botToolState(draft);
  const canSave =
    canOperate &&
    !saving &&
    draft.name.trim() !== "" &&
    draft.instructions.length <= 20_000 &&
    selection !== null &&
    (draft.workspaceMode === "brain" || selectedProject !== undefined) &&
    tools.valid;

  const save = async () => {
    if (!canSave || selection === null) return;
    setFailure(null);
    setSavedNote(false);
    setSaving(true);

    const input = botUpsertInput(draft, selection, selectedProject?.id);
    const result = await upsert({ environmentId, input });
    setSaving(false);
    if (result._tag === "Success") {
      setSavedNote(true);

      if (creating) {
        const bot = result.value.bot;
        toastManager.add({
          type: "success",
          title: gt`You can change what ${{ name: bot.name }} can do anytime in Settings.`,
          actionProps: {
            children: gt`Settings`,
            onClick: () =>
              void navigate({
                to: "/bots/$environmentId/$botId",
                params: buildBotRouteParams(environmentId, bot.id),
                search: { tab: "settings" },
              }),
          },
        });
      }
      // onSaved owns where to go next; closing as well would navigate away from the new bot.
      if (onSaved) onSaved(result.value.bot);
      else onClose?.();
      return;
    }
    setFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
  };

  return (
    <div className={cn("@container/bot-editor space-y-6", className)}>
      {creating ? (
        <h2 className="text-2xl font-semibold tracking-tight text-foreground">
          <T>Create a bot</T>
        </h2>
      ) : null}
      <div className="grid gap-5">
        <div className="flex flex-wrap items-end gap-x-5 gap-y-3">
          <div className="min-w-0 flex-1 basis-48 space-y-2">
            <Label htmlFor="bot-name">
              <T>Name</T>
            </Label>
            <Input
              size="lg"
              id="bot-name"
              disabled={!canOperate}
              value={draft.name}
              onChange={(event) => set({ name: event.currentTarget.value })}
            />
          </div>
          <ToggleGroup
            size="default"
            aria-label={gt`Who can use this bot?`}
            disabled={!canOperate}
            value={[draft.kind]}
            onValueChange={([kind]) => {
              if (kind === "team" || kind === "personal") {
                set({ kind });
              }
            }}
          >
            <ToggleGroupItem value="personal">
              <UserRoundIcon aria-hidden />
              <T>Just me</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="team">
              <UsersRoundIcon aria-hidden />
              <T>Team</T>
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
        {/* Character and color picker slot. */}
        <BotCharacterPicker
          draft={draft}
          canOperate={canOperate}
          onSelect={(avatar) => set({ avatar })}
        />
        <div className="space-y-2">
          <Label htmlFor="bot-instructions">
            <T>What do you want it to do?</T>
          </Label>
          <Textarea
            size="lg"
            id="bot-instructions"
            disabled={!canOperate}
            rows={creating ? 5 : 4}
            placeholder={gt`Describe the help you need in your own words.`}
            value={draft.instructions}
            onChange={(event) => set({ instructions: event.currentTarget.value })}
          />
          {draft.instructions.length > 20_000 ? (
            <p role="alert" className="text-sm text-destructive">
              <T>Use 20,000 characters or fewer.</T>
            </p>
          ) : null}
          {creating ? (
            <InstructionExamples
              disabled={!canOperate}
              value={draft.instructions}
              onChange={(instructions) => set({ instructions })}
            />
          ) : null}
        </div>
        <div className="min-w-0 space-y-2">
          <p className="text-sm font-medium text-foreground">
            <T>Model</T>
          </p>
          <ProviderModelPicker
            environmentId={environmentId}
            disabled={saving || !canOperate}
            activeInstanceId={selection?.instanceId ?? NO_PROVIDER_MODEL_SELECTION.instanceId}
            model={selection?.model ?? ""}
            lockedProvider={null}
            instanceEntries={instanceEntries}
            modelOptionsByInstance={modelOptionsByInstance}
            isComposerOwned={false}
            triggerClassName={cn(
              SETTINGS_PICKER_TRIGGER_CLASSNAME,
              "h-10 w-full sm:max-w-none px-3 text-start",
            )}
            triggerDetail={activeProvider?.displayName ?? null}
            triggerSuffix={
              <>
                {activeProvider ? (
                  <span className="max-w-[45%] truncate text-muted-foreground">
                    {activeProvider.displayName}
                  </span>
                ) : null}
                <ChevronDownIcon aria-hidden />
              </>
            }
            getModelDisabledReason={(instanceId) =>
              botProviders.some((entry) => entry.instanceId === instanceId) ? null : unsupported
            }
            getInstanceDisabledReason={(instanceId) =>
              botProviders.some((entry) => entry.instanceId === instanceId) ? null : unsupported
            }
            onInstanceModelChange={(instanceId, model) =>
              set({ modelSelection: createModelSelection(instanceId, model) })
            }
          />
          {ownerOnly ? (
            <p className="text-pretty text-sm text-muted-foreground">
              <T>This provider can't limit the bot's tools, so only you can use this bot.</T>
            </p>
          ) : null}

          {draft.kind === "team" ? (
            <p className="text-sm text-muted-foreground">
              <T>Team bots need a provider that can limit their tools.</T>
            </p>
          ) : null}
          {selection === null ? (
            <p role="alert" className="text-sm text-muted-foreground">
              <T>Choose an available model to continue.</T>
            </p>
          ) : null}
        </div>
      </div>
      {creating ? null : (
        <BotEditorSections
          draft={draft}
          initial={initial}
          canOperate={canOperate}
          set={set}
          tools={tools}
          projects={projects}
          selectedProject={selectedProject}
          configuredMcpNames={configuredMcpNames}
        />
      )}
      <div className="flex flex-wrap items-center justify-end gap-3 border-t border-border/70 pt-5">
        {creating ? (
          <p className="min-w-0 flex-1 basis-52 text-sm text-muted-foreground">
            <T>Your bot can work on its own and check in with you.</T>
          </p>
        ) : (
          <label className="me-auto flex items-center gap-2.5 text-sm font-medium text-foreground">
            <Switch
              checked={draft.enabled}
              disabled={!canOperate}
              onCheckedChange={(checked) => set({ enabled: Boolean(checked) })}
              aria-label={gt`Enabled`}
            />
            <T>Enabled</T>
          </label>
        )}
        {savedNote && !showCancel ? (
          <span role="status" className="text-sm text-muted-foreground">
            <T>Saved</T>
          </span>
        ) : null}
        {showCancel && onClose ? (
          <Button size="xl" variant="ghost" disabled={saving} onClick={onClose}>
            <T>Cancel</T>
          </Button>
        ) : null}
        <Button size="xl" disabled={!canSave} onClick={() => void save()}>
          {creating ? <T>Create bot</T> : (saveLabel ?? <T>Save</T>)}
        </Button>
      </div>
      {failure ? (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      ) : null}
    </div>
  );
}
