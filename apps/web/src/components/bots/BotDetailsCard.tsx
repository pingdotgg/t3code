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
  ExternalLinkIcon,
  FolderIcon,
  GitForkIcon,
  GlobeIcon,
  MessagesSquareIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  SquarePenIcon,
  UsersIcon,
  WrenchIcon,
} from "lucide-react";
import { useState } from "react";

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
import { spendText } from "../comms/comms.logic";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { useBotApprovalPolicyCopy } from "./BotCapabilitySummary";
import { BotDetailsModelPicker } from "./BotDetailsModelPicker";
import { BotAvatar, type BotDrawerSection, type BotSpriteState } from "./botPresentation";

/**
 * Floating right-side widget matching T3 Code's native ThreadDetailsCard: houses a bot's live
 * status toggle, model/project summary, and one-click entries for routines, skills, tools and
 * settings.
 */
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
  const brainFiles = useEnvironmentQuery(
    brainPath !== null
      ? botsEnvironment.brainFiles({ environmentId, input: { botId: bot.id } })
      : null,
  );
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

  const brainFileEntries = brainFiles.data?.files ?? [];
  const coreBrainFiles = brainFileEntries.filter((file) => file.alwaysInContext);
  const coreBrainFile = coreBrainFiles[0] ?? null;
  const brainFileCount = brainFileEntries.length;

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
  const botWorking =
    (activeThreadShell !== null && isThreadWorking(activeThreadShell)) || runningSubagents > 0;
  const botState: BotSpriteState = !bot.enabled
    ? "off"
    : botWorking
      ? "working"
      : activeThreadShell?.hasPendingApprovals ||
          activeThreadShell?.hasPendingUserInput ||
          subagentNeedsAttention
        ? "ready"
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

  const hasActions = activeThreadId !== null || relayEnvId !== null;

  return (
    <aside
      {...detailsArea}
      data-thread-details-panel="inline"
      className="order-first mx-3 mt-3 min-h-0 max-h-[35%] shrink-0 @[46rem]/bot-pane:order-last @[46rem]/bot-pane:mb-3 @[46rem]/bot-pane:ml-0 @[46rem]/bot-pane:w-(--thread-details-panel-width) @[46rem]/bot-pane:max-h-none"
    >
      <div
        data-thread-details-card
        className="dropdown-glass isolate contain-paint grid max-h-full grid-rows-[minmax(0,1fr)] overflow-hidden rounded-2xl"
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
                  <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    {bot.enabled ? <T>Active</T> : <T>Off</T>}
                  </span>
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

                {brainPath !== null ? (
                  <SharedTooltipTrigger
                    render={
                      <ThreadDetailsControl
                        variant="ghost"
                        size="sm"
                        data-pressed={activeSection === "brain" || undefined}
                        onClick={() => onOpenSection("brain")}
                      >
                        <BrainIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate font-mono text-xs",
                            THREAD_DETAILS_PANEL_LABEL_CLASS,
                          )}
                        >
                          {fileBasename(brainPath)}
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
                          {bot.kind === "team" ? (
                            <>
                              <UsersIcon aria-hidden className="size-3" />
                              <T>Team</T>
                            </>
                          ) : (
                            <T>Personal</T>
                          )}
                        </span>
                      </ThreadDetailsControl>
                    }
                    label={brainPath}
                    side="left"
                  />
                ) : (
                  <>
                    <ThreadDetailsControl
                      variant="ghost"
                      size="sm"
                      onClick={() => onOpenSection("settings")}
                    >
                      <FolderIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                      <span
                        className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}
                      >
                        {project?.title ?? bot.projectId}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
                        {bot.kind === "team" ? (
                          <>
                            <UsersIcon aria-hidden className="size-3" />
                            <T>Team</T>
                          </>
                        ) : (
                          <T>Personal</T>
                        )}
                      </span>
                    </ThreadDetailsControl>
                    {canOperate ? (
                      <ThreadDetailsControl
                        variant="ghost"
                        size="sm"
                        disabled={migratingBrain}
                        onClick={() => void handleUseBrainFolder()}
                      >
                        <BrainIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate",
                            THREAD_DETAILS_PANEL_LABEL_CLASS,
                          )}
                        >
                          {migratingBrain ? (
                            <T>Switching to brain folder...</T>
                          ) : (
                            <T>Use brain folder</T>
                          )}
                        </span>
                      </ThreadDetailsControl>
                    ) : null}
                  </>
                )}
                {toggleError ? (
                  <p role="alert" className="px-2.5 pb-1 text-2xs text-destructive">
                    {toggleError}
                  </p>
                ) : null}
              </div>
            </ThreadDetailsSection>

            <ThreadDetailsSection
              headingId={`bot-details-workspace-${bot.id}`}
              title={gt`Workspace`}
              showHeading={false}
            >
              <div className="flex flex-col">
                {canOpenBrowser ? (
                  <ThreadDetailsControl
                    variant="ghost"
                    size="sm"
                    data-pressed={browserOpen || undefined}
                    onClick={onOpenBrowser}
                  >
                    <GlobeIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                    <span
                      className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}
                    >
                      <T>Browser</T>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
                      {browserProfileLabel !== null ? (
                        <span className="max-w-28 truncate">{browserProfileLabel}</span>
                      ) : null}
                      <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground/70" />
                    </span>
                  </ThreadDetailsControl>
                ) : (
                  <SharedTooltipTrigger
                    render={
                      <ThreadDetailsControl variant="ghost" size="sm" disabled>
                        <GlobeIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate",
                            THREAD_DETAILS_PANEL_LABEL_CLASS,
                          )}
                        >
                          <T>Browser</T>
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
                          {browserProfileLabel !== null ? (
                            <span className="max-w-28 truncate">{browserProfileLabel}</span>
                          ) : null}
                          <ChevronRightIcon
                            aria-hidden
                            className="size-3.5 text-muted-foreground/70"
                          />
                        </span>
                      </ThreadDetailsControl>
                    }
                    label={
                      browserDisabledReason ??
                      gt`Browser previews are only available in the T3 Code desktop app.`
                    }
                    side="left"
                  />
                )}

                {activeThreadId !== null ? (
                  <ThreadDetailsControl
                    variant="ghost"
                    size="sm"
                    data-pressed={subagentsOpen || undefined}
                    onClick={onOpenSubagents}
                  >
                    <GitForkIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                    <span
                      className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}
                    >
                      <T>Subagents</T>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs tabular-nums text-muted-foreground">
                      {subagentNeedsAttention ? (
                        <span
                          aria-label={gt`Subagent needs attention`}
                          className="size-1.5 rounded-full bg-warning"
                        />
                      ) : runningSubagents > 0 ? (
                        <span
                          aria-label={gt`Subagents running`}
                          className="size-1.5 rounded-full bg-info"
                        />
                      ) : null}
                      {runningSubagents > 0 && totalSubagents > runningSubagents ? (
                        <span>
                          {gt`${{ running: runningSubagents }} running · ${{ total: totalSubagents }}`}
                        </span>
                      ) : runningSubagents > 0 ? (
                        <span>{gt`${{ running: runningSubagents }} running`}</span>
                      ) : totalSubagents > 0 ? (
                        <span>{totalSubagents}</span>
                      ) : null}
                      <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground/70" />
                    </span>
                  </ThreadDetailsControl>
                ) : null}
              </div>
            </ThreadDetailsSection>

            <ThreadDetailsSection
              headingId={`bot-details-manage-${bot.id}`}
              title={gt`Configuration`}
              showHeading={false}
            >
              <div className="flex flex-col">
                <ThreadDetailsControl
                  variant="ghost"
                  size="sm"
                  data-pressed={activeSection === "brain" || undefined}
                  onClick={() => onOpenSection("brain")}
                >
                  <BrainIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                  <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    <T>Brain</T>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
                    {brainPath === null ? (
                      <T>Off</T>
                    ) : coreBrainFiles.length > 1 ? (
                      <span className="max-w-28 truncate tabular-nums">
                        {gt`${{ core: coreBrainFiles.length }} core · ${{ total: brainFileCount }}`}
                      </span>
                    ) : coreBrainFile !== null ? (
                      <span className="max-w-28 truncate font-mono">
                        {brainFileCount > 1
                          ? `${coreBrainFile.path} · ${brainFileCount}`
                          : coreBrainFile.path}
                      </span>
                    ) : brainFileCount > 0 ? (
                      <span className="tabular-nums">{brainFileCount}</span>
                    ) : null}
                    <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground/70" />
                  </span>
                </ThreadDetailsControl>

                <ThreadDetailsControl
                  variant="ghost"
                  size="sm"
                  data-pressed={activeSection === "routines" || undefined}
                  onClick={() => onOpenSection("routines")}
                >
                  <Clock3Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                  <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    <T>Routines</T>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
                    {routineHasIssue ? (
                      <span
                        aria-label={gt`Routine needs attention`}
                        className="size-1.5 rounded-full bg-warning"
                      />
                    ) : null}
                    {routineData ? (
                      <span>
                        {routineCount > 0
                          ? routineCount
                          : spendText(routineData.spentTodayUsd, null, messages)}
                      </span>
                    ) : null}
                    <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground/70" />
                  </span>
                </ThreadDetailsControl>

                <ThreadDetailsControl
                  variant="ghost"
                  size="sm"
                  data-pressed={activeSection === "skills" || undefined}
                  onClick={() => onOpenSection("skills")}
                >
                  <BookOpenIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                  <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    <T>Skills</T>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
                    {pendingSkillCount > 0 ? (
                      <span
                        aria-label={gt`Pending skill proposals`}
                        className="size-1.5 rounded-full bg-warning"
                      />
                    ) : null}
                    {skills.data !== null && activeSkillCount > 0 ? (
                      <span>{activeSkillCount}</span>
                    ) : null}
                    <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground/70" />
                  </span>
                </ThreadDetailsControl>

                <ThreadDetailsControl
                  variant="ghost"
                  size="sm"
                  data-pressed={activeSection === "tools" || undefined}
                  onClick={() => onOpenSection("tools")}
                >
                  <WrenchIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                  <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    <T>Tools & channels</T>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
                    {toolCount > 0 ? <span>{toolCount}</span> : null}
                    <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground/70" />
                  </span>
                </ThreadDetailsControl>

                <ThreadDetailsControl
                  variant="ghost"
                  size="sm"
                  data-pressed={activeSection === "safety" || undefined}
                  onClick={() => onOpenSection("safety")}
                >
                  <ShieldIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                  <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    <T>Safety</T>
                  </span>
                  <span className="truncate text-2xs text-muted-foreground">
                    {approvalCopy.label}
                  </span>
                  <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground/70" />
                </ThreadDetailsControl>

                <ThreadDetailsControl
                  variant="ghost"
                  size="sm"
                  data-pressed={activeSection === "hosting" || undefined}
                  onClick={() => onOpenSection("hosting")}
                >
                  <CloudIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                  <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    <T>Hosting</T>
                  </span>
                  <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground/70" />
                </ThreadDetailsControl>

                <ThreadDetailsControl
                  variant="ghost"
                  size="sm"
                  data-pressed={activeSection === "settings" || undefined}
                  onClick={() => onOpenSection("settings")}
                >
                  <SlidersHorizontalIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                  <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    <T>Bot settings</T>
                  </span>
                  <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground/70" />
                </ThreadDetailsControl>
              </div>
            </ThreadDetailsSection>

            {hasActions ? (
              <ThreadDetailsSection
                headingId={`bot-details-actions-${bot.id}`}
                title={gt`Actions`}
                showHeading={false}
              >
                <div className="flex flex-col">
                  {activeThreadId !== null ? (
                    <>
                      <ThreadDetailsControl variant="ghost" size="sm" onClick={onNewChat}>
                        <SquarePenIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate",
                            THREAD_DETAILS_PANEL_LABEL_CLASS,
                          )}
                        >
                          <T>New chat</T>
                        </span>
                      </ThreadDetailsControl>
                      <ThreadDetailsControl
                        variant="ghost"
                        size="sm"
                        render={
                          <Link
                            to="/$environmentId/$threadId"
                            params={buildThreadRouteParams(
                              scopeThreadRef(environmentId, activeThreadId),
                            )}
                          />
                        }
                      >
                        <ExternalLinkIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate",
                            THREAD_DETAILS_PANEL_LABEL_CLASS,
                          )}
                        >
                          <T>Open full thread</T>
                        </span>
                      </ThreadDetailsControl>
                    </>
                  ) : null}
                  {relayEnvId !== null ? (
                    <ThreadDetailsControl
                      variant="ghost"
                      size="sm"
                      render={<Link to="/bots/org" />}
                    >
                      <MessagesSquareIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                      <span
                        className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}
                      >
                        <T>Org team bots</T>
                      </span>
                    </ThreadDetailsControl>
                  ) : null}
                </div>
              </ThreadDetailsSection>
            ) : null}
          </div>
        </ScrollArea>
      </div>
    </aside>
  );
}
