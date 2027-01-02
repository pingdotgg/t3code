import type { DesktopPreviewBridge, DesktopPreviewRecordingArtifact } from "@t3tools/contracts/ipc";
import * as Schema from "effect/Schema";

/** The main process freezes while it takes a message in, so a long chunk goes in parts. */
const MAX_APPEND_BYTES = 4 * 1024 * 1024;

export class IncompleteRecordingFileError extends Schema.TaggedError<IncompleteRecordingFileError>()(
  "IncompleteRecordingFileError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Writing the recording failed. The part before that is saved in ${this.path}.`;
  }
}

/** Writes a recording to its file while it records, so stopping only has to finish the file. */
export const createRecordingFile = (bridge: DesktopPreviewBridge["recording"], tabId: string) => {
  const unwritten: Blob[] = [];
  let recordingId: string | null = null;
  let writing: Promise<void> | null = null;
  let hasData = false;
  // A recorder can still deliver a chunk while its file is being ended.
  let closed = false;

  const write = async (mimeType: string): Promise<string> => {
    const id = (recordingId ??= await bridge.createFile(tabId, mimeType));
    for (let part = unwritten[0]; part; part = unwritten[0]) {
      await bridge.appendFile(id, new Uint8Array(await part.arrayBuffer()));
      hasData = true;
      unwritten.shift();
    }
    return id;
  };

  const discard = async (): Promise<void> => {
    closed = true;
    unwritten.length = 0;
    await writing;
    const id = recordingId;
    recordingId = null;
    if (id !== null) await bridge.discardFile(id).catch(() => undefined);
  };

  const close = async (): Promise<DesktopPreviewRecordingArtifact | null> => {
    closed = true;
    await writing;
    if (!hasData) {
      await discard();
      return null;
    }
    const id = recordingId;
    recordingId = null;
    return id === null ? null : bridge.finishFile(id).catch(() => null);
  };

  return {
    append: (chunk: Blob, mimeType: string): void => {
      if (closed) return;
      for (let start = 0; start < chunk.size; start += MAX_APPEND_BYTES) {
        unwritten.push(chunk.slice(start, start + MAX_APPEND_BYTES));
      }
      if (!mimeType) return;
      // What fails here stays in `unwritten` for the next chunk or `finish` to write.
      writing ??= write(mimeType)
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          writing = null;
        });
    },
    /** Writes what is left. If that fails, the file still ends with everything written so far. */
    finish: async (mimeType: string): Promise<DesktopPreviewRecordingArtifact> => {
      closed = true;
      await writing;
      try {
        const id = await write(mimeType);
        recordingId = null;
        return await bridge.finishFile(id);
      } catch (cause) {
        const partial = await close();
        throw partial ? new IncompleteRecordingFileError({ path: partial.path, cause }) : cause;
      }
    },
    /** Ends the file, if there is one, after recording failed. */
    close,
    discard,
  };
};
