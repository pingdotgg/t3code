import { type XlsxAsyncEditorApi, XlsxEditor } from "@betteroffice/xlsx-react";
import { useRef } from "react";

// Turns off the editor's font downloads, so opening a file tells no one what it uses.
import "~/components/files/office/fonts";

import type { OfficeEditorProps } from "./editorTypes";
import { OfficeEditorRoot } from "./OfficeEditorRoot";

export default function XlsxArtifactEditor(props: OfficeEditorProps) {
  const apiRef = useRef<XlsxAsyncEditorApi | null>(null);
  return (
    <OfficeEditorRoot
      handleRef={props.handleRef}
      save={() => apiRef.current?.save()}
      onError={props.onError}
    >
      <XlsxEditor
        file={props.bytes}
        fileName={props.fileName}
        showSheetHeaders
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
