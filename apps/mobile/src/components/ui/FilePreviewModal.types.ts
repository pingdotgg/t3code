import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { FileBackedComposerAttachment } from "../../lib/composerImages";
import type { AttachPreviewFile, MediaActionsSource } from "../../lib/mediaActionsSource";

interface FilePreviewMetadata {
  readonly kind: "image" | "pdf" | "document";
  readonly mimeType?: string;
  readonly name?: string;
  readonly sourceIdentifier?: string;
  readonly srcFragment?: string;
  readonly actionsSource?: MediaActionsSource;
  /** A web link named like a file; a page or HTTP error in its place opens in the browser instead. */
  readonly webLink?: boolean;
  /** An image's address as written, when `actionsSource` has none; a viewer page that fails offers a web one. */
  readonly originalUrl?: string;
}

export type FilePreviewItem = FilePreviewMetadata &
  (
    | { readonly uri: string }
    | { readonly attachment: FileBackedComposerAttachment }
    | { readonly environmentId: EnvironmentId; readonly resource: AssetResource }
  );

export type FilePreviewSource = FilePreviewItem & {
  readonly gallery?: readonly FilePreviewItem[];
};

export interface ResolvedFilePreviewDocument extends FilePreviewMetadata {
  readonly kind: "pdf" | "document";
  readonly uri: string;
}

/** `uri` is absent while it resolves; `failed` marks one that never will. */
export interface FilePreviewImage extends FilePreviewMetadata {
  readonly uri?: string;
  readonly failed?: boolean;
}

/** Opens before every URL resolves; images keep their slot as URLs arrive. */
export interface FilePreviewImages {
  readonly kind: "image";
  readonly images: readonly FilePreviewImage[];
  readonly selectedIndex: number;
}

/** A lone image opened from a web link: a page or HTTP error in its place opens in the browser. */
export function handsOffToBrowser(source: FilePreviewImages): boolean {
  const [image] = source.images;
  return source.images.length === 1 && image?.webLink === true && image.originalUrl !== undefined;
}

export type ResolvedFilePreviewSource = ResolvedFilePreviewDocument | FilePreviewImages;

export interface FilePreviewModalProps {
  readonly source: FilePreviewSource | null;
  readonly onRequestClose: () => void;
  readonly onOpenError?: (error: unknown) => void;
  readonly onAttachFile?: AttachPreviewFile | undefined;
}

/** A platform's viewer for one presentation, once FilePreviewSession has resolved it. */
export interface FilePreviewViewerProps {
  readonly source: ResolvedFilePreviewSource;
  readonly onRequestClose: () => void;
  readonly onOpenError?: (error: unknown) => void;
  readonly onAttachFile?: AttachPreviewFile | undefined;
  /** Called once the viewer hands its file to a native presentation, with a check for its close. */
  readonly onPresent?: (isFinished: () => boolean) => void;
}
