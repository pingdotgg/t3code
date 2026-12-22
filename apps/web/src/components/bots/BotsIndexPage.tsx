import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArchiveIcon, BotIcon, EggIcon, PlusIcon, RotateCcwIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import {
  botsEnvironment,
  useBotEditorDialogStore,
  useBotOverview,
  useBotsEnvironmentIds,
  useBotSummaries,
  useBotSummariesPending,
  usePrimaryBotsEnvironmentId,
} from "../../state/bots";
import { useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { LoadingLine } from "../LoadingLine";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { BotAvatar } from "./BotAvatar";
import {
  botActivityBadgeVariant,
  parseOptionalNonEmptyId,
  totalBotAttentionCount,
} from "./botUiHelpers";
import { isServerConfigPending } from "@t3tools/client-runtime/state/shared-settings";
import { useHatchBotAction } from "./useHatchBotAction";

export interface BotsIndexSearch {
  readonly env?: string;
}

export function BotsIndexPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const search = useSearch({ from: "/_chat/bots/" });
  const { environments, isReady } = useEnvironments();
  const botsEnvIds = useBotsEnvironmentIds();
  const primaryBotsEnvId = usePrimaryBotsEnvironmentId();
  const openCreateDialog = useBotEditorDialogStore((store) => store.openCreate);
  const { hatchBot, isHatching } = useHatchBotAction();
  const restoreBot = useAtomCommand(botsEnvironment.restore, { reportFailure: false });
  const [showArchived, setShowArchived] = useState(false);

  const requestedEnvId = parseOptionalNonEmptyId(search.env, EnvironmentId.make);
  const environmentId =
    requestedEnvId !== null && botsEnvIds.includes(requestedEnvId)
      ? requestedEnvId
      : primaryBotsEnvId;

  const canCreateBot = useAtomValue(botsEnvironment.create.permissionAtom(environmentId));
  const canRestoreBot = useAtomValue(botsEnvironment.restore.permissionAtom(environmentId));

  const botsEnvironments = environments.filter((env) => botsEnvIds.includes(env.environmentId));
  const summaries = useBotSummaries(environmentId, showArchived);
  const overview = useBotOverview(environmentId, false);
  const listPending = useBotSummariesPending(environmentId);
  const loading =
    environmentId === null ? !isReady || environments.some(isServerConfigPending) : listPending;
  const visibleBots = showArchived
    ? summaries.filter((bot) => bot.archivedAt !== null)
    : summaries.filter((bot) => bot.archivedAt === null);

  return (
    <SidebarInset className="flex h-svh min-h-0 flex-col overflow-hidden md:h-dvh">
      <WorkspacePageHeader electron={isElectron} className="justify-between border-b">
        <div className="flex min-w-0 items-center gap-2 [-webkit-app-region:no-drag]">
          <BotIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <h1 className="truncate text-sm font-semibold text-foreground">
            <T>Bots</T>
          </h1>
          {environmentId !== null ? (
            <Badge size="sm" variant="secondary">
              {overview.activeCount}
            </Badge>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
          {botsEnvironments.length > 1 && environmentId !== null ? (
            <div className="w-40">
              <Select
                value={environmentId}
                onValueChange={(value) => {
                  if (value !== null) {
                    void navigate({ to: "/bots", search: { env: value }, replace: true });
                  }
                }}
              >
                <SelectTrigger size="xs">
                  <SelectValue>
                    {botsEnvironments.find((env) => env.environmentId === environmentId)?.label ??
                      environmentId}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {botsEnvironments.map((env) => (
                    <SelectItem key={env.environmentId} value={env.environmentId}>
                      {env.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}

          <Button
            variant={showArchived ? "secondary" : "outline"}
            size="xs"
            onClick={() => setShowArchived((value) => !value)}
          >
            <ArchiveIcon />
            <span className="max-sm:sr-only">{showArchived ? <T>Active</T> : <T>Archived</T>}</span>
          </Button>

          {environmentId !== null || loading ? (
            <>
              <Button
                variant="secondary"
                size="xs"
                disabled={isHatching || !canCreateBot}
                onClick={() => environmentId !== null && void hatchBot(environmentId)}
              >
                <EggIcon />
                <span className="max-sm:sr-only">
                  <T>Hatch a Bot</T>
                </span>
              </Button>
              <Button
                size="xs"
                disabled={!canCreateBot}
                onClick={() => environmentId !== null && openCreateDialog(environmentId)}
              >
                <PlusIcon />
                <span className="max-sm:sr-only">
                  <T>New Bot</T>
                </span>
              </Button>
            </>
          ) : null}
        </div>
      </WorkspacePageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both p-6">
        {loading ? (
          <LoadingLine />
        ) : environmentId === null ? (
          <Empty size="hero">
            <EmptyHeader>
              <EmptyTitle>
                <T>No bots-enabled environment connected</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  Connect to an mncode server with Bots enabled to create and run autonomous bots.
                </T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : visibleBots.length === 0 ? (
          <Empty size="hero">
            <EmptyHeader>
              <EmptyTitle>
                {showArchived ? <T>No archived bots</T> : <T>Meet your bots</T>}
              </EmptyTitle>
              <EmptyDescription>
                {showArchived ? (
                  <T>Archived bots appear here and can be restored at any time.</T>
                ) : (
                  <T>
                    Hatch a bot through conversation or configure one manually with assigned
                    projects, playbooks, memory, and routines.
                  </T>
                )}
              </EmptyDescription>
            </EmptyHeader>
            {!showArchived ? (
              <EmptyContent>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button
                    disabled={isHatching || !canCreateBot}
                    onClick={() => void hatchBot(environmentId)}
                  >
                    <EggIcon />
                    <T>Hatch a Bot</T>
                  </Button>
                  <Button
                    variant="outline"
                    disabled={!canCreateBot}
                    onClick={() => openCreateDialog(environmentId)}
                  >
                    <PlusIcon />
                    <T>New Bot</T>
                  </Button>
                </div>
              </EmptyContent>
            ) : null}
          </Empty>
        ) : (
          <div className="mx-auto grid max-w-5xl gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {visibleBots.map((bot) => {
              const attention = totalBotAttentionCount(bot);
              return (
                <div
                  key={bot.id}
                  className="flex flex-col justify-between gap-3 rounded-xl border bg-card p-4 transition-colors hover:border-foreground/20 [content-visibility:auto] [contain-intrinsic-block-size:auto_156px]"
                >
                  <Link
                    to="/bots/$botId"
                    params={{ botId: bot.id }}
                    search={{
                      env: environmentId,
                      ...(bot.mainThreadId ? { thread: bot.mainThreadId } : {}),
                    }}
                    className="space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <BotAvatar
                          avatar={bot.avatar}
                          name={bot.name}
                          handle={bot.handle}
                          activity={bot.activity}
                          size="md"
                          showStatusDot
                        />
                        <div className="min-w-0">
                          <div className="truncate text-sm font-semibold text-foreground">
                            {bot.name}
                          </div>
                          <div className="truncate text-xs text-muted-foreground">
                            @{bot.handle}
                          </div>
                        </div>
                      </div>
                      <Badge size="sm" variant={botActivityBadgeVariant(bot.activity)}>
                        {bot.activity.replaceAll("_", " ")}
                      </Badge>
                    </div>

                    {bot.description ? (
                      <p className="line-clamp-2 text-xs text-muted-foreground">
                        {bot.description}
                      </p>
                    ) : null}
                  </Link>

                  <div className="flex items-center justify-between gap-2 border-t pt-2.5 text-xs text-muted-foreground">
                    <span>{gt`${{ count: bot.assignedProjectIds.length }} projects`}</span>
                    <div className="flex items-center gap-1.5">
                      {attention > 0 ? (
                        <Badge size="sm" variant="warning">
                          {gt`${{ count: attention }} pending`}
                        </Badge>
                      ) : null}
                      {bot.archivedAt !== null ? (
                        <Button
                          variant="outline"
                          size="xs"
                          disabled={!canRestoreBot}
                          onClick={async () => {
                            const result = await restoreBot({
                              environmentId,
                              input: { botId: bot.id },
                            });
                            if (result._tag === "Success") {
                              toastManager.add({
                                type: "success",
                                title: gt`Restored @${{ handle: bot.handle }}`,
                              });
                            }
                          }}
                        >
                          <RotateCcwIcon />
                          <T>Restore</T>
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </SidebarInset>
  );
}
