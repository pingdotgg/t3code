import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatFileAttachment,
  type ChatImageAttachment,
  type EnvironmentId,
  type IssueSnapshotResult,
  type IssueSnapshotSkippedFile,
  type ProjectId,
  type ThreadContextRecord,
  type ThreadId,
} from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react";
import { m, type MessageResolver } from "../../i18n/messages";
import { collectInlineContextIds } from "../../lib/composerContextReferences";
import { type NoteChipRef, noteContextId, noteSnapshotRecords } from "../../lib/noteContext";
import type { ComposerThreadDraftState } from "../../composerDraftStore";

/** Compare user content, including edited image bytes, without treating upload metadata as an edit. */
export function composerDraftContentChanged(
  before: ComposerThreadDraftState | null,
  after: ComposerThreadDraftState | null,
): boolean {
  if (before === after) return false;
  if (!before || !after) return true;
  const sameIds = (left: ReadonlyArray<{ id: string }>, right: ReadonlyArray<{ id: string }>) =>
    left.length === right.length && left.every((item, index) => item.id === right[index]?.id);
  return (
    before.prompt !== after.prompt ||
    !sameIds(before.images, after.images) ||
    before.images.some((image, index) => image.file !== after.images[index]?.file) ||
    !sameIds(before.files, after.files) ||
    before.terminalContexts !== after.terminalContexts ||
    before.previewAnnotations !== after.previewAnnotations ||
    before.reviewComments !== after.reviewComments ||
    before.threadContexts !== after.threadContexts ||
    before.environmentContexts !== after.environmentContexts ||
    before.slackContexts !== after.slackContexts ||
    before.noteContexts !== after.noteContexts ||
    before.replyTo !== after.replyTo
  );
}

/** Attached threads the prompt still links to; replacing linked text leaves stale records. */
export function referencedThreadContexts(draft: {
  readonly prompt: string;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
}): ReadonlyArray<ThreadContextRecord> {
  if (draft.threadContexts.length === 0) return [];
  const referenced = new Set(collectInlineContextIds(draft.prompt));
  return draft.threadContexts.filter((record) => referenced.has(record.contextId));
}

/** Attached notes the prompt still links to, in the order the prompt names them. */
export function referencedNoteContexts(draft: {
  readonly prompt: string;
  readonly noteContexts: ReadonlyArray<NoteChipRef>;
}): ReadonlyArray<NoteChipRef> {
  if (draft.noteContexts.length === 0) return [];
  const byId = new Map<string, NoteChipRef>(
    draft.noteContexts.map((note) => [noteContextId(note), note]),
  );
  return collectInlineContextIds(draft.prompt).flatMap((contextId) => {
    const note = byId.get(contextId);
    return note === undefined ? [] : [note];
  });
}

export interface SentNote {
  readonly ref: NoteChipRef;
  readonly snapshot: IssueSnapshotResult;
  readonly records: ReturnType<typeof noteSnapshotRecords>;
}

export interface SkippedNoteFile {
  readonly note: NoteChipRef;
  readonly file: IssueSnapshotSkippedFile;
}

export type NoteSendPreparation =
  | {
      readonly status: "ready";
      readonly notes: ReadonlyArray<SentNote>;
      /** The notes' files as the turn sends them: pending uploads the server already holds. */
      readonly attachments: ReadonlyArray<ChatImageAttachment | ChatFileAttachment>;
      /** Files the server left out because a message cannot carry them; the send goes on without. */
      readonly skippedFiles: ReadonlyArray<SkippedNoteFile>;
    }
  | { readonly status: "elsewhere"; readonly note: NoteChipRef }
  | { readonly status: "failed"; readonly note: NoteChipRef; readonly error: unknown }
  | { readonly status: "timed-out"; readonly note: NoteChipRef }
  | { readonly status: "too-many-files"; readonly count: number; readonly max: number };

/**
 * Reads each note once, in order, as the message is sent. Nothing here touches the draft, so a
 * note that cannot be read leaves the draft and its chips as they were. `deadline` bounds every
 * read together; a read still unanswered when it fires counts as failed.
 */
export async function prepareNoteSend(input: {
  readonly notes: ReadonlyArray<NoteChipRef>;
  readonly environmentId: EnvironmentId;
  readonly draftAttachmentCount: number;
  readonly fetchSnapshot: (note: NoteChipRef, signal: AbortSignal) => Promise<IssueSnapshotResult>;
  readonly deadline: AbortSignal;
}): Promise<NoteSendPreparation> {
  const { deadline } = input;
  // Its files would land in another machine's attachment store, out of this turn's reach.
  const elsewhere = input.notes.find((note) => note.environmentId !== input.environmentId);
  if (elsewhere !== undefined) return { status: "elsewhere", note: elsewhere };
  const expired = new Promise<"expired">((resolve) => {
    if (deadline.aborted) resolve("expired");
    else deadline.addEventListener("abort", () => resolve("expired"), { once: true });
  });
  const notes: SentNote[] = [];
  for (const ref of input.notes) {
    let answer: "expired" | IssueSnapshotResult;
    try {
      answer = await Promise.race([input.fetchSnapshot(ref, deadline), expired]);
    } catch (error) {
      return deadline.aborted
        ? { status: "timed-out", note: ref }
        : { status: "failed", note: ref, error };
    }
    if (answer === "expired") return { status: "timed-out", note: ref };
    notes.push({ ref, snapshot: answer, records: noteSnapshotRecords(ref, answer) });
  }
  const attachments = notes.flatMap(({ records }) =>
    records.files.map((file): ChatImageAttachment | ChatFileAttachment => ({
      type: file.kind,
      id: file.attachmentId,
      name: file.name,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
    })),
  );
  const count = input.draftAttachmentCount + attachments.length;
  if (count > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    return { status: "too-many-files", count, max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS };
  }
  const skippedFiles = notes.flatMap(({ ref, snapshot }) =>
    (snapshot.skipped ?? []).map((file) => ({ note: ref, file })),
  );
  return { status: "ready", notes, attachments, skippedFiles };
}

export function skippedNoteFilesCopy(
  skippedFiles: ReadonlyArray<SkippedNoteFile>,
  resolve: MessageResolver = m,
): { readonly title: string; readonly description: string } {
  const reasonOf = (file: IssueSnapshotSkippedFile) => {
    switch (file.reason) {
      case "empty":
        return resolve(msg("it is empty"));
      case "image-too-large":
        return resolve(msg("images can be up to 10 MiB"));
      case "file-too-large":
        return resolve(msg("files can be up to 50 MiB"));
      case "images-total-too-large":
        return resolve(msg("images can total up to 80 MiB"));
    }
  };
  return {
    title: resolve(
      msg(
        "{count, plural, one {A note's file wasn't attached} other {# note files weren't attached}}",
        { count: skippedFiles.length },
      ),
    ),
    description: skippedFiles
      .map(({ file }) =>
        resolve(msg("{name}: {reason}", { name: file.name, reason: reasonOf(file) })),
      )
      .join("; "),
  };
}

export function noteSendFailureCopy(
  preparation: Exclude<NoteSendPreparation, { readonly status: "ready" }>,
  resolve: MessageResolver = m,
): { readonly title: string; readonly description: string } {
  switch (preparation.status) {
    case "elsewhere":
      return {
        title: resolve(msg("Message not sent")),
        description: resolve(
          msg(
            'The note "{title}" is on another machine. Remove it, or switch back to its machine to send.',
            { title: preparation.note.title },
          ),
        ),
      };
    case "failed":
      return {
        title: resolve(msg('Couldn\'t read the note "{title}"', { title: preparation.note.title })),
        description:
          thrownErrorMessage(preparation.error, resolve) ??
          resolve(msg("It may have been deleted. Retry, or remove it and send again.")),
      };
    case "timed-out":
      return {
        title: resolve(msg('Couldn\'t read the note "{title}"', { title: preparation.note.title })),
        description: resolve(
          msg("The machine didn't answer in time. Retry, or remove it and send again."),
        ),
      };
    case "too-many-files":
      return {
        title: resolve(msg("Message not sent")),
        description: resolve(
          msg(
            "With its notes' files this message carries {count} files, over the limit of {max}. Remove some files or notes, then send again.",
            { count: preparation.count, max: preparation.max },
          ),
        ),
      };
  }
}

/**
 * Links every sent note to the thread, each on its own: one that fails does not stop the others,
 * and none of them undoes the send. Returns the notes that could not be linked.
 */
export async function linkSentNotes(input: {
  readonly notes: ReadonlyArray<SentNote>;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly readLinkMetadata: (
    note: NoteChipRef,
  ) => Promise<{ readonly url: string; readonly displayKey: string }>;
  readonly link: (link: {
    readonly note: NoteChipRef;
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly url: string;
    readonly displayKey: string;
    readonly title: string;
  }) => Promise<void>;
}): Promise<ReadonlyArray<NoteChipRef>> {
  const outcomes = await Promise.all(
    input.notes.map(async ({ ref, snapshot }) => {
      try {
        const { url, displayKey } = await input.readLinkMetadata(ref);
        await input.link({
          note: ref,
          threadId: input.threadId,
          projectId: input.projectId,
          url,
          displayKey,
          title: snapshot.title,
        });
        return null;
      } catch {
        return ref;
      }
    }),
  );
  return outcomes.filter((note): note is NoteChipRef => note !== null);
}

/** Why a send waits for the user to pick a machine when no machine was chosen automatically. */
export function loadBalancingSendWarning(
  input: {
    readonly pending: boolean;
    readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
    readonly candidateEnvironmentIds: ReadonlyArray<EnvironmentId>;
  },
  resolve: MessageResolver = m,
) {
  if (input.pending) {
    return {
      title: resolve(msg("Checking machine resources")),
      description: resolve(
        msg("Resource checks are still running. You can choose a machine in the composer."),
      ),
    };
  }
  const noMachineReadsEveryThread =
    input.threadContexts.length > 0 &&
    !input.candidateEnvironmentIds.some((environmentId) =>
      input.threadContexts.every((record) => record.environmentId === environmentId),
    );
  return {
    title: resolve(msg("Choose a machine to continue")),
    description: noMachineReadsEveryThread
      ? resolve(
          msg(
            "No machine can read every attached thread. Choose a machine in the composer or remove the threads.",
          ),
        )
      : resolve(
          msg(
            "No eligible machine has available resources. Choose a machine in the composer to override.",
          ),
        ),
  };
}

/**
 * Why a multiple-model send cannot start: the server predates worktree bootstrap, or the
 * draft is not a new thread on a Git branch with at least one model.
 */
export function multipleModelSendBlock(input: {
  readonly selectionCount: number;
  readonly serverSupportsWorktreeBootstrap: boolean;
  readonly isLocalDraftThread: boolean;
  readonly isGitRepo: boolean;
  readonly branch: string | null;
}): "server-outdated" | "needs-new-git-thread" | null {
  if (!input.serverSupportsWorktreeBootstrap) return "server-outdated";
  if (
    !input.isLocalDraftThread ||
    !input.isGitRepo ||
    !input.branch ||
    input.selectionCount === 0
  ) {
    return "needs-new-git-thread";
  }
  return null;
}

/** Why a message sent over pending approvals did not go out, or null to stop quietly. */
export function approvalRedirectNotice(
  input: {
    readonly draftChanged: boolean;
    readonly declined: boolean;
    readonly approvalResponding: boolean;
    readonly approvalArrived: boolean;
  },
  resolve: MessageResolver = m,
): string | null {
  if (input.draftChanged) {
    return input.declined
      ? resolve(msg("Approval declined. Your message changed, so it wasn't sent."))
      : resolve(msg("Your message changed, so it wasn't sent."));
  }
  if (input.approvalResponding) {
    return resolve(msg("An approval is already being answered, so your message wasn't sent."));
  }
  if (input.declined && input.approvalArrived) {
    return resolve(msg("Another approval arrived, so your message wasn't sent."));
  }
  return null;
}
