import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { InvalidRequestError } from "@opencode/protocol/errors";

const isInvalidRequestError = Schema.is(InvalidRequestError);

export interface PromptImage {
  readonly path: string;
  readonly name: string;
}

// OpenCode names the refused image only in this message.
const UNDECODABLE = "Image could not be decoded: ";

export const promptImageFiles = (images: ReadonlyArray<PromptImage>) =>
  images.length === 0
    ? {}
    : { files: images.map(({ path, name }) => ({ uri: NodeURL.pathToFileURL(path).href, name })) };

export const withLeftOutImages = (text: string, leftOut: ReadonlyArray<PromptImage>) =>
  [
    text,
    ...leftOut.map(
      ({ path }) =>
        `[The image saved at ${path} was left out of this message because it could not be decoded.]`,
    ),
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");

/**
 * OpenCode refuses a whole prompt, before admitting it, over the first image it cannot decode.
 * Sends it again without each refused image; `refusal` is set on every attempt after the first.
 */
export const promptWithoutDamagedImages = Effect.fnUntraced(function* <E, R>(
  images: ReadonlyArray<PromptImage>,
  prompt: (attempt: {
    readonly images: ReadonlyArray<PromptImage>;
    readonly leftOut: ReadonlyArray<PromptImage>;
    readonly refusal: InvalidRequestError | undefined;
  }) => Effect.Effect<unknown, E | InvalidRequestError, R>,
) {
  let remaining = images;
  const leftOut: Array<PromptImage> = [];
  let refusal: InvalidRequestError | undefined;
  while (true) {
    const result = yield* prompt({ images: remaining, leftOut, refusal }).pipe(Effect.result);
    if (result._tag === "Success") return;
    const error = result.failure;
    if (!isInvalidRequestError(error)) return yield* Effect.fail(error);
    const refused = remaining.filter(({ name }) => error.message === UNDECODABLE + name);
    if (refused.length === 0) return yield* error;
    refusal = error;
    // Pasted images share a name; saved paths are unique, so the next refusal is exact.
    if (refused.length > 1 && refused.some(({ path, name }) => path !== name)) {
      remaining = remaining.map((image) =>
        refused.includes(image) ? { ...image, name: image.path } : image,
      );
      continue;
    }
    remaining = remaining.filter((image) => !refused.includes(image));
    leftOut.push(...refused);
  }
});
