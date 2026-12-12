import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  PLUGIN_BOARD_LANES,
  type EnvironmentId,
  type PluginBoardEdit,
  type PluginBoardState,
  type PluginInitiativeCloseInput,
  type PluginLiveState,
  type PluginRunPairState,
} from "@t3tools/contracts";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useGT, plural, part } from "gt-react";
import {
  CloudAlertIcon,
  CloudOffIcon,
  LayoutDashboardIcon,
  ListChecksIcon,
  PlusIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "~/components/WorkspaceBreadcrumb";
import {
  WorkspacePageContainer,
  type WorkspacePageWidth,
} from "~/components/WorkspacePageContainer";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { SidebarInset } from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { isElectron } from "~/env";
import { useNowMinute } from "~/hooks/useNowMinute";
import { runsAtoms } from "~/rpc/runs";
import { useProjects } from "~/state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useEnvironmentMachines,
} from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";

import { AddInitiativeDialog } from "./board/AddInitiativeDialog";
import { boardLaneCardKey, boardCardActionsButton } from "./board/BoardCard";
import { BoardCleanupTable } from "./board/BoardCleanupTable";
import { BoardFilters } from "./board/BoardFilters";
import {
  CloseInitiativeDialog,
  type CloseDialogFinalFocus,
  type CloseDialogTarget,
} from "./board/CloseInitiativeDialog";
import {
  BoardSkeleton,
  InitiativeBoard,
  InitiativeBoardUnavailable,
} from "./board/InitiativeBoard";
import {
  boardCardActions,
  boardEditInput,
  boardEnvironmentInputs,
  boardMoveFailure,
  boardNotices,
  boardProjectOptions,
  boardTarget,
  closeDialogTarget,
  type BoardNotice,
} from "./board/board.logic";
import { createBoardMoveQueue } from "./board/boardMoveQueue";
import {
  buildReviewCards,
  buildBoardLanes,
  offBoardInitiatives,
  suggestedOutcome,
  type BoardCard,
  type BoardLaneCard,
} from "./board/boardList.logic";
import { DEFAULT_IDLE_DAYS, KanbanBoard } from "./board/KanbanBoard";
import { ReopenInitiativeDialog } from "./board/ReopenInitiativeDialog";
import { useCloseInitiative } from "./board/useCloseInitiative";
import {
  ReopenInitiativeRequestContext,
  type ReopenInitiativeTarget,
} from "./board/useReopenInitiative";
import {
  useBoardEnvironments,
  useInitiativeBoard,
  type BoardEnvironmentLive,
  type InitiativeBoardView,
} from "./liveAtoms";
import { boardIsLoading } from "./liveStateIndex";
import { DispatchSummarySection } from "./summary/DispatchSummarySection";
import { pickSummary } from "./summary/summary.logic";

function BoardFrame({
  title,
  width = "readable",
  children,
}: {
  readonly title?: string;
  readonly width?: WorkspacePageWidth;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Board breadcrumb`}>
            {title === undefined ? (
              <WorkspaceBreadcrumbItem current>
                <h1 className="truncate">{gt`Board`}</h1>
              </WorkspaceBreadcrumbItem>
            ) : (
              <>
                <WorkspaceBreadcrumbItem>
                  <Link
                    to="/board"
                    search={{}}
                    className="hover:text-foreground [-webkit-app-region:no-drag]"
                  >
                    {gt`Board`}
                  </Link>
                </WorkspaceBreadcrumbItem>
                <WorkspaceBreadcrumbSeparator />
                <WorkspaceBreadcrumbItem current>
                  <h1 className="truncate">{title}</h1>
                </WorkspaceBreadcrumbItem>
              </>
            )}
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer width={width} className="min-h-full gap-4">
            {children}
          </WorkspacePageContainer>
        </div>
      </div>
    </SidebarInset>
  );
}

function BoardEmpty({
  title,
  description,
  action,
}: {
  readonly title: string;
  readonly description: string;
  readonly action?: ReactNode;
}) {
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <LayoutDashboardIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      {action === undefined ? null : <EmptyContent>{action}</EmptyContent>}
    </Empty>
  );
}

interface ChooserEntry {
  readonly environmentId: EnvironmentId;
  readonly slug: string;
  readonly title: string;
  readonly merged: number;
  readonly total: number;
}

function InitiativeChooser({
  entries,
  labels,
  showEnvironment,
}: {
  readonly entries: ReadonlyArray<ChooserEntry>;
  readonly labels: ReadonlyMap<EnvironmentId, string>;
  readonly showEnvironment: boolean;
}) {
  const gt = useGT();
  return (
    <ul className="flex list-none flex-col">
      {entries.map(({ environmentId, slug, title, merged, total }) => (
        <li key={`${environmentId}:${slug}`}>
          <Link
            to="/board"
            search={{ environmentId, slug }}
            className="flex h-9 items-center gap-2.5 rounded-md px-2.5 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <span className="min-w-0 flex-1 truncate text-sm text-foreground/90">{title}</span>
            {showEnvironment ? (
              <span className="min-w-0 truncate text-xs text-muted-foreground">
                {labels.get(environmentId) ?? environmentId}
              </span>
            ) : null}
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {gt`${{ merged }} of ${{ total }} parts merged`}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function InitiativeBoardScreen({
  environmentId,
  slug,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly slug: string;
  readonly connected: boolean;
}) {
  const view = useInitiativeBoard(environmentId, slug);
  const nowMinute = useNowMinute();
  const [lastReady, setLastReady] = useState<InitiativeBoardView | null>(null);
  const [awaitingRefresh, setAwaitingRefresh] = useState(false);
  const ready =
    connected && view.status === "ready" && (!awaitingRefresh || view.board !== lastReady?.board);
  if (ready) {
    if (lastReady !== view) setLastReady(view);
    if (awaitingRefresh) setAwaitingRefresh(false);
  } else if (!connected && !awaitingRefresh) {
    setAwaitingRefresh(true);
  }

  const shown =
    !ready && lastReady !== null && (!connected || awaitingRefresh)
      ? { ...lastReady, status: "unavailable" as const }
      : view;
  if (!connected && shown.board === null) {
    return (
      <BoardFrame>
        <BoardEmptyDisconnected />
      </BoardFrame>
    );
  }
  return (
    <BoardFrame title={shown.board?.title || slug}>
      <InitiativeBoard environmentId={environmentId} view={shown} now={`${nowMinute}:00Z`} />
    </BoardFrame>
  );
}

function NoticeLine({ notice }: { readonly notice: BoardNotice }) {
  const gt = useGT();
  const { label } = notice;
  const text =
    notice.kind === "dispatch-missing"
      ? gt`Dispatch isn't installed on ${{ environment: label }}, so nothing from it shows here.`
      : notice.kind === "board-unreadable"
        ? gt`Can't read the board placements on ${{ environment: label }}, so moving and closing are off there: ${{ detail: notice.detail }}`
        : notice.minutesAgo === null
          ? gt`Couldn't read dispatch on ${{ environment: label }}.`
          : gt`Couldn't read dispatch on ${{ environment: label }}. ${plural({ count: notice.minutesAgo }, { "=0": "Last read under a minute ago.", other: part`Last read ${{ count: notice.minutesAgo }} min ago.` })}`;
  const Icon = notice.kind === "dispatch-missing" ? CloudOffIcon : CloudAlertIcon;
  return (
    <p className="flex items-start gap-1.5 px-2.5 text-xs text-muted-foreground">
      <Icon aria-hidden className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0">{text}</span>
    </p>
  );
}

interface CloseRequest {
  readonly environmentId: EnvironmentId;
  readonly target: CloseDialogTarget;
}

function CloseDialogForEnvironment({
  environmentId,
  target,
  finalFocus,
  onClosed,
  onDone,
}: {
  readonly environmentId: EnvironmentId;
  readonly target: CloseDialogTarget | null;
  readonly finalFocus: CloseDialogFinalFocus;
  readonly onClosed: () => void;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const closeInitiative = useCloseInitiative(environmentId);
  const title = target?.title ?? "";
  const submit = async (input: PluginInitiativeCloseInput) => {
    const outcome = await closeInitiative({ ...input, origin: "board" });
    if (outcome.type === "closed") {
      onClosed();
      const closedAs = outcome.result.outcome;
      toastManager.add({
        type: "success",
        title:
          closedAs === "dropped"
            ? gt`Dropped ${{ title }}`
            : closedAs === "verified"
              ? gt`Closed ${{ title }} as Verified`
              : gt`Closed ${{ title }} as Unverified`,
      });
    }
    return outcome;
  };
  return (
    <CloseInitiativeDialog
      target={target}
      finalFocus={finalFocus}
      onOpenChange={(open) => {
        if (!open) onDone();
      }}
      submit={submit}
    />
  );
}

// Keeps the last environment once the dialog closes, so it animates out with its submit.
function BoardCloseDialog({
  request,
  finalFocus,
  onClosed,
  onDone,
}: {
  readonly request: CloseRequest | null;
  readonly finalFocus: CloseDialogFinalFocus;
  readonly onClosed: () => void;
  readonly onDone: () => void;
}) {
  const [environmentId, setEnvironmentId] = useState(request?.environmentId ?? null);
  if (request !== null && request.environmentId !== environmentId) {
    setEnvironmentId(request.environmentId);
  }
  const current = request?.environmentId ?? environmentId;
  if (current === null) return null;
  return (
    <CloseDialogForEnvironment
      environmentId={current}
      target={request?.target ?? null}
      finalFocus={finalFocus}
      onClosed={onClosed}
      onDone={onDone}
    />
  );
}

const OPEN_PAIR_STATES: ReadonlySet<PluginRunPairState> = new Set([
  "running",
  "degraded",
  "maintenance",
]);

function laneCloseTarget(
  card: BoardLaneCard,
  kind: CloseDialogTarget["kind"],
  environmentLabel: string | null,
  interactive: boolean,
): CloseDialogTarget {
  return {
    environmentLabel,
    slug: card.slug,
    title: card.title,
    kind,
    suggested: suggestedOutcome(card),
    checkout: card.checkout,
    pairOpen: card.run !== null && OPEN_PAIR_STATES.has(card.run.state),
    interactive,
  };
}

function writableBoard(board: PluginBoardState | undefined): board is PluginBoardState {
  return board !== undefined && board.unreadable === undefined;
}

/** A Done hold, kept after a successful close until the snapshot moves the card there. */
interface DoneHold {
  readonly key: string;
  readonly closed: boolean;
}

function BoardKanbanScreen({
  environments,
  labels,
  connected,
  loading,
}: {
  readonly environments: ReadonlyArray<BoardEnvironmentLive>;
  readonly labels: ReadonlyMap<EnvironmentId, string>;
  readonly connected: ReadonlyArray<EnvironmentId>;
  readonly loading: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const search = useSearch({ from: "/_chat/board" });
  const projects = useProjects();
  const machines = useEnvironmentMachines();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const moveBoardInitiative = useAtomCommand(runsAtoms.moveBoardInitiative, {
    reportFailure: false,
  });
  const [enqueueMove] = useState(createBoardMoveQueue);
  const [closeRequest, setCloseRequest] = useState<CloseRequest | null>(null);
  const [reopenRequest, setReopenRequest] = useState<{
    readonly target: ReopenInitiativeTarget;
    readonly open: boolean;
  } | null>(null);
  const [holds, setHolds] = useState<ReadonlyArray<DoneHold>>([]);
  const [adding, setAdding] = useState(false);
  // Holding or releasing a card remounts it, so the dialog's own focus return loses it.
  const [closedFromKey, setClosedFromKey] = useState<string | null>(null);

  const review = search.view === "review";
  const known = environments.map(({ environmentId, state }) => ({
    environmentId,
    label: labels.get(environmentId) ?? environmentId,
    state,
  }));
  const notices = boardNotices(known, nowMs);
  const summary = pickSummary(
    known
      .filter(({ environmentId }) => connected.includes(environmentId))
      .map(({ state, ...environment }) => ({ ...environment, summary: state?.summary })),
  );
  const boards = new Map<EnvironmentId, PluginBoardState | undefined>(
    environments.map(({ environmentId, state }) => [environmentId, state?.board]),
  );
  const idleAfterDays = new Map(
    environments.map(({ environmentId, state }) => [
      environmentId,
      state?.board?.quietAfterDays ?? DEFAULT_IDLE_DAYS,
    ]),
  );
  const inputs = boardEnvironmentInputs(environments, labels, connected);
  const environmentFilter =
    search.environmentId !== undefined && labels.has(search.environmentId)
      ? search.environmentId
      : null;
  const projectFilter = search.project ?? null;
  const allLanes = buildBoardLanes(inputs, { environmentId: null, projectRoot: null });
  const onBoard = PLUGIN_BOARD_LANES.flatMap((lane) => allLanes[lane]);
  const lanes = buildBoardLanes(inputs, {
    environmentId: environmentFilter,
    projectRoot: projectFilter,
  });
  const projectOptions = boardProjectOptions(
    projects,
    onBoard.filter(
      (card) => environmentFilter === null || card.environmentId === environmentFilter,
    ),
    projectFilter,
  );
  // A Done placement whose close the live read no longer carries is neither open nor closable.
  const reviewable = buildReviewCards(inputs, nowMs).filter(
    (card) => card.section !== "done" || card.closed !== null,
  );
  const offBoard = offBoardInitiatives(inputs.filter(({ online }) => online));
  const showEnvironment = labels.size > 1;

  const pendingHolds = holds.filter(({ key }) =>
    onBoard.some((card) => card.lane !== "done" && boardLaneCardKey(card) === key),
  );
  if (pendingHolds.length < holds.length) setHolds(pendingHolds);

  const environmentLabel = (environmentId: EnvironmentId) =>
    showEnvironment ? (labels.get(environmentId) ?? environmentId) : null;

  const openReviewClose = (card: BoardCard, kind: "done" | "dropped") => {
    const { close } = boardCardActions({
      card,
      board: boards.get(card.environmentId),
      canMove: false,
      canClose: true,
    });
    setCloseRequest({
      environmentId: card.environmentId,
      target: closeDialogTarget(card, kind, environmentLabel(card.environmentId), close),
    });
  };

  const openLaneClose = (card: BoardLaneCard, kind: "done" | "dropped", holdInDone: boolean) => {
    setClosedFromKey(boardLaneCardKey(card));
    if (holdInDone) {
      const key = boardLaneCardKey(card);
      setHolds((current) => [
        { key, closed: false },
        ...current.filter((hold) => hold.key !== key),
      ]);
    }
    setCloseRequest({
      environmentId: card.environmentId,
      target: laneCloseTarget(
        card,
        kind,
        environmentLabel(card.environmentId),
        card.online && writableBoard(boards.get(card.environmentId)),
      ),
    });
  };

  const sendEdit = async (card: BoardLaneCard, edit: PluginBoardEdit) => {
    const input = boardEditInput(edit, boards.get(card.environmentId));
    if (input === null) return;
    const result = await enqueueMove(card.environmentId, input, (queued) =>
      moveBoardInitiative({ environmentId: card.environmentId, input: queued }),
    );
    if (result._tag === "Success" || edit.kind === "seen") return;
    const failure = boardMoveFailure(
      isAtomCommandInterrupted(result) ? null : squashAtomCommandFailure(result),
    );
    if (failure.kind === "conflict") {
      toastManager.add({
        type: "info",
        title: gt`The board changed elsewhere`,
        description: gt`It now shows the latest placement. Move the card again if you still want to.`,
      });
      return;
    }
    toastManager.add({
      type: "error",
      title:
        edit.kind === "add"
          ? gt`Couldn't add ${{ title: card.title }}`
          : edit.kind === "remove"
            ? gt`Couldn't remove ${{ title: card.title }}`
            : gt`Couldn't move ${{ title: card.title }}`,
      description:
        failure.kind === "refused"
          ? failure.message
          : edit.kind === "add"
            ? gt`RuCode couldn't confirm the add. The card appears once the board records it.`
            : edit.kind === "remove"
              ? gt`RuCode couldn't confirm the removal. The card leaves once the board records it.`
              : gt`RuCode couldn't confirm the move. The card moves once the board records it.`,
    });
  };

  const markSeen = (card: BoardLaneCard) => {
    if (card.movedItselfFrom !== null && card.online) {
      void sendEdit(card, { kind: "seen", slug: card.slug });
    }
  };

  const navigateTo = (card: BoardLaneCard) =>
    void (card.orchestratorThreadId === null
      ? navigate({ to: "/board", search: { environmentId: card.environmentId, slug: card.slug } })
      : navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: card.environmentId, threadId: card.orchestratorThreadId },
        }));

  const setSearch = (next: {
    readonly environmentId: EnvironmentId | null;
    readonly project: string | null;
  }) =>
    void navigate({
      to: "/board",
      search: {
        ...(next.environmentId === null ? {} : { environmentId: next.environmentId }),
        ...(next.project === null ? {} : { project: next.project }),
      },
    });

  const requestedKey =
    closeRequest &&
    boardLaneCardKey({
      environmentId: closeRequest.environmentId,
      slug: closeRequest.target.slug,
    });
  const dialog = (
    <BoardCloseDialog
      request={closeRequest}
      finalFocus={() =>
        (closedFromKey === null ? null : boardCardActionsButton(closedFromKey)) ?? true
      }
      onClosed={() =>
        setHolds((current) =>
          current.map((hold) => (hold.key === requestedKey ? { ...hold, closed: true } : hold)),
        )
      }
      onDone={() => {
        setCloseRequest(null);
        setHolds((current) => current.filter((hold) => hold.key !== requestedKey || hold.closed));
      }}
    />
  );

  if (review) {
    return (
      <BoardFrame title={gt`Review open initiatives`}>
        {loading ? (
          <BoardSkeleton />
        ) : (
          <BoardCleanupTable
            cards={reviewable}
            boards={boards}
            environmentLabels={labels}
            nowMs={nowMs}
            onClose={openReviewClose}
          />
        )}
        {dialog}
      </BoardFrame>
    );
  }

  const empty = !loading && onBoard.length === 0;
  const addButton = (variant: "ghost" | "default") => (
    <Button size="sm" variant={variant} onClick={() => setAdding(true)}>
      <PlusIcon aria-hidden />
      {gt`Add initiative`}
    </Button>
  );

  return (
    <BoardFrame width="expanded">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <BoardFilters
          environments={known}
          environmentId={environmentFilter}
          onEnvironmentChange={(environmentId) =>
            setSearch({ environmentId, project: projectFilter })
          }
          projects={empty ? [] : projectOptions}
          project={projectFilter}
          onProjectChange={(project) => setSearch({ environmentId: environmentFilter, project })}
        />
        <div className="ms-auto flex items-center gap-1">
          {reviewable.some((card) => card.closed === null) ? (
            <Button
              size="sm"
              variant="ghost"
              render={<Link to="/board" search={{ view: "review" }} />}
            >
              <ListChecksIcon aria-hidden />
              {gt`Review open initiatives`}
            </Button>
          ) : null}
          {addButton("ghost")}
        </div>
      </div>
      {notices.length > 0 ? (
        <div className="flex flex-col gap-1">
          {notices.map((notice) => (
            <NoticeLine key={`${notice.kind}:${notice.environmentId}`} notice={notice} />
          ))}
        </div>
      ) : null}
      {summary === null ? null : <DispatchSummarySection selection={summary} nowMs={nowMs} />}
      {loading ? (
        <BoardSkeleton />
      ) : empty ? (
        <BoardEmpty
          title={gt`Nothing on the board yet`}
          description={gt`A card appears when a chat starts planning an initiative, or when you add one.`}
          action={addButton("default")}
        />
      ) : (
        <ReopenInitiativeRequestContext
          value={(target) => setReopenRequest({ target, open: true })}
        >
          <KanbanBoard
            lanes={lanes}
            heldKeys={holds.map(({ key }) => key)}
            boards={boards}
            machines={machines}
            idleAfterDays={idleAfterDays}
            nowMs={nowMs}
            onEdit={(card, edit) => void sendEdit(card, edit)}
            onCloseRequest={openLaneClose}
            onOpen={markSeen}
            onNavigate={navigateTo}
          />
        </ReopenInitiativeRequestContext>
      )}
      <AddInitiativeDialog
        open={adding}
        onOpenChange={setAdding}
        initiatives={offBoard}
        writableEnvironmentIds={connected.filter((environmentId) =>
          writableBoard(boards.get(environmentId)),
        )}
        machines={machines}
        nowMs={nowMs}
        onAdd={(card) => void sendEdit(card, { kind: "add", slug: card.slug })}
      />
      {dialog}
      {reopenRequest && (
        <ReopenInitiativeDialog
          key={boardLaneCardKey(reopenRequest.target)}
          target={reopenRequest.target}
          environmentLabel={environmentLabel(reopenRequest.target.environmentId)}
          online={connected.includes(reopenRequest.target.environmentId)}
          open={reopenRequest.open}
          onClose={() => setReopenRequest({ ...reopenRequest, open: false })}
        />
      )}
    </BoardFrame>
  );
}

function openEntries(
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly state: PluginLiveState | null;
  }>,
): ReadonlyArray<ChooserEntry> {
  return environments.flatMap(({ environmentId, state }) =>
    (state?.initiatives ?? [])
      .filter((initiative) => !initiative.closed)
      .map((initiative) => ({
        environmentId,
        slug: initiative.slug,
        title: initiative.title || initiative.slug,
        merged: initiative.parts.filter(({ status }) => status === "merged").length,
        total: initiative.parts.length,
      })),
  );
}

export function BoardPage() {
  const search = useSearch({ from: "/_chat/board" });
  const connected = useConnectedEnvironmentIds();
  const identities = useEnvironmentIdentities();
  const [lastInitiative, setLastInitiative] = useState<Extract<
    ReturnType<typeof boardTarget>,
    { kind: "initiative" }
  > | null>(null);
  const labels = new Map(identities.map(({ environmentId, label }) => [environmentId, label]));
  for (const environmentId of connected) {
    if (!labels.has(environmentId)) labels.set(environmentId, environmentId);
  }
  const environments = useBoardEnvironments([...labels.keys()]);
  const loading = boardIsLoading(
    environments.map((environment) => ({
      ...environment,
      online: connected.includes(environment.environmentId),
    })),
  );
  const entries = openEntries(environments);
  const resolved = boardTarget(search, entries, connected);
  const target =
    resolved.kind !== "initiative" &&
    lastInitiative !== null &&
    lastInitiative.slug === search.slug &&
    (search.environmentId === undefined || search.environmentId === lastInitiative.environmentId) &&
    !connected.includes(lastInitiative.environmentId)
      ? lastInitiative
      : resolved;
  const initiative = target.kind === "initiative" ? target : null;
  if (
    initiative?.environmentId !== lastInitiative?.environmentId ||
    initiative?.slug !== lastInitiative?.slug
  ) {
    setLastInitiative(initiative);
  }

  if (loading && target.kind === "choose") {
    return (
      <BoardFrame>
        <BoardSkeleton />
      </BoardFrame>
    );
  }
  switch (target.kind) {
    case "list":
      return (
        <BoardKanbanScreen
          environments={environments}
          labels={labels}
          connected={connected}
          loading={loading}
        />
      );
    case "initiative":
      return (
        <InitiativeBoardScreen
          key={JSON.stringify([target.environmentId, target.slug])}
          environmentId={target.environmentId}
          slug={target.slug}
          connected={connected.includes(target.environmentId)}
        />
      );
    case "disconnected":
      return (
        <BoardFrame>
          <BoardEmptyDisconnected />
        </BoardFrame>
      );
    case "choose": {
      const choices = entries.filter(({ slug }) => slug === search.slug);
      return (
        <BoardFrame>
          {choices.length === 0 ? (
            <InitiativeBoardUnavailable reason="not-found" />
          ) : (
            <InitiativeChooser
              entries={choices}
              labels={labels}
              showEnvironment={labels.size > 1}
            />
          )}
        </BoardFrame>
      );
    }
  }
}

function BoardEmptyDisconnected() {
  const gt = useGT();
  return (
    <BoardEmpty
      title={gt`This initiative's environment isn't connected`}
      description={gt`It opens when that environment reconnects.`}
    />
  );
}
