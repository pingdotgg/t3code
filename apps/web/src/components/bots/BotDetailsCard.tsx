import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { deriveThreadSubagentsOverview } from "@t3tools/client-runtime/state/thread-subagents";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import {
  BROWSER_PROFILE_NAME_MAX_LENGTH,
  findBrowserProfile,
  resolveBrowserProfiles,
} from "@t3tools/contracts/browserProfile";
import { type Bot, type BotUpsertInput } from "@t3tools/contracts/bots";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { fileBasename } from "@t3tools/shared/path";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  BookOpenIcon,
  BrainIcon,
  ChevronRightIcon,
  Clock3Icon,
  CloudIcon,
  EyeIcon,
  ExternalLinkIcon,
  FolderIcon,
  GitForkIcon,
  GlobeIcon,
  type LucideIcon,
  MessagesSquareIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  SquarePenIcon,
  UsersIcon,
  WrenchIcon,
} from "lucide-react";
import { type ReactElement, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { botsEnvironment } from "~/state/bots";
import {
  useDescendantSubagentShells,
  useHiddenThreadKeys,
  useProject,
  useQuietThreadProjection,
  useQuietThreadShell,
  useReopenedRemoteTasks,
} from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { useBotApprovalPolicyCopy } from "./BotCapabilitySummary";
import { BotDetailsModelPicker } from "./BotDetailsModelPicker";
import { BotAvatar, type BotDrawerSection, type BotSpriteState } from "./botPresentation";

function BotDetailsRow({
  icon: Icon,
  label,
  value,
  warning,
  info,
  pressed,
  tooltip,
  disabled = false,
  render,
  onClick,
  chevron = !render,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly value?: string | number | null;
  readonly warning?: string | null;
  readonly info?: string | null;
  readonly pressed?: boolean;
  readonly tooltip?: string | null;
  readonly disabled?: boolean;
  readonly render?: ReactElement;
  readonly onClick?: () => void;
  readonly chevron?: boolean;
}) {
  const row = (
    <ThreadDetailsControl
      variant="ghost"
      size="sm"
      render={render}
      data-pressed={pressed || undefined}
      disabled={disabled && !tooltip}
      aria-disabled={disabled || undefined}
      onClick={disabled ? undefined : onClick}
    >
      <Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
        {label}
      </span>
      {chevron ? (
        <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs tabular-nums text-muted-foreground">
          {warning || info ? (
            <span className={cn("size-1.5 rounded-full", warning ? "bg-warning" : "bg-info")}>
              <span className="sr-only">{warning ?? info}</span>
            </span>
          ) : null}
          {value != null ? (
            <span dir="auto" className="max-w-28 truncate">
              {value}
            </span>
          ) : null}
          <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground/70" />
        </span>
      ) : null}
    </ThreadDetailsControl>
  );
  return tooltip ? <SharedTooltipTrigger render={row} label={tooltip} side="left" /> : row;
}

export function BotDetailsCard({
  environmentId,
  bot,
  activeThreadId,
  activeSection,
  browserOpen,
  subagentsOpen,
  canOpenBrowser,
  browserDisabledReason,
  onOpenSection,
  onOpenBrowser,
  onOpenSubagents,
  onNewChat,
  showWork,
  onToggleShowWork,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly activeThreadId: ThreadId | null;
  readonly activeSection: BotDrawerSection | null;
  readonly browserOpen: boolean;
  readonly subagentsOpen: boolean;
  readonly canOpenBrowser: boolean;
  readonly browserDisabledReason: string | null;
  readonly onOpenSection: (section: BotDrawerSection) => void;
  readonly onOpenBrowser: () => void;
  readonly onOpenSubagents: () => void;
  readonly onNewChat: () => void;
  readonly showWork?: boolean;
  readonly onToggleShowWork?: (show: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const approvalCopy = useBotApprovalPolicyCopy(bot.runtimeMode);
  const detailsArea = workspaceAreaProps("details", 3, gt`Bot details`);
  const project = useProject({ environmentId, projectId: bot.projectId });
  const canOperate = useAtomValue(botsEnvironment.upsert.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(botsEnvironment.setEnabled, {
    label: "toggle bot enabled",
    reportFailure: false,
  });
  const upsert = useAtomCommand(botsEnvironment.upsert, {
    label: "use brain folder",
    reportFailure: false,
  });
  const routines = useEnvironmentQuery(
    botsEnvironment.routines({ environmentId, input: { botId: bot.id } }),
  );
  const skills = useEnvironmentQuery(
    botsEnvironment.skills({ environmentId, input: { botId: bot.id } }),
  );
  const brainPath = bot.brainPath ?? null;
  const userBrowserProfiles = useClientSettings((settings) => settings.browserProfiles);
  const activeThreadRef =
    activeThreadId === null ? null : scopeThreadRef(environmentId, activeThreadId);
  const activeThreadShell = useQuietThreadShell(activeThreadRef);
  const activeThreadProjection = useQuietThreadProjection(activeThreadRef)?.projection ?? null;
  const descendantSubagentShells = useDescendantSubagentShells(activeThreadRef);
  const hiddenThreadKeys = useHiddenThreadKeys();
  const reopenedRemoteTasks = useReopenedRemoteTasks(activeThreadRef);
  const relayEnvId = useTeamRelayChatEnvironmentId();
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [migratingBrain, setMigratingBrain] = useState(false);

  const routineData = routines.data;
  const routineCount = routineData?.routines.length ?? 0;
  const routineHasIssue =
    routineData !== null && (routineData.health !== "ok" || routineData.pause !== null);

  const skillList = skills.data?.skills ?? [];
  const activeSkillCount = skillList.filter((skill) => skill.acceptedVersion !== null).length;
  const pendingSkillCount = skillList.reduce(
    (sum, skill) => sum + skill.versions.filter((version) => version.status === "pending").length,
    0,
  );

  const subagentsOverview =
    activeThreadId === null
      ? null
      : deriveThreadSubagentsOverview({
          currentThreadId: activeThreadId,
          projection: activeThreadProjection,
          shells: descendantSubagentShells,
          reopenedRemoteTaskIds: reopenedRemoteTasks,
          isThreadHidden: (targetId) =>
            hiddenThreadKeys.has(scopedThreadKey(scopeThreadRef(environmentId, targetId))),
          resolve: messages,
        });
  const runningSubagents = Math.max(
    subagentsOverview?.liveCount ?? 0,
    activeThreadShell?.runningSubagentCount ?? 0,
  );
  const totalSubagents = Math.max(subagentsOverview?.totalCount ?? 0, runningSubagents);
  const subagentNeedsAttention = descendantSubagentShells.some(
    (shell) => subagentRequest(shell) !== null,
  );

  const resolvedBrowserProfiles = resolveBrowserProfiles(userBrowserProfiles);
  const existingBrowserProfile = findBrowserProfile(resolvedBrowserProfiles, bot.browserProfileId);
  const browserProfileLabel =
    existingBrowserProfile?.name ??
    (bot.browserProfileId !== undefined
      ? gt`Bot: ${{ name: bot.name }}`.trim().slice(0, BROWSER_PROFILE_NAME_MAX_LENGTH)
      : null);

  const toolCount = bot.toolPolicy.mcpServers.length + (bot.gateway ? 1 : 0);
  const needsYou =
    activeThreadShell?.hasPendingApprovals ||
    activeThreadShell?.hasPendingUserInput ||
    subagentNeedsAttention;
  const botWorking =
    (activeThreadShell !== null && isThreadWorking(activeThreadShell)) || runningSubagents > 0;
  const botState: BotSpriteState = !bot.enabled
    ? "off"
    : needsYou
      ? "ready"
      : botWorking
        ? "working"
        : "idle";

  const handleToggleEnabled = async (checked: boolean) => {
    setToggleError(null);
    const result = await setEnabled({
      environmentId,
      input: { id: bot.id, enabled: checked },
    });
    if (result._tag !== "Success") {
      setToggleError(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
    }
  };

  const handleUseBrainFolder = async () => {
    if (!canOperate || migratingBrain) return;
    setToggleError(null);
    setMigratingBrain(true);
    const input: BotUpsertInput = {
      id: bot.id,
      name: bot.name,
      kind: bot.kind,
      ...(bot.avatar !== undefined ? { avatar: bot.avatar } : {}),
      instructions: bot.instructions,
      modelSelection: bot.modelSelection,
      runtimeMode: bot.runtimeMode,
      toolPolicy: bot.toolPolicy,
      wake: bot.wake,
      enabled: bot.enabled,
    };
    const result = await upsert({ environmentId, input });
    setMigratingBrain(false);
    if (result._tag !== "Success") {
      setToggleError(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
    }
  };

  return (
    <aside
      {...detailsArea}
      data-thread-details-panel="inline"
      className="absolute inset-x-3 top-3 z-20 flex max-h-[35%] flex-col @[46rem]/bot-pane:inset-x-auto @[46rem]/bot-pane:right-3 @[46rem]/bot-pane:w-(--thread-details-panel-width) @[46rem]/bot-pane:max-h-[calc(100%-1.5rem)]"
    >
      <div
        data-thread-details-card
        className="dropdown-glass isolate contain-paint grid min-h-0 max-h-full grid-rows-[minmax(0,1fr)] overflow-hidden rounded-2xl"
      >
        <ScrollArea scrollFade className="min-h-0">
          <div>
            <ThreadDetailsSection
              headingId={`bot-details-identity-${bot.id}`}
              title={gt`Bot`}
              showHeading={false}
              separated={false}
            >
              <div className="flex flex-col">
                <div className={cn(THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS, "flex items-center")}>
                  <BotAvatar
                    seed={bot.id}
                    bot={bot}
                    environmentId={environmentId}
                    state={botState}
                    size="xs"
                    className="-ml-0.5"
                  />
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <span className={cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                      {bot.enabled ? <T>Active</T> : <T>Off</T>}
                    </span>
                    <Badge variant="secondary" size="sm">
                      {bot.kind === "team" ? (
                        <>
                          <UsersIcon aria-hidden />
                          <T>Team</T>
                        </>
                      ) : (
                        <T>Personal</T>
                      )}
                    </Badge>
                  </div>
                  <Switch
                    checked={bot.enabled}
                    disabled={!canOperate}
                    onCheckedChange={(checked) => void handleToggleEnabled(Boolean(checked))}
                    aria-label={gt`Enable ${{ name: bot.name }}`}
                  />
                </div>

                <BotDetailsModelPicker
                  environmentId={environmentId}
                  bot={bot}
                  activeThreadRef={activeThreadRef}
                  activeThreadModelSelection={activeThreadShell?.modelSelection ?? null}
                  canOperate={canOperate}
                  onError={setToggleError}
                />

                {brainPath === null ? (
                  <>
                    <BotDetailsRow
                      icon={FolderIcon}
                      label={gt`Project`}
                      value={project?.title ?? bot.projectId}
                      onClick={() => onOpenSection("settings")}
                    />
                    {canOperate ? (
                      <BotDetailsRow
                        icon={BrainIcon}
                        label={
                          migratingBrain ? gt`Switching to brain folder...` : gt`Use brain folder`
                        }
                        disabled={migratingBrain}
                        chevron={false}
                        onClick={() => void handleUseBrainFolder()}
                      />
                    ) : null}
                  </>
                ) : null}
                {toggleError ? (
                  <p role="alert" className="px-2.5 pb-1 text-2xs text-destructive">
                    {toggleError}
                  </p>
                ) : null}
              </div>
            </ThreadDetailsSection>

            <ThreadDetailsSection
              headingId={`bot-details-chat-${bot.id}`}
              title={gt`Chat`}
              showHeading
              actions={
                activeThreadId !== null ? (
                  <Button variant="ghost" size="xs" onClick={onNewChat}>
                    <SquarePenIcon aria-hidden />
                    <T>New chat</T>
                  </Button>
                ) : null
              }
            >
              <div className="flex flex-col">
                {activeThreadId !== null && onToggleShowWork !== undefined ? (
                  <div className={cn(THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS, "flex items-center")}>
                    <EyeIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                    <span
                      className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}
                    >
                      <T>Show work</T>
                    </span>
                    <Switch
                      checked={showWork === true}
                      onCheckedChange={onToggleShowWork}
                      aria-label={gt`Show work`}
                    />
                  </div>
                ) : null}
                {activeThreadId !== null ? (
                  <BotDetailsRow
                    icon={GitForkIcon}
                    label={gt`Subagents`}
                    pressed={subagentsOpen}
                    onClick={onOpenSubagents}
                    warning={subagentNeedsAttention ? gt`Subagent needs attention` : null}
                    info={runningSubagents > 0 ? gt`Subagents running` : null}
                    value={
                      runningSubagents > 0 && totalSubagents > runningSubagents
                        ? gt`${{ running: runningSubagents }} running · ${{ total: totalSubagents }}`
                        : runningSubagents > 0
                          ? gt`${{ running: runningSubagents }} running`
                          : totalSubagents > 0
                            ? totalSubagents
                            : null
                    }
                  />
                ) : null}
                <BotDetailsRow
                  icon={GlobeIcon}
                  label={gt`Browser`}
                  value={browserProfileLabel}
                  pressed={browserOpen}
                  onClick={onOpenBrowser}
                  disabled={!canOpenBrowser}
                  tooltip={
                    canOpenBrowser
                      ? null
                      : (browserDisabledReason ??
                        gt`Browser previews are only available in the T3 Code desktop app.`)
                  }
                />
                {activeThreadId !== null ? (
                  <BotDetailsRow
                    icon={ExternalLinkIcon}
                    label={gt`Open in Code view`}
                    render={
                      <Link
                        to="/$environmentId/$threadId"
                        params={buildThreadRouteParams(
                          scopeThreadRef(environmentId, activeThreadId),
                        )}
                      />
                    }
                  />
                ) : null}
              </div>
            </ThreadDetailsSection>

            <ThreadDetailsSection
              headingId={`bot-details-manage-${bot.id}`}
              title={gt`Manage`}
              showHeading
            >
              <div className="flex flex-col">
                <BotDetailsRow
                  icon={BrainIcon}
                  label={gt`Brain`}
                  value={brainPath === null ? gt`Off` : fileBasename(brainPath)}
                  tooltip={brainPath}
                  pressed={activeSection === "brain"}
                  onClick={() => onOpenSection("brain")}
                />
                <BotDetailsRow
                  icon={Clock3Icon}
                  label={gt`Routines`}
                  value={routineCount > 0 ? routineCount : null}
                  warning={routineHasIssue ? gt`Routine needs attention` : null}
                  pressed={activeSection === "routines"}
                  onClick={() => onOpenSection("routines")}
                />
                <BotDetailsRow
                  icon={BookOpenIcon}
                  label={gt`Skills`}
                  value={activeSkillCount > 0 ? activeSkillCount : null}
                  warning={pendingSkillCount > 0 ? gt`Pending skill proposals` : null}
                  pressed={activeSection === "skills"}
                  onClick={() => onOpenSection("skills")}
                />
                <BotDetailsRow
                  icon={WrenchIcon}
                  label={gt`Tools & channels`}
                  value={toolCount > 0 ? toolCount : null}
                  pressed={activeSection === "tools"}
                  onClick={() => onOpenSection("tools")}
                />
                <BotDetailsRow
                  icon={ShieldIcon}
                  label={gt`Safety`}
                  value={approvalCopy.label}
                  pressed={activeSection === "safety"}
                  onClick={() => onOpenSection("safety")}
                />
                <BotDetailsRow
                  icon={CloudIcon}
                  label={gt`Hosting`}
                  pressed={activeSection === "hosting"}
                  onClick={() => onOpenSection("hosting")}
                />
                <BotDetailsRow
                  icon={SlidersHorizontalIcon}
                  label={gt`Bot settings`}
                  pressed={activeSection === "settings"}
                  onClick={() => onOpenSection("settings")}
                />
                {relayEnvId !== null ? (
                  <BotDetailsRow
                    icon={MessagesSquareIcon}
                    label={gt`Org team bots`}
                    render={<Link to="/bots/org" />}
                  />
                ) : null}
              </div>
            </ThreadDetailsSection>
          </div>
        </ScrollArea>
      </div>
    </aside>
  );
}
