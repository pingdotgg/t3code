/**
 * context-agent's text generation: the app answers one model call in the shape of the operation's
 * JSON Schema (`POST /api/generation`), with no tools, memory or conversation.
 *
 * @module provider-context-agent/server/textGeneration
 */
import { type ChatAttachment, TextGenerationError } from "@t3tools/contracts";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";

import type { ContextAgentSettings } from "../settings.ts";
import { engineSelectionFor } from "./adapter.ts";
import { type ContextAgentEngineCatalog, normalizeAppUrl } from "./status.ts";

// The app gives up after two minutes; waiting a little longer hears it say so.
const GENERATION_TIMEOUT = "150 seconds";
// The app takes at most four images of up to 5 MiB each.
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const isTextGenerationError = Schema.is(TextGenerationError);
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.String,
      issues: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
);

function refusalDetail(status: number, answer: string): string {
  const refusal = Option.getOrUndefined(decodeRefusal(answer));
  // An app older than `/api/generation` answers its unknown route with an empty 404.
  if (refusal === undefined && status === 404) {
    return "This context-agent app cannot generate text. Update the app to use it here.";
  }
  switch (refusal?.error) {
    case "model_selection_required":
      return "Select a model in the context-agent app, or choose one for this text.";
    case "login_required":
      return "The context-agent app is not signed in to this model's provider. Sign in from the provider's settings.";
    case "provider_unavailable":
      return "The context-agent app cannot use this model's provider right now.";
    case "model_unavailable":
      return "The context-agent app does not list this model with that effort. Choose another model.";
    case "model_list_failed":
      return "The context-agent app could not read the provider's models.";
    case "generation_failed":
      return "The model failed to answer in the context-agent app.";
    case "generation_timeout":
      return "The model did not answer in time.";
    case "output_schema_mismatch":
      return `The model's answer did not have the requested shape: ${(refusal.issues ?? []).slice(0, 3).join("; ")}`;
    default:
      return "The context-agent app refused the text generation request.";
  }
}

export interface ContextAgentTextGenerationInput {
  readonly settings: ContextAgentSettings;
  readonly httpClient: HttpClient.HttpClient;
  /** The engine's catalog, as the status probe last saw it, keyed by T3 slug. */
  readonly engineCatalog: () => Effect.Effect<ContextAgentEngineCatalog>;
  readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
  readonly fileSystem: FileSystem.FileSystem;
}

export function makeContextAgentTextGeneration(
  input: ContextAgentTextGenerationInput,
): ProviderTextGeneration {
  // An image the app would refuse, or that cannot be read, is left out; the prompt names it.
  const readImages = (attachments: ReadonlyArray<ChatAttachment> | undefined) =>
    Effect.forEach(
      (attachments ?? [])
        .filter((attachment) => attachment.type === "image")
        .filter((attachment) => attachment.sizeBytes <= MAX_IMAGE_BYTES)
        .slice(0, MAX_IMAGES),
      (attachment) => {
        const path = input.resolveAttachmentPath(attachment);
        if (path === null) return Effect.succeed([]);
        return input.fileSystem.readFile(path).pipe(
          Effect.map((bytes) => {
            const mimeType = imageMimeTypeFromBytes(bytes);
            return mimeType === null || bytes.byteLength > MAX_IMAGE_BYTES
              ? []
              : [{ mimeType, data: Buffer.from(bytes).toString("base64") }];
          }),
          Effect.orElseSucceed(() => []),
        );
      },
    ).pipe(Effect.map((images) => images.flat()));

  const run: TextGenerationOperations.Runner = Effect.fn("ContextAgentTextGeneration.run")(
    function* (request) {
      // A slug the engine does not list leaves the choice to the app's own selection.
      const model = yield* engineSelectionFor(input, request.modelSelection);
      const images = yield* readImages(request.attachments);
      const response = yield* input.httpClient.execute(
        HttpClientRequest.post(`${normalizeAppUrl(input.settings.appUrl)}/api/generation`).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            prompt: request.prompt,
            schema: toJsonSchemaObject(request.outputSchema),
            ...(model === null ? {} : { model }),
            ...(images.length === 0 ? {} : { images }),
          }),
        ),
      );
      const answer = yield* response.text;
      if (response.status !== 200) {
        return yield* new TextGenerationError({
          operation: request.operation,
          detail: refusalDetail(response.status, answer),
        });
      }
      return yield* TextGenerationOperations.decodeJsonReply(request, "context-agent", answer);
    },
    (effect, request) =>
      effect.pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: GENERATION_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new TextGenerationError({
                operation: request.operation,
                detail: "The context-agent app did not answer in time.",
              }),
            ),
        }),
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation: request.operation,
                detail: "The context-agent app is not reachable. Start the app to generate text.",
                cause,
              }),
        ),
      ),
  );

  return TextGenerationOperations.fromRunner(
    "ContextAgentTextGeneration",
    TextGenerationOperations.withoutInvestigation("context-agent", run),
  );
}
