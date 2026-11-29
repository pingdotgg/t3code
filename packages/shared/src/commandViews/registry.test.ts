// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import { OrchestrationV2CommandSummary } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  MAX_COMMAND_SUMMARY_BYTES,
  parseCommandView,
  summarizeCommandExecution,
} from "./registry.ts";

const fixtureText = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const mrOutput = fixtureText("glab-mr-view.json");
const mrFixture = JSON.parse(mrOutput);
const digestErrorOutput = fixtureText("dp-pair-digest-error.json");
const digestErrorFixture = JSON.parse(digestErrorOutput);

const MR_COMMAND = "glab mr view 42 -R example/project -F json";
const MAX_PARSED_OUTPUT_BYTES = 256 * 1024;

const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;
const decodeSummary = Schema.decodeUnknownOption(OrchestrationV2CommandSummary);

const settled = (command: string, output: string | undefined, exitCode?: number) =>
  summarizeCommandExecution({ command, output, exitCode, running: false });

describe("command view gating", () => {
  it.each([
    ["an unknown program", "kubectl get pods -o json"],
    ["a known program with an unregistered subcommand", "glab mr list -F json"],
    ["a known program with no subcommand", "glab"],
  ])("gives nothing for %s", (_case, command) => {
    expect(settled(command, mrOutput, 0)).toBeUndefined();
    expect(parseCommandView(command, mrOutput)).toBeUndefined();
  });

  it.each([
    ["piped", `${MR_COMMAND} | jq .`],
    ["chained", `cd repo && ${MR_COMMAND}`],
    ["sequenced", `${MR_COMMAND}; echo done`],
    ["redirected", `${MR_COMMAND} > mr.json`],
    ["substituted", "glab mr view $(cat id) -F json"],
  ])("gives no summary for a %s command", (_case, command) => {
    expect(settled(command, mrOutput, 0)).toBeUndefined();
    expect(parseCommandView(command, mrOutput)).toBeUndefined();
  });

  it("gives title only when the command did not ask for JSON", () => {
    expect(settled("glab mr view 42 -R example/project", mrOutput, 0)).toEqual({
      view: "glab.mr.view",
      subject: "!42",
      chips: [],
    });
    expect(parseCommandView("glab mr view 42 -R example/project", mrOutput)).toBeUndefined();
  });

  it("gives title only when the command shaped its JSON", () => {
    const command = `${MR_COMMAND} --jq .state`;
    expect(settled(command, mrOutput, 0)).toEqual({
      view: "glab.mr.view",
      subject: "!42",
      chips: [],
    });
    expect(parseCommandView(command, mrOutput)).toBeUndefined();
  });

  it.each([
    ["truncated", mrOutput.slice(0, Math.floor(mrOutput.length / 2))],
    ["not JSON", "merge request !42 is open"],
    ["the wrong shape", JSON.stringify({ iid: "forty-two", title: 1 })],
    ["a JSON array", "[]"],
    ["empty", ""],
  ])("gives title only when the output is %s", (_case, output) => {
    expect(settled(MR_COMMAND, output, 0)).toEqual({
      view: "glab.mr.view",
      subject: "!42",
      chips: [],
    });
    expect(parseCommandView(MR_COMMAND, output)).toBeUndefined();
  });

  it("gives title only when there is no output", () => {
    expect(settled(MR_COMMAND, undefined, 0)).toEqual({
      view: "glab.mr.view",
      subject: "!42",
      chips: [],
    });
  });

  it("decodes output of exactly 256 KiB and skips one byte more", () => {
    const atCap = mrOutput + " ".repeat(MAX_PARSED_OUTPUT_BYTES - utf8Bytes(mrOutput));
    expect(utf8Bytes(atCap)).toBe(MAX_PARSED_OUTPUT_BYTES);
    expect(settled(MR_COMMAND, atCap, 0)?.chips.length).toBeGreaterThan(0);
    expect(parseCommandView(MR_COMMAND, atCap)?.view).toBe("glab.mr.view");

    const overCap = `${atCap} `;
    expect(settled(MR_COMMAND, overCap, 0)?.chips).toEqual([]);
    expect(parseCommandView(MR_COMMAND, overCap)).toBeUndefined();
  });

  it("measures the output cap in UTF-8 bytes, not characters", () => {
    const base = JSON.stringify({ ...mrFixture, title: "" });
    const multiByteTitle = "é".repeat((MAX_PARSED_OUTPUT_BYTES - base.length) / 2 + 8);
    const output = JSON.stringify({ ...mrFixture, title: multiByteTitle });
    expect(output.length).toBeLessThan(MAX_PARSED_OUTPUT_BYTES);
    expect(utf8Bytes(output)).toBeGreaterThan(MAX_PARSED_OUTPUT_BYTES);
    expect(settled(MR_COMMAND, output, 0)?.chips).toEqual([]);
    expect(parseCommandView(MR_COMMAND, output)).toBeUndefined();
  });

  it("treats an absent exit code as success", () => {
    expect(settled(MR_COMMAND, mrOutput)?.chips.length).toBeGreaterThan(0);
  });

  it("gives title only while the command runs, even with partial output", () => {
    for (const output of [undefined, mrOutput]) {
      expect(
        summarizeCommandExecution({
          command: MR_COMMAND,
          output,
          exitCode: undefined,
          running: true,
        }),
      ).toEqual({ view: "glab.mr.view", subject: "!42", chips: [] });
    }
  });
});

describe("failed commands", () => {
  const DIGEST_COMMAND = "dp pair digest example-pair --json";

  it("gives one error chip carrying the JSON error message", () => {
    const summary = settled(DIGEST_COMMAND, digestErrorOutput, 6);
    const message: string = digestErrorFixture.msg;
    expect(message.length).toBeGreaterThan(40);
    expect(summary).toEqual({
      view: "dp.pair.digest",
      subject: "example-pair",
      chips: [{ fact: "error", value: `${message.slice(0, 39)}…`, tone: "error" }],
    });
  });

  it.each([
    ["message", JSON.stringify({ message: "boom" })],
    ["error string", JSON.stringify({ error: "boom" })],
    ["error object", JSON.stringify({ error: { message: "boom" } })],
  ])("reads the error from a %s field", (_field, output) => {
    expect(settled(DIGEST_COMMAND, output, 1)?.chips).toEqual([
      { fact: "error", value: "boom", tone: "error" },
    ]);
  });

  it.each([
    ["plain text", "claude is not on PATH"],
    ["JSON without an error message", JSON.stringify({ ok: false, code: "tool_missing" })],
    ["successful-looking JSON", fixtureText("dp-pair-digest.json")],
    ["an empty error message", JSON.stringify({ msg: "  " })],
    ["no output", undefined],
  ])("gives no chips for %s", (_case, output) => {
    expect(settled(DIGEST_COMMAND, output, 6)).toEqual({
      view: "dp.pair.digest",
      subject: "example-pair",
      chips: [],
    });
  });

  it("does not decode the view of a failed command", () => {
    expect(settled(MR_COMMAND, mrOutput, 1)?.chips).toEqual([]);
  });

  it.each([
    ["dp pair digest example-pair", "dp.pair.digest", "example-pair"],
    [`${DIGEST_COMMAND} --jq .msg`, "dp.pair.digest", "example-pair"],
    ["recall turns q --format jsonl", "recall.turns", "q"],
    ["mcp-gateway call get-pipeline-jobs --all", "mcp-gateway.call", "get-pipeline-jobs"],
    [
      "mcp-gateway call get-pipeline-jobs -a result_query=msg",
      "mcp-gateway.call",
      "get-pipeline-jobs",
    ],
  ])("keeps only the title for errors from %s", (command, view, subject) => {
    expect(settled(command, digestErrorOutput, 6)).toEqual({ view, subject, chips: [] });
  });

  it("reads a JSON error from an unshaped gateway call with its default format", () => {
    expect(settled("mcp-gateway call get-pipeline-jobs", '{"error":"Unavailable"}', 1)).toEqual({
      view: "mcp-gateway.call",
      subject: "get-pipeline-jobs",
      chips: [{ fact: "error", value: "Unavailable", tone: "error" }],
    });
  });
});

describe("summary budget", () => {
  const encodedBytes = (value: unknown) => utf8Bytes(JSON.stringify(value));

  const expectWithinBudget = (summary: unknown) => {
    expect(summary).toBeDefined();
    expect(encodedBytes(summary)).toBeLessThanOrEqual(MAX_COMMAND_SUMMARY_BYTES);
    expect(Option.isSome(decodeSummary(summary))).toBe(true);
  };

  it("is 300 bytes", () => {
    expect(MAX_COMMAND_SUMMARY_BYTES).toBe(300);
  });

  it("truncates a long subject and long chip values to fit", () => {
    const branch = "b".repeat(500);
    const output = JSON.stringify({
      ...mrFixture,
      state: "s".repeat(500),
      draft: true,
      head_pipeline: { ...mrFixture.head_pipeline, status: "p".repeat(500) },
    });
    const summary = settled(`glab mr view ${branch} -F json`, output, 0);
    expectWithinBudget(summary);
    expect(summary?.subject?.endsWith("…")).toBe(true);
    expect(summary?.subject?.startsWith("bbbb")).toBe(true);
    expect(summary?.chips[0]?.value?.endsWith("…")).toBe(true);
  });

  it("keeps multi-byte text within the byte budget without splitting a character", () => {
    const branch = "🚀".repeat(200);
    const output = JSON.stringify({
      ...mrFixture,
      state: "é".repeat(200),
      draft: true,
      head_pipeline: { ...mrFixture.head_pipeline, status: "🚀".repeat(200) },
    });
    const summary = settled(`glab mr view ${branch} -F json`, output, 0);
    expectWithinBudget(summary);
    expect(summary?.subject?.isWellFormed()).toBe(true);
    for (const chip of summary?.chips ?? []) {
      expect(chip.value?.isWellFormed() ?? true).toBe(true);
    }
  });

  it("drops trailing chips before giving up the subject", () => {
    const branch = "é".repeat(500);
    const output = JSON.stringify({
      ...mrFixture,
      state: "é".repeat(20),
      draft: true,
      head_pipeline: { ...mrFixture.head_pipeline, status: "é".repeat(200) },
    });
    const summary = settled(`glab mr view ${branch} -F json`, output, 0);
    expectWithinBudget(summary);
    expect(summary?.subject?.length).toBe(80);
    expect(summary?.chips).toEqual([{ fact: "status", value: "é".repeat(20) }]);
  });

  it("keeps a running command's long subject within the budget", () => {
    const summary = summarizeCommandExecution({
      command: `dp pair digest ${"🚀".repeat(300)} --json`,
      output: undefined,
      exitCode: undefined,
      running: true,
    });
    expectWithinBudget(summary);
  });

  it("keeps a long error message within the budget", () => {
    const summary = settled(
      `dp pair digest ${"x".repeat(300)} --json`,
      JSON.stringify({ msg: "🚀".repeat(300) }),
      6,
    );
    expectWithinBudget(summary);
    expect(summary?.chips[0]?.fact).toBe("error");
  });
});
