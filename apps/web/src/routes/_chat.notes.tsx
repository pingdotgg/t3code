import { createFileRoute } from "@tanstack/react-router";

import { NotesPage } from "../components/notes/NotesPage";
import { notesSearchFromUrl } from "../components/notes/notesSearch.logic";

export const Route = createFileRoute("/_chat/notes")({
  validateSearch: notesSearchFromUrl,
  component: NotesPage,
});
