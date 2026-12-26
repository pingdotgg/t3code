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
