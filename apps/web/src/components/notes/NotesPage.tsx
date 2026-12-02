import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import type { RepositoryIdentity } from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { NotebookPenIcon } from "lucide-react";
import { T, useGT } from "gt-react";

import { openNoteCapture } from "~/components/issue/NoteCaptureDialog";
import { defaultNoteRepository } from "~/components/issue/noteCapture.logic";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { Button } from "~/components/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "~/components/ui/empty";
import { Kbd, KbdGroup } from "~/components/ui/kbd";
import { SidebarInset } from "~/components/ui/sidebar";
import { isElectron } from "~/env";
import { useNowMinute } from "~/hooks/useNowMinute";
import { shortcutLabelForCommand } from "~/keybindings";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useProjects } from "~/state/entities";
import { primaryServerKeybindingsAtom } from "~/state/server";

import { NoteEditorPane } from "./NoteEditorPane";
import { NotesList, useNotesListing } from "./NotesList";
import { noteLinkOptions } from "./notesSearch.logic";

function NoNoteSelected({ onNewNote }: { readonly onNewNote: () => void }) {
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <NotebookPenIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>Select a note</T>
        </EmptyTitle>
      </EmptyHeader>
      <Button size="sm" variant="outline" onClick={onNewNote}>
        <T>New note</T>
      </Button>
    </Empty>
  );
}

function sortedUnique(values: Iterable<string>) {
  return [...new Set(values)].toSorted((left, right) => left.localeCompare(right));
}

export function NotesPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const search = useSearch({ from: "/_chat/notes" });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const nowMinute = useNowMinute();
  const now = new Date(`${nowMinute}:00Z`);
  const listing = useNotesListing(search.q);
  const projects = useProjects();
  const repositoryOptions = sortedUnique([
    ...listing.rows.flatMap((row) => (row.repository === undefined ? [] : [row.repository])),
    ...projects
      .map((project) =>
        defaultNoteRepository(project.repositoryIdentity as RepositoryIdentity | null | undefined),
      )
      .filter((repository) => repository.length > 0),
  ]);
  const labelOptions = sortedUnique(
    listing.rows.flatMap((row) => row.labels.map((label) => label.name)),
  );
  const captureShortcut = shortcutLabelForCommand(keybindings, "notes.capture");

  const setQuery = (q: string | undefined) =>
    void navigate({ to: "/notes", search: { ...search, q }, replace: true });
  const selectNote = (note: EnvironmentIssueEntry) => {
    const link = noteLinkOptions(note);
    void navigate({ ...link, search: { ...link.search, q: search.q }, replace: true });
  };
  const openNotesSetting = () => void navigate({ to: "/settings/source-control" });
  const clearSelection = () =>
    void navigate({
      to: "/notes",
      search: { q: search.q, environmentId: undefined, projectId: undefined, key: undefined },
      replace: true,
    });

  return (
    <SidebarInset
      {...workspaceAreaProps("notes", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt("Notes breadcrumb")}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="page title, list of notes">Notes</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="min-w-0 flex-1" />
          <div
            className="flex items-center gap-1 [-webkit-app-region:no-drag]"
            data-workspace-titlebar-controls
          >
            <Button size="sm" variant="outline" onClick={openNoteCapture}>
              <NotebookPenIcon aria-hidden />
              <T>New note</T>
              {captureShortcut === null ? null : (
                <KbdGroup aria-hidden className="-me-0.5">
                  <Kbd>{captureShortcut}</Kbd>
                </KbdGroup>
              )}
            </Button>
          </div>
        </WorkspacePageHeader>
        <div className="flex min-h-0 flex-1">
          <div className="flex w-full min-w-0 shrink-0 flex-col border-border md:w-80 md:border-r lg:w-96">
            <NotesList
              listing={listing}
              search={search}
              now={now}
              onQueryChange={setQuery}
              onSelect={selectNote}
              onOpenSetting={openNotesSetting}
            />
          </div>
          <div className="hidden min-h-0 min-w-0 flex-1 md:flex">
            {search.environmentId !== undefined &&
            search.projectId !== undefined &&
            search.key !== undefined ? (
              <NoteEditorPane
                key={JSON.stringify([search.environmentId, search.projectId, search.key])}
                environmentId={search.environmentId}
                projectId={search.projectId}
                noteKey={search.key}
                now={now}
                repositoryOptions={repositoryOptions}
                labelOptions={labelOptions}
                onClose={clearSelection}
              />
            ) : (
              <NoNoteSelected onNewNote={openNoteCapture} />
            )}
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}
