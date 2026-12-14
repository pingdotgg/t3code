import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** What a hook in T3 Code's code reports right after it stored the file. */
export type CapturedArtifact =
  | {
      readonly type: "page";
      readonly threadId: ThreadId;
      readonly attachmentId: string;
      readonly title: string;
    }
  | {
      readonly type: "recording";
      readonly threadId: ThreadId;
      readonly attachmentId: string;
      readonly mimeType: string;
    }
  | {
      readonly type: "screenshot";
      readonly threadId: ThreadId | undefined;
      readonly path: string;
      readonly pageUrl: string;
    };

export interface ArtifactHooks {
  readonly capture: (made: CapturedArtifact) => Effect.Effect<void>;
  /** Called before T3 Code deletes attachments, so one that is not copied yet is not lost. */
  readonly beforeDelete: (attachmentIds: ReadonlyArray<string>) => Effect.Effect<void>;
}

/**
 * The calls T3 Code's own code makes into artifacts. Neither fails nor waits for a copy. A
 * reference with a default, so upstream's layers and tests run without Moorage Next's storage.
 */
export class ArtifactCapture extends Context.Reference<ArtifactHooks>(
  "t3/moorage/artifacts/ArtifactCapture",
  {
    defaultValue: () => ({ capture: () => Effect.void, beforeDelete: () => Effect.void }),
  },
) {}
