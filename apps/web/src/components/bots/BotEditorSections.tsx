import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { AbilityAccessLevel } from "@t3tools/contracts/mcpGateway";
import type { Bot } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  type LucideIcon,
  WrenchIcon,
  Clock3Icon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  BrainIcon,
  ChevronRightIcon,
  FolderIcon,
  UsersIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { teamRelayEnvironment } from "../../state/teamRelay";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { BotAccessModeToggle, BotFullAccessNote } from "./BotAccessMode";
import { BotFullAccessOffer } from "./BotFullAccessOffer";
import {
  BOT_ABILITY_LEVELS,
  BOT_ABILITY_PRESETS,
  allowForAccessMode,
  applyBotAbilityLevels,
  botAccessMode,
  botPresetLevels,
  canViewBotAdvanced,
  type BotAbilityPreset,
  BOT_ROUTINES_GLOBS,
  botAbilityLevel,
  setBotAbilityLevel,
  type BotAbilityId,
} from "./botAbilities.logic";
import { summarizeBotCapabilities } from "./botGuardrails.logic";
import { BotGatewayAbilities } from "./BotGatewayAbilities";
import { BotAccessList } from "./BotAccessList";
import { BotWriteGrants } from "./BotWriteWindows";
import { BotConfigureTruHub } from "./BotConfigureTruHub";
import { BotOwnerGateway } from "./BotOwnerGateway";
import {
  BotApprovalPolicySelect,
  BotCapabilityList,
  useBotApprovalPolicyCopy,
} from "./BotCapabilitySummary";
import {
  EMPTY_GATEWAY,
  ownerGatewayDraft,
  withGlobs,
  type BotDraft,
  type BotGatewayDraft,
  type botToolState,
} from "./botEditor.logic";

const BOT_ABILITIES: ReadonlyArray<BotAbilityId> = ["files", "browser", "botOps"];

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

interface OwnerGatewayProps {
  readonly ownerGatewayServers: ReadonlyArray<string>;
  readonly environmentId: EnvironmentId;
  /** The bot as the server reports it now; undefined while creating one. */
  readonly savedBot: Bot | undefined;
}

interface SectionProps {
  readonly draft: BotDraft;
  readonly set: (patch: Partial<BotDraft>) => void;
  readonly canOperate: boolean;
}

function Section({
  title,
  description,
  icon: Icon,
  children,
  invalid = false,
}: {
  readonly title: string;
  readonly description: string;
  readonly icon: LucideIcon;
  readonly children: ReactNode;
  readonly invalid?: boolean;
}) {
  return (
    <Collapsible>
      <CollapsibleTrigger
        aria-label={title}
        aria-description={description}
        className="group flex w-full items-center gap-3 px-4 py-3.5 text-left hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <Icon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
        <span className="grid min-w-0 flex-1 gap-0.5">
          <span className="text-sm font-medium text-foreground">{title}</span>
          <span className={cn("text-sm text-muted-foreground", invalid && "text-destructive")}>
            {description}
          </span>
        </span>
        <ChevronRightIcon
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground group-data-panel-open:rotate-90"
        />
      </CollapsibleTrigger>
      <CollapsiblePanel animate={false}>
        <div className="divide-y divide-border/60 border-t border-border/60">{children}</div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function Abilities({
  draft,
  set,
  canOperate,
  tools,
  ownerGateway,
}: SectionProps & {
  readonly tools: ReturnType<typeof botToolState>;
  readonly ownerGateway: OwnerGatewayProps;
}) {
  const gt = useGT();
  const { allowLines, denyLines, activeMcpServers } = tools;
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
  const capabilitySummary = summarizeBotCapabilities({
    runtimeMode: draft.runtimeMode,
    allow: allowLines,
    deny: denyLines,
    mcpServers: activeMcpServers,
    gatewayName: draft.gateway === null ? null : draft.gateway.name.trim() || null,
  });
  const [gatewayPending, setGatewayPending] = useState<
    Readonly<Record<string, AbilityAccessLevel>>
  >({});
  const fullAccess = botAccessMode(allowLines) === "full";
  const applyPreset = (preset: BotAbilityPreset) =>
    set({
      allow: applyBotAbilityLevels(allowLines, botPresetLevels(preset), draft.workspaceMode).join(
        "\n",
      ),
    });

  return (
    <Section
      icon={WrenchIcon}
      title={gt`What it can use`}
      description={gt`Choose which files, websites and other bots it can work with.`}
    >
      <FieldRow>
        {ownerGateway.savedBot === undefined ? null : (
          <BotFullAccessOffer
            environmentId={ownerGateway.environmentId}
            bot={ownerGateway.savedBot}
            canOperate={canOperate}
            // The server now stores the answer; the draft follows it, so a later save keeps it.
            onAnswered={(answered) =>
              set({
                allow: answered.toolPolicy.allow.join("\n"),
                ...ownerGatewayDraft(answered.toolPolicy.ownerGateway),
              })
            }
          />
        )}
        <BotCapabilityList
          summary={capabilitySummary}
          mcpServers={activeMcpServers}
          gatewayName={draft.gateway === null ? null : draft.gateway.name.trim() || null}
        />
      </FieldRow>
      <ControlRow
        title={<T>Access</T>}
        description={
          <T>
            New bots get full access. Narrow it to what this bot needs; deny lines in Advanced still
            apply.
          </T>
        }
        control={
          <BotAccessModeToggle
            allow={allowLines}
            disabled={!canOperate}
            onChange={(mode) => set({ allow: allowForAccessMode(mode, allowLines).join("\n") })}
          />
        }
      />
      {fullAccess ? (
        <FieldRow>
          <BotFullAccessNote />
        </FieldRow>
      ) : null}
      {fullAccess ? null : (
        <ControlRow
          title={<T>Start from</T>}
          description={<T>Sets the abilities below; you can still change each one.</T>}
          control={
            <ToggleGroup
              className="max-w-full flex-wrap *:flex-auto"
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
      )}
      {(fullAccess ? [] : BOT_ABILITIES).map((ability) => {
        const copy = abilityCopy(ability);
        return (
          <ControlRow
            key={ability}
            title={copy.title}
            description={copy.description}
            control={
              <ToggleGroup
                className="max-w-full flex-wrap *:flex-auto"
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
      <BotOwnerGateway
        environmentId={ownerGateway.environmentId}
        savedBot={ownerGateway.savedBot}
        draft={draft}
        set={set}
        canOperate={canOperate}
        gatewayServers={ownerGateway.ownerGatewayServers}
      />
      <BotConfigureTruHub
        environmentId={ownerGateway.environmentId}
        savedBot={ownerGateway.savedBot}
        draft={draft}
        set={set}
        canOperate={canOperate}
      />
    </Section>
  );
}

function Access({
  environmentId,
  savedBot,
  ...props
}: SectionProps & { readonly environmentId: EnvironmentId; readonly savedBot: Bot | undefined }) {
  const gt = useGT();
  const messages = useMessages();
  const listed = props.draft.access.mode === "listed";
  const candidates = useEnvironmentQuery(
    listed ? teamRelayEnvironment.peopleCandidates({ environmentId, input: {} }) : null,
    messages,
  );
  const count = props.draft.access.people.length;
  return (
    <Section
      icon={UsersIcon}
      title={gt`Who can use it`}
      description={
        listed
          ? gt`Only you and ${plural(
              { count },
              { one: part`${{ count }} listed person`, other: part`${{ count }} listed people` },
            )}`
          : gt`Everyone in the org`
      }
    >
      <BotAccessList
        candidates={candidates.data?.people ?? null}
        candidatesFailed={candidates.error !== null}
        openWindows={
          savedBot?.kind === "team" ? (
            <BotWriteGrants environmentId={environmentId} botId={savedBot.id} />
          ) : null
        }
        {...props}
      />
    </Section>
  );
}

function Wake({ draft, set, canOperate }: SectionProps) {
  const gt = useGT();
  return (
    <Section
      icon={Clock3Icon}
      title={gt`When it wakes up`}
      description={gt`Choose which messages and routines start the bot.`}
    >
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
    </Section>
  );
}

function Safety({ draft, set, canOperate }: SectionProps) {
  const gt = useGT();
  const approvalCopy = useBotApprovalPolicyCopy(draft.runtimeMode);

  return (
    <Section
      icon={ShieldCheckIcon}
      title={gt`Safety`}
      description={gt`Decide when the bot needs your approval.`}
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
    </Section>
  );
}

interface WorkspaceProps {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly selectedProject: EnvironmentProject | undefined;
}

function Workspace({
  draft,
  set,
  canOperate,
  projects,
  selectedProject,
}: SectionProps & WorkspaceProps) {
  const gt = useGT();
  const missingProject = draft.workspaceMode === "project" && !selectedProject;
  return (
    <Section
      icon={FolderIcon}
      title={gt`Where it runs`}
      invalid={missingProject}
      description={
        missingProject
          ? gt`Select a project`
          : gt`Use a private folder or work in an existing project.`
      }
    >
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
            className="max-w-full flex-wrap *:flex-auto"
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
              value={selectedProject?.id ?? ""}
              onValueChange={(id) =>
                set({ projectId: id ?? "", workspaceStrategy: { type: "root" } })
              }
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
    </Section>
  );
}

interface AdvancedProps {
  readonly tools: ReturnType<typeof botToolState>;
  readonly initial: BotDraft;
  readonly configuredMcpNames: ReadonlyArray<string>;
}

function Advanced({
  draft,
  set,
  canOperate,
  initial,
  tools,
  configuredMcpNames,
}: SectionProps & AdvancedProps) {
  const gt = useGT();
  const { activeMcpServers, allowIssues, denyIssues, localMcpAllowed, localMcpBlocked } = tools;
  const toggleMcpServer = (name: string) => {
    const next = activeMcpServers.includes(name)
      ? activeMcpServers.filter((entry) => entry !== name)
      : [...activeMcpServers, name];
    set({ mcpServers: next.join(", ") });
  };

  const setGateway = (patch: Partial<BotGatewayDraft>) =>
    set({ gateway: { ...(draft.gateway ?? EMPTY_GATEWAY), ...patch } });
  return (
    <Section
      icon={SlidersHorizontalIcon}
      title={gt`Advanced`}
      invalid={!tools.valid}
      description={
        tools.valid
          ? gt`Set tool rules, connect servers and manage the gateway.`
          : gt`Check tool rules, servers and gateway details before saving.`
      }
    >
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
          <Field label={gt`Denied tools`} htmlFor="bot-deny" hint={gt`One per line, * matches any`}>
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
                className={issue.kind === "invalid" ? "text-destructive" : "text-muted-foreground"}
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
              ? gt`Attached as well as your MCP gateway, with only the tools allowed above`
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
            An MCP server the bot reaches as itself, acting for whoever asked. Each turn trades the
            bot's client credentials for a short-lived token in that person's name. Its tools still
            need an allowed-tools entry.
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
                onChange={(event) => setGateway({ subjectTokenType: event.currentTarget.value })}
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
                placeholder={draft.gateway.clientSecretSet ? gt`Leave empty to keep it` : ""}
                value={draft.gateway.clientSecret}
                onChange={(event) => setGateway({ clientSecret: event.currentTarget.value })}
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
                onChange={(event) => setGateway({ ownerEmail: event.currentTarget.value })}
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
    </Section>
  );
}

export function BotEditorSections({
  projects,
  selectedProject,
  tools,
  initial,
  configuredMcpNames,
  ownerGatewayServers,
  environmentId,
  savedBot,
  ...props
}: SectionProps & WorkspaceProps & AdvancedProps & OwnerGatewayProps) {
  const workspaceProfile = useClientSettings((clientSettings) => clientSettings.workspaceProfile);
  const showAdvanced = canViewBotAdvanced(workspaceProfile);

  return (
    <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/70">
      <Abilities
        {...props}
        tools={tools}
        ownerGateway={{ ownerGatewayServers, environmentId, savedBot }}
      />
      {props.draft.kind === "team" ? (
        <Access {...props} environmentId={environmentId} savedBot={savedBot} />
      ) : null}
      <Wake {...props} />
      <Safety {...props} />
      <Workspace {...props} projects={projects} selectedProject={selectedProject} />
      {showAdvanced ? (
        <Advanced
          {...props}
          tools={tools}
          initial={initial}
          configuredMcpNames={configuredMcpNames}
        />
      ) : null}
    </div>
  );
}
