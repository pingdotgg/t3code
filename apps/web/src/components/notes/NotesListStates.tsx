import type { EnvironmentId } from "@t3tools/contracts";
import { CloudOffIcon, NotebookPenIcon, SearchXIcon, TriangleAlertIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import type { ReactNode } from "react";

import { openNoteCapture } from "~/components/issue/NoteCaptureDialog";
import { Button, InlineButton } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { Skeleton } from "~/components/ui/skeleton";
import { useServerConfigs } from "~/state/entities";

function useNotesFolderLabel(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const configs = useServerConfigs();
  const configured =
    environmentId === null ? undefined : configs.get(environmentId)?.settings.notesDirectory;
  return configured ?? gt("RuCode home/notes");
}

function NotesFolderLine({
  environmentId,
  onOpenSetting,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly onOpenSetting: () => void;
}) {
  const folder = useNotesFolderLabel(environmentId);
  return (
    <span className="flex min-w-0 flex-wrap items-center justify-center gap-x-1.5">
      <span className="min-w-0 truncate font-mono">{folder}</span>
      <InlineButton onClick={onOpenSetting}>
        <T>Change in Settings</T>
      </InlineButton>
    </span>
  );
}

function NotesSkeletonRow({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex items-center gap-2.5 rounded-md px-2 py-2.5">
      <Skeleton shape="pill" className="size-4 shrink-0" />
      {children}
    </div>
  );
}

export function NotesListSkeleton() {
  const gt = useGT();
  return (
    <div role="status" aria-label={gt("Loading notes")} className="flex flex-col gap-0.5 px-2">
      <Skeleton className="mx-2 mt-3 mb-2 h-3 w-16" />
      <NotesSkeletonRow>
        <Skeleton className="h-4 w-3/4" />
      </NotesSkeletonRow>
      <NotesSkeletonRow>
        <Skeleton className="h-4 w-1/2" />
      </NotesSkeletonRow>
      <NotesSkeletonRow>
        <Skeleton className="h-4 w-2/3" />
      </NotesSkeletonRow>
      <NotesSkeletonRow>
        <Skeleton className="h-4 w-3/5" />
      </NotesSkeletonRow>
    </div>
  );
}

export function NotesEmptyState({
  environmentId,
  onOpenSetting,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly onOpenSetting: () => void;
}) {
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <NotebookPenIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>No notes yet</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>Jot something down now and start a thread from it later.</T>
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" onClick={openNoteCapture}>
          <T>New note</T>
        </Button>
        <div className="text-xs text-muted-foreground">
          <NotesFolderLine environmentId={environmentId} onOpenSetting={onOpenSetting} />
        </div>
      </EmptyContent>
    </Empty>
  );
}

export function NotesNoMatchState({
  query,
  onClear,
}: {
  readonly query: string;
  readonly onClear: () => void;
}) {
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <SearchXIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>
            No notes match “<Var>{query}</Var>”
          </T>
        </EmptyTitle>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" onClick={onClear}>
          <T>Clear search</T>
        </Button>
      </EmptyContent>
    </Empty>
  );
}

export function NotesErrorState({
  message,
  environmentId,
  refreshing,
  onRetry,
  onOpenSetting,
}: {
  readonly message: string;
  readonly environmentId: EnvironmentId | null;
  readonly refreshing: boolean;
  readonly onRetry: () => void;
  readonly onOpenSetting: () => void;
}) {
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <TriangleAlertIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>Can't read the notes folder</T>
        </EmptyTitle>
        <EmptyDescription>
          <span className="break-words">{message}</span>
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" onClick={onRetry} disabled={refreshing}>
          <T>Retry</T>
        </Button>
        <div className="text-xs text-muted-foreground">
          <NotesFolderLine environmentId={environmentId} onOpenSetting={onOpenSetting} />
        </div>
      </EmptyContent>
    </Empty>
  );
}

export function NotesUnavailableState() {
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <CloudOffIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>Notes unavailable</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>Notes need a connected environment. Connect one, or update its RuCode server.</T>
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

export function NotesStaleNotice({
  message,
  refreshing,
  onRetry,
}: {
  readonly message: string;
  readonly refreshing: boolean;
  readonly onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      className="mx-2 mb-2 flex items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs"
    >
      <span className="min-w-0 break-words">
        <T>
          <Var>{message}</Var> Showing the notes that loaded.
        </T>
      </span>
      <Button size="xs" variant="outline" onClick={onRetry} disabled={refreshing}>
        <T>Retry</T>
      </Button>
    </div>
  );
}
