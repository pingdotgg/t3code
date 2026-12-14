import {
  type MoorageArtifact,
  type MoorageArtifactAddFileInput,
  type MoorageArtifactAddNoteInput,
  type MoorageArtifactAddNotePictureInput,
  type MoorageArtifactAddNotePictureResult,
  type MoorageArtifactChangedError,
  MOORAGE_ARTIFACT_MAX_UPLOAD_BYTES,
  type MoorageArtifactNotFoundError,
  MoorageArtifactRejectedError,
  MoorageArtifactsUnavailableError,
  type MoorageArtifactUpdateInput,
  type MoorageArtifactUpload,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import {
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { artifactKindOfFile } from "./artifactKind.ts";
import * as ArtifactOrigin from "./ArtifactOrigin.ts";
import { attachmentKey } from "./ArtifactSource.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

type MadeFor = Pick<MoorageArtifactAddNoteInput, "projectId" | "repositoryKey">;
type AddError = MoorageArtifactRejectedError | MoorageArtifactsUnavailableError;

/** What a person signed in to the app does with artifacts. Agents have no way to call these. */
export class Artifacts extends Context.Service<
  Artifacts,
  {
    /** Keeps an uploaded file. Asking again for the same upload gives the same artifact. */
    readonly addFile: (
      input: MoorageArtifactAddFileInput,
    ) => Effect.Effect<MoorageArtifact, AddError>;
    readonly addNote: (
      input: MoorageArtifactAddNoteInput,
    ) => Effect.Effect<MoorageArtifact, AddError>;
    readonly addNotePicture: (
      input: MoorageArtifactAddNotePictureInput,
    ) => Effect.Effect<
      MoorageArtifactAddNotePictureResult,
      AddError | MoorageArtifactNotFoundError
    >;
    readonly update: (
      input: MoorageArtifactUpdateInput,
    ) => Effect.Effect<
      MoorageArtifact,
      AddError | MoorageArtifactNotFoundError | MoorageArtifactChangedError
    >;
  }
>()("t3/moorage/artifacts/Artifacts") {}

const writeFailed = (cause: unknown) =>
  new MoorageArtifactsUnavailableError({ operation: "write", cause });

const make = Effect.gen(function* () {
  const store = yield* ArtifactStore.ArtifactStore;
  const origin = yield* ArtifactOrigin.ArtifactOrigin;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const uploadServices = yield* Effect.context<ServerConfig.ServerConfig | FileSystem.FileSystem>();

  /** The bytes of an upload, copied beside the kept ones until the scope closes. */
  const uploaded = Effect.fn("Artifacts.uploaded")(
    function* (upload: MoorageArtifactUpload) {
      const { attachmentId, name, mimeType } = upload;
      // Only an upload of one's own: any other id names a file of a conversation.
      const path =
        parseThreadSegmentFromAttachmentId(attachmentId) === PENDING_ATTACHMENT_THREAD_SEGMENT
          ? resolveAttachmentPathById({ attachmentsDir: config.attachmentsDir, attachmentId })
          : null;
      if (path === null)
        return yield* new MoorageArtifactRejectedError({ reason: "upload-missing" });
      const { size } = yield* fileSystem.stat(path);
      if (size > BigInt(MOORAGE_ARTIFACT_MAX_UPLOAD_BYTES)) {
        return yield* new MoorageArtifactRejectedError({ reason: "upload-too-large" });
      }
      return { name, mimeType, staged: yield* store.stage(path) } satisfies ArtifactStore.KeptFile;
    },
    Effect.catchTags({
      ArtifactFileMissingError: () =>
        Effect.fail(new MoorageArtifactRejectedError({ reason: "upload-missing" })),
      PlatformError: (cause) => Effect.fail(writeFailed(cause)),
      ArtifactFileReadError: (cause) => Effect.fail(writeFailed(cause)),
    }),
  );

  const uploadedPicture = Effect.fnUntraced(function* (upload: MoorageArtifactUpload) {
    return artifactKindOfFile(upload) === "picture"
      ? yield* uploaded(upload)
      : yield* new MoorageArtifactRejectedError({ reason: "not-a-picture" });
  });

  const dropUpload = ({ attachmentId }: MoorageArtifactUpload) =>
    deletePendingAttachment(attachmentId).pipe(Effect.provideContext(uploadServices));

  const madeByPerson = Effect.fnUntraced(function* ({ projectId, repositoryKey }: MadeFor) {
    return {
      madeBy: { type: "person" as const },
      madeAt: yield* Clock.currentTimeMillis,
      thread: null,
      runId: null,
      messageId: null,
      attachmentId: null,
      projectId: projectId ?? null,
      repositoryKey:
        projectId === undefined
          ? (repositoryKey ?? null)
          : yield* origin.repositoryKey(projectId).pipe(Effect.mapError(writeFailed)),
    };
  });

  /** A record just written is there, unless the bin was emptied of it in the same moment. */
  const written = (number: number) =>
    store.get(number).pipe(
      Effect.catchTags({
        MoorageArtifactNotFoundError: (cause) => Effect.fail(writeFailed(cause)),
      }),
    );

  return Artifacts.of({
    addFile: Effect.fn("Artifacts.addFile")(function* ({ upload, title, snap, ...madeFor }) {
      const sourceKey = attachmentKey(upload.attachmentId);
      // The answer to the first call may have been lost, and its upload is gone by now.
      const known = yield* store.numberOfSource(sourceKey).pipe(Effect.mapError(writeFailed));
      if (known !== null) return yield* written(known);
      const file = yield* snap === undefined ? uploaded(upload) : uploadedPicture(upload);
      const number = yield* store
        .keep({
          sourceKey,
          file,
          draft: {
            ...(yield* madeByPerson(madeFor)),
            kind: snap === undefined ? artifactKindOfFile(upload) : "snap",
            title: title ?? upload.name,
            ...snap,
          },
        })
        .pipe(Effect.mapError(writeFailed));
      yield* dropUpload(upload);
      return yield* written(number);
    }, Effect.scoped),
    addNote: Effect.fn("Artifacts.addNote")(function* ({ title, note, ...madeFor }) {
      const draft = { ...(yield* madeByPerson(madeFor)), kind: "note" as const, title };
      return yield* written(yield* store.addNote(draft, note));
    }),
    addNotePicture: Effect.fn("Artifacts.addNotePicture")(function* ({ number, upload }) {
      const key = yield* store.addNotePicture(number, yield* uploadedPicture(upload));
      yield* dropUpload(upload);
      return { key };
    }, Effect.scoped),
    update: Effect.fn("Artifacts.update")(function* ({
      number,
      expectedRevision,
      picture,
      ...changes
    }) {
      yield* store.update(number, expectedRevision, {
        ...changes,
        ...(picture === undefined ? {} : { picture: yield* uploadedPicture(picture) }),
      });
      if (picture !== undefined) yield* dropUpload(picture);
      return yield* store.get(number);
    }, Effect.scoped),
  });
});

export const layer = Layer.effect(Artifacts, make);
