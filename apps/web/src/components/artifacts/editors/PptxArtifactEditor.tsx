import { type PptxAsyncEditorApi, type PptxCommandId, PptxEditor } from "@betteroffice/pptx-react";
import { useRef } from "react";

import { presentationFace } from "~/components/files/office/fonts";

import type { OfficeEditorProps } from "./editorTypes";
import { OfficeEditorRoot } from "./OfficeEditorRoot";

// The families decks name most. PowerPoint's own fonts are not free to ship, so each loads as its
// look-alike with the same letter widths, as in the read-only viewer.
const FAMILIES = [
  "Aptos",
  "Aptos Display",
  "Arial",
  "Calibri",
  "Calibri Light",
  "Cambria",
  "Courier New",
  "Georgia",
  "Helvetica",
  "Times New Roman",
];
const STYLES = [
  [false, false],
  [true, false],
  [false, true],
  [true, true],
] as const;
const FONTS = [
  ...new Set(
    FAMILIES.flatMap((family) =>
      STYLES.map(([bold, italic]) => presentationFace(family, bold, italic)),
    ),
  ),
].map((face) => ({ face }));

// Decks save as you go, and agents propose changes in the chat.
const HIDDEN_COMMANDS: ReadonlyArray<PptxCommandId> = ["save", "proposalsPanel"];

export default function PptxArtifactEditor(props: OfficeEditorProps) {
  const apiRef = useRef<PptxAsyncEditorApi | null>(null);
  return (
    <OfficeEditorRoot
      handleRef={props.handleRef}
      save={() => apiRef.current?.save()}
      onError={props.onError}
    >
      <PptxEditor
        file={props.bytes}
        fileName={props.fileName}
        fonts={FONTS}
        hiddenToolbarCommands={HIDDEN_COMMANDS}
        style={{ height: "100%" }}
        onReady={(api) => {
          apiRef.current = api;
          return () => {
            apiRef.current = null;
          };
        }}
        downloadOnSave={false}
        onSaveRequest={() => {
          props.onSave();
          return false;
        }}
        onDocumentChange={props.onChange}
        onError={props.onError}
      />
    </OfficeEditorRoot>
  );
}
