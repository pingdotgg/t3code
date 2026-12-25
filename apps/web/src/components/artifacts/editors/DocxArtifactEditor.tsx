import "@betteroffice/docx-react/styles.css";

import { DocxEditor, type DocxEditorRef, EditorToolbar } from "@betteroffice/docx-react";
import { useRef } from "react";

import { wordFonts } from "~/components/files/office/fonts";
import { useTheme } from "~/hooks/useTheme";

import type { OfficeEditorProps } from "./editorTypes";
import { OfficeEditorRoot } from "./OfficeEditorRoot";

// The same faces the read-only viewer uses, from the app's own files.
const FONTS = wordFonts();

// T4's own header already names the document.
const TOOLBAR = (
  <EditorToolbar>
    <EditorToolbar.MenuBar />
    <EditorToolbar.Toolbar />
  </EditorToolbar>
);

export default function DocxArtifactEditor(props: OfficeEditorProps) {
  const editorRef = useRef<DocxEditorRef>(null);
  const { resolvedTheme } = useTheme();
  return (
    <OfficeEditorRoot
      handleRef={props.handleRef}
      save={() => editorRef.current?.save()}
      onError={props.onError}
    >
      <DocxEditor
        ref={editorRef}
        documentBuffer={props.bytes}
        documentName={props.fileName}
        measurementFontProvider={FONTS}
        colorMode={resolvedTheme}
        toolbar={TOOLBAR}
        // Opening another file here would save it over this artifact.
        showFileOpen={false}
        showHelpMenu={false}
        showOutlineButton={false}
        downloadOnSave={false}
        onSaveRequest={() => {
          props.onSave();
          return false;
        }}
        onDocumentChange={props.onChange}
        onError={(error, info) => {
          if (info?.recoverable !== true) props.onError(error);
        }}
      />
    </OfficeEditorRoot>
  );
}
