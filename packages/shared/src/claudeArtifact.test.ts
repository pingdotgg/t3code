import { describe, expect, it } from "vite-plus/test";

import { claudeArtifactChange } from "./claudeArtifact.ts";

const url = "https://claude.ai/artifact/A1";
const builtIn = { url, artifact_id: "id-1", title: "Report" };
const mcp = (result: object) => ({
  content: [{ type: "text", text: JSON.stringify(result) }],
});
const server = mcp({ url, slug: "id-2", title: "Report" });
const published = (artifactId: string) => ({
  kind: "published",
  url,
  artifactId,
  title: "Report",
});
const tool = (name: string) => `mcp__claude-artifacts__${name}`;

describe("claudeArtifactChange", () => {
  it.each<[string, string, unknown, unknown, unknown, string?]>([
    ["a built-in publish", "Artifact", { file_path: "a.html" }, builtIn, published("id-1")],
    [
      "a built-in files publish",
      "Artifact",
      { action: "publish", files: [] },
      builtIn,
      published("id-1"),
    ],
    ["a built-in read", "Artifact", { action: "read" }, builtIn, null],
    ["publish_files", tool("publish_files"), {}, server, published("id-2")],
    ["publish_version", tool("publish_version"), {}, server, published("id-2")],
    ["edit_version", tool("edit_version"), {}, server, published("id-2")],
    ["create_from_type", tool("create_from_type"), {}, server, published("id-2")],
    [
      "the text Claude Code flattens to a string",
      tool("publish_files"),
      {},
      { content: JSON.stringify({ url, slug: "id-2", title: "Report" }) },
      published("id-2"),
    ],
    ["get_artifact", tool("get_artifact"), {}, server, null],
    ["an error result", tool("publish_files"), {}, { ...server, isError: true }, null],
    ["a failed item", tool("publish_files"), {}, server, null, "failed"],
    [
      "a lookalike host",
      tool("publish_files"),
      {},
      mcp({ url: "https://claude.ai.evil.com/artifact/A1", slug: "id-2", title: "Report" }),
      null,
    ],
    [
      "a plain http URL",
      tool("publish_files"),
      {},
      mcp({ url: "http://claude.ai/artifact/A1", slug: "id-2", title: "Report" }),
      null,
    ],
    ["text that is not JSON", tool("publish_files"), {}, `Published ${url}`, null],
    ["a missing title", tool("publish_files"), {}, mcp({ url, slug: "id-2" }), null],
    ["a blank title", tool("publish_files"), {}, mcp({ url, slug: "id-2", title: " " }), null],
    [
      "a delete",
      tool("delete_artifact"),
      { slug: "id-2" },
      undefined,
      { kind: "deleted", artifactId: "id-2" },
    ],
    ["a delete by link", tool("delete_artifact"), { slug: url }, undefined, null],
  ])("reads %s", (_, toolName, input, output, expected, status = "completed") => {
    expect(claudeArtifactChange({ toolName, status, input, output })).toEqual(expected);
  });
});
