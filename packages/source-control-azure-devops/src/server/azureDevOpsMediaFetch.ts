import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- az needs host-native paths, including Windows roots.
import * as NodePath from "node:path";
import * as Semaphore from "effect/Semaphore";
import { HttpClientRequest, HttpClientResponse } from "effect/http";

import { azureDevOpsPullRequestAttachment } from "../shared/azureDevOpsMedia.ts";
import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";

export const make = Effect.gen(function* () {
  const azure = yield* AzureDevOpsCli.AzureDevOpsCli;
  const fs = yield* FileSystem.FileSystem;
  const reads = yield* Semaphore.make(2);

  const read = Effect.fnUntraced(function* ({ url }: SourceControlMediaRequest) {
    const target = URL.parse(url);
    const attachment = target && azureDevOpsPullRequestAttachment(target);
    if (!attachment) return null;
    const { organization, project, repository, pullRequestId, fileName } = attachment;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-azure-media-" });
    const file = NodePath.join(directory, "media");
    // Run beside the scratch directory so Windows telemetry cannot lock it.
    // A relative output path also works with Windows az under WSL.
    yield* azure.execute({
      cwd: NodePath.dirname(directory),
      args: [
        "devops",
        "invoke",
        "--organization",
        organization,
        "--detect",
        "false",
        "--area",
        "git",
        "--resource",
        "pullRequestAttachments",
        "--api-version",
        "7.1",
        "--route-parameters",
        `project=${project}`,
        `repositoryId=${repository}`,
        `pullRequestId=${pullRequestId}`,
        `fileName=${fileName}`,
        "--accept-media-type",
        "application/octet-stream",
        "--out-file",
        `${NodePath.basename(directory)}/media`,
        "--only-show-errors",
      ],
    });
    // The limit applies to memory reads, not what az writes to disk.
    if ((yield* fs.stat(file)).size > 32n * 1024n * 1024n) return null;
    const bytes = yield* fs.readFile(file);
    const body =
      bytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : bytes.slice();
    return HttpClientResponse.fromWeb(
      HttpClientRequest.get(url),
      new Response(body, { headers: { "content-length": String(bytes.length) } }),
    );
  });

  return Effect.fn("AzureDevOpsMediaFetch.fetchMedia")(function* (
    request: SourceControlMediaRequest,
  ) {
    return yield* reads
      .withPermits(1)(Effect.scoped(read(request)))
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Azure DevOps media read failed.", { cause }).pipe(Effect.as(null)),
        ),
      );
  });
});
