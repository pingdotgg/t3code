import { useAtomValue } from "@effect/atom-react";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import { isBotsProject } from "@t3tools/client-runtime/state/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  Bot,
  BotAvatarId,
  BotGatewayInput,
  BotId,
  BotKind,
  BotUpsertInput,
  EnvironmentId,
  ModelSelection,
  ProjectId,
  AbilityAccessLevel,
  RuntimeMode,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { BrainIcon, ChevronRightIcon, FolderIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useClientSettings, useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { NO_PROVIDER_MODEL_SELECTION, providerInstanceEntriesFor } from "../../providerInstances";
import { botsEnvironment } from "../../state/bots";
import { useProjects } from "../../state/entities";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsSection } from "../settings/settingsLayout";
import { scheduledTaskDefaultModel } from "../settings/scheduledTasksSettings.logic";
import { WizardSteps } from "../ui/wizard";
import {
  BOT_ABILITY_LEVELS,
  BOT_ABILITY_PRESETS,
  applyBotAbilityLevels,
  botLocalMcpAllowed,
  botPresetLevels,
  canViewBotAdvanced,
  type BotAbilityPreset,
  BOT_ROUTINES_GLOBS,
  DEFAULT_BOT_ALLOW_GLOBS,
  botAbilityLevel,
  checkBotGlobs,
  setBotAbilityLevel,
  type BotAbilityId,
} from "./botAbilities.logic";
import { botProviderAccess, summarizeBotCapabilities } from "./botGuardrails.logic";
import { BotGatewayAbilities } from "./BotGatewayAbilities";
import {
  BotApprovalPolicySelect,
  BotCapabilityList,
  useBotApprovalPolicyCopy,
} from "./BotCapabilitySummary";
import { BOT_MASCOTS, BotAvatar, resolveBotAvatarId } from "./botPresentation";

const BOT_ABILITIES: ReadonlyArray<BotAbilityId> = ["files", "browser", "botOps"];

const splitLines = (value: string) =>
  value
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

const withGlobs = (allowText: string, globs: ReadonlyArray<string>) => {
  const lines = splitLines(allowText);
  const existing = new Set(lines);
  return [...lines, ...globs.filter((glob) => !existing.has(glob))].join("\n");
};

const splitList = (value: string) =>
  value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter((item) => item !== "");

export interface BotGatewayDraft {
  readonly name: string;
  readonly mcpUrl: string;
  readonly tokenUrl: string;
  readonly clientId: string;
  /** A new secret to store; empty keeps the stored one. */
  readonly clientSecret: string;
  readonly clientSecretSet: boolean;
  readonly subjectTokenType: string;
  /** `name=value`, one per line. */
  readonly extraParams: string;
  readonly ownerEmail: string;
}

export type BotWorkspaceMode = "brain" | "project";

export interface BotDraft {
  readonly id: BotId | null;
  readonly name: string;
  readonly kind: BotKind;
  readonly avatar: BotAvatarId | null;
  readonly instructions: string;
  readonly modelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
  readonly workspaceMode: BotWorkspaceMode;
  readonly brainPath: string | null;
  readonly projectId: string;
  readonly allow: string;
  readonly deny: string;
  readonly mcpServers: string;
  readonly wakeMentions: boolean;
  readonly wakeDirectMessages: boolean;
  readonly wakeRoutines: boolean;
  readonly enabled: boolean;
  readonly gateway: BotGatewayDraft | null;
  /** The bot had a gateway when the editor opened, so turning it off removes it. */
  readonly hadGateway: boolean;
}

const EMPTY_GATEWAY: BotGatewayDraft = {
  name: "",
  mcpUrl: "",
  tokenUrl: "",
  clientId: "",
  clientSecret: "",
  clientSecretSet: false,
  subjectTokenType: "",
  extraParams: "",
  ownerEmail: "",
};

const parseParams = (value: string) =>
  splitLines(value).flatMap((line) => {
    const at = line.indexOf("=");
    return at <= 0 ? [] : [{ name: line.slice(0, at).trim(), value: line.slice(at + 1).trim() }];
  });

const gatewayToDraft = (gateway: NonNullable<Bot["gateway"]>): BotGatewayDraft => ({
  name: gateway.name,
  mcpUrl: gateway.mcpUrl,
  tokenUrl: gateway.tokenUrl,
  clientId: gateway.clientId,
  clientSecret: "",
  clientSecretSet: gateway.clientSecretSet,
  subjectTokenType: gateway.subjectTokenType,
  extraParams: gateway.extraParams.map((param) => `${param.name}=${param.value}`).join("\n"),
  ownerEmail: gateway.ownerEmail ?? "",
});

const gatewayComplete = (gateway: BotGatewayDraft) =>
  [
    gateway.name,
    gateway.mcpUrl,
    gateway.tokenUrl,
    gateway.clientId,
    gateway.subjectTokenType,
  ].every((value) => value.trim() !== "") &&
  (gateway.clientSecretSet || gateway.clientSecret !== "");

const gatewayInput = (gateway: BotGatewayDraft): BotGatewayInput => ({
  name: gateway.name.trim(),
  mcpUrl: gateway.mcpUrl.trim(),
  tokenUrl: gateway.tokenUrl.trim(),
  clientId: gateway.clientId.trim(),
  subjectTokenType: gateway.subjectTokenType.trim(),
  extraParams: parseParams(gateway.extraParams),
  ...(gateway.ownerEmail.trim() === "" ? {} : { ownerEmail: gateway.ownerEmail.trim() }),
  ...(gateway.clientSecret === "" ? {} : { clientSecret: gateway.clientSecret }),
});

export const EMPTY_BOT_DRAFT: BotDraft = {
  id: null,
  name: "",
  kind: "personal",
  avatar: null,
  instructions: "",
  modelSelection: null,
  runtimeMode: "full-access",
  workspaceMode: "brain",
  brainPath: null,
  projectId: "",
  allow: DEFAULT_BOT_ALLOW_GLOBS.join("\n"),
  deny: "",
  mcpServers: "",
  wakeMentions: true,
  wakeDirectMessages: true,
  wakeRoutines: true,
  enabled: true,
  gateway: null,
  hadGateway: false,
};

export const botToDraft = (bot: Bot): BotDraft => ({
  id: bot.id,
  name: bot.name,
  kind: bot.kind,
  avatar: bot.avatar ?? null,
  instructions: bot.instructions,
  modelSelection: bot.modelSelection,
  runtimeMode: bot.runtimeMode,
  workspaceMode: bot.brainPath !== undefined ? "brain" : "project",
  brainPath: bot.brainPath ?? null,
  projectId: bot.brainPath !== undefined ? "" : bot.projectId,
  allow: bot.toolPolicy.allow.join("\n"),
  deny: bot.toolPolicy.deny.join("\n"),
  mcpServers: bot.toolPolicy.mcpServers.join(", "),
  wakeMentions: bot.wake.mentions,
  wakeDirectMessages: bot.wake.directMessages,
  wakeRoutines: bot.wake.routines,
  enabled: bot.enabled,
  gateway: bot.gateway === undefined ? null : gatewayToDraft(bot.gateway),
  hadGateway: bot.gateway !== undefined,
});

function Field({
  label,
  htmlFor,
  hint,
  children,
}: {
  readonly label: string;
  readonly htmlFor: string;
  readonly hint?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="min-w-0 space-y-2">
      <div className="space-y-0.5">
        <Label htmlFor={htmlFor}>{label}</Label>
        {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      </div>
      {children}
    </div>
  );
}

/** A full-width card row for inputs that need room, padded like a Settings row. */
function FieldRow({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return <div className={cn("space-y-4 px-3 py-4 sm:px-4", className)}>{children}</div>;
}

/** Mirrors `SettingsRow`: title and description on the left, the control on the right. */
function ControlRow({
  title,
  description,
  control,
}: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly control: ReactNode;
}) {
  return (
    <div className="@container/bot-row px-3 py-3.5 sm:px-4">
      <div className="flex flex-col gap-3 @min-[32rem]/bot-row:grid @min-[32rem]/bot-row:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]/bot-row:items-center @min-[32rem]/bot-row:gap-8">
        <div className="min-w-0 space-y-1">
          <h3 className="text-sm font-medium text-foreground">{title}</h3>
          {description ? (
            <p className="max-w-2xl text-pretty text-xs leading-normal text-muted-foreground">
              {description}
            </p>
          ) : null}
        </div>
        <div className="flex min-w-0 shrink-0 items-center gap-2 @min-[32rem]/bot-row:justify-end">
          {control}
        </div>
      </div>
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
  wizard = false,
  hostingControl,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly initial: BotDraft;
  readonly onClose?: () => void;
  readonly onSaved?: (bot: Bot) => void;
  readonly saveLabel?: string;
  readonly showCancel?: boolean;
  /** Creation: the four steps one at a time instead of one long page. */
  readonly wizard?: boolean;
  /** Where the bot runs; the form follows `environmentId` when it changes. */
  readonly hostingControl?: ReactNode;
  readonly className?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [draft, setDraft] = useState(initial);
  const [step, setStep] = useState(0);
  const [hoveredMascot, setHoveredMascot] = useState<BotAvatarId | null>(null);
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
  const selectedProjectId =
    draft.workspaceMode === "project"
      ? (projects.find((project) => project.id === draft.projectId)?.id ?? projects[0]?.id ?? "")
      : "";
  const selectedProject =
    selectedProjectId !== ""
      ? projects.find((project) => project.id === selectedProjectId)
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
  const activeMcpServers = splitList(draft.mcpServers);
  const toggleMcpServer = (name: string) => {
    const next = activeMcpServers.includes(name)
      ? activeMcpServers.filter((entry) => entry !== name)
      : [...activeMcpServers, name];
    set({ mcpServers: next.join(", ") });
  };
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
  const ownerOnly = botProviders.some(
    (entry) =>
      entry.instanceId === selection?.instanceId &&
      botProviderAccess(entry.snapshot, draft.kind) === "owner-only",
  );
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
  const allowLines = splitLines(draft.allow);
  const denyLines = splitLines(draft.deny);
  const attachedServers = [
    ...activeMcpServers,
    ...(draft.gateway !== null && draft.gateway.name.trim() !== ""
      ? [draft.gateway.name.trim()]
      : []),
  ];
  const allowIssues = checkBotGlobs(draft.allow, attachedServers);
  const denyIssues = checkBotGlobs(draft.deny, attachedServers).filter(
    (issue) => issue.kind === "invalid",
  );
  const globsValid = [...allowIssues, ...denyIssues].every((issue) => issue.kind !== "invalid");
  const abilityCopy = (ability: BotAbilityId) => {
    switch (ability) {
      case "files":
        return draft.workspaceMode === "project"
          ? {
              title: gt`Code in this project`,
              description: gt`Read the attached project, or also edit it and run commands.`,
            }
          : {
              title: gt`Notes and brain files`,
              description: gt`Read its own memory, notes and journal, or also edit them.`,
            };
      case "browser":
        return {
          title: gt`Browse the web`,
          description: gt`Open and use pages in this bot's own browser profile.`,
        };
      case "botOps":
        return {
          title: gt`Routines and helper bots`,
          description: gt`Manage its own schedules, hand off sub-tasks and message other bots.`,
        };
    }
  };
  const localMcpAllowed = botLocalMcpAllowed(draft.kind, false);
  const localMcpBlocked = !localMcpAllowed && activeMcpServers.length > 0;
  const stepsValid = [
    draft.name.trim() !== "",
    true,
    selection !== null &&
      (draft.workspaceMode === "brain" || selectedProjectId !== "") &&
      draft.instructions.length <= 20_000,
    globsValid && !localMcpBlocked && (draft.gateway === null || gatewayComplete(draft.gateway)),
  ];
  const lastStep = stepsValid.length - 1;
  const wizardSteps = [gt`Identity`, gt`Audience`, gt`Purpose`, gt`Abilities`];
  const canSave = canOperate && !saving && stepsValid.every(Boolean);
  const capabilitySummary = summarizeBotCapabilities({
    runtimeMode: draft.runtimeMode,
    allow: allowLines,
    deny: denyLines,
    mcpServers: activeMcpServers,
    gatewayName: draft.gateway === null ? null : draft.gateway.name.trim() || null,
  });
  const approvalCopy = useBotApprovalPolicyCopy(draft.runtimeMode);
  const workspaceProfile = useClientSettings((clientSettings) => clientSettings.workspaceProfile);
  const showAdvanced = canViewBotAdvanced(workspaceProfile);
  const [gatewayPending, setGatewayPending] = useState<
    Readonly<Record<string, AbilityAccessLevel>>
  >({});
  const applyPreset = (preset: BotAbilityPreset) =>
    set({
      allow: applyBotAbilityLevels(allowLines, botPresetLevels(preset), draft.workspaceMode).join(
        "\n",
      ),
    });
  const setGateway = (patch: Partial<BotGatewayDraft>) => {
    setSavedNote(false);
    setDraft((current) => ({
      ...current,
      gateway: { ...(current.gateway ?? EMPTY_GATEWAY), ...patch },
    }));
  };

  const selectedAvatar: BotAvatarId =
    draft.avatar ?? (draft.id !== null ? resolveBotAvatarId(null, draft.id) : "pip");

  const save = async () => {
    if (!canSave || selection === null) return;
    setFailure(null);
    setSavedNote(false);
    setSaving(true);
    const input: BotUpsertInput = {
      ...(draft.id ? { id: draft.id } : {}),
      name: draft.name.trim(),
      kind: draft.kind,
      ...(draft.avatar !== null ? { avatar: draft.avatar } : {}),
      instructions: draft.instructions,
      modelSelection: selection,
      runtimeMode: draft.runtimeMode,
      ...(draft.workspaceMode === "project"
        ? {
            projectId: selectedProjectId as ProjectId,
            workspaceStrategy: { type: "root" as const },
          }
        : {}),
      toolPolicy: {
        mcpServers: splitList(draft.mcpServers),
        allow: splitLines(draft.allow),
        deny: splitLines(draft.deny),
      },
      wake: {
        mentions: draft.wakeMentions,
        directMessages: draft.wakeDirectMessages,
        routines: draft.wakeRoutines,
      },
      enabled: draft.enabled,
      ...(draft.gateway !== null
        ? { gateway: gatewayInput(draft.gateway) }
        : draft.hadGateway
          ? { gateway: null }
          : {}),
    };
    const result = await upsert({ environmentId, input });
    setSaving(false);
    if (result._tag === "Success") {
      setSavedNote(true);
      // onSaved owns where to go next; closing as well would navigate away from the new bot.
      if (onSaved) onSaved(result.value.bot);
      else onClose?.();
      return;
    }
    setFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
  };

  const identityStep = (
    <>
      <SettingsSection title={gt`Identity`}>
        <FieldRow>
          <div className="min-w-0 space-y-2">
            <div className="space-y-0.5">
              <p id="bot-mascot-label" className="text-sm font-medium text-foreground">
                <T>Mascot</T>
              </p>
              <p className="text-xs text-muted-foreground">
                <T>Choose the character that represents this bot.</T>
              </p>
            </div>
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
                        onClick={() => set({ avatar: mascot.id })}
                        onPointerEnter={() => setHoveredMascot(mascot.id)}
                        onPointerLeave={() =>
                          setHoveredMascot((current) => (current === mascot.id ? null : current))
                        }
                        className={cn(
                          "flex cursor-pointer flex-col items-center gap-1.5 rounded-xl px-2 py-2.5 text-center outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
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
                      animated={selected || hoveredMascot === mascot.id}
                      interactive
                    />
                    <span className="text-xs leading-tight font-medium">{mascot.name}</span>
                  </SharedTooltipTrigger>
                );
              })}
            </div>
          </div>
        </FieldRow>
        <FieldRow>
          <div>
            <Field label={gt`Name`} htmlFor="bot-name">
              <Input
                id="bot-name"
                disabled={!canOperate}
                value={draft.name}
                onChange={(event) => set({ name: event.currentTarget.value })}
              />
            </Field>
          </div>
        </FieldRow>
      </SettingsSection>
    </>
  );

  const audienceStep = (
    <SettingsSection
      title={gt`Audience and hosting`}
      description={gt`Who the bot works for and where it runs. Its model and workspace are checked against this host.`}
    >
      <FieldRow>
        <Field label={gt`Kind`} htmlFor="bot-kind">
          <Select
            disabled={!canOperate}
            value={draft.kind}
            onValueChange={(kind) => kind && set({ kind })}
          >
            <SelectTrigger id="bot-kind">
              <SelectValue>
                {(kind: BotKind) => (kind === "team" ? gt`Team` : gt`Personal`)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="personal">
                <T>Personal</T>
              </SelectItem>
              <SelectItem value="team">
                <T>Team</T>
              </SelectItem>
            </SelectPopup>
          </Select>
        </Field>
      </FieldRow>
      {hostingControl}
      <ControlRow
        title={<T>Mentions</T>}
        description={<T>Wake when mentioned in a channel</T>}
        control={
          <Switch
            checked={draft.wakeMentions}
            disabled={!canOperate}
            onCheckedChange={(checked) => set({ wakeMentions: Boolean(checked) })}
            aria-label={gt`Wake on mentions`}
          />
        }
      />
      <ControlRow
        title={<T>Direct messages</T>}
        description={<T>Wake when someone messages this bot directly</T>}
        control={
          <Switch
            checked={draft.wakeDirectMessages}
            disabled={!canOperate}
            onCheckedChange={(checked) => set({ wakeDirectMessages: Boolean(checked) })}
            aria-label={gt`Wake on direct messages`}
          />
        }
      />
      <ControlRow
        title={<T>Routines</T>}
        description={<T>Allow scheduled and event-triggered routines</T>}
        control={
          <Switch
            checked={draft.wakeRoutines}
            disabled={!canOperate}
            onCheckedChange={(checked) => {
              const enabled = Boolean(checked);
              set({
                wakeRoutines: enabled,
                ...(enabled ? { allow: withGlobs(draft.allow, BOT_ROUTINES_GLOBS) } : {}),
              });
            }}
            aria-label={gt`Wake on routines`}
          />
        }
      />
    </SettingsSection>
  );

  const purposeStep = (
    <>
      <SettingsSection title={gt`Purpose and model`}>
        <FieldRow>
          <Field
            label={gt`Instructions`}
            htmlFor="bot-instructions"
            hint={gt`What this bot is for and how it should behave.`}
          >
            <Textarea
              id="bot-instructions"
              disabled={!canOperate}
              rows={6}
              className="max-h-80 overflow-y-auto"
              value={draft.instructions}
              onChange={(event) => set({ instructions: event.target.value })}
            />
          </Field>
        </FieldRow>
        <ControlRow
          title={<T>Model</T>}
          description={
            draft.kind === "team" ? (
              <T>Only providers that enforce bot tool permissions can run bots.</T>
            ) : null
          }
          control={
            <div className="flex min-w-0 flex-col items-start gap-1.5 @min-[32rem]/bot-row:items-end">
              <ProviderModelPicker
                environmentId={environmentId}
                disabled={saving || !canOperate}
                activeInstanceId={selection?.instanceId ?? NO_PROVIDER_MODEL_SELECTION.instanceId}
                model={selection?.model ?? ""}
                lockedProvider={null}
                instanceEntries={instanceEntries}
                modelOptionsByInstance={modelOptionsByInstance}
                isComposerOwned={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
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
                <p className="max-w-sm text-pretty text-xs text-muted-foreground">
                  <T>This provider can't limit the bot's tools, so only you can use this bot.</T>
                </p>
              ) : null}
            </div>
          }
        />
      </SettingsSection>
      <SettingsSection title={gt`Workspace`}>
        <ControlRow
          title={<T>Working folder</T>}
          description={
            draft.workspaceMode === "brain" ? (
              <T>
                Each bot gets its own folder with <code>AGENTS.md</code>, <code>MEMORY.md</code>,{" "}
                <code>notes/</code>, and <code>journal/</code> under T3's bots directory.
              </T>
            ) : (
              <T>The bot works inside an existing project's folder.</T>
            )
          }
          control={
            <ToggleGroup
              aria-label={gt`Bot workspace`}
              disabled={!canOperate}
              value={[draft.workspaceMode]}
              onValueChange={(next) => {
                const mode = next[0];
                if (mode === "brain" || mode === "project") {
                  set({ workspaceMode: mode });
                }
              }}
            >
              <ToggleGroupItem value="brain">
                <BrainIcon aria-hidden className="size-3.5" />
                <T>Dedicated brain folder</T>
              </ToggleGroupItem>
              <ToggleGroupItem value="project">
                <FolderIcon aria-hidden className="size-3.5" />
                <T>Attached project</T>
              </ToggleGroupItem>
            </ToggleGroup>
          }
        />
        {draft.workspaceMode === "brain" ? (
          draft.brainPath ? (
            <FieldRow className="space-y-1.5">
              <p className="text-sm font-medium text-foreground">
                <T>Brain folder</T>
              </p>
              <code className="block overflow-x-auto rounded-md bg-muted/50 px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
                {draft.brainPath}
              </code>
            </FieldRow>
          ) : null
        ) : (
          <ControlRow
            title={<T>Project</T>}
            description={<T>Its folder, settings, and MCP servers apply to this bot.</T>}
            control={
              <Select
                disabled={!canOperate}
                value={selectedProjectId}
                onValueChange={(id) => set({ projectId: id ?? "" })}
              >
                <SelectTrigger id="bot-project" aria-label={gt`Project`}>
                  <SelectValue placeholder={gt`Select a project`}>
                    {selectedProject?.title}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {projects.map((project) => (
                    <SelectItem key={project.id} value={project.id} label={project.title}>
                      <span className="block truncate">{project.title}</span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        )}
      </SettingsSection>
    </>
  );

  const approvalStep = (
    <>
      <SettingsSection
        title={gt`What this bot can do`}
        description={gt`New bots work on their own by default. This list follows every change below.`}
      >
        <ControlRow
          title={<T>Approval</T>}
          description={approvalCopy.description}
          control={
            <BotApprovalPolicySelect
              runtimeMode={draft.runtimeMode}
              disabled={!canOperate}
              onChange={(runtimeMode) => set({ runtimeMode })}
            />
          }
        />
        <FieldRow>
          <BotCapabilityList
            summary={capabilitySummary}
            mcpServers={activeMcpServers}
            gatewayName={draft.gateway === null ? null : draft.gateway.name.trim() || null}
          />
        </FieldRow>
      </SettingsSection>
      <SettingsSection title={gt`Abilities`} description={gt`What the bot may use, and for whom.`}>
        <ControlRow
          title={<T>Start from</T>}
          description={<T>Sets the abilities below; you can still change each one.</T>}
          control={
            <ToggleGroup
              aria-label={gt`Ability preset`}
              disabled={!canOperate}
              value={[]}
              onValueChange={(next) => {
                const preset = BOT_ABILITY_PRESETS.find((candidate) => candidate === next[0]);
                if (preset !== undefined) applyPreset(preset);
              }}
            >
              {BOT_ABILITY_PRESETS.map((preset) => (
                <ToggleGroupItem key={preset} value={preset}>
                  {preset === "assistant" ? (
                    <T>Assistant</T>
                  ) : preset === "coding" ? (
                    <T>Coding</T>
                  ) : preset === "triage" ? (
                    <T>Triage</T>
                  ) : preset === "research" ? (
                    <T>Research</T>
                  ) : (
                    <T>Chat only</T>
                  )}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          }
        />
        {BOT_ABILITIES.map((ability) => {
          const copy = abilityCopy(ability);
          return (
            <ControlRow
              key={ability}
              title={copy.title}
              description={copy.description}
              control={
                <ToggleGroup
                  aria-label={gt`${{ ability: copy.title }} access level`}
                  disabled={!canOperate}
                  value={[botAbilityLevel(ability, allowLines, denyLines)]}
                  onValueChange={(next) => {
                    const level = next[0];
                    if (level === "off" || level === "read" || level === "act") {
                      set({
                        allow: setBotAbilityLevel(
                          allowLines,
                          ability,
                          level,
                          draft.workspaceMode,
                        ).join("\n"),
                      });
                    }
                  }}
                >
                  {BOT_ABILITY_LEVELS[ability].map((level) => (
                    <ToggleGroupItem key={level} value={level}>
                      {level === "off" ? (
                        <T>Off</T>
                      ) : level === "read" ? (
                        <T>Read</T>
                      ) : BOT_ABILITY_LEVELS[ability].length === 2 ? (
                        <T>On</T>
                      ) : (
                        <T>Read & act</T>
                      )}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              }
            />
          );
        })}
        <BotGatewayAbilities
          state={null}
          pending={gatewayPending}
          disabled={!canOperate}
          onChange={(abilityId, access) =>
            setGatewayPending((current) => ({ ...current, [abilityId]: access }))
          }
        />
      </SettingsSection>

      {showAdvanced ? (
        <Collapsible>
          <CollapsibleTrigger className="group flex w-full items-center gap-2 px-3 text-left text-sm font-medium text-muted-foreground hover:text-foreground sm:px-4">
            <ChevronRightIcon
              aria-hidden
              className="size-3.5 shrink-0 transition-transform duration-200 group-data-panel-open:rotate-90"
            />
            <T>Advanced (admins and developers)</T>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div className="pt-4">
              <SettingsSection title={gt`Tools and gateway`}>
                <FieldRow>
                  <div className="grid grid-cols-1 gap-4 @min-[32rem]/bot-editor:grid-cols-2">
                    <Field
                      label={gt`Allowed tools`}
                      htmlFor="bot-allow"
                      hint={gt`One per line, * matches any`}
                    >
                      <Textarea
                        id="bot-allow"
                        aria-label={gt`Allowed tools`}
                        disabled={!canOperate}
                        rows={5}
                        // oxlint-disable-next-line t3code/no-untranslated-copy -- tool names, not prose
                        placeholder={"Read\nmcp__server__*"}
                        value={draft.allow}
                        onChange={(event) => set({ allow: event.target.value })}
                      />
                    </Field>
                    <Field
                      label={gt`Denied tools`}
                      htmlFor="bot-deny"
                      hint={gt`One per line, * matches any`}
                    >
                      <Textarea
                        id="bot-deny"
                        aria-label={gt`Denied tools`}
                        disabled={!canOperate}
                        rows={5}
                        placeholder="Bash"
                        value={draft.deny}
                        onChange={(event) => set({ deny: event.target.value })}
                      />
                    </Field>
                  </div>
                  {allowIssues.length + denyIssues.length > 0 ? (
                    <ul className="space-y-1 text-xs">
                      {[...allowIssues, ...denyIssues].map((issue) => (
                        <li
                          key={`${issue.kind}:${issue.line}:${issue.glob}`}
                          role={issue.kind === "invalid" ? "alert" : undefined}
                          className={
                            issue.kind === "invalid" ? "text-destructive" : "text-muted-foreground"
                          }
                        >
                          {issue.kind === "invalid"
                            ? gt`Line ${{ line: issue.line }}: "${{ glob: issue.glob }}" isn't a valid pattern. Use letters, digits, _, -, : and *.`
                            : gt`Line ${{ line: issue.line }}: "${{ glob: issue.glob }}" needs the ${{ server: issue.server }} MCP server, which isn't attached.`}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </FieldRow>
                <FieldRow>
                  <Field
                    label={gt`MCP servers`}
                    htmlFor="bot-mcp"
                    hint={
                      localMcpAllowed
                        ? gt`Servers not listed here are not attached`
                        : gt`Team bots can't use local MCP servers unless an org admin allows it.`
                    }
                  >
                    {configuredMcpNames.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {configuredMcpNames.map((serverName) => {
                          const attached = activeMcpServers.includes(serverName);
                          return (
                            <button
                              key={serverName}
                              type="button"
                              aria-pressed={attached}
                              disabled={!canOperate || (!localMcpAllowed && !attached)}
                              onClick={() => toggleMcpServer(serverName)}
                              className="cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              <Badge variant={attached ? "default" : "outline"}>{serverName}</Badge>
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                    <Input
                      id="bot-mcp"
                      aria-label={gt`MCP servers`}
                      disabled={!canOperate}
                      value={draft.mcpServers}
                      onChange={(event) => set({ mcpServers: event.currentTarget.value })}
                    />
                    {localMcpBlocked ? (
                      <p role="alert" className="text-xs text-destructive">
                        <T>Remove these servers to save, or make the bot Personal.</T>
                      </p>
                    ) : null}
                  </Field>
                </FieldRow>
                <ControlRow
                  title={<T>Gateway</T>}
                  description={
                    <T>
                      An MCP server the bot reaches as itself, acting for whoever asked. Each turn
                      trades the bot's client credentials for a short-lived token in that person's
                      name. Its tools still need an allowed-tools entry.
                    </T>
                  }
                  control={
                    <Switch
                      checked={draft.gateway !== null}
                      disabled={!canOperate}
                      onCheckedChange={(checked) =>
                        set({ gateway: checked ? (initial.gateway ?? EMPTY_GATEWAY) : null })
                      }
                      aria-label={gt`Use a gateway`}
                    />
                  }
                />
                {draft.gateway !== null ? (
                  <FieldRow>
                    <div className="grid grid-cols-1 gap-4 @min-[32rem]/bot-editor:grid-cols-2">
                      <Field
                        label={gt`Server name`}
                        htmlFor="bot-gateway-name"
                        hint={gt`Tools are mcp__<name>__*`}
                      >
                        <Input
                          id="bot-gateway-name"
                          disabled={!canOperate}
                          value={draft.gateway.name}
                          onChange={(event) => setGateway({ name: event.currentTarget.value })}
                        />
                      </Field>
                      <Field label={gt`MCP URL`} htmlFor="bot-gateway-mcp-url">
                        <Input
                          id="bot-gateway-mcp-url"
                          type="url"
                          disabled={!canOperate}
                          value={draft.gateway.mcpUrl}
                          onChange={(event) => setGateway({ mcpUrl: event.currentTarget.value })}
                        />
                      </Field>
                      <Field label={gt`Token URL`} htmlFor="bot-gateway-token-url">
                        <Input
                          id="bot-gateway-token-url"
                          type="url"
                          disabled={!canOperate}
                          value={draft.gateway.tokenUrl}
                          onChange={(event) => setGateway({ tokenUrl: event.currentTarget.value })}
                        />
                      </Field>
                      <Field label={gt`Subject token type`} htmlFor="bot-gateway-subject-type">
                        <Input
                          id="bot-gateway-subject-type"
                          disabled={!canOperate}
                          value={draft.gateway.subjectTokenType}
                          onChange={(event) =>
                            setGateway({ subjectTokenType: event.currentTarget.value })
                          }
                        />
                      </Field>
                    </div>
                  </FieldRow>
                ) : null}
                {draft.gateway !== null ? (
                  <FieldRow>
                    <div className="grid grid-cols-1 gap-4 @min-[32rem]/bot-editor:grid-cols-2">
                      <Field label={gt`Client ID`} htmlFor="bot-gateway-client-id">
                        <Input
                          id="bot-gateway-client-id"
                          disabled={!canOperate}
                          value={draft.gateway.clientId}
                          onChange={(event) => setGateway({ clientId: event.currentTarget.value })}
                        />
                      </Field>
                      <Field
                        label={gt`Client secret`}
                        htmlFor="bot-gateway-client-secret"
                        hint={draft.gateway.clientSecretSet ? gt`Set` : gt`Not set`}
                      >
                        <Input
                          id="bot-gateway-client-secret"
                          type="password"
                          autoComplete="off"
                          disabled={!canOperate}
                          placeholder={
                            draft.gateway.clientSecretSet ? gt`Leave empty to keep it` : ""
                          }
                          value={draft.gateway.clientSecret}
                          onChange={(event) =>
                            setGateway({ clientSecret: event.currentTarget.value })
                          }
                        />
                      </Field>
                      <Field
                        label={gt`Your email at the gateway`}
                        htmlFor="bot-gateway-owner-email"
                        hint={gt`For messages you send from T3 Code`}
                      >
                        <Input
                          id="bot-gateway-owner-email"
                          type="email"
                          disabled={!canOperate}
                          value={draft.gateway.ownerEmail}
                          onChange={(event) =>
                            setGateway({ ownerEmail: event.currentTarget.value })
                          }
                        />
                      </Field>
                      <Field
                        label={gt`Extra parameters`}
                        htmlFor="bot-gateway-params"
                        hint={gt`name=value, one per line`}
                      >
                        <Textarea
                          id="bot-gateway-params"
                          size="sm"
                          disabled={!canOperate}
                          value={draft.gateway.extraParams}
                          onChange={(event) => setGateway({ extraParams: event.target.value })}
                        />
                      </Field>
                    </div>
                  </FieldRow>
                ) : null}
              </SettingsSection>
            </div>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </>
  );

  return (
    <div className={cn("@container/bot-editor space-y-8", className)}>
      {wizard ? (
        <>
          <WizardSteps
            steps={wizardSteps}
            currentStep={step}
            onStepChange={setStep}
            isStepDisabled={(target) =>
              target > step && !stepsValid.slice(0, target).every(Boolean)
            }
          />
          {[identityStep, audienceStep, purposeStep, approvalStep][step]}
        </>
      ) : (
        <>
          {identityStep}
          {audienceStep}
          {purposeStep}
          {approvalStep}
        </>
      )}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 px-3 pt-2 sm:px-4">
          <label className="flex items-center gap-2.5 text-sm font-medium text-foreground">
            <Switch
              checked={draft.enabled}
              disabled={!canOperate}
              onCheckedChange={(checked) => set({ enabled: Boolean(checked) })}
              aria-label={gt`Enabled`}
            />
            <T>Enabled</T>
          </label>
          <div className="flex items-center gap-2">
            {savedNote && !showCancel ? (
              <span className="text-xs text-muted-foreground">
                <T>Saved</T>
              </span>
            ) : null}
            {showCancel && onClose && (!wizard || step === 0) ? (
              <Button variant="ghost" disabled={saving} onClick={onClose}>
                <T>Cancel</T>
              </Button>
            ) : null}
            {wizard && step > 0 ? (
              <Button variant="ghost" disabled={saving} onClick={() => setStep(step - 1)}>
                <T>Back</T>
              </Button>
            ) : null}
            {wizard && step < lastStep ? (
              <Button disabled={!stepsValid[step]} onClick={() => setStep(step + 1)}>
                <T>Next</T>
              </Button>
            ) : (
              <Button disabled={!canSave} onClick={() => void save()}>
                {saveLabel ?? <T>Save</T>}
              </Button>
            )}
          </div>
        </div>
        {failure ? (
          <p role="alert" className="px-3 text-sm text-destructive sm:px-4">
            {failure}
          </p>
        ) : null}
      </div>
    </div>
  );
}
