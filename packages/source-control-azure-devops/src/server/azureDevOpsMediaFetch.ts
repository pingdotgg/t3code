import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import { HttpClientRequest, HttpClientResponse } from "effect/http";

import { parseAzureDevOpsAttachment } from "../shared/azureDevOpsMedia.ts";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";

/**
 * Downloads a pull request attachment through `az devops invoke`, which holds whichever credential
 * `az` is signed in with (a PAT or an Entra login) and can only write the bytes to a file.
 */
export const make = Effect.gen(function* () {
  const azure = yield* AzureDevOpsCli.AzureDevOpsCli;
  const fileSystem = yield* FileSystem.FileSystem;

  return Effect.fn("AzureDevOpsMediaFetch.fetchMedia")(
    function* (request: SourceControlMediaRequest) {
      const url = URL.parse(request.url);
      const attachment = url === null ? null : parseAzureDevOpsAttachment(url);
      if (attachment === null) return null;
      // Held by the request's scope, so the file outlives the response streaming it.
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-azure-media-" });
      const file = `${directory}/attachment`;
      yield* azure.execute({
        cwd: directory,
        args: [
          "devops",
          "invoke",
          "--organization",
          attachment.organizationUrl,
          "--area",
          "git",
          "--resource",
          "pullRequestAttachments",
          "--api-version",
          "7.1",
          "--route-parameters",
          `project=${attachment.project}`,
          `repositoryId=${attachment.repository}`,
          `pullRequestId=${attachment.pullRequestId}`,
          `fileName=${attachment.fileName}`,
          "--accept-media-type",
          "application/octet-stream",
          "--out-file",
          file,
          "--only-show-errors",
        ],
      });
      const { size } = yield* fileSystem.stat(file);
      return HttpClientResponse.fromWeb(
        HttpClientRequest.get(request.url),
        new Response(Stream.toReadableStream(fileSystem.stream(file)), {
          headers: { "content-length": String(size) },
        }),
      );
    },
    // The client is then sent to the URL itself, as for a host the server holds no credential for.
    Effect.catch((cause) =>
      Effect.logWarning("Failed to download an Azure DevOps attachment.", cause).pipe(
        Effect.as(null),
      ),
    ),
  );
});
