import * as Predicate from "effect/Predicate";

import { readToolResult } from "./toolOutput.ts";

export type ClaudeArtifactChange =
  | { kind: "published"; url: string; artifactId: string; title: string }
  | { kind: "deleted"; artifactId: string };

const BUILT_IN_TOOL_NAME = "Artifact";
const DELETE_TOOL_NAME = "mcp__claude-artifacts__delete_artifact";
const PUBLISH_TOOL_NAMES: ReadonlySet<string> = new Set([
  "mcp__claude-artifacts__publish_files",
  "mcp__claude-artifacts__publish_version",
  "mcp__claude-artifacts__edit_version",
  "mcp__claude-artifacts__create_from_type",
]);
export const CLAUDE_ARTIFACT_TOOL_NAMES = [
  BUILT_IN_TOOL_NAME,
  DELETE_TOOL_NAME,
  ...PUBLISH_TOOL_NAMES,
] as const;
const DELETE_SLUG = /^[\w-]+$/;

function readText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readArtifactUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.host === "claude.ai" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function isBuiltInPublish(input: unknown): boolean {
  return (
    Predicate.isObject(input) && (typeof input.file_path === "string" || Array.isArray(input.files))
  );
}

export function claudeArtifactChange(item: {
  readonly toolName: string | null;
  readonly status: string;
  readonly input: unknown;
  readonly output?: unknown;
}): ClaudeArtifactChange | null {
  const { toolName, input } = item;
  if (toolName === null) return null;
  const builtIn = toolName === BUILT_IN_TOOL_NAME;
  const deletes = toolName === DELETE_TOOL_NAME;
  if (!builtIn && !deletes && !PUBLISH_TOOL_NAMES.has(toolName)) return null;
  if (item.status !== "completed" || (builtIn && !isBuiltInPublish(input))) return null;
  const { failed, data } = readToolResult(item.output);
  if (failed) return null;
  if (deletes) {
    const slug = Predicate.isObject(input) ? readText(input.slug) : "";
    return DELETE_SLUG.test(slug) ? { kind: "deleted", artifactId: slug } : null;
  }
  const url = readArtifactUrl(data?.url);
  const artifactId = readText(builtIn ? data?.artifact_id : data?.slug);
  const title = readText(data?.title);
  if (url === undefined || artifactId === "" || title === "") return null;
  return { kind: "published", url, artifactId, title };
}
