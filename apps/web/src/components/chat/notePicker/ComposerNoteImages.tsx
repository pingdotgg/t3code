import { useAssetUrlState } from "~/assets/assetUrls";
import { noteContextId, type NoteChipRef } from "~/lib/noteContext";
import { useNoteTitleText } from "../../issue/NoteTitleText";
import { noteAttachmentResource } from "../../notes/noteAttachmentAsset";
import { ComposerNoteImageTile } from "../ComposerAttachmentStrip";
import { composerNoteIssueRef, noteImageFiles } from "./composerNotePreview";
import { useComposerNoteDetail } from "./useComposerNoteDetail";

function ComposerNoteImage({ note, name }: { note: NoteChipRef; name: string }) {
  const noteTitleText = useNoteTitleText();
  const asset = useAssetUrlState(
    note.environmentId,
    noteAttachmentResource(composerNoteIssueRef(note), name),
  );
  return (
    <ComposerNoteImageTile
      name={name}
      src={asset._tag === "Success" ? asset.url : null}
      noteTitle={noteTitleText(note.title, note.key)}
    />
  );
}

function ComposerNoteImageTiles({ note }: { note: NoteChipRef }) {
  const detail = useComposerNoteDetail(note);
  return noteImageFiles(detail).map(({ name }) => (
    <ComposerNoteImage key={name} note={note} name={name} />
  ));
}

export function ComposerNoteImages({ notes }: { notes: ReadonlyArray<NoteChipRef> }) {
  return notes.map((note) => <ComposerNoteImageTiles key={noteContextId(note)} note={note} />);
}
