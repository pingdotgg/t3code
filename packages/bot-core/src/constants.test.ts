import { describe, expect, it } from "vite-plus/test";

import {
  BOT_CREDENTIAL_FILE_MODE,
  BOT_MCP_ENDPOINT_PATH,
  BOT_MCP_MAX_CONNECTIONS,
  BOT_MEMORY_FACT_MAX_CHARS,
  BOT_MEMORY_PROMPT_BUDGET_BYTES,
  BOT_MEMORY_REVIEW_QUIET_SECONDS,
  BOT_MEMORY_REVIEW_QUIET_TURNS,
  BOT_MEMORY_REVIEW_TURN_THRESHOLD,
  BOT_SIGN_IN_CARD_TTL_MS,
  BOT_WORKSPACE_DIR_MODE,
} from "./constants.ts";

describe("bot platform constants", () => {
  it("fixes the v1 memory budget and review cadence", () => {
    expect(BOT_MEMORY_PROMPT_BUDGET_BYTES).toBe(8192);
    expect(BOT_MEMORY_FACT_MAX_CHARS).toBe(500);
    expect(BOT_MEMORY_REVIEW_TURN_THRESHOLD).toBe(10);
    expect(BOT_MEMORY_REVIEW_QUIET_TURNS).toBe(3);
    expect(BOT_MEMORY_REVIEW_QUIET_SECONDS).toBe(120);
  });

  it("fixes the v1 MCP limits and endpoint", () => {
    expect(BOT_MCP_MAX_CONNECTIONS).toBe(20);
    expect(BOT_MCP_ENDPOINT_PATH).toBe("/bot/mcp");
    expect(BOT_SIGN_IN_CARD_TTL_MS).toBe(10 * 60 * 1000);
  });

  it("keeps bot-owned files private to the user", () => {
    expect(BOT_WORKSPACE_DIR_MODE).toBe(0o700);
    expect(BOT_CREDENTIAL_FILE_MODE).toBe(0o600);
  });
});
