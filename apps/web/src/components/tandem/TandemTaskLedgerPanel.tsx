import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TandemTask, TandemTaskStatus } from "@t3tools/contracts/desktopControl";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { ListTodoIcon, Trash2Icon } from "lucide-react";
import { useEffect, useEffectEvent, useState, type ComponentProps } from "react";

import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { desktopTandemTasksList, desktopTandemTasksUpdate } from "../../state/desktopControl";
import { useQuietThreadShellSelector } from "../../state/entities";
import { useEnvironmentConnected, usePrimaryEnvironmentId } from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { primaryServerConfigAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import { Switch } from "../ui/switch";

const STATUS_PILLS: Record<
  TandemTaskStatus,
  {
    readonly label: string | Msg;
    readonly variant: ComponentProps<typeof Badge>["variant"];
  }
> = {
  "waiting-on-user": { label: msg("Waiting on you"), variant: "warning" },
  "waiting-on-thread": { label: msg("Waiting on a thread"), variant: "info" },
  open: { label: msg({ context: "task status" })`Open`, variant: "secondary" },
  blocked: { label: msg("Blocked"), variant: "error" },
  done: { label: msg("Done"), variant: "success" },
};

const statusRank = (status: TandemTaskStatus) =>
  status === "done" ? 2 : status === "waiting-on-user" || status === "waiting-on-thread" ? 0 : 1;

/** Waiting tasks first, then the rest, each longest-untouched first; done ones last. */
const sortTasks = (tasks: ReadonlyArray<TandemTask>) =>
  tasks.toSorted(
    (left, right) =>
      statusRank(left.status) - statusRank(right.status) ||
      left.updatedAt.localeCompare(right.updatedAt),
  );

/** The sidebar's view of this Mac's Tandem task ledger; nothing unless the experiment is on. */
export function TandemTaskLedgerButton() {
  const environmentId = usePrimaryEnvironmentId();
  const config = useAtomValue(primaryServerConfigAtom);
  if (
    environmentId === null ||
    config?.featureFlags?.desktopControl !== true ||
    !config.settings.enableDesktopControl ||
    !config.settings.tandemTaskLedgerEnabled
  ) {
    return null;
  }
  return <TaskLedger key={environmentId} environmentId={environmentId} />;
}

function TaskLedger({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const connected = useEnvironmentConnected(environmentId);
  const canRead = useAtomValue(desktopTandemTasksList.permissionAtom(environmentId));
  const canWrite = useAtomValue(desktopTandemTasksUpdate.permissionAtom(environmentId));
  const list = useAtomCommand(desktopTandemTasksList, { reportFailure: false });
  const update = useAtomCommand(desktopTandemTasksUpdate, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [includeDone, setIncludeDone] = useState(false);
  const [tasks, setTasks] = useState<ReadonlyArray<TandemTask> | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const fetchTasks = (withDone: boolean) =>
    list({ environmentId, input: { includeDone: withDone } });
  const showTasks = (result: Awaited<ReturnType<typeof fetchTasks>>) => {
    setLoading(false);
    if (result._tag === "Success") {
      setTasks(result.value.tasks);
      setProblem(null);
    } else {
      setProblem(formatEnvironmentQueryError(result.cause, m));
    }
  };
  const load = (withDone: boolean) => fetchTasks(withDone).then(showTasks);
  const refresh = (withDone: boolean) => {
    setLoading(true);
    void load(withDone);
  };
  const change = async (input: Parameters<typeof update>[0]["input"]) => {
    const result = await update({ environmentId, input });
    if (result._tag === "Success") await load(includeDone);
    else setProblem(formatEnvironmentQueryError(result.cause, m));
  };

  const fetchOnConnect = useEffectEvent(() => fetchTasks(includeDone));
  const showOnConnect = useEffectEvent(showTasks);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches from the server: the badge needs a count before the panel is first opened
  useEffect(() => {
    if (connected && canRead) void fetchOnConnect().then((result) => showOnConnect(result));
  }, [connected, canRead]);

  const unfinished = tasks?.filter((task) => task.status !== "done").length ?? 0;
  const label = gt`Tandem tasks`;

  return (
    <SidebarMenuItem className="shrink-0">
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) refresh(includeDone);
        }}
      >
        <SharedTooltipTrigger
          render={<PopoverTrigger render={<SidebarMenuButton size="icon" aria-label={label} />} />}
          label={label}
        >
          <ListTodoIcon />
          {unfinished > 0 ? (
            <span className="absolute right-0 top-0 flex">
              <Badge size="sm">{unfinished}</Badge>
            </span>
          ) : null}
        </SharedTooltipTrigger>
        <PopoverPopup side="top" align="start" padding="compact" width="lg">
          <div className="flex items-center gap-2">
            <PopoverTitle>{label}</PopoverTitle>
            <label className="ms-auto flex items-center gap-1.5 text-xs text-muted-foreground">
              <Switch
                checked={includeDone}
                onCheckedChange={(checked) => {
                  setIncludeDone(checked);
                  refresh(checked);
                }}
              />
              <T>Show completed</T>
            </label>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={gt`Refresh`}
              disabled={loading}
              onClick={() => refresh(includeDone)}
            >
              <RefreshIcon refreshing={loading} />
            </Button>
          </div>
          {problem === null ? null : (
            <p className="mt-2 text-xs text-destructive-foreground">{problem}</p>
          )}
          {tasks !== null && tasks.length === 0 ? (
            <p className="py-3 text-sm text-muted-foreground">
              <T>No open tasks.</T>
            </p>
          ) : (
            <ul className="mt-1 divide-y divide-border/60">
              {sortTasks(tasks ?? []).map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  environmentId={environmentId}
                  canWrite={canWrite}
                  onChange={(input) => void change(input)}
                  onOpenThread={() => {
                    setOpen(false);
                    if (isMobile) setOpenMobile(false);
                  }}
                />
              ))}
            </ul>
          )}
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}

function TaskRow({
  task,
  environmentId,
  canWrite,
  onChange,
  onOpenThread,
}: {
  readonly task: TandemTask;
  readonly environmentId: EnvironmentId;
  readonly canWrite: boolean;
  readonly onChange: (input: {
    readonly id: string;
    readonly status?: TandemTaskStatus;
    readonly remove?: boolean;
  }) => void;
  readonly onOpenThread: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const openPrLink = useOpenPrLink();
  const pill = STATUS_PILLS[task.status];
  return (
    <li className="flex flex-col gap-1 py-2">
      <div className="flex items-start gap-2">
        <Badge size="sm" variant={pill.variant}>
          {m(pill.label)}
        </Badge>
        <span dir="auto" className="min-w-0 flex-1 text-sm break-words">
          {task.title}
        </span>
      </div>
      {task.note ? (
        <p dir="auto" className="text-xs break-words text-muted-foreground">
          {task.note}
        </p>
      ) : null}
      {task.threadIds.map((threadId) => (
        <TaskThreadLink
          key={threadId}
          environmentId={environmentId}
          threadId={ThreadId.make(threadId)}
          onOpen={onOpenThread}
        />
      ))}
      {task.prLinks.map((url) => (
        <a
          key={url}
          href={url}
          target="_blank"
          rel="noreferrer"
          dir="ltr"
          className="truncate text-xs text-primary hover:underline"
          onClick={(event) => openPrLink(event, url)}
        >
          {url.replace(/^https?:\/\//, "")}
        </a>
      ))}
      <div className="flex items-center gap-1">
        <Button
          variant="ghost"
          size="compact"
          disabled={!canWrite}
          onClick={() =>
            onChange({ id: task.id, status: task.status === "done" ? "open" : "done" })
          }
        >
          {task.status === "done" ? <T>Reopen</T> : <T>Done</T>}
        </Button>
        <Button
          variant="ghost-destructive"
          size="compact"
          disabled={!canWrite}
          aria-label={gt`Remove task`}
          onClick={() => onChange({ id: task.id, remove: true })}
        >
          <Trash2Icon />
          <T>Remove</T>
        </Button>
      </div>
    </li>
  );
}

function TaskThreadLink({
  environmentId,
  threadId,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpen: () => void;
}) {
  const ref = scopeThreadRef(environmentId, threadId);
  const title = useQuietThreadShellSelector(ref, (shell) => shell?.title ?? null);
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      className="truncate text-xs text-primary hover:underline"
      dir="auto"
      onClick={onOpen}
    >
      {title ?? threadId}
    </Link>
  );
}
