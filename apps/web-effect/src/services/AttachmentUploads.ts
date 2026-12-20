import { isAssetAttachmentNotFoundFailure } from "@t3tools/client-runtime/state/attachments";
import {
  AttachmentUploadError,
  attachmentUploadError,
} from "@t3tools/client-runtime/state/attachment-uploads";
import {
  makeAttachmentUploadQueue,
  QueuedAttachmentUploadState,
  type AttachmentUploadQueueEnvironment,
  type QueuedAttachmentUpload,
  type QueuedAttachmentUploadStates,
  type QueuedUploadedAttachment,
} from "@t3tools/client-runtime/state/attachment-upload-queue";
import { type Marked, translatableMessage } from "@t3tools/client-runtime/errors";
import { WS_METHODS, type EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry } from "effect/reactivity";
import { UiAtom } from "effect/ui";
import { msg } from "gt-i18n";

import { forgetVoiceRecording, readVoiceRecording } from "../lib/voiceRecordingStore.ts";
import * as Environments from "./Environments.ts";

const UPLOAD_STALL_TIMEOUT_MS = 5 * 60_000;

/** Every upload this page runs, by the composer's attachment id. */
const statesAtom = Atom.make<QueuedAttachmentUploadStates>({}).pipe(Atom.keepAlive);

const ownedAtom = Atom.family((owner: string) =>
  Atom.map(statesAtom, (states): QueuedAttachmentUploadStates => {
    const owned: Record<string, QueuedAttachmentUploadState> = {};
    for (const [id, state] of Object.entries(states)) {
      if (state.owner === owner) owned[id] = state;
    }
    return owned;
  }),
);

/**
 * apps/web's useAttachmentUploadStore: a draft's uploads, by its storage key. Uploads belong to
 * the page, not the composer, so a draft that remounts finds its uploads where it left them.
 */
export const DraftUploads = UiAtom.family(ownedAtom, {
  name: "DraftUploads",
  schema: Schema.Record(Schema.String, QueuedAttachmentUploadState),
});

/** apps/web's attachment upload queue: uploads that run whether or not their composer is on screen. */
export class AttachmentUploads extends Context.Service<
  AttachmentUploads,
  {
    readonly start: (job: QueuedAttachmentUpload) => Effect.Effect<void>;
    /** The file staged under `id`, while it is uploading or waiting to be sent. */
    readonly job: (id: string) => Effect.Effect<Option.Option<QueuedAttachmentUpload>>;
    /** The upload that became server attachment `attachmentId`, while the queue holds its file. */
    readonly jobOf: (attachmentId: string) => Effect.Effect<Option.Option<QueuedAttachmentUpload>>;
    readonly await: (id: string) => Effect.Effect<QueuedUploadedAttachment, AttachmentUploadError>;
    readonly retry: (id: string) => Effect.Effect<void>;
    /** Stops the upload and deletes it on the server. */
    readonly release: (id: string) => Effect.Effect<void>;
    /** Lets go of an upload a sent message claimed. */
    readonly forget: (id: string) => Effect.Effect<void>;
    /** apps/web's send-time check: an expired upload goes up again, then all are awaited. */
    readonly verify: (ids: ReadonlyArray<string>) => Effect.Effect<void>;
    /**
     * apps/web's refreshExpiredAttachmentUploads for a send: each attachment must still be on the
     * server. One this page uploaded goes up again if it expired; the result maps such ids to
     * their new ones. One it can't upload again fails the send with apps/web's reason.
     */
    readonly prepareSend: (
      environmentId: EnvironmentId,
      attachments: ReadonlyArray<SendAttachment>,
    ) => Effect.Effect<ReadonlyMap<string, string>, AttachmentUploadError>;
    /** The sent message claimed these attachments; their uploads are done with. */
    readonly claim: (attachmentIds: ReadonlyArray<string>) => Effect.Effect<void>;
    /** apps/web's releaseDraftAttachment: a draft dropped this upload, so the server drops it too. */
    readonly discard: (environmentId: EnvironmentId, attachmentId: string) => Effect.Effect<void>;
  }
>()("@t3tools/web-effect/services/AttachmentUploads") {}

/** What the send-time check reads of an attachment. */
export interface SendAttachment {
  readonly id: string;
  readonly type: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

/** apps/web's uploadBytes: an XHR, for its upload progress; interrupting it aborts. */
const postBytes = (
  url: string,
  upload: {
    readonly file: Blob;
    readonly mimeType: string;
    readonly onProgress: (progress: number) => void;
  },
) =>
  Effect.callback<void, AttachmentUploadError>((resume) => {
    const fail = (text: Marked) =>
      resume(Effect.fail(new AttachmentUploadError({ ...translatableMessage(text), cause: null })));
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url, true);
    xhr.timeout = UPLOAD_STALL_TIMEOUT_MS;
    xhr.setRequestHeader("Content-Type", upload.mimeType);
    const startedAt = performance.now();
    xhr.upload.addEventListener("progress", (event) => {
      // `timeout` counts from the start of the request. Moving it forward with each progress
      // event lets a large file take as long as it needs and still ends one that stops moving.
      xhr.timeout = Math.ceil(performance.now() - startedAt) + UPLOAD_STALL_TIMEOUT_MS;
      if (event.lengthComputable && event.total > 0) upload.onProgress(event.loaded / event.total);
    });
    xhr.addEventListener("load", () =>
      xhr.status >= 200 && xhr.status < 300
        ? resume(Effect.void)
        : fail(msg`Upload rejected (${{ status: xhr.status }})`),
    );
    xhr.addEventListener("error", () => fail(msg("Upload failed")));
    xhr.addEventListener("timeout", () => fail(msg("Upload timed out")));
    xhr.send(upload.file);
    return Effect.sync(() => xhr.abort());
  });

/** The service over `environment`; tests give it a memory one. */
export const make = Effect.fn("AttachmentUploads.make")(function* (
  environment: AttachmentUploadQueueEnvironment,
) {
  const registry = yield* AtomRegistry.AtomRegistry;
  const queue = makeAttachmentUploadQueue({ registry, statesAtom, environment });
  yield* Effect.addFinalizer(() => Effect.sync(() => queue.dispose()));
  const verify = environment.verify;
  const remove = environment.remove;
  return {
    queue,
    service: AttachmentUploads.of({
      start: Effect.fn("AttachmentUploads.start")((job: QueuedAttachmentUpload) =>
        Effect.sync(() => queue.start(job)),
      ),
      job: Effect.fn("AttachmentUploads.job")((id: string) =>
        Effect.sync(() => Option.fromNullishOr(queue.job(id))),
      ),
      jobOf: Effect.fn("AttachmentUploads.jobOf")((attachmentId: string) =>
        Effect.sync(() => {
          const id = queue.idOf(attachmentId);
          return Option.fromNullishOr(id === undefined ? undefined : queue.job(id));
        }),
      ),
      await: queue.await,
      retry: Effect.fn("AttachmentUploads.retry")((id: string) =>
        Effect.sync(() => queue.retry(id)),
      ),
      release: Effect.fn("AttachmentUploads.release")((id: string) =>
        Effect.sync(() => {
          const name = queue.job(id)?.name;
          if (name !== undefined) forgetVoiceRecording(name);
          queue.release(id);
        }),
      ),
      forget: Effect.fn("AttachmentUploads.forget")((id: string) =>
        Effect.sync(() => queue.forget(id)),
      ),
      prepareSend: Effect.fn("AttachmentUploads.prepareSend")(function* (
        environmentId: EnvironmentId,
        attachments: ReadonlyArray<SendAttachment>,
      ) {
        const renamed = new Map<string, string>();
        yield* Effect.forEach(
          attachments,
          (attachment) =>
            Effect.gen(function* () {
              const attachmentId = attachment.id;
              const local = queue.idOf(attachmentId);
              if (local !== undefined) {
                yield* queue.verify([local]);
                const current = yield* queue.await(local);
                if (current.id !== attachmentId) renamed.set(attachmentId, current.id);
                return;
              }
              const verification = yield* verify(environmentId, attachmentId);
              if (verification.status === "verified") return;
              // A voice recording outlives its pending upload; its saved bytes upload again.
              const recording =
                verification.status === "missing" && attachment.type === "file"
                  ? yield* Effect.promise(() => readVoiceRecording(attachment))
                  : null;
              if (recording !== null) {
                const id = `recovered:${attachmentId}`;
                queue.start({
                  id,
                  owner: "",
                  environmentId,
                  type: "file",
                  name: attachment.name,
                  mimeType: attachment.mimeType,
                  file: recording,
                });
                renamed.set(attachmentId, (yield* queue.await(id)).id);
                return;
              }
              return yield* new AttachmentUploadError({
                ...translatableMessage(
                  verification.status === "missing"
                    ? msg("Uploaded attachment expired. Remove it and attach it again.")
                    : msg(
                        "Uploaded attachment could not be verified. Retry when the server reconnects.",
                      ),
                ),
                cause: null,
              });
            }),
          { concurrency: "unbounded", discard: true },
        );
        return renamed;
      }),
      claim: Effect.fn("AttachmentUploads.claim")((attachmentIds: ReadonlyArray<string>) =>
        Effect.sync(() => {
          for (const attachmentId of attachmentIds) {
            const local = queue.idOf(attachmentId);
            if (local !== undefined) queue.forget(local);
          }
        }),
      ),
      discard: Effect.fn("AttachmentUploads.discard")(function* (
        environmentId: EnvironmentId,
        attachmentId: string,
      ) {
        const local = queue.idOf(attachmentId);
        if (local !== undefined) {
          const name = queue.job(local)?.name;
          if (name !== undefined) forgetVoiceRecording(name);
          return queue.release(local);
        }
        yield* Effect.forkDetach(Effect.ignore(remove(environmentId, attachmentId)));
      }),
      verify: Effect.fn("AttachmentUploads.verify")(function* (ids: ReadonlyArray<string>) {
        yield* queue.verify(ids);
        yield* Effect.forEach(ids, (id) => Effect.ignore(queue.await(id)), {
          concurrency: "unbounded",
          discard: true,
        });
      }),
    }),
  };
});

export const layer = Layer.effect(
  AttachmentUploads,
  Effect.gen(function* () {
    const environments = yield* Environments.Environments;
    const client = (environmentId: EnvironmentId) =>
      environments.rpc(environmentId).client.pipe(Effect.mapError(attachmentUploadError));
    const remove = (environmentId: EnvironmentId, attachmentId: string) =>
      client(environmentId).pipe(
        Effect.flatMap((rpc) => rpc[WS_METHODS.attachmentsDelete]({ attachmentId })),
        Effect.asVoid,
        Effect.mapError(attachmentUploadError),
      );
    const verify = (environmentId: EnvironmentId, attachmentId: string) =>
      client(environmentId).pipe(
        Effect.flatMap((rpc) =>
          rpc[WS_METHODS.assetsCreateUrl]({ resource: { _tag: "attachment", attachmentId } }),
        ),
        Effect.match({
          onSuccess: () => ({ status: "verified" }) as const,
          onFailure: (error) =>
            isAssetAttachmentNotFoundFailure(error)
              ? ({ status: "missing" } as const)
              : ({ status: "failed", error } as const),
        }),
      );
    const environment: AttachmentUploadQueueEnvironment = {
      mint: (environmentId, input) =>
        client(environmentId).pipe(
          Effect.flatMap((rpc) => rpc[WS_METHODS.attachmentsCreateUploadUrl](input)),
          Effect.mapError(attachmentUploadError),
        ),
      remove,
      verify,
      transfer: (environmentId, relativeUrl, upload) =>
        environments
          .rpc(environmentId)
          .resolveUrl(relativeUrl)
          .pipe(
            Effect.mapError(attachmentUploadError),
            Effect.flatMap((url) => postBytes(url, upload)),
          ),
    };
    const { queue, service } = yield* make(environment);

    // apps/web retries an environment's failed uploads when it connects again.
    yield* environments.entries.pipe(
      Stream.map((list) => list.map((entry) => entry.environmentId)),
      Stream.changesWith((a, b) => a.length === b.length && a.every((id, i) => id === b[i])),
      Stream.switchMap((ids) =>
        Stream.mergeAll(
          ids.map((environmentId) =>
            environments.connectionState(environmentId).pipe(
              Stream.map((state) => state.phase === "connected"),
              Stream.changes,
              Stream.drop(1),
              Stream.filter((connected) => connected),
              Stream.map(() => environmentId),
              Stream.catch(() => Stream.empty),
            ),
          ),
          { concurrency: "unbounded" },
        ),
      ),
      Stream.runForEach((environmentId) => Effect.sync(() => queue.retryFailed(environmentId))),
      Effect.forkScoped,
    );

    return service;
  }),
);
