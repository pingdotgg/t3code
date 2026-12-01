import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { NotebookPenIcon } from "lucide-react";
import { T, useGT } from "gt-react";

import { openNoteCapture } from "~/components/issue/NoteCaptureDialog";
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
import { primaryServerKeybindingsAtom } from "~/state/server";

import { NotesList, useNotesListing } from "./NotesList";
import { isSelectedNote, noteLinkOptions } from "./notesSearch.logic";

function NotePane({
  note,
  loading,
}: {
  readonly note: EnvironmentIssueEntry | undefined;
  readonly loading: boolean;
}) {
  if (note !== undefined) {
    return (
      <article className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-2 px-6 py-6">
        <h2 className="text-base font-medium break-words text-foreground">{note.title}</h2>
      </article>
    );
  }
  if (loading) return null;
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
    </Empty>
  );
}

export function NotesPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const search = useSearch({ from: "/_chat/notes" });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const nowMinute = useNowMinute();
  const now = new Date(`${nowMinute}:00Z`);
  const listing = useNotesListing(search.q);
  const selected = listing.rows.find((row) => isSelectedNote(search, row));
  const captureShortcut = shortcutLabelForCommand(keybindings, "notes.capture");

  const setQuery = (q: string | undefined) =>
    void navigate({ to: "/notes", search: { ...search, q }, replace: true });
  const selectNote = (note: EnvironmentIssueEntry) => {
    const link = noteLinkOptions(note);
    void navigate({ ...link, search: { ...link.search, q: search.q }, replace: true });
  };
  const openNotesSetting = () => void navigate({ to: "/settings/source-control" });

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
          <div className="hidden min-h-0 min-w-0 flex-1 overflow-y-auto md:flex">
            <NotePane note={selected} loading={!listing.answered && listing.isPending} />
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}
