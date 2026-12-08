import type { McpServerConfig } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { configOf, draftOf, draftProblem } from "./mcpServerForm.logic";

const saved: McpServerConfig = {
  enabled: false,
  transport: {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
    oauth: { clientId: "t3" },
  },
};

describe("MCP server form", () => {
  it("keeps a saved secret, moves it on a rename, and keeps what the form doesn't edit", () => {
    const draft = draftOf("tracker", saved.transport);
    expect(configOf(draft, saved)).toEqual(saved);

    const renamed = {
      ...draft,
      variables: draft.variables.map((variable) => ({ ...variable, name: "X-Api-Key" })),
    };
    expect(configOf(renamed, saved).transport).toMatchObject({
      headers: [
        {
          name: "X-Api-Key",
          valueRedacted: true,
          storedAs: { server: "tracker", variable: "Authorization" },
        },
      ],
    });
  });

  it("keeps arguments exactly unless they're edited", () => {
    const args = ["--label", "", "two\nlines"];
    const draft = draftOf("notes", { type: "stdio", command: "notes-mcp", args, env: [] });
    expect(configOf(draft).transport).toMatchObject({ args });
    expect(configOf({ ...draft, args: "--label\nnew" }).transport).toMatchObject({
      args: ["--label", "new"],
    });
  });

  it("saves a registered OAuth client, keeping its saved secret", () => {
    const withClient: McpServerConfig = {
      enabled: true,
      transport: {
        type: "http",
        url: "https://gmailmcp.googleapis.com/mcp/v1",
        headers: [],
        oauth: {
          clientId: "1234.apps.googleusercontent.com",
          callbackPort: 3118,
          clientSecret: { value: "", sensitive: true, valueRedacted: true },
        },
      },
    };
    expect(configOf(draftOf("gmail", withClient.transport), withClient)).toEqual(withClient);
    const cleared = draftOf("gmail", withClient.transport);
    expect(
      configOf({ ...cleared, oauth: { ...cleared.oauth, callbackPort: "" } }).transport,
    ).toMatchObject({
      oauth: {
        clientId: "1234.apps.googleusercontent.com",
        clientSecret: { value: "", sensitive: true, valueRedacted: true },
      },
    });
    expect(
      configOf({ ...cleared, oauth: { ...cleared.oauth, callbackPort: "" } }).transport,
    ).not.toHaveProperty("oauth.callbackPort");
    expect(
      configOf({ ...cleared, oauth: { ...cleared.oauth, manual: false } }).transport,
    ).not.toHaveProperty("oauth");
  });

  it("validates the optional OAuth callback port", () => {
    const base = draftOf("slack", {
      type: "http",
      url: "https://mcp.slack.com/mcp",
      headers: [],
      oauth: { clientId: "1601185624273.8899143856786", callbackPort: 3118 },
    });
    expect(draftProblem(base, new Set())).toBeUndefined();
    expect(
      draftProblem({ ...base, oauth: { ...base.oauth, callbackPort: "" } }, new Set()),
    ).toBeUndefined();
    for (const invalid of ["80", "1023", "65536", "abc", "3118.5"]) {
      expect(
        draftProblem({ ...base, oauth: { ...base.oauth, callbackPort: invalid } }, new Set()),
      ).toMatchObject({ field: "callbackPort", reason: "invalid" });
    }
  });

  it("asks for a value an import left behind", () => {
    const draft = draftOf("tracker", {
      type: "http",
      url: "https://tracker.example/mcp",
      headers: [{ name: "Authorization", value: "", sensitive: true }],
    });
    expect(draftProblem(draft, new Set())).toMatchObject({ field: "variable", reason: "value" });
  });

  it("accepts a URL that comes from an environment variable", () => {
    const draft = draftOf("tracker", {
      type: "http",
      url: "${MCP_URL:-https://tracker.example/mcp}",
      headers: [],
    });
    expect(draftProblem(draft, new Set())).toBeUndefined();
    expect(
      draftProblem({ ...draft, url: "https://mcp.${MCP_DOMAIN}:${MCP_PORT}/mcp" }, new Set()),
    ).toBeUndefined();
    expect(
      draftProblem({ ...draft, url: "https://mcp.1${MCP_DOMAIN}:8${MCP_PORT}/mcp" }, new Set()),
    ).toBeUndefined();
    expect(
      draftProblem({ ...draft, url: "tracker.example/mcp?token=${MCP_TOKEN}" }, new Set()),
    ).toMatchObject({ field: "url", reason: "invalid" });
  });
});
