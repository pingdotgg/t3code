import type { MediaReference } from "@t3tools/client-runtime/media-reference";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FileBackedComposerAttachment } from "./composerImages";

export type AttachPreviewFile = (
  loadFile: (signal: AbortSignal) => Promise<{
    readonly uri: string;
    readonly name: string;
    readonly mimeType: string;
    readonly dispose: () => void;
  } | null>,
) => Promise<void>;

/** The web address media was written with, for opening it in the browser when it cannot show here. */
export function mediaOriginalUrl(source: MediaActionsSource | undefined): string | undefined {
  const reference = source?.reference;
  if (reference?.kind !== "url") return undefined;
  const url = reference.url.startsWith("//") ? `https:${reference.url}` : reference.url;
  return /^https?:\/\//i.test(url) ? url : undefined;
}

export type MediaActionsSource = {
  readonly reference?: MediaReference;
  readonly name: string;
  readonly mimeType: string;
  readonly sourceIdentifier?: string;
} & (
  | { readonly uri: string }
  | { readonly attachment: FileBackedComposerAttachment }
  | {
      readonly environmentId: EnvironmentId;
      readonly threadId?: ThreadId;
      readonly resource: AssetResource;
    }
);
