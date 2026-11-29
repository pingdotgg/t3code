import { useAtomValue } from "@effect/atom-react";
import { groupBotNestedThreads } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { BotWithLiveState, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { MessageSquareIcon, PlayIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { botsEnvironment } from "../../state/bots";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { botThreadOriginLabel } from "./botUiHelpers";

const NO_PROJECT_VALUE = "__none__";
const NO_PLAYBOOK_VALUE = "__none__";

export function BotThreadsTab({
  environmentId,
  bot,
  activeThreadId,
  onSelectThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotWithLiveState;
  readonly activeThreadId: ThreadId | null;
  readonly onSelectThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const resolveMessages = useMessages();
  const threadsQuery = useEnvironmentQuery(
    botsEnvironment.threadsList({ environmentId, input: { botId: bot.id, limit: 100 } }),
  );
  const playbooksQuery = useEnvironmentQuery(
    botsEnvironment.playbooksList({ environmentId, input: { botId: bot.id } }),
  );
  const launchThread = useAtomCommand(botsEnvironment.threadsLaunch, { reportFailure: false });
  const canLaunchThread =
    useAtomValue(botsEnvironment.threadsLaunch.permissionAtom(environmentId)) &&
    bot.archivedAt === null;
  const allProjects = useProjects();
  const allShells = useQuietThreadShells();

  const envProjects = allProjects.filter((project) => project.environmentId === environmentId);
  const assignedProjects =
    bot.assignedProjectIds.length > 0
      ? envProjects.filter((project) => bot.assignedProjectIds.includes(project.id))
      : envProjects;
  const selectableProjects = assignedProjects.length > 0 ? assignedProjects : envProjects;

  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const effectiveProjectId =
    selectedProjectId !== null &&
    (selectedProjectId === NO_PROJECT_VALUE ||
      selectableProjects.some((project) => project.id === selectedProjectId))
      ? selectedProjectId
      : (selectableProjects[0]?.id ?? NO_PROJECT_VALUE);
  const [selectedPlaybookSlug, setSelectedPlaybookSlug] = useState<string>(NO_PLAYBOOK_VALUE);
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [launching, setLaunching] = useState(false);

  const envThreads = allShells.filter((shell) => shell.environmentId === environmentId);
  const grouped = groupBotNestedThreads(bot, threadsQuery.data?.threads ?? [], envThreads);
  const playbooks = playbooksQuery.data?.playbooks ?? [];

  const handleLaunch = async () => {
    if (launching || !canLaunchThread) return;
    if (prompt.trim().length === 0 && selectedPlaybookSlug === NO_PLAYBOOK_VALUE) {
      toastManager.add({
        type: "error",
        title: gt("Enter a prompt or select a playbook"),
      });
      return;
    }
    setLaunching(true);
    const result = await launchThread({
      environmentId,
      input: {
        botId: bot.id,
        ...(effectiveProjectId !== NO_PROJECT_VALUE
          ? { projectId: effectiveProjectId as ProjectId }
          : {}),
        ...(title.trim().length > 0 ? { title: title.trim() } : {}),
        ...(prompt.trim().length > 0 ? { prompt: prompt.trim() } : {}),
        ...(selectedPlaybookSlug !== NO_PLAYBOOK_VALUE
          ? { playbookSlug: selectedPlaybookSlug }
          : {}),
        ...(bot.mainThreadId !== null ? { parentThreadId: bot.mainThreadId } : {}),
      },
    });
    setLaunching(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to launch thread"),
        description: failure instanceof Error ? failure.message : gt("Request failed."),
      });
      return;
    }
    setTitle("");
    setPrompt("");
    onSelectThread(result.value.threadId);
  };

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4">
      <div className="space-y-2.5 rounded-xl border bg-muted/20 p-3">
        <div className="text-xs font-semibold text-foreground">
          <T>Launch thread</T>
        </div>

        <div className="grid gap-2">
          <div className="space-y-1">
            <Label htmlFor="bot-launch-project">
              <T>Project</T>
            </Label>
            <Select
              value={effectiveProjectId}
              onValueChange={(value) => {
                if (value !== null) setSelectedProjectId(value);
              }}
            >
              <SelectTrigger id="bot-launch-project" size="sm">
                <SelectValue>
                  {selectableProjects.find((project) => project.id === effectiveProjectId)
                    ?.title ?? <T>Bot default workspace</T>}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value={NO_PROJECT_VALUE}>
                  <T>Bot default workspace</T>
                </SelectItem>
                {selectableProjects.map((project) => (
                  <SelectItem key={project.id} value={project.id}>
                    {project.title}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>

          {playbooks.length > 0 ? (
            <div className="space-y-1">
              <Label htmlFor="bot-launch-playbook">
                <T>Playbook (optional)</T>
              </Label>
              <Select
                value={selectedPlaybookSlug}
                onValueChange={(value) => {
                  if (value !== null) setSelectedPlaybookSlug(value);
                }}
              >
                <SelectTrigger id="bot-launch-playbook" size="sm">
                  <SelectValue>
                    {playbooks.find((playbook) => playbook.slug === selectedPlaybookSlug)
                      ?.title ?? <T>None</T>}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={NO_PLAYBOOK_VALUE}>
                    <T>None</T>
                  </SelectItem>
                  {playbooks.map((playbook) => (
                    <SelectItem key={playbook.slug} value={playbook.slug}>
                      {playbook.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}

          <Input
            size="sm"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={gt("Optional thread title")}
          />

          <Textarea
            rows={3}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder={gt("Give this bot a task to run in a dedicated thread...")}
          />

          <Button
            size="sm"
            disabled={launching || !canLaunchThread}
            onClick={() => void handleLaunch()}
          >
            <PlayIcon />
            {launching ? <T>Launching...</T> : <T>Launch thread</T>}
          </Button>
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between text-xs font-semibold text-muted-foreground">
          <T>Bot Threads</T>
          <Badge size="sm" variant="secondary">
            {grouped.totalThreadCount}
          </Badge>
        </div>

        {bot.mainThreadId !== null ? (
          <button
            type="button"
            onClick={() => onSelectThread(bot.mainThreadId!)}
            className={cn(
              "flex w-full cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors",
              activeThreadId === bot.mainThreadId
                ? "border-primary bg-primary/8 text-foreground"
                : "hover:bg-accent/50",
            )}
          >
            <MessageSquareIcon className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate font-medium">
              <T>Main conversation</T>
            </span>
            <Badge size="sm" variant="secondary">
              <T>Main</T>
            </Badge>
          </button>
        ) : null}

        {grouped.flatNestedThreads.length === 0 ? (
          <p className="py-3 text-xs text-muted-foreground">
            <T>No nested threads yet.</T>
          </p>
        ) : (
          <ul className="space-y-1">
            {grouped.flatNestedThreads.map((entry) => {
              const isSelected = activeThreadId === entry.threadId;
              const threadTitle = entry.thread?.title || gt("Untitled thread");
              return (
                <li
                  key={entry.threadId}
                  className="list-none [content-visibility:auto] [contain-intrinsic-block-size:auto_48px]"
                  style={{ paddingLeft: `${Math.min(entry.depth - 1, 4) * 12}px` }}
                >
                  <button
                    type="button"
                    onClick={() => onSelectThread(entry.threadId)}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors",
                      isSelected
                        ? "border-primary bg-primary/8 text-foreground"
                        : "border-transparent hover:border-border hover:bg-accent/50",
                    )}
                  >
                    <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate font-medium">{threadTitle}</span>
                    <Badge size="sm" variant="outline">
                      {botThreadOriginLabel(entry.origin, resolveMessages)}
                    </Badge>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
