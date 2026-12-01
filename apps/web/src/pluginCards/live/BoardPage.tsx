import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type PluginBoardColumn,
  type PluginBoardState,
  type PluginInitiativeCloseInput,
  type PluginLiveState,
} from "@t3tools/contracts";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CloudAlertIcon, CloudOffIcon, LayoutDashboardIcon, ListChecksIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "~/components/WorkspacePageContainer";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { Button } from "~/components/ui/button";
import {
  Empty,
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
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";

import { BoardCleanupTable } from "./board/BoardCleanupTable";
import { BoardFilters } from "./board/BoardFilters";
import type { BoardRowWave } from "./board/BoardInitiativeRow";
import { BoardList } from "./board/BoardList";
import { CloseInitiativeDialog, type CloseDialogTarget } from "./board/CloseInitiativeDialog";
import {
  BoardSkeleton,
  InitiativeBoard,
  InitiativeBoardUnavailable,
} from "./board/InitiativeBoard";
import {
  boardCardActions,
  boardEnvironmentInputs,
  boardMoveFailure,
  boardMoveInput,
  boardNotices,
  boardProjectOptions,
  boardTarget,
  closeDialogTarget,
  type BoardNotice,
} from "./board/board.logic";
import { createBoardMoveQueue } from "./board/boardMoveQueue";
import { buildBoardCards, type BoardCard } from "./board/boardList.logic";
import { useCloseInitiative } from "./board/useCloseInitiative";
import { useBoardEnvironments, useInitiativeBoard, type BoardEnvironmentLive } from "./liveAtoms";
import { boardIsLoading } from "./liveStateIndex";

function BoardFrame({
  title,
  children,
}: {
  readonly title?: string;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt("Board breadcrumb")}>
            {title === undefined ? (
              <WorkspaceBreadcrumbItem current>
                <h1 className="truncate">{gt("Board")}</h1>
              </WorkspaceBreadcrumbItem>
            ) : (
              <>
                <WorkspaceBreadcrumbItem>
                  <Link
                    to="/board"
                    search={{}}
                    className="hover:text-foreground [-webkit-app-region:no-drag]"
                  >
                    {gt("Board")}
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
          <WorkspacePageContainer width="readable" className="min-h-full gap-4">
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
}: {
  readonly title: string;
  readonly description: string;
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
              {gt("{merged} of {total} parts merged", { merged, total })}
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
}: {
  readonly environmentId: EnvironmentId;
  readonly slug: string;
}) {
  const view = useInitiativeBoard(environmentId, slug);
  const nowMinute = useNowMinute();
  return (
    <BoardFrame title={view.board?.title || slug}>
      <InitiativeBoard environmentId={environmentId} view={view} now={`${nowMinute}:00Z`} />
    </BoardFrame>
  );
}

function NoticeLine({ notice }: { readonly notice: BoardNotice }) {
  const gt = useGT();
  const { label } = notice;
  const text =
    notice.kind === "dispatch-missing"
      ? gt("Dispatch isn't installed on {environment}, so nothing from it shows here.", {
          environment: label,
        })
      : notice.kind === "board-unreadable"
        ? gt(
            "Can't read the board placements on {environment}, so moving and closing are off there: {detail}",
            { environment: label, detail: notice.detail },
          )
        : notice.minutesAgo === null
          ? gt("Couldn't read dispatch on {environment}.", { environment: label })
          : gt(
              "Couldn't read dispatch on {environment}. {count, plural, =0 {Last read under a minute ago.} other {Last read # min ago.}}",
              { environment: label, count: notice.minutesAgo },
            );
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
  onDone,
}: {
  readonly environmentId: EnvironmentId;
  readonly target: CloseDialogTarget | null;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const closeInitiative = useCloseInitiative(environmentId);
  const title = target?.title ?? "";
  const submit = async (input: PluginInitiativeCloseInput) => {
    const outcome = await closeInitiative(input);
    if (outcome.type === "closed") {
      const closedAs = outcome.result.outcome;
      toastManager.add({
        type: "success",
        title:
          closedAs === "dropped"
            ? gt("Dropped {title}", { title })
            : closedAs === "verified"
              ? gt("Closed {title} as Verified", { title })
              : gt("Closed {title} as Unverified", { title }),
      });
    }
    return outcome;
  };
  return (
    <CloseInitiativeDialog
      target={target}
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
  onDone,
}: {
  readonly request: CloseRequest | null;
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
      onDone={onDone}
    />
  );
}

function liveWaves(
  environments: ReadonlyArray<BoardEnvironmentLive>,
): ReadonlyMap<EnvironmentId, ReadonlyMap<string, BoardRowWave>> {
  return new Map(
    environments.map(({ environmentId, state }) => [
      environmentId,
      new Map(
        (state?.initiatives ?? []).map(({ slug, wave }) => [
          slug,
          { current: wave.current, total: wave.total },
        ]),
      ),
    ]),
  );
}

function BoardListScreen({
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
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const moveBoardInitiative = useAtomCommand(runsAtoms.moveBoardInitiative, {
    reportFailure: false,
  });
  const [enqueueMove] = useState(createBoardMoveQueue);
  const [closeRequest, setCloseRequest] = useState<CloseRequest | null>(null);

  const review = search.view === "review";
  const known = environments.map(({ environmentId, state }) => ({
    environmentId,
    label: labels.get(environmentId) ?? environmentId,
    state,
  }));
  const notices = boardNotices(known, nowMs);
  const boards = new Map<EnvironmentId, PluginBoardState | undefined>(
    environments.map(({ environmentId, state }) => [environmentId, state?.board]),
  );
  const inputs = boardEnvironmentInputs(environments, labels, connected);
  const allCards = buildBoardCards(inputs, { environmentId: null, projectRoot: null }, nowMs);
  const environmentFilter =
    search.environmentId !== undefined && labels.has(search.environmentId)
      ? search.environmentId
      : null;
  const projectFilter = search.project ?? null;
  const cards = buildBoardCards(
    inputs,
    { environmentId: environmentFilter, projectRoot: projectFilter },
    nowMs,
  );
  const projectOptions = boardProjectOptions(
    projects,
    allCards.filter(
      (card) => environmentFilter === null || card.environmentId === environmentFilter,
    ),
    projectFilter,
  );
  const showEnvironment = labels.size > 1;

  const openClose = (card: BoardCard, kind: "done" | "dropped") => {
    const { close } = boardCardActions({
      card,
      board: boards.get(card.environmentId),
      canMove: false,
      canClose: true,
    });
    setCloseRequest({
      environmentId: card.environmentId,
      target: closeDialogTarget(
        card,
        kind,
        showEnvironment ? (labels.get(card.environmentId) ?? card.environmentId) : null,
        close,
      ),
    });
  };

  const move = async (card: BoardCard, column: PluginBoardColumn) => {
    const input = boardMoveInput(card, column, boards.get(card.environmentId));
    if (input === null) return;
    const result = await enqueueMove(card.environmentId, input, (queued) =>
      moveBoardInitiative({ environmentId: card.environmentId, input: queued }),
    );
    if (result._tag === "Success") return;
    const failure = boardMoveFailure(
      isAtomCommandInterrupted(result) ? null : squashAtomCommandFailure(result),
    );
    if (failure.kind === "conflict") {
      toastManager.add({
        type: "info",
        title: gt("The board changed elsewhere"),
        description: gt(
          "It now shows the latest placement. Move the card again if you still want to.",
        ),
      });
      return;
    }
    toastManager.add({
      type: "error",
      title: gt("Couldn't move {title}", { title: card.title }),
      description:
        failure.kind === "refused"
          ? failure.message
          : gt("RuCode couldn't confirm the move. The card moves once the board records it."),
    });
  };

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

  const dialog = <BoardCloseDialog request={closeRequest} onDone={() => setCloseRequest(null)} />;

  if (review) {
    return (
      <BoardFrame title={gt("Review open initiatives")}>
        {loading ? (
          <BoardSkeleton />
        ) : (
          <BoardCleanupTable
            cards={allCards}
            boards={boards}
            environmentLabels={labels}
            nowMs={nowMs}
            onClose={openClose}
          />
        )}
        {dialog}
      </BoardFrame>
    );
  }

  return (
    <BoardFrame>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <BoardFilters
          environments={known}
          environmentId={environmentFilter}
          onEnvironmentChange={(environmentId) =>
            setSearch({ environmentId, project: projectFilter })
          }
          projects={projectOptions}
          project={projectFilter}
          onProjectChange={(project) => setSearch({ environmentId: environmentFilter, project })}
        />
        {allCards.some((card) => card.closed === null) ? (
          <Button
            className="ms-auto"
            size="sm"
            variant="ghost"
            render={<Link to="/board" search={{ view: "review" }} />}
          >
            <ListChecksIcon aria-hidden />
            {gt("Review open initiatives")}
          </Button>
        ) : null}
      </div>
      {notices.length > 0 ? (
        <div className="flex flex-col gap-1">
          {notices.map((notice) => (
            <NoticeLine key={`${notice.kind}:${notice.environmentId}`} notice={notice} />
          ))}
        </div>
      ) : null}
      {loading ? (
        <BoardSkeleton />
      ) : allCards.length === 0 ? (
        <BoardEmpty
          title={gt("No initiatives")}
          description={gt(
            "Initiatives started with dispatch appear here while they are open and for a while after they close.",
          )}
        />
      ) : (
        <BoardList
          cards={cards}
          boards={boards}
          waves={liveWaves(environments)}
          environmentLabels={labels}
          showEnvironment={showEnvironment}
          nowMs={nowMs}
          onMove={(card, column) => void move(card, column)}
          onClose={openClose}
        />
      )}
      {dialog}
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
  const target = boardTarget(search, entries, connected);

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
        <BoardListScreen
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
      title={gt("This initiative's environment isn't connected")}
      description={gt("It opens when that environment reconnects.")}
    />
  );
}
