import * as NodeAssert from "node:assert/strict";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";

describe("parseServerUrlFromOutput", () => {
  it.each([
    ["opencode server listening on http://127.0.0.1:4096", null],
    ["opencode server listening on http://127.0.0.1:40961\n", "http://127.0.0.1:40961"],
  ])("reads only a newline-terminated ready line: %j", (output, expected) => {
    NodeAssert.equal(OpenCodeRuntime.parseServerUrlFromOutput(output), expected);
  });
});

it.layer(NodeServices.layer)("toOpenCodeFileParts", (it) => {
  const attachment = (mimeType: string, sizeBytes = 12, type: "file" | "image" = "file") => ({
    type,
    id: "thread-1-00000000-0000-4000-8000-000000000001-bin",
    name: "attachment",
    mimeType,
    sizeBytes,
  });

  it.effect("sends supported images, text, and PDFs natively and skips what models reject", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const parts = yield* OpenCodeRuntime.toOpenCodeFileParts({
        attachments: [
          attachment("application/pdf"),
          attachment("text/plain"),
          attachment("image/png", 12, "image"),
          // File-type images stay path-only in the prompt rather than being inlined.
          attachment("image/png"),
          // ZIP file parts fail Anthropic before turn start; send only the prompt's path line.
          attachment("application/zip"),
          // OpenCode inlines only text/plain; other text MIME parts fail Anthropic/OpenAI.
          attachment("text/html"),
          attachment("text/markdown"),
          attachment("application/octet-stream"),

          attachment("image/bmp"),
          attachment("image/svg+xml"),

          attachment("application/pdf", 21 * 1024 * 1024),
        ],
        resolveAttachmentPath: () => "/tmp/attachment",
        fileSystem,
      });

      NodeAssert.deepEqual(
        parts.map((part) => part.mime),
        ["application/pdf", "text/plain", "image/png"],
      );
    }),
  );
});
