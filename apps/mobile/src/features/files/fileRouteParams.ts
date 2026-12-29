export type AttachmentFileRouteParams = {
  readonly environmentId?: string;
  readonly threadId?: string;
  readonly attachmentId: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: string;
  readonly draftKey?: string;
  readonly htmlRender?: "1";
  readonly citeItemId?: string;
};

export type WorkspaceFile = {
  readonly environmentId: string;
  readonly threadId: string;
  readonly path: string[];
  readonly line?: string;
};
export type MarkdownDocument = WorkspaceFile | AttachmentFileRouteParams;
export type MarkdownPresentation = {
  readonly close: () => void;
  readonly header: { readonly onClose?: () => void };
};
