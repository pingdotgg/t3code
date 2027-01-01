import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  BunnyDeliverableKind,
  BunnySnapshot,
  BunnySpaceId,
  BunnyTaskRecord,
  BunnyTaskStatus,
} from "@t3tools/contracts/bunny";
import { T, useGT, Var } from "gt-react";
import {
  ArrowLeftIcon,
  FileCode2Icon,
  FileTextIcon,
  FolderArchiveIcon,
  GitCompareIcon,
  PanelRightIcon,
  PlusIcon,
  Settings2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { useBunnyCommands } from "./bunnyHooks";

type DetailTab = "tasks" | "materials" | "activity";

const ACTIVE_STATUSES = new Set<BunnyTaskStatus>([
  "queued",
  "running",
  "blocked_gate",
  "completed_pending_review",
  "claim_ready",
  "rework_requested",
]);

interface WorklineGroup {
  readonly id: BunnySpaceId | null;
  readonly key: string;
  readonly name: string;
  readonly goal: string | null;
  readonly tasks: ReadonlyArray<BunnyTaskRecord>;
}

export function BunnyHeaderControls(props: {
  readonly snapshot: BunnySnapshot;
  readonly panelOpen: boolean;
  readonly reserveTitlebarControls?: boolean;
  readonly onTogglePanel: () => void;
  readonly onOpenSettings: () => void;
}) {
  const gt = useGT();
  const attentionCount =
    props.snapshot.inbox.filter(
      (item) =>
        item.status !== "resolved" &&
        (item.severity === "urgent_gate" || item.severity === "stall_alert"),
    ).length + props.snapshot.claims.filter((claim) => claim.status === "pending").length;

  return (
    <div
      className={cn(
        "ml-2 flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]",
        props.reserveTitlebarControls && "pr-24",
      )}
    >
      <Button
        size="xs"
        variant={props.panelOpen ? "secondary" : "ghost"}
        onClick={props.onTogglePanel}
        aria-expanded={props.panelOpen}
      >
        <PanelRightIcon className="size-3.5" />
        <T>My Items</T>
        {attentionCount > 0 ? (
          <span className="ml-1 rounded-full bg-warning-surface px-1.5 py-0.5 text-3xs font-medium leading-none text-warning-foreground tabular-nums">
            {attentionCount}
          </span>
        ) : null}
      </Button>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt`Bunny settings`}
        title={gt`Bunny settings`}
        onClick={props.onOpenSettings}
      >
        <Settings2Icon className="size-3.5" />
      </Button>
    </div>
  );
}

function WorkbenchBody(props: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: BunnySnapshot;
  readonly reserveTitlebarControls?: boolean;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const commands = useBunnyCommands();

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [showAllMaterials, setShowAllMaterials] = useState(false);
  const [detailTab, setDetailTab] = useState<DetailTab>("tasks");
  const [kindFilter, setKindFilter] = useState<BunnyDeliverableKind | "all">("all");
  const [showEnded, setShowEnded] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newGoal, setNewGoal] = useState("");
  const [reworkClaimId, setReworkClaimId] = useState<string | null>(null);
  const [reworkFeedback, setReworkFeedback] = useState("");
  const [busy, setBusy] = useState(false);

  const statusLabel = (status: BunnyTaskStatus): string => {
    switch (status) {
      case "queued":
        return gt`Queued`;
      case "running":
        return gt`Bunny working`;
      case "blocked_gate":
        return gt`Needs approval`;
      case "completed_pending_review":
        return gt`Bunny reviewing`;
      case "claim_ready":
        return gt`Verified`;
      case "claimed":
        return gt`Done`;
      case "rework_requested":
        return gt`Reworking`;
      case "cancelled":
        return gt`Cancelled`;
      case "failed":
        return gt`Failed`;
    }
  };

  const statusDotClass = (status: BunnyTaskStatus): string => {
    if (status === "blocked_gate") return "bg-warning";
    if (status === "claim_ready" || status === "claimed") return "bg-success";
    if (status === "failed" || status === "rework_requested") return "bg-error";
    if (status === "running" || status === "completed_pending_review") return "bg-primary";
    return "bg-muted-foreground/50";
  };

  const groups: WorklineGroup[] = props.snapshot.spaces
    .filter((space) => space.archivedAt === null)
    .map((space) => ({
      id: space.id,
      key: space.id,
      name: space.name,
      goal: space.goal,
      tasks: props.snapshot.tasks.filter((task) => task.spaceId === space.id),
    }));

  const ungroupedTasks = props.snapshot.tasks.filter((task) => task.spaceId === null);
  if (ungroupedTasks.length > 0) {
    groups.push({
      id: null,
      key: "__default__",
      name: gt`Default item`,
      goal: null,
      tasks: ungroupedTasks,
    });
  }

  const pendingClaimsBySpace = (spaceId: BunnySpaceId | null) =>
    props.snapshot.claims.filter(
      (claim) => claim.status === "pending" && claim.spaceId === spaceId,
    );

  const isGroupActive = (group: WorklineGroup) =>
    group.tasks.some((task) => ACTIVE_STATUSES.has(task.status)) ||
    pendingClaimsBySpace(group.id).length > 0;

  const activeGroups = groups.filter(isGroupActive);
  const quietGroups = groups.filter((group) => !isGroupActive(group));
  const selectedGroup = selectedKey
    ? (groups.find((group) => group.key === selectedKey) ?? null)
    : null;

  const handleCreateItem = async () => {
    const name = newName.trim();
    if (!name) return;
    setBusy(true);
    try {
      await commands.upsertSpace({
        environmentId: props.environmentId,
        input: { name, goal: newGoal.trim() || null },
      });
      setNewName("");
      setNewGoal("");
      setCreating(false);
    } finally {
      setBusy(false);
    }
  };

  const renderDeliverableIcon = (kind: BunnyDeliverableKind) => {
    if (kind === "code_diff") return <GitCompareIcon className="size-3.5 shrink-0 text-success" />;
    if (kind === "file") return <FileCode2Icon className="size-3.5 shrink-0 text-info" />;
    return <FileTextIcon className="size-3.5 shrink-0 text-warning" />;
  };

  const renderGroupCard = (group: WorklineGroup) => {
    const pendingCount =
      group.tasks.filter((task) => task.status === "blocked_gate").length +
      pendingClaimsBySpace(group.id).length;
    const runningCount = group.tasks.filter(
      (task) => task.status === "running" || task.status === "completed_pending_review",
    ).length;
    const doneCount = group.tasks.filter((task) => task.status === "claimed").length;
    const deliverables = props.snapshot.deliverables.filter((item) => item.spaceId === group.id);
    const previewTasks = group.tasks.filter((task) => ACTIVE_STATUSES.has(task.status)).slice(0, 4);

    return (
      <article
        key={group.key}
        className="space-y-2 rounded-2xl bg-muted/45 p-3 transition-colors hover:bg-muted/65"
      >
        <button
          type="button"
          onClick={() => {
            setSelectedKey(group.key);
            setShowAllMaterials(false);
            setDetailTab("tasks");
          }}
          className="flex w-full items-start justify-between gap-2 text-left"
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            <h3 className="truncate text-xs font-semibold text-foreground" dir="auto">
              {group.name}
            </h3>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
              {pendingCount > 0 ? (
                <span className="text-warning-foreground">
                  <T>
                    <Var>{pendingCount}</Var> waiting
                  </T>
                </span>
              ) : null}
              {runningCount > 0 ? (
                <span>
                  <T>
                    <Var>{runningCount}</Var> running
                  </T>
                </span>
              ) : null}
              {group.tasks.length > 0 ? (
                <span>
                  <T>
                    <Var>{doneCount}</Var>/<Var>{group.tasks.length}</Var> done
                  </T>
                </span>
              ) : (
                <span>
                  <T>No tasks yet</T>
                </span>
              )}
            </div>
          </div>
          <span className="shrink-0 text-2xs text-muted-foreground">
            <T>Details</T>
          </span>
        </button>

        {previewTasks.length > 0 ? (
          <div className="space-y-1">
            {previewTasks.map((task) => (
              <button
                key={task.id}
                type="button"
                onClick={() => props.onOpenThread(task.workerThreadId)}
                className="flex w-full items-center justify-between gap-2 rounded-lg bg-background/70 px-2 py-1.5 text-left text-2xs transition-colors hover:bg-background"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    className={cn("size-1.5 shrink-0 rounded-full", statusDotClass(task.status))}
                    aria-hidden
                  />
                  <span className="truncate text-foreground" dir="auto">
                    {task.title}
                  </span>
                </span>
                <span className="shrink-0 text-3xs text-muted-foreground">
                  {statusLabel(task.status)}
                </span>
              </button>
            ))}
          </div>
        ) : null}

        {deliverables.length > 0 ? (
          <div className="space-y-1 pt-0.5">
            <div className="text-3xs font-medium text-muted-foreground">
              <T>Latest deliverables</T>
            </div>
            <div className="flex flex-wrap gap-1">
              {deliverables.slice(0, 3).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => props.onOpenThread(item.workerThreadId)}
                  className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/70 bg-background/80 px-1.5 py-0.5 text-3xs text-foreground hover:bg-background"
                >
                  {renderDeliverableIcon(item.kind)}
                  <span className="truncate" dir="ltr">
                    {item.path ?? item.title}
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </article>
    );
  };

  const renderMaterialsList = (spaceId: BunnySpaceId | null | "all") => {
    const items = props.snapshot.deliverables.filter((item) => {
      if (spaceId !== "all" && item.spaceId !== spaceId) return false;
      if (kindFilter !== "all" && item.kind !== kindFilter) return false;
      return true;
    });

    return (
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center gap-1">
          {(["all", "code_diff", "file", "report"] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              onClick={() => setKindFilter(kind)}
              className={cn(
                "rounded-full px-2.5 py-0.5 text-2xs transition-colors",
                kindFilter === kind
                  ? "bg-foreground text-background"
                  : "bg-muted text-muted-foreground hover:text-foreground",
              )}
            >
              {kind === "all"
                ? gt`All`
                : kind === "code_diff"
                  ? gt`Diffs`
                  : kind === "file"
                    ? gt`Files`
                    : gt`Reports`}
            </button>
          ))}
        </div>

        {items.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
            <T>Deliverables accepted from completed tasks appear here.</T>
          </div>
        ) : (
          <div className="space-y-1.5">
            {items.map((item) => (
              <div key={item.id} className="space-y-1 rounded-xl bg-muted/40 p-2.5 text-xs">
                <div className="flex items-center gap-1.5">
                  {renderDeliverableIcon(item.kind)}
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                    {item.title}
                  </span>
                </div>
                {item.path ? (
                  <div className="truncate font-mono text-2xs text-muted-foreground" dir="ltr">
                    {item.path}
                  </div>
                ) : null}
                <p className="text-2xs text-muted-foreground" dir="auto">
                  {item.summary}
                </p>
                <div className="pt-0.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => props.onOpenThread(item.workerThreadId)}
                  >
                    <T>View in task</T>
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Header */}
      <div
        className={cn(
          "flex h-[var(--workspace-topbar-height)] shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3",
          props.reserveTitlebarControls && "pr-28",
        )}
      >
        {selectedGroup || showAllMaterials ? (
          <button
            type="button"
            onClick={() => {
              setSelectedKey(null);
              setShowAllMaterials(false);
            }}
            className="inline-flex min-w-0 items-center gap-1 text-xs font-medium text-foreground hover:text-primary"
          >
            <ArrowLeftIcon className="size-3.5 shrink-0" />
            <span className="truncate">
              <T>My Items</T>
            </span>
          </button>
        ) : (
          <span className="text-xs font-semibold text-foreground">
            <T>My Items</T>
          </span>
        )}
        <div className="flex shrink-0 items-center gap-0.5">
          {!selectedGroup && !showAllMaterials ? (
            <>
              {props.snapshot.deliverables.length > 0 ? (
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`All materials`}
                  title={gt`All materials`}
                  onClick={() => setShowAllMaterials(true)}
                >
                  <FolderArchiveIcon className="size-3.5" />
                </Button>
              ) : null}
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`New item`}
                title={gt`New item`}
                onClick={() => setCreating((open) => !open)}
              >
                <PlusIcon className="size-3.5" />
              </Button>
            </>
          ) : null}
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Close panel`}
            onClick={props.onClose}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-3 p-3">
          {showAllMaterials ? (
            <div className="space-y-2.5">
              <h2 className="text-sm font-semibold text-foreground">
                <T>All materials</T>
              </h2>
              {renderMaterialsList("all")}
            </div>
          ) : selectedGroup ? (
            <div className="space-y-3">
              <div className="space-y-0.5">
                <h2 className="text-sm font-semibold text-foreground" dir="auto">
                  {selectedGroup.name}
                </h2>
                {selectedGroup.goal ? (
                  <p className="text-xs text-muted-foreground" dir="auto">
                    {selectedGroup.goal}
                  </p>
                ) : null}
              </div>

              <div className="inline-flex w-fit items-center gap-1 rounded-full bg-muted p-0.5">
                {(["tasks", "materials", "activity"] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setDetailTab(tab)}
                    className={cn(
                      "rounded-full px-3 py-1 text-2xs font-medium transition-colors",
                      detailTab === tab
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {tab === "tasks"
                      ? gt`Tasks`
                      : tab === "materials"
                        ? gt`Materials`
                        : gt`Activity`}
                  </button>
                ))}
              </div>

              {detailTab === "tasks" ? (
                <div className="space-y-2">
                  {pendingClaimsBySpace(selectedGroup.id).map((claim) => (
                    <div
                      key={claim.id}
                      className="space-y-2 rounded-xl border border-border bg-card p-2.5 text-xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="font-medium text-foreground" dir="auto">
                          {claim.title}
                        </span>
                        <span className="shrink-0 rounded-full bg-warning-surface px-1.5 py-0.5 text-3xs font-medium text-warning-foreground">
                          <T>Needs review</T>
                        </span>
                      </div>
                      <p className="text-2xs text-muted-foreground" dir="auto">
                        {claim.verificationSummary}
                      </p>
                      {reworkClaimId === claim.id ? (
                        <div className="flex items-center gap-1">
                          <input
                            type="text"
                            value={reworkFeedback}
                            onChange={(event) => setReworkFeedback(event.target.value)}
                            placeholder={gt`Adjustment note...`}
                            className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
                          />
                          <Button
                            size="xs"
                            disabled={busy}
                            onClick={() => {
                              setBusy(true);
                              void commands
                                .decideClaim({
                                  environmentId: props.environmentId,
                                  input: {
                                    claimId: claim.id,
                                    action: "rework",
                                    ...(reworkFeedback.trim()
                                      ? { feedback: reworkFeedback.trim() }
                                      : {}),
                                  },
                                })
                                .finally(() => {
                                  setBusy(false);
                                  setReworkClaimId(null);
                                  setReworkFeedback("");
                                });
                            }}
                          >
                            <T>Send</T>
                          </Button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-1.5">
                          <Button
                            size="xs"
                            disabled={busy}
                            onClick={() => {
                              setBusy(true);
                              void commands
                                .decideClaim({
                                  environmentId: props.environmentId,
                                  input: { claimId: claim.id, action: "claim" },
                                })
                                .finally(() => setBusy(false));
                            }}
                          >
                            <T>Accept</T>
                          </Button>
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => setReworkClaimId(claim.id)}
                          >
                            <T>Rework</T>
                          </Button>
                        </div>
                      )}
                    </div>
                  ))}

                  {selectedGroup.tasks
                    .filter((task) => ACTIVE_STATUSES.has(task.status))
                    .map((task) => (
                      <button
                        key={task.id}
                        type="button"
                        onClick={() => props.onOpenThread(task.workerThreadId)}
                        className="flex w-full items-center justify-between gap-2 rounded-xl bg-muted/45 px-2.5 py-2 text-left text-xs hover:bg-muted/70"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span
                            className={cn(
                              "size-1.5 shrink-0 rounded-full",
                              statusDotClass(task.status),
                            )}
                            aria-hidden
                          />
                          <span className="truncate font-medium text-foreground" dir="auto">
                            {task.title}
                          </span>
                        </span>
                        <span className="shrink-0 text-3xs text-muted-foreground">
                          {statusLabel(task.status)}
                        </span>
                      </button>
                    ))}

                  {selectedGroup.tasks.filter((task) => !ACTIVE_STATUSES.has(task.status)).length >
                  0 ? (
                    <div className="space-y-1.5 pt-1">
                      <button
                        type="button"
                        onClick={() => setShowEnded((open) => !open)}
                        className="text-2xs font-medium text-muted-foreground hover:text-foreground"
                      >
                        <T>
                          Ended (
                          <Var>
                            {
                              selectedGroup.tasks.filter(
                                (task) => !ACTIVE_STATUSES.has(task.status),
                              ).length
                            }
                          </Var>
                          )
                        </T>
                      </button>
                      {showEnded
                        ? selectedGroup.tasks
                            .filter((task) => !ACTIVE_STATUSES.has(task.status))
                            .map((task) => (
                              <button
                                key={task.id}
                                type="button"
                                onClick={() => props.onOpenThread(task.workerThreadId)}
                                className="flex w-full items-center justify-between gap-2 rounded-xl bg-muted/25 px-2.5 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                              >
                                <span className="truncate" dir="auto">
                                  {task.title}
                                </span>
                                <span className="shrink-0 text-3xs">
                                  {statusLabel(task.status)}
                                </span>
                              </button>
                            ))
                        : null}
                    </div>
                  ) : null}

                  {selectedGroup.tasks.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                      <T>No tasks dispatched yet.</T>
                    </div>
                  ) : null}
                </div>
              ) : detailTab === "materials" ? (
                renderMaterialsList(selectedGroup.id)
              ) : (
                <div className="space-y-2">
                  {selectedGroup.tasks.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                      <T>No activity yet.</T>
                    </div>
                  ) : (
                    selectedGroup.tasks
                      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
                      .map((task) => (
                        <div
                          key={task.id}
                          className="space-y-0.5 rounded-xl bg-muted/35 px-2.5 py-2 text-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-medium text-foreground" dir="auto">
                              {task.title}
                            </span>
                            <span className="shrink-0 text-3xs text-muted-foreground">
                              {statusLabel(task.status)}
                            </span>
                          </div>
                          {task.latestSummary ? (
                            <p className="line-clamp-2 text-2xs text-muted-foreground" dir="auto">
                              {task.latestSummary}
                            </p>
                          ) : null}
                        </div>
                      ))
                  )}
                </div>
              )}
            </div>
          ) : (
            <>
              {creating ? (
                <div className="space-y-2 rounded-2xl border border-border bg-card p-3">
                  <input
                    type="text"
                    value={newName}
                    onChange={(event) => setNewName(event.target.value)}
                    placeholder={gt`Item name`}
                    className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
                  />
                  <input
                    type="text"
                    value={newGoal}
                    onChange={(event) => setNewGoal(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && newName.trim()) {
                        event.preventDefault();
                        void handleCreateItem();
                      }
                    }}
                    placeholder={gt`Goal (optional)`}
                    className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
                  />
                  <div className="flex justify-end gap-1.5">
                    <Button size="xs" variant="ghost" onClick={() => setCreating(false)}>
                      <T>Cancel</T>
                    </Button>
                    <Button
                      size="xs"
                      disabled={busy || !newName.trim()}
                      onClick={() => void handleCreateItem()}
                    >
                      <T>Create</T>
                    </Button>
                  </div>
                </div>
              ) : null}

              {groups.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-1.5 rounded-2xl border border-dashed border-border px-4 py-10 text-center">
                  <p className="text-xs font-medium text-foreground">
                    <T>Things you hand to Bunny appear here</T>
                  </p>
                  <p className="text-2xs text-muted-foreground">
                    <T>Related tasks are grouped by item</T>
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {activeGroups.length > 0 ? (
                    <div className="space-y-2">
                      <div className="px-1 text-2xs font-medium text-muted-foreground">
                        <T>In progress</T>
                      </div>
                      {activeGroups.map(renderGroupCard)}
                    </div>
                  ) : null}
                  {quietGroups.length > 0 ? (
                    <div className="space-y-2">
                      <div className="px-1 text-2xs font-medium text-muted-foreground">
                        <T>No recent updates</T>
                      </div>
                      {quietGroups.map(renderGroupCard)}
                    </div>
                  ) : null}
                </div>
              )}
            </>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}

export function BunnyWorkbenchPanel(props: {
  readonly open: boolean;
  readonly isMobile: boolean;
  readonly reserveTitlebarControls?: boolean;
  readonly environmentId: EnvironmentId;
  readonly snapshot: BunnySnapshot;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onClose: () => void;
}) {
  if (!props.open) return null;

  if (props.isMobile) {
    return (
      <Sheet open={props.open} onOpenChange={(next) => (!next ? props.onClose() : undefined)}>
        <SheetPopup side="right" showCloseButton={false} className="w-[min(22rem,92vw)]">
          <SheetHeader className="sr-only">
            <SheetTitle>
              <T>My Items</T>
            </SheetTitle>
          </SheetHeader>
          <WorkbenchBody
            environmentId={props.environmentId}
            snapshot={props.snapshot}
            onOpenThread={(threadId) => {
              props.onOpenThread(threadId);
              props.onClose();
            }}
            onClose={props.onClose}
          />
        </SheetPopup>
      </Sheet>
    );
  }

  return (
    <aside className="flex h-full w-[22rem] shrink-0 flex-col border-l border-border bg-background/80">
      <WorkbenchBody
        environmentId={props.environmentId}
        snapshot={props.snapshot}
        reserveTitlebarControls={props.reserveTitlebarControls ?? false}
        onOpenThread={props.onOpenThread}
        onClose={props.onClose}
      />
    </aside>
  );
}
