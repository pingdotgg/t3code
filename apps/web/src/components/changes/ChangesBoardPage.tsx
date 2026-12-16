import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { VcsStatusResult } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { FileDiffIcon } from "lucide-react";

import { isElectron } from "~/env";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { vcsEnvironment } from "../../state/vcs";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { groupThreadsByFolder, type ChangesFolder } from "./changes.logic";

const MAX_FILES_SHOWN = 8;

interface FolderStatus {
  readonly folder: ChangesFolder;
  readonly status: VcsStatusResult | null;
  readonly failed: boolean;
}

// Mounted only while the page shows, so the status subscriptions end with it.
const folderStatusesAtom = Atom.family((key: string) => {
  const folders = JSON.parse(key) as ReadonlyArray<ChangesFolder>;
  return Atom.make((get): ReadonlyArray<FolderStatus> =>
    folders.map((folder) => {
      const result = get(
        vcsEnvironment.status({
          environmentId: folder.environmentId as EnvironmentId,
          input: { cwd: folder.cwd },
        }),
      );
      return {
        folder,
        status: AsyncResult.getOrElse(result, () => null),
        failed: AsyncResult.isFailure(result),
      };
    }),
  ).pipe(Atom.setIdleTTL(60_000));
});

function FolderRow({ folder, status }: { folder: ChangesFolder; status: VcsStatusResult }) {
  const gt = useGT();
  const { files, insertions, deletions } = status.workingTree;
  return (
    <li className="overflow-hidden rounded-lg border border-border bg-card">
      <div className="flex items-center gap-3 px-3 py-2 text-sm">
        <span className="min-w-0 flex-1 truncate font-medium">{folder.cwd}</span>
        {status.refName ? (
          <span className="max-w-[30%] truncate text-xs text-muted-foreground">
            {status.refName}
          </span>
        ) : null}
        <span className="shrink-0 text-xs tabular-nums">
          <span className="text-success">+{insertions}</span>{" "}
          <span className="text-destructive">−{deletions}</span>
        </span>
      </div>
      <ul className="flex flex-col border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
        {files.slice(0, MAX_FILES_SHOWN).map((file) => (
          <li key={file.path} className="flex gap-2">
            <span className="min-w-0 flex-1 truncate">{file.path}</span>
            <span className="shrink-0 tabular-nums">
              +{file.insertions} −{file.deletions}
            </span>
          </li>
        ))}
        {files.length > MAX_FILES_SHOWN ? (
          <li>{gt`and ${{ count: files.length - MAX_FILES_SHOWN }} more`}</li>
        ) : null}
      </ul>
      <div className="flex flex-wrap gap-1.5 border-t border-border px-3 py-2">
        {folder.threads.map((thread) => (
          <Link
            key={thread.id}
            to="/$environmentId/$threadId"
            params={{ environmentId: folder.environmentId, threadId: thread.id }}
            className="max-w-48 truncate rounded-md bg-accent px-2 py-0.5 text-xs outline-none hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {thread.title}
          </Link>
        ))}
      </div>
    </li>
  );
}

function ChangesList({ folders }: { folders: ReadonlyArray<ChangesFolder> }) {
  const entries = useAtomValue(folderStatusesAtom(JSON.stringify(folders)));
  const changed = entries.filter(
    (entry): entry is FolderStatus & { status: VcsStatusResult } =>
      entry.status !== null && entry.status.hasWorkingTreeChanges,
  );
  const settled = entries.every((entry) => entry.status !== null || entry.failed);
  if (changed.length === 0 && !settled) return null;
  if (changed.length === 0) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FileDiffIcon />
          </EmptyMedia>
          <EmptyTitle>
            <T>No uncommitted changes</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Folders your threads work in show up here while they hold uncommitted work.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <ScrollArea className="min-h-0 flex-1" observeContent>
      <WorkspacePageContainer width="wide">
        <ul className="flex flex-col gap-2">
          {changed.map((entry) => (
            <FolderRow
              key={`${entry.folder.environmentId}:${entry.folder.cwd}`}
              folder={entry.folder}
              status={entry.status}
            />
          ))}
        </ul>
      </WorkspacePageContainer>
    </ScrollArea>
  );
}

export function ChangesBoardPage() {
  const gt = useGT();
  const threads = useQuietThreadShells();
  const projects = useProjects();
  const folders = groupThreadsByFolder(threads, projects);
  return (
    <SidebarInset
      {...workspaceAreaProps("changes", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Changes breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T>Changes</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <ChangesList folders={folders} />
      </div>
    </SidebarInset>
  );
}
