import { expect, it } from "vite-plus/test";

import { readTranscript } from "./PonytailBand.ts";

it("reads Edit and Write results and counts repeated usage once", () => {
  const usage = (output: number) => ({
    type: "assistant",
    timestamp: "2026-12-16T20:00:00.000Z",
    requestId: "req-1",
    message: {
      id: "msg-1",
      model: "claude-opus-5-5",
      usage: { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: output },
    },
  });
  const text = [
    usage(5),
    usage(20),
    {
      type: "user",
      cwd: "/repo",
      toolUseResult: { filePath: "/repo/a.ts", oldString: "x", newString: "y" },
    },
    {
      type: "user",
      cwd: "/repo",
      toolUseResult: {
        type: "update",
        filePath: "/repo/b.ts",
        content: "new",
        originalFile: "old",
      },
    },
    { type: "user", cwd: "/repo", toolUseResult: "Error: file not read" },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");

  const transcript = readTranscript(text);
  expect(transcript.cwd).toBe("/repo");
  expect(transcript.edits).toEqual([
    { file: "/repo/a.ts", before: "x", after: "y" },
    { file: "/repo/b.ts", before: "old", after: "new" },
  ]);
  expect(transcript.records).toHaveLength(1);
  expect(transcript.records[0]?.totals.outputTokens).toBe(20);
});
