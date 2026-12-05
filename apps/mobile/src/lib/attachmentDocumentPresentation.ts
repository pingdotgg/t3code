import { filePreviewKind, type FilePreviewKind } from "@t3tools/shared/filePreview";

export function attachmentDocumentPresentation(input: {
  kind: FilePreviewKind;
  hasTable: boolean;
  hasEnvironment: boolean;
  rendered: boolean;
}) {
  const renderedMode = input.hasTable
    ? "table"
    : input.kind === "markdown" && input.hasEnvironment
      ? "markdown"
      : input.kind === "html"
        ? "html"
        : null;
  return {
    renderedMode,
    activeMode: input.rendered && renderedMode !== null ? renderedMode : "source",
  } as const;
}

/** How the attachment screen shows a file; EPUBs open only from the server. */
export function attachmentDocumentKind(
  file: { readonly name: string; readonly mimeType: string },
  options: { readonly remote: boolean },
) {
  const richKind = filePreviewKind(file);
  // A ZIP-labelled 3MF or a text-labelled STL is still a model, not an archive or text.
  return (richKind === "epub" && options.remote) || richKind === "model"
    ? richKind
    : filePreviewKind(file, { richDocuments: false });
}
