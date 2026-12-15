/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  clampFileAttachmentUploadBytes,
  formatAttachmentSize,
  runAttachmentUploadCycle,
} from "@t3tools/client-runtime/state/attachments";
import { attachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  type AtomCommand,
  type AtomCommandResult,
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  MOORAGE_ARTIFACT_MAX_UPLOAD_BYTES,
  type MoorageArtifact,
  type MoorageArtifactAddNoteInput,
  MoorageArtifactChangedError,
  type MoorageArtifactUpdateInput,
  type MoorageArtifactUpload,
} from "@t3tools/contracts";
import { imageMimeType } from "@t3tools/shared/image";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { toastManager } from "~/components/ui/toast";
import { uploadBytes } from "~/lib/attachmentUploadQueue";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { attachmentEnvironment } from "~/state/attachments";
import { serverEnvironment } from "~/state/server";
import { readPreparedConnection } from "~/state/session";
import { artifactsEnvironment } from "./data";
import { EMPTY_NOTE, NEW_NOTE, type Artifact } from "./kinds";

/** Where something new belongs. Empty under All. */
export type MadeFor = Pick<MoorageArtifactAddNoteInput, "projectId" | "repositoryKey">;

const isChanged = Schema.is(MoorageArtifactChangedError);

export const reasonOf = (error: unknown) =>
  (error instanceof Error ? (errorDisplayMessage(error) ?? error.message) : null) ||
  "Try again in a moment.";

export const run = <W, A, E>(command: AtomCommand<W, A, E>, value: W) =>
  runAtomCommand(appAtomRegistry, command, value, { reportFailure: false, reportDefect: false });

const answered = <A, E>(result: AtomCommandResult<A, E>): A => {
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
};

const largestUpload = (environmentId: EnvironmentId) =>
  Math.min(
    MOORAGE_ARTIFACT_MAX_UPLOAD_BYTES,
    clampFileAttachmentUploadBytes(
      appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment
        .capabilities.fileAttachments?.maxUploadBytes ?? MOORAGE_ARTIFACT_MAX_UPLOAD_BYTES,
    ),
  );

/** Sends a file's bytes through T3 Code's own upload. It throws what a person can read. */
async function upload(
  environmentId: EnvironmentId,
  file: File,
  onProgress: (part: number) => void = () => undefined,
): Promise<MoorageArtifactUpload> {
  const largest = largestUpload(environmentId);
  if (file.size > largest)
    throw new Error(
      `A file can have up to ${formatAttachmentSize(largest, undefined, undefined)}.`,
    );
  if (file.size === 0) throw new Error("The file is empty.");
  const { name } = file;
  const mimeType =
    (file.type || imageMimeType({ name, mimeType: "" }))?.toLowerCase() ||
    "application/octet-stream";
  const sent = await Effect.runPromise(
    runAttachmentUploadCycle({
      registry: appAtomRegistry,
      createUploadUrl: attachmentEnvironment.createUploadUrl,
      remove: attachmentEnvironment.remove,
      environmentId,
      upload: { type: "file", name, mimeType, sizeBytes: file.size },
      resolveUploadUrl: (relativeUrl) => {
        const connection = readPreparedConnection(environmentId);
        return connection ? resolveAssetUrl(connection.httpBaseUrl, relativeUrl) : null;
      },
      transport: (url) =>
        Effect.tryPromise({
          try: (signal) =>
            uploadBytes({
              url,
              file,
              mimeType,
              signal,
              onProgress,
              onTransportFailure: () => undefined,
            }),
          catch: attachmentUploadError,
        }),
    }),
  );
  if (sent.status === "failed") throw sent.error;
  return { attachmentId: sent.attachmentId, name, mimeType };
}

/** Adds files one after the other and gives the last one that was kept. */
export async function addFiles(
  environmentId: EnvironmentId,
  files: ReadonlyArray<File>,
  madeFor: MadeFor,
): Promise<MoorageArtifact | null> {
  let last: MoorageArtifact | null = null;
  const toastId = toastManager.add({ type: "loading", title: "Uploading…", timeout: 0 });
  for (const [index, file] of files.entries()) {
    const which = files.length > 1 ? ` (${index + 1} of ${files.length})` : "";
    const say = (part: number) =>
      toastManager.update(toastId, {
        title: `Uploading ${file.name}${which}`,
        description: part < 1 ? `${Math.floor(part * 100)}%` : "Almost done",
      });
    say(0);
    try {
      const sent = await upload(environmentId, file, say);
      const input = { upload: sent, ...madeFor };
      last = answered(await run(artifactsEnvironment.addFile, { environmentId, input }));
    } catch (error) {
      toastManager.add({
        type: "error",
        title: `${file.name} was not added`,
        description: reasonOf(error),
      });
    }
  }
  toastManager.close(toastId);
  return last;
}

export async function addNote(
  environmentId: EnvironmentId,
  madeFor: MadeFor,
): Promise<MoorageArtifact | null> {
  const input = { title: NEW_NOTE, note: EMPTY_NOTE, ...madeFor };
  const result = await run(artifactsEnvironment.addNote, { environmentId, input });
  if (result._tag === "Success") return result.value;
  toastManager.add({
    type: "error",
    title: "The note was not made",
    description: reasonOf(squashAtomCommandFailure(result)),
  });
  return null;
}

interface SnapParts {
  readonly title: string;
  readonly words: string;
  readonly file: File;
  readonly facts: ReadonlyArray<readonly [string, string]>;
}

export async function addSnap(
  environmentId: EnvironmentId,
  { file, title, words, facts }: SnapParts,
  madeFor: MadeFor,
) {
  const input = {
    upload: await upload(environmentId, file),
    title,
    snap: { words, facts },
    ...madeFor,
  };
  return answered(await run(artifactsEnvironment.addFile, { environmentId, input }));
}

/** `picture` is sent only when it was drawn on. */
export async function changeSnap(
  environmentId: EnvironmentId,
  changes: Omit<MoorageArtifactUpdateInput, "picture" | "note">,
  picture: File | null,
) {
  const input = {
    ...changes,
    ...(picture === null ? {} : { picture: await upload(environmentId, picture) }),
  };
  return answered(await run(artifactsEnvironment.update, { environmentId, input }));
}

/** Keeps a picture of a note and gives the key the note names it by. */
export async function addNotePicture(environmentId: EnvironmentId, number: number, file: File) {
  const input = { number, upload: await upload(environmentId, file) };
  return answered(await run(artifactsEnvironment.addNotePicture, { environmentId, input })).key;
}

/** Marks a Snap fixed, or opens it again with null. Says whether it is in that state now. */
export async function setFixed(
  environmentId: EnvironmentId,
  { number, revision, title }: Artifact,
  fixed: { readonly what: string } | null,
) {
  const input = { number, expectedRevision: revision, fixed };
  const result = await run(artifactsEnvironment.update, { environmentId, input });
  if (result._tag === "Success") return true;
  const error = squashAtomCommandFailure(result);
  // Somebody else, or an agent, already did the same.
  if (isChanged(error)) {
    const now = await executeAtomQuery(
      appAtomRegistry,
      artifactsEnvironment.artifact({ environmentId, input: { number } }),
      { reportFailure: false, reportDefect: false, refresh: true },
    );
    const isFixed = now._tag === "Success" ? (now.value.fixed ?? null) !== null : undefined;
    if (isFixed === (fixed !== null)) return true;
  }
  toastManager.add({
    type: "error",
    title: fixed ? `“${title}” was not marked fixed` : `“${title}” was not reopened`,
    description: reasonOf(error),
  });
  return false;
}

/** With `removedAt`, only what one Remove binned: versions binned before it stay in the bin. */
export async function bringBack(
  environmentId: EnvironmentId,
  { number, title }: Artifact,
  removedAt?: string,
) {
  const result = await run(artifactsEnvironment.bringBack, {
    environmentId,
    input: { numbers: [number], ...(removedAt === undefined ? {} : { removedAt }) },
  });
  if (result._tag === "Failure")
    toastManager.add({
      type: "error",
      title: `“${title}” is still in the bin`,
      description: reasonOf(squashAtomCommandFailure(result)),
    });
  return result._tag === "Success";
}

/** Puts it into the bin at once; the message has the way back. */
export async function remove(environmentId: EnvironmentId, artifact: Artifact) {
  const result = await run(artifactsEnvironment.remove, {
    environmentId,
    input: { numbers: [artifact.number] },
  });
  if (result._tag === "Failure") {
    toastManager.add({
      type: "error",
      title: `“${artifact.title}” was not removed`,
      description: reasonOf(squashAtomCommandFailure(result)),
    });
    return false;
  }
  const { count, removedAt } = result.value;
  const toastId = toastManager.add({
    type: "success",
    title: `“${artifact.title}” is in the bin`,
    data: { hideCopyButton: true },
    actionProps: {
      children: "Undo",
      onClick: () => {
        toastManager.close(toastId);
        if (count > 0) void bringBack(environmentId, artifact, removedAt ?? undefined);
      },
    },
  });
  return true;
}

export async function emptyBin(environmentId: EnvironmentId) {
  const result = await run(artifactsEnvironment.emptyBin, { environmentId, input: {} });
  if (result._tag === "Failure")
    toastManager.add({
      type: "error",
      title: "The bin was not emptied",
      description: reasonOf(squashAtomCommandFailure(result)),
    });
}
