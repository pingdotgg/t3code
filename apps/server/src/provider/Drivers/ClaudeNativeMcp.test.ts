import { assert, describe, it } from "@effect/vitest";

import { claudeNativeMcpServers } from "./ClaudeNativeMcp.ts";

describe("claudeNativeMcpServers", () => {
  it("reads user servers as T3 Code runs them and lists what stays with Claude", () => {
    const servers = claudeNativeMcpServers(
      {
        mcpServers: {
          files: { command: "npx", args: ["-y", "files"], env: { API_KEY: "key" } },
          docs: {
            type: "http",
            url: "https://docs.example/mcp",
            headers: { Authorization: "Bearer ${DOCS_TOKEN:-none}" },
          },
          expands: { command: "${HOME}/bin/server" },
          stream: { type: "sse", url: "https://sse.example" },
          helper: { type: "http", url: "https://helper.example", headersHelper: "token.sh" },
        },
        projects: { "/repo": { mcpServers: { local: { command: "x" } } } },
      },
      { DOCS_TOKEN: "secret" },
    );

    assert.deepStrictEqual(servers, [
      {
        name: "files",
        transport: { type: "stdio", command: "npx", args: ["-y", "files"] },
        environment: [{ name: "API_KEY", value: "key", sensitive: true }],
      },
      {
        name: "docs",
        transport: {
          type: "http",
          url: "https://docs.example/mcp",
          headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
        },
        environment: [{ name: "DOCS_TOKEN", value: "secret", sensitive: true }],
      },
      {
        name: "expands",
        unsupported: "It reads ${VAR} placeholders that only Claude Code expands.",
      },
      { name: "stream", unsupported: "T3 Code can't relay SSE servers yet." },
      { name: "helper", unsupported: "Its headers come from a helper command." },
      {
        name: "local",
        unsupported:
          "It is registered for one project, so T3 Code doesn't import it. Claude sessions in T3 Code no longer load it.",
      },
    ]);
  });
});
