import type { AttachmentUploadQueueEnvironment } from "@t3tools/client-runtime/state/attachment-upload-queue";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { AttachmentCreateUploadUrlResult } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";

import { AttachmentUploads, make } from "./AttachmentUploads.ts";

const decodeMinted = Schema.decodeSync(AttachmentCreateUploadUrlResult);

/**
 * Tests: uploads land at once under ids `memory-upload-1`, `-2`…, every attachment verifies, and
 * nothing reaches a server. `overrides` swaps in a step, such as a transfer that fails.
 */
export const makeMemory = (overrides: Partial<AttachmentUploadQueueEnvironment> = {}) =>
  Layer.effect(
    AttachmentUploads,
    Effect.gen(function* () {
      let minted = 0;
      const { service } = yield* make({
        mint: Effect.fn("AttachmentUploadsMemory.mint")(() =>
          Effect.sync(() => {
            minted += 1;
            return decodeMinted({
              attachmentId: `memory-upload-${minted}`,
              relativeUrl: `/api/attachments/upload/memory-${minted}`,
              expiresAt: Number.MAX_SAFE_INTEGER,
            });
          }),
        ),
        remove: Effect.fn("AttachmentUploadsMemory.remove")(() => Effect.void),
        verify: Effect.fn("AttachmentUploadsMemory.verify")(() =>
          Effect.succeed({ status: "verified" } as const),
        ),
        transfer: Effect.fn("AttachmentUploadsMemory.transfer")((_e, _u, { onProgress }) =>
          Effect.sync(() => onProgress(1)),
        ),
        ...overrides,
      });
      return service;
    }),
  );

/** The memory queue on its own registry, for a test that builds one service by hand. */
export const layerMemory = makeMemory().pipe(Layer.provide(AtomRegistry.layer));
