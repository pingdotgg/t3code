// oxlint-disable effecttsgo/node-builtin-import -- writes, appends to and removes the transcript file synchronously between reads
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { assert } from "vite-plus/test";

import {
  initialWorkflowAgentTranscriptCursor,
  readWorkflowAgentTranscript,
} from "./workflowAgentTranscript.ts";
import { readContainedWorkflowFile } from "./workflowFileRead.ts";

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const assistant = (uuid: string, text: string) =>
  line({
    type: "assistant",
    uuid,
    message: { role: "assistant", id: uuid, content: [{ type: "text", text }] },
  });
const uuids = (lines: ReadonlyArray<unknown>) =>
  lines.map((entry) => (entry as { readonly uuid: string }).uuid);

it.layer(NodeServices.layer)("readWorkflowAgentTranscript", (it) => {
  it.effect("reads complete lines from its cursor and starts over on a new file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wf-transcript-" });
      const transcriptDir = NodePath.join(configDir, "projects", "test");
      yield* fileSystem.makeDirectory(transcriptDir, { recursive: true });
      const file = NodePath.join(transcriptDir, "agent-a1.jsonl");
      const read = (cursor = initialWorkflowAgentTranscriptCursor) =>
        readWorkflowAgentTranscript({ transcriptDir, agentId: "a1", cursor, configDir });

      const bookkeeping =
        line({ type: "attachment", uuid: "att", attachment: { type: "skill_listing" } }) +
        line({ type: "user", uuid: "meta", isMeta: true, message: { content: "context" } });
      const second = assistant("b", "second");
      NodeFS.writeFileSync(file, bookkeeping + assistant("a", "first") + second.slice(0, 20));
      const first = yield* read();
      assert.deepEqual(uuids(first.lines), ["a"]);
      assert.equal(
        first.cursor.offset,
        Buffer.byteLength(bookkeeping + assistant("a", "first")),
        "a half-written line is left for the next read",
      );

      NodeFS.appendFileSync(file, second.slice(20));
      const next = yield* read(first.cursor);
      assert.deepEqual(uuids(next.lines), ["b"]);
      assert.equal(next.cursor.offset, NodeFS.statSync(file).size);

      NodeFS.rmSync(file);
      NodeFS.writeFileSync(file, assistant("c", "replaced"));
      const replaced = yield* read(next.cursor);
      assert.deepEqual(uuids(replaced.lines), ["c"], "a new inode reads from 0");

      NodeFS.writeFileSync(file, assistant("d", "x"));
      assert.equal(NodeFS.statSync(file).ino, replaced.cursor.identity?.ino);
      const shrunk = yield* read(replaced.cursor);
      assert.deepEqual(uuids(shrunk.lines), ["d"], "a shrunk file reads from 0");
    }),
  );

  it.effect("reads tool-result lines longer than one 512 KiB chunk and defers partial ones", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wf-transcript-" });
      const transcriptDir = NodePath.join(configDir, "projects", "test");
      yield* fileSystem.makeDirectory(transcriptDir, { recursive: true });
      const file = NodePath.join(transcriptDir, "agent-a1.jsonl");

      const toolUse = (id: string) =>
        line({
          type: "assistant",
          uuid: `${id}-use`,
          message: {
            role: "assistant",
            id,
            content: [{ type: "tool_use", id, name: "Read", input: { file_path: `/${id}.png` } }],
          },
        });
      const toolResult = (id: string, base64Length: number) =>
        line({
          type: "user",
          uuid: `${id}-result`,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: id,
                content: [
                  {
                    type: "image",
                    source: {
                      type: "base64",
                      media_type: "image/png",
                      data: "A".repeat(base64Length),
                    },
                  },
                ],
              },
            ],
          },
        });

      const prefix = toolUse("small") + toolResult("small", 500 * 1024) + toolUse("large");
      const largeLine = toolResult("large", 600 * 1024);
      const splitAt = 550 * 1024;
      NodeFS.writeFileSync(file, prefix + largeLine.slice(0, splitAt));

      const drain = (start: typeof initialWorkflowAgentTranscriptCursor) =>
        Effect.gen(function* () {
          let cursor = start;
          const seen: Array<string> = [];
          for (let drained = false; !drained;) {
            const read = yield* readWorkflowAgentTranscript({
              transcriptDir,
              agentId: "a1",
              cursor,
              configDir,
            });
            seen.push(...uuids(read.lines));
            const advanced = read.cursor.offset !== cursor.offset;
            cursor = read.cursor;
            drained = !read.truncated || !advanced;
          }
          return { cursor, seen };
        });

      // A half-written line > 512 KiB is deferred rather than skipped.
      const beforeFlush = yield* drain(initialWorkflowAgentTranscriptCursor);
      assert.deepEqual(beforeFlush.seen, ["small-use", "small-result", "large-use"]);
      assert.equal(beforeFlush.cursor.offset, Buffer.byteLength(prefix));

      NodeFS.appendFileSync(file, largeLine.slice(splitAt) + assistant("answer", "done"));
      const afterFlush = yield* drain(beforeFlush.cursor);
      assert.deepEqual(afterFlush.seen, ["large-result", "answer"]);
      assert.equal(afterFlush.cursor.offset, NodeFS.statSync(file).size);
    }),
  );

  it.effect(
    "skips a single line past maxLineBytes through its newline without leaking fragments",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wf-transcript-" });
        const transcriptDir = NodePath.join(configDir, "projects", "test");
        yield* fileSystem.makeDirectory(transcriptDir, { recursive: true });
        const file = NodePath.join(transcriptDir, "agent-a1.jsonl");

        const tail = "after\n";
        const drain = (
          start: {
            offset: number;
            identity: { readonly dev: number; readonly ino: number } | null;
          },
          contents: Array<string>,
        ) =>
          Effect.gen(function* () {
            let cursor = start;
            for (let drained = false; !drained;) {
              const read = yield* readContainedWorkflowFile({
                path: file,
                extension: ".jsonl",
                byteCap: 64,
                maxLineBytes: 128,
                fromOffset: cursor,
                configDir,
              });
              if (read.contents.length > 0) contents.push(read.contents);
              const advanced = read.endOffset !== cursor.offset;
              cursor = { offset: read.endOffset, identity: read.identity };
              drained = !read.truncated || !advanced;
            }
            return cursor;
          });

        const contents: Array<string> = [];
        NodeFS.writeFileSync(file, "x".repeat(178));
        let cursor = yield* drain({ offset: 0, identity: null }, contents);
        assert.deepEqual(contents, []);

        NodeFS.appendFileSync(file, "x".repeat(15));
        cursor = yield* drain(cursor, contents);
        assert.deepEqual(contents, []);

        NodeFS.appendFileSync(file, `${"x".repeat(50)}\n${tail}`);
        cursor = yield* drain(cursor, contents);
        assert.equal(cursor.offset, NodeFS.statSync(file).size);
        assert.deepEqual(contents, [tail]);
      }),
  );
});
