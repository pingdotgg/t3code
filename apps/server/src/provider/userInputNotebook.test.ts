// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "@effect/vitest";

import * as ServerConfig from "../config.ts";
import * as DocumentText from "./DocumentText.ts";
import { appendUserInputAttachmentPaths } from "./userInputAttachments.ts";

const layer = Layer.merge(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-answer-notebook-" }),
  DocumentText.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

it.effect("sends the final progress line in the extracted notebook attached to an answer", () =>
  Effect.provide(
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const file = {
        type: "file" as const,
        id: "thread-1-00000000-0000-4000-8000-0000000000aa-ipynb",
        name: "progress.ipynb",
        mimeType: "application/x-ipynb+json",
        sizeBytes: 300,
      };
      const path = NodePath.join(config.attachmentsDir, `${file.id}.ipynb`);
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          path,
          JSON.stringify({
            nbformat: 4,
            nbformat_minor: 5,
            metadata: {},
            cells: [
              {
                id: "progress",
                cell_type: "code",
                execution_count: 1,
                metadata: {},
                source: ["print_progress()"],
                outputs: [
                  { output_type: "stream", name: "stdout", text: "Wait\u001b[1G\u001b[KDone\n" },
                  { output_type: "stream", name: "stdout", text: "Processing…\r\u001b[2KDone" },
                ],
              },
            ],
          }),
        ),
      );
      const answers = yield* appendUserInputAttachmentPaths({
        answers: { q: "What is the final status?" },
        attachmentsDir: config.attachmentsDir,
        attachmentsByQuestionId: { q: [file] },
      });
      expect(answers.q).toContain(`text extracted to: ${JSON.stringify(path + ".txt")}`);
      const text = yield* Effect.promise(() => NodeFSP.readFile(path + ".txt", "utf8"));
      expect(text.trimEnd().split("\n").at(-1)).toBe("Done");
      expect(text.trimEnd().split("\n").at(-2)).toBe("Done");
    }),
    layer,
  ),
);
