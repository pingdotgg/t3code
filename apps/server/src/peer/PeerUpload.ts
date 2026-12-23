import type { EnvironmentId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../mcp/toolkits/attachment/tools.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";

export class PeerUploadError extends Schema.TaggedError<PeerUploadError>()("PeerUploadError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface PeerUploadFile {
  readonly path: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

/** A thread's packed git work as an upload. */
export const bundleFile = (packed: {
  readonly bundlePath: string;
  readonly bundleBytes: number;
  readonly snapshot: string;
}): PeerUploadFile => ({
  path: packed.bundlePath,
  name: `${packed.snapshot.slice(0, 12)}.bundle`,
  mimeType: "application/x-git-bundle",
  sizeBytes: packed.bundleBytes,
});

/** Sends a file to a linked environment through its signed upload route. */
export class PeerUpload extends Context.Service<
  PeerUpload,
  {
    /** Returns the attachment's id there. `beforeSend` learns it before any byte leaves. */
    readonly send: <E = never>(
      scope: McpInvocationContext.McpThreadInvocationScope,
      environmentId: EnvironmentId,
      file: PeerUploadFile,
      beforeSend?: (attachmentId: string) => Effect.Effect<void, E>,
    ) => Effect.Effect<string, OrchestratorMcpFailure | PeerUploadError | E>;
  }
>()("t3/peer/PeerUpload") {}

const make = Effect.gen(function* () {
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;

  const send: PeerUpload["Service"]["send"] = Effect.fn("PeerUpload.send")(
    function* (scope, environmentId, file, beforeSend) {
      const prepared = yield* forwarding.call(
        scope,
        AttachmentToolkit.tools.t3_attachment_prepare_upload,
        environmentId,
        {
          upload: {
            type: "file",
            name: file.name,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
          },
        },
      );
      const resolved = yield* links
        .resolve(environmentId)
        .pipe(Effect.mapError((cause) => new PeerUploadError({ detail: cause.message, cause })));
      const bytes = yield* fileSystem
        .readFile(file.path)
        .pipe(
          Effect.mapError(
            (cause) => new PeerUploadError({ detail: "The file could not be read.", cause }),
          ),
        );
      if (beforeSend) yield* beforeSend(prepared.attachmentId);
      const response = yield* httpClient
        .execute(
          HttpClientRequest.post(`${resolved.url}${prepared.relativeUrl}`).pipe(
            HttpClientRequest.setBody(HttpBody.uint8Array(bytes, file.mimeType)),
          ),
        )
        .pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- the request error names the signed upload URL
              new PeerUploadError({
                detail: "The linked environment stopped answering mid-upload.",
              }),
          ),
        );
      if (response.status !== 204) {
        // The route answers a refusal with its reason as text.
        const detail = (yield* response.text.pipe(Effect.orElseSucceed(() => ""))).trim();
        return yield* new PeerUploadError({
          detail: `The linked environment refused the upload (HTTP ${response.status})${
            detail === "" ? "." : `: ${detail.slice(0, 300)}`
          }`,
        });
      }
      return prepared.attachmentId;
    },
  );

  return PeerUpload.of({ send });
});

export const layer = Layer.effect(PeerUpload, make);
