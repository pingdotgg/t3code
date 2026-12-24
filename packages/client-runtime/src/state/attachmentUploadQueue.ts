import { PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES } from "@t3tools/contracts/chatAttachment";
import {
  type AttachmentCreateUploadUrlInput,
  type AttachmentCreateUploadUrlResult,
} from "@t3tools/contracts/assets";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  errorI18nMessage,
  MarkedText,
  markedTextEnglish,
  translatableMessage,
} from "../errors/translatable.ts";
import type { PersistedAttachmentVerification } from "./attachments.ts";
import {
  AttachmentUploadError,
  createAttachmentUploadRegistry,
  type AttachmentUploadStatus,
} from "./attachmentUploads.ts";

/** An attachment the server holds: the id a message references, with what it describes. */
export const QueuedUploadedAttachment = Schema.Struct({
  type: Schema.Literals(["image", "file"]),
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
});
export type QueuedUploadedAttachment = typeof QueuedUploadedAttachment.Type;

/** One upload as a composer shows it; `owner` is the draft that staged it. */
export const QueuedAttachmentUploadState = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("uploading"),
    owner: Schema.String,
    progress: Schema.Number,
  }),
  Schema.Struct({
    status: Schema.Literal("ready"),
    owner: Schema.String,
    attachment: QueuedUploadedAttachment,
  }),
  Schema.Struct({ status: Schema.Literal("failed"), owner: Schema.String, reason: MarkedText }),
]);
export type QueuedAttachmentUploadState = typeof QueuedAttachmentUploadState.Type;

export type QueuedAttachmentUploadStates = Readonly<Record<string, QueuedAttachmentUploadState>>;

/** A file to upload, by the client's own attachment id. */
export interface QueuedAttachmentUpload {
  readonly id: string;
  /** The draft that staged it, so the draft finds its uploads again after it remounts. */
  readonly owner: string;
  readonly environmentId: EnvironmentId;
  readonly type: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly file: Blob;
}

/** What the queue needs from an environment; each client brings its own transport. */
export interface AttachmentUploadQueueEnvironment {
  readonly mint: (
    environmentId: EnvironmentId,
    input: AttachmentCreateUploadUrlInput,
  ) => Effect.Effect<AttachmentCreateUploadUrlResult, AttachmentUploadError>;
  /** Deletes an upload no message claimed. */
  readonly remove: (
    environmentId: EnvironmentId,
    attachmentId: string,
  ) => Effect.Effect<void, AttachmentUploadError>;
  readonly verify: (
    environmentId: EnvironmentId,
    attachmentId: string,
  ) => Effect.Effect<PersistedAttachmentVerification>;
  /** Sends the bytes to the minted URL, reporting 0..1; interrupting it aborts the transfer. */
  readonly transfer: (
    environmentId: EnvironmentId,
    relativeUrl: string,
    upload: {
      readonly file: Blob;
      readonly mimeType: string;
      readonly onProgress: (progress: number) => void;
    },
  ) => Effect.Effect<void, AttachmentUploadError>;
}

const MAX_UPLOADS_PER_ENVIRONMENT = 3;

const uploadFailure = (...text: MarkedText) =>
  new AttachmentUploadError({ ...translatableMessage(...text), cause: null });

const mintInput = (job: QueuedAttachmentUpload): AttachmentCreateUploadUrlInput | null => {
  if (job.type === "file") {
    return { type: "file", name: job.name, mimeType: job.mimeType, sizeBytes: job.file.size };
  }
  const mimeType = PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find(
    (supported) => supported === job.mimeType.toLowerCase(),
  );
  return mimeType === undefined ? null : { name: job.name, mimeType, sizeBytes: job.file.size };
};

/**
 * apps/web's attachment upload queue, for any client: uploads outlive the composer that staged
 * them, run three at a time per environment, report progress, and are deleted on the server
 * when released unsent. State goes to `statesAtom`, which the client owns and its views read.
 */
export function makeAttachmentUploadQueue(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly statesAtom: Atom.Writable<QueuedAttachmentUploadStates>;
  readonly environment: AttachmentUploadQueueEnvironment;
  readonly concurrencyPerEnvironment?: number;
}) {
  const { environment } = options;
  const jobs = new Map<string, QueuedAttachmentUpload>();
  const uploaded = new Map<string, QueuedUploadedAttachment>();
  const holds = new Map<string, () => void>();
  const failures = new Map<string, MarkedText>();
  /** Finished uploads a send-time check could not confirm, shown failed until retried. */
  const unverified = new Map<string, MarkedText>();
  let statuses: Readonly<Record<string, AttachmentUploadStatus>> = {};

  const stateOf = (id: string, status: AttachmentUploadStatus) => {
    const job = jobs.get(id);
    if (job === undefined) return undefined;
    const broken = unverified.get(id);
    if (broken !== undefined) {
      return { status: "failed", owner: job.owner, reason: broken } as const;
    }
    if (status.status === "uploading") {
      return { status: "uploading", owner: job.owner, progress: status.progress } as const;
    }
    if (status.status === "failed") {
      return {
        status: "failed",
        owner: job.owner,
        reason: failures.get(id) ?? [status.reason],
      } as const;
    }
    const attachment = uploaded.get(id);
    return attachment === undefined
      ? undefined
      : ({ status: "ready", owner: job.owner, attachment } as const);
  };

  const publish = () => {
    const next: Record<string, QueuedAttachmentUploadState> = {};
    for (const [id, status] of Object.entries(statuses)) {
      const state = stateOf(id, status);
      if (state !== undefined) next[id] = state;
    }
    options.registry.set(options.statesAtom, next);
  };

  const cycle = (job: QueuedAttachmentUpload, reportProgress: (progress: number) => void) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const input = mintInput(job);
        if (input === null) return yield* uploadFailure(msg("Unsupported image type"));
        const minted = yield* Effect.exit(environment.mint(job.environmentId, input));
        if (Exit.isFailure(minted)) return yield* uploadFailure(msg("Upload could not start"));
        const { attachmentId, relativeUrl } = minted.value;
        // A mint whose bytes never arrived is deleted, as apps/web's upload cycle does.
        const drop = Effect.forkDetach(
          environment.remove(job.environmentId, attachmentId).pipe(Effect.ignore),
        );
        yield* restore(
          environment.transfer(job.environmentId, relativeUrl, {
            file: job.file,
            mimeType: input.mimeType,
            onProgress: reportProgress,
          }),
        ).pipe(
          Effect.onInterrupt(() => drop),
          Effect.tapError(() => drop),
        );
        return attachmentId;
      }),
    ).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => failures.set(job.id, errorI18nMessage(error) ?? [error.message])),
      ),
      Effect.withSpan("AttachmentUploadQueue.upload"),
    );

  const uploads = createAttachmentUploadRegistry<QueuedAttachmentUpload>({
    key: (job) => job.id,
    environmentId: (job) => job.environmentId,
    concurrencyPerEnvironment: options.concurrencyPerEnvironment ?? MAX_UPLOADS_PER_ENVIRONMENT,
    upload: cycle,
    onUploaded: (job, attachmentId) =>
      Effect.sync(() => {
        failures.delete(job.id);
        uploaded.set(job.id, {
          type: job.type,
          id: attachmentId,
          name: job.name,
          mimeType: job.mimeType,
          sizeBytes: job.file.size,
        });
      }),
    onChange: (next) => {
      statuses = next;
      publish();
    },
  });

  const restart = (job: QueuedAttachmentUpload) => {
    holds.get(job.id)?.();
    uploads.invalidate(job.id);
    unverified.delete(job.id);
    failures.delete(job.id);
    uploaded.delete(job.id);
    holds.set(job.id, uploads.hold(job));
  };

  /** Lets go of the upload without deleting it, as a send that claimed it does. */
  const forget = (id: string) => {
    holds.get(id)?.();
    holds.delete(id);
    jobs.delete(id);
    uploaded.delete(id);
    unverified.delete(id);
    failures.delete(id);
    publish();
  };

  /** Stops the upload and deletes it on the server: the draft dropped it unsent. */
  const release = (id: string) => {
    const job = jobs.get(id);
    const done = uploaded.get(id);
    forget(id);
    if (job !== undefined && done !== undefined) {
      Effect.runFork(environment.remove(job.environmentId, done.id).pipe(Effect.ignore));
    }
  };

  const awaitUpload = (
    id: string,
    awaited?: Fiber.Fiber<string, AttachmentUploadError>,
  ): Effect.Effect<QueuedUploadedAttachment, AttachmentUploadError> =>
    Effect.suspend(() => {
      const done = uploaded.get(id);
      if (done !== undefined && !unverified.has(id)) return Effect.succeed(done);
      const running = uploads.current(id);
      if (running !== undefined && running !== awaited) {
        return Fiber.await(running).pipe(Effect.andThen(awaitUpload(id, running)));
      }
      if (!jobs.has(id)) return Effect.fail(uploadFailure(msg("Upload cancelled")));
      const reason = unverified.get(id) ?? failures.get(id) ?? [msg("Upload failed")];
      return Effect.fail(
        new AttachmentUploadError({
          message: markedTextEnglish(reason),
          i18nMessage: reason,
          cause: null,
        }),
      );
    });

  return {
    /** Starts the upload, or keeps the one already running or done for this id. */
    start(job: QueuedAttachmentUpload): void {
      const existing = jobs.get(job.id);
      if (existing?.environmentId === job.environmentId) return;
      if (existing !== undefined) release(job.id);
      jobs.set(job.id, job);
      holds.set(job.id, uploads.hold(job));
    },
    /** The upload staged under `id`, while the queue holds it. */
    job(id: string): QueuedAttachmentUpload | undefined {
      return jobs.get(id);
    },
    /** The id of the held upload that became server attachment `attachmentId`. */
    idOf(attachmentId: string): string | undefined {
      for (const [id, attachment] of uploaded) if (attachment.id === attachmentId) return id;
      return undefined;
    },
    /** Waits for the upload's server attachment, or why it failed; never starts one. */
    await: (id: string) => awaitUpload(id),
    /** Starts a failed upload again. */
    retry(id: string): void {
      const job = jobs.get(id);
      if (job !== undefined) restart(job);
    },
    /** Starts every failed upload to `environmentId` again, as apps/web does on reconnect. */
    retryFailed(environmentId: EnvironmentId): void {
      for (const job of jobs.values()) {
        if (job.environmentId === environmentId && statuses[job.id]?.status === "failed") {
          restart(job);
        }
      }
    },
    release,
    forget,
    /**
     * apps/web's refreshExpiredAttachmentUploads: before a send, checks that each finished upload
     * still exists. A missing one uploads again from its file; one that can't be checked fails.
     */
    verify(ids: ReadonlyArray<string>): Effect.Effect<void> {
      return Effect.forEach(
        ids,
        (id) =>
          Effect.suspend(() => {
            const job = jobs.get(id);
            const done = uploaded.get(id);
            if (job === undefined || done === undefined) return Effect.void;
            return environment.verify(job.environmentId, done.id).pipe(
              Effect.flatMap((verification) =>
                Effect.sync(() => {
                  // The draft may have removed or replaced it meanwhile.
                  if (jobs.get(id) !== job || uploaded.get(id) !== done) return;
                  if (verification.status === "verified") return;
                  if (verification.status === "missing") return restart(job);
                  unverified.set(id, [
                    msg(
                      "Uploaded attachment could not be verified. Retry when the server reconnects.",
                    ),
                  ]);
                  publish();
                }),
              ),
            );
          }),
        { concurrency: "unbounded", discard: true },
      );
    },
    dispose(): void {
      uploads.dispose();
    },
  };
}

export type AttachmentUploadQueue = ReturnType<typeof makeAttachmentUploadQueue>;
