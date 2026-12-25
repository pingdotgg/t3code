import { describe, expect, it } from "@effect/vitest";
import type {
  AttachmentCreateUploadUrlInput,
  AttachmentCreateUploadUrlResult,
  AttachmentDeleteInput,
} from "@t3tools/contracts/assets";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { AtomCommand } from "./runtime.ts";
import {
  insertInAddedOrder,
  previewFileMimeType,
  rankAttachments,
  rankAttachmentsBehind,
  runAttachmentUploadCycle,
} from "./attachments.ts";

const environmentId = EnvironmentId.make("environment-1");
const registry = {} as AtomRegistry.AtomRegistry;

type CreateUploadUrlCommand = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentCreateUploadUrlInput },
  AttachmentCreateUploadUrlResult,
  never
>;

type RemoveCommand = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentDeleteInput },
  unknown,
  never
>;

function makeCreateUploadUrl(attachmentId: string): CreateUploadUrlCommand {
  return {
    label: "test:create-upload-url",
    run: () =>
      Effect.succeed({
        attachmentId,
        relativeUrl: `/api/attachments/upload/${attachmentId}`,
        expiresAt: 1,
      }),
  };
}

const removeCalls: string[] = [];
const remove: RemoveCommand = {
  label: "test:remove",
  run: (_registry, input) =>
    Effect.sync(() => {
      removeCalls.push(input.input.attachmentId);
    }),
};

const uploadInput: AttachmentCreateUploadUrlInput = {
  type: "file",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 3,
};

describe("runAttachmentUploadCycle", () => {
  it.effect("aborts the transfer and deletes the fresh mint when interrupted", () =>
    Effect.gen(function* () {
      removeCalls.length = 0;
      const transferStarted = Promise.withResolvers<void>();
      let aborted = false;
      const cycle = yield* Effect.forkChild(
        runAttachmentUploadCycle({
          registry,
          createUploadUrl: makeCreateUploadUrl("pending-cancelled"),
          remove,
          environmentId,
          upload: uploadInput,
          resolveUploadUrl: () => "https://environment.test/upload",
          transport: () =>
            Effect.callback<void>(() => {
              transferStarted.resolve();
              return Effect.sync(() => {
                aborted = true;
              });
            }),
        }),
      );
      yield* Effect.promise(() => transferStarted.promise);
      yield* Fiber.interrupt(cycle);

      expect(aborted).toBe(true);
      expect(removeCalls).toEqual(["pending-cancelled"]);
    }),
  );

  it.effect("keeps the minted id on transfer failure so the caller can retry or release", () =>
    Effect.gen(function* () {
      removeCalls.length = 0;
      const result = yield* runAttachmentUploadCycle({
        registry,
        createUploadUrl: makeCreateUploadUrl("pending-failed"),
        remove,
        environmentId,
        upload: uploadInput,
        resolveUploadUrl: () => "https://environment.test/upload",
        transport: () => Effect.fail({ _tag: "UploadRejected", status: 413 } as const),
      });

      expect(result).toMatchObject({
        status: "failed",
        step: "transfer",
        attachmentId: "pending-failed",
      });
      expect(removeCalls).toEqual([]);
    }),
  );
});

describe("previewFileMimeType", () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

  it("reads a generic image's type from its bytes and keeps any definite type", () => {
    expect(
      previewFileMimeType({ kind: "image", reportedType: "application/octet-stream", head: png }),
    ).toBe("image/png");
    expect(previewFileMimeType({ kind: "image", reportedType: "", head: png })).toBe("image/png");
    expect(previewFileMimeType({ kind: "image", reportedType: "image/jpeg; q=1", head: png })).toBe(
      "image/jpeg",
    );
    expect(
      previewFileMimeType({ kind: "video", reportedType: "application/octet-stream", head: png }),
    ).toBe("application/octet-stream");
  });
});

describe("insertInAddedOrder", () => {
  const add = (held: ReadonlyArray<{ id: string }>, ...ids: string[]) =>
    insertInAddedOrder(
      held,
      ids.map((id) => ({ id })),
    );
  const rank = (...ids: string[]) => rankAttachments(ids.map((id) => ({ id })));
  const ids = (attachments: ReadonlyArray<{ id: string }>) => attachments.map(({ id }) => id);

  it("keeps attachments in the order they were added, whichever is ready first", () => {
    rank("slow", "slow-too");
    rank("fast");
    const held = add([{ id: "before-reload" }], "fast");
    expect(ids(add(held, "slow", "slow-too"))).toEqual([
      "before-reload",
      "slow",
      "slow-too",
      "fast",
    ]);
  });

  it("puts returned attachments last, and moved ones ahead of what still follows them", () => {
    rank("sent");
    rank("moved");
    rank("following");
    rank("returning");
    const held = add([{ id: "old" }], "returning");
    rank("sent");
    expect(ids(add(held, "sent"))).toEqual(["old", "returning", "sent"]);

    const target = [{ id: "old" }];
    rankAttachmentsBehind(target, [{ id: "moved" }]);
    expect(ids(add(add(target, "moved"), "following"))).toEqual(["old", "moved", "following"]);
    rankAttachmentsBehind(held, [{ id: "moved" }]);
    expect(ids(add(held, "moved"))).toEqual(["old", "returning", "moved"]);
  });
});
