import { assert, describe, it } from "@effect/vitest";

import { codexNativeMcpServers } from "./CodexNativeMcp.ts";

describe("codexNativeMcpServers", () => {
  it("reads config servers as T3 Code runs them and keeps the ones it can't turn off", () => {
    const servers = codexNativeMcpServers(
      {
        files: {
          command: "npx",
          args: ["files"],
          cwd: "/tools",
          env: { API_KEY: "key" },
          env_vars: ["GITHUB_TOKEN", "MISSING"],
        },
        docs: {
          url: "https://docs.example/mcp",
          bearer_token_env_var: "DOCS_TOKEN",
          http_headers: { "X-Team": "core" },
          env_http_headers: { "X-Org": "ORG_ID" },
        },
        "dotted.name": { command: "node" },
        off: { command: "node", enabled: false },
      },
      { GITHUB_TOKEN: "gh", DOCS_TOKEN: "token", ORG_ID: "org" },
    );

    assert.deepStrictEqual(servers, [
      {
        name: "files",
        transport: { type: "stdio", command: "npx", args: ["files"], cwd: "/tools" },
        environment: [
          { name: "GITHUB_TOKEN", value: "gh", sensitive: true },
          { name: "API_KEY", value: "key", sensitive: true },
        ],
      },
      {
        name: "docs",
        transport: {
          type: "http",
          url: "https://docs.example/mcp",
          headers: {
            "X-Team": "core",
            "X-Org": "${ORG_ID}",
            Authorization: "Bearer ${DOCS_TOKEN}",
          },
        },
        environment: [
          { name: "ORG_ID", value: "org", sensitive: true },
          { name: "DOCS_TOKEN", value: "token", sensitive: true },
        ],
      },
      {
        name: "dotted.name",
        unsupported: "Its name has a dot, which Codex can't turn off per thread.",
      },
    ]);
  });
});
