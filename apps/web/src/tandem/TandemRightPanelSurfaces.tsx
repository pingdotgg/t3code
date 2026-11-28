import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { ListTodo, UsersRound } from "lucide-react";
import { lazy, Suspense } from "react";

import type { ComposerThreadTarget } from "../composerDraftStore";
import type { MessageResolver } from "../i18n/messages";
import type { RightPanelSurface } from "../rightPanelStore";
import { useTandemChat } from "./TandemChatContext";

const ProjectBoardPanel = lazy(() =>
  import("../components/ProjectBoardPanel").then((module) => ({
    default: module.ProjectBoardPanel,
  })),
);
const TandemWorkersPanel = lazy(() =>
  import("./TandemWorkersPanel").then((m) => ({ default: m.TandemWorkersPanel })),
);

type TandemSurface = Extract<RightPanelSurface, { kind: "board" | "workers" }>;

/** Lets an upstream surface switch hand the fork's kinds off in one line. */
export function isTandemSurface(surface: RightPanelSurface): surface is TandemSurface {
  return surface.kind === "board" || surface.kind === "workers";
}

const BOARD_SURFACE_REASONS = {
  disabled: msg("The project board is only available when a project is open."),
  hint: msg("Available when a project is open."),
} as const;

/** The add-surface entry for the project board, inside a chat view. */
export function useTandemBoardSurfaceActions(reason: keyof typeof BOARD_SURFACE_REASONS) {
  const { onAddBoard, boardAvailable } = useTandemChat();
  const resolve = useMessages();
  if (!onAddBoard) return [];
  return [
    {
      label: msg("Board"),
      icon: ListTodo,
      shortcut: "O",
      available: boardAvailable,
      disabledReason: resolve(BOARD_SURFACE_REASONS[reason]),
      onClick: onAddBoard,
    },
  ] as const;
}

export function tandemSurfaceTitle(surface: TandemSurface, resolve: MessageResolver): string {
  return surface.kind === "board" ? resolve(msg("Board")) : resolve(msg("Workers"));
}

export function TandemSurfaceIcon({ surface }: { surface: TandemSurface }) {
  return surface.kind === "board" ? (
    <ListTodo className="size-3 shrink-0" />
  ) : (
    <UsersRound className="size-3 shrink-0" />
  );
}

export function TandemSurfacePanel({
  surface,
  host,
}: {
  readonly surface: TandemSurface;
  readonly host: {
    readonly environmentId: EnvironmentId;
    readonly threadRef: ScopedThreadRef;
    readonly composerDraftTarget: ComposerThreadTarget;
    readonly files: { readonly projectId?: ProjectId | undefined };
    readonly pullRequest: { readonly projectId: ProjectId | null };
  };
}) {
  const projectId = host.files.projectId ?? host.pullRequest.projectId;
  if (!projectId) return null;
  return (
    <Suspense fallback={null}>
      {surface.kind === "workers" ? (
        <TandemWorkersPanel
          environmentId={host.environmentId}
          projectId={projectId}
          bossThreadId={host.threadRef.threadId}
        />
      ) : (
        <ProjectBoardPanel
          environmentId={host.environmentId}
          projectId={projectId}
          composerTarget={host.composerDraftTarget}
        />
      )}
    </Suspense>
  );
}
