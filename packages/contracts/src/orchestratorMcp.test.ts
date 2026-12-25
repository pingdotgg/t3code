import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  ORCHESTRATOR_MCP_PROMPT_MAX_BYTES,
  OrchestratorMcpThreadSendInput,
  utf8ByteLength,
} from "./orchestratorMcp.ts";
import { ThreadId } from "./baseSchemas.ts";

const decodeSend = Schema.decodeUnknownExit(OrchestratorMcpThreadSendInput);

const send = (message: string) => ({
  threadId: ThreadId.make("thread-1"),
  message,
});

describe("OrchestratorMcpThreadSendInput message size guard", () => {
  it("counts UTF-8 bytes", () => {
    expect(utf8ByteLength("abc")).toBe(3);
    expect(utf8ByteLength("é")).toBe(2);
    expect(utf8ByteLength("😀")).toBe(4);
    expect(utf8ByteLength("\uE127")).toBe(3);
  });

  it("accepts a message at the byte limit", () => {
    const exit = decodeSend(send("a".repeat(ORCHESTRATOR_MCP_PROMPT_MAX_BYTES)));
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it("rejects a message over the byte limit", () => {
    const exit = decodeSend(send("a".repeat(ORCHESTRATOR_MCP_PROMPT_MAX_BYTES + 1)));
    expect(Exit.isFailure(exit)).toBe(true);
  });

  it("rejects the 111k private-use filler that tokenized to ~333k tokens", () => {
    const exit = decodeSend(send("\uE127".repeat(111_220)));
    expect(Exit.isFailure(exit)).toBe(true);
    const failure = Exit.isFailure(exit) ? String(exit.cause) : "";
    expect(failure).toContain("too large");
  });

  it("rejects oversized Unicode text by bytes, not code units", () => {
    const exit = decodeSend(send("😀".repeat(16_001)));
    expect(Exit.isFailure(exit)).toBe(true);
  });
});
