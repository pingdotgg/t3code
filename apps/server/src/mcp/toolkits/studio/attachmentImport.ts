import { type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { StudioToolError } from "./tools.ts";

/** A chat attachment an agent may import into Studio: its stored id and the name the chat shows. */
export interface StudioImportAttachment {
  readonly id: string;
  readonly name: string;
}

/** The attachments of a thread's messages, in message order; reads metadata, never a file. */
export type ThreadAttachments<R = never> = (
  threadId: string,
) => Effect.Effect<ReadonlyArray<ChatAttachment>, StudioToolError, R>;

/**
 * The attachment `ref` names among `stored`, by the name in its `[Attached file "…"]` line or by
 * its id; the newest wins when names repeat. Only stored attachments qualify, so a thread reaches
 * the files of its own messages, including those another thread sent into it, and nothing else.
 */
function findThreadAttachment(
  stored: ReadonlyArray<ChatAttachment>,
  ref: string,
): StudioImportAttachment | null {
  let found: StudioImportAttachment | null = null;
  for (const attachment of stored) {
    if (attachment.type !== "file" && attachment.type !== "image") continue;
    if (attachment.id === ref || attachment.name === ref) {
      found = { id: attachment.id, name: attachment.name };
    }
  }
  return found;
}

export const threadAttachments: ThreadAttachments<ThreadManagementService.ThreadManagementService> =
  Effect.fn("StudioTools.threadAttachments")(function* (threadId: string) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const unreadable = () =>
      new StudioToolError({
        reason: "unavailable",
        message: "Couldn't read this thread's attachments. Retry.",
      });
    const id = ThreadId.make(threadId);
    const shell = yield* threads.getThreadShell(id).pipe(Effect.mapError(unreadable));
    if (shell === null || shell.deletedAt !== null) return [];
    const records = yield* threads
      .getProjectThreadRecords({ projectId: shell.projectId, threadId: id }, ["messages"])
      .pipe(Effect.mapError(unreadable));
    return records.messages.flatMap((message) => message.attachments);
  });

const MAX_REF_CHARS = 160;

const refused = (message: string) => new StudioToolError({ reason: "invalid-input", message });

/**
 * The calling thread's chat attachment `ref` names, checked against that thread's own messages
 * before anything is read. A saved path is refused rather than matched: the server finds the file.
 */
export const callerAttachment = Effect.fn("StudioTools.callerAttachment")(function* <R>(
  threadId: string | null,
  ref: string,
  attachments: ThreadAttachments<R>,
) {
  if (/[/\\]/.test(ref)) {
    return yield* refused(
      'attachment takes the name in the [Attached file "…"] line, such as song.wav, not its saved path.',
    );
  }
  if (threadId === null) {
    return yield* refused("Only a thread's agent can import its chat attachments.");
  }
  const found = findThreadAttachment(yield* attachments(threadId), ref);
  if (found === null) {
    const shown =
      ref.length <= MAX_REF_CHARS
        ? ref
        : ref.slice(0, splitsSurrogatePair(ref, MAX_REF_CHARS) ? MAX_REF_CHARS - 1 : MAX_REF_CHARS);
    return yield* refused(
      `This thread has no chat attachment ${shown}. Pass the name in its [Attached file "…"] line in this thread.`,
    );
  }
  return found;
});
