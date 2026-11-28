import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react";
import { ListTodo, UsersRound } from "lucide-react";
import { lazy, Suspense } from "react";

import type { ComposerThreadTarget } from "../composerDraftStore";
import type { MessageResolver } from "../i18n/messages";

const ProjectBoardPanel = lazy(() =>
  import("../components/ProjectBoardPanel").then((module) => ({
    default: module.ProjectBoardPanel,
  })),
);
const TandemWorkersPanel = lazy(() =>
  import("./TandemWorkersPanel").then((m) => ({ default: m.TandemWorkersPanel })),
);

type TandemSurfaceKind = "board" | "workers";

const BOARD_SURFACE_REASONS = {
  disabled: msg("The project board is only available when a project is open."),
  hint: msg("Available when a project is open."),
} as const;

/** The add-surface entry for the project board, when the host offers it. */
export function tandemBoardSurfaceActions(
  props: {
    readonly onAddBoard?: (() => void) | undefined;
    readonly boardAvailable?: boolean | undefined;
  },
  resolve: MessageResolver,
  reason: keyof typeof BOARD_SURFACE_REASONS,
) {
  if (!props.onAddBoard) return [];
  return [
    {
      label: msg("Board"),
      icon: ListTodo,
      shortcut: "O",
      available: props.boardAvailable === true,
      disabledReason: resolve(BOARD_SURFACE_REASONS[reason]),
      onClick: props.onAddBoard,
    },
  ] as const;
}

export function tandemSurfaceTitle(kind: TandemSurfaceKind, resolve: MessageResolver): string {
  return kind === "board" ? resolve(msg("Board")) : resolve(msg("Workers"));
}

export function TandemSurfaceIcon({ kind }: { kind: TandemSurfaceKind }) {
  return kind === "board" ? (
    <ListTodo className="size-3 shrink-0" />
  ) : (
    <UsersRound className="size-3 shrink-0" />
  );
}

export function TandemRightPanelSurface(props: {
  readonly kind: TandemSurfaceKind;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null | undefined;
  readonly composerTarget: ComposerThreadTarget;
  readonly bossThreadId: ThreadId;
}) {
  if (!props.projectId) return null;
  return (
    <Suspense fallback={null}>
      {props.kind === "workers" ? (
        <TandemWorkersPanel
          environmentId={props.environmentId}
          projectId={props.projectId}
          bossThreadId={props.bossThreadId}
        />
      ) : (
        <ProjectBoardPanel
          environmentId={props.environmentId}
          projectId={props.projectId}
          composerTarget={props.composerTarget}
        />
      )}
    </Suspense>
  );
}
