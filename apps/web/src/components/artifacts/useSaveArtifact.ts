import { ArtifactError, type ArtifactId, type ArtifactVersion } from "@t3tools/contracts/artifacts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ArtifactSaveResult } from "@t3tools/client-runtime/state/artifactAutosave";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { attachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import { runAttachmentUploadCycle } from "@t3tools/client-runtime/state/attachments";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";

import { uploadBytes } from "~/lib/attachmentUploadQueue";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { artifactEnvironment } from "~/state/artifacts";
import { attachmentEnvironment } from "~/state/attachments";
import { readPreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

const isArtifactError = Schema.is(ArtifactError);

/** Saves an edit as the next version: text goes with the call, any other file is uploaded first. */
export function useSaveArtifact(environmentId: EnvironmentId) {
  const gt = useGT();
  const save = useAtomCommand(artifactEnvironment.save, { reportFailure: false });
  const upload = async (file: File) => {
    const connection = readPreparedConnection(environmentId);
    if (!connection) throw new Error(gt`Reconnect to the environment and try again.`);
    const result = await Effect.runPromise(
      runAttachmentUploadCycle({
        registry: appAtomRegistry,
        createUploadUrl: attachmentEnvironment.createUploadUrl,
        remove: attachmentEnvironment.remove,
        environmentId,
        upload: {
          type: "file",
          name: file.name,
          mimeType: file.type || "application/octet-stream",
          sizeBytes: file.size,
        },
        resolveUploadUrl: (relativeUrl) => resolveAssetUrl(connection.httpBaseUrl, relativeUrl),
        transport: (url) =>
          Effect.tryPromise({
            try: (signal) =>
              uploadBytes({
                url,
                file,
                mimeType: file.type || "application/octet-stream",
                signal,
              }),
            catch: attachmentUploadError,
          }),
      }),
    );
    if (result.status === "failed") throw result.error;
    return result.attachmentId;
  };

  return async (input: {
    readonly artifactId: ArtifactId;
    readonly base: ArtifactVersion;
    /** Saves with the same id keep updating one version. */
    readonly editId?: string;
    readonly contents: string | File;
  }): Promise<ArtifactSaveResult> => {
    try {
      const { artifactId, base, editId, contents } = input;
      const result = await save({
        environmentId,
        input: {
          artifactId,
          baseAttachmentId: base.attachmentId,
          ...(editId === undefined ? {} : { editId }),
          ...(typeof contents === "string"
            ? { content: contents }
            : { uploadId: await upload(contents) }),
        },
      });
      if (result._tag === "Success") return { status: "saved", artifact: result.value };
      const error = squashAtomCommandFailure(result);
      return isArtifactError(error) && error.newest !== undefined
        ? { status: "conflict", newest: error.newest }
        : { status: "failed", error };
    } catch (error) {
      return { status: "failed", error };
    }
  };
}
