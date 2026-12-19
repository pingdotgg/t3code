// The SDK registers custom subagents only from the project folder and the inline `agents` option.
import type { AgentDefinition } from "@cursor/sdk";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const SUBAGENT_EXTENSIONS = new Set([".md", ".mdc", ".markdown"]);

function unquote(value: string): string {
  return value.length >= 2 && /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
}

/** Mirrors the SDK's project loader: flat `key: value` frontmatter and a non-empty body. */
function parseCursorSubagent(
  fileName: string,
  extension: string,
  contents: string,
): { readonly name: string; readonly definition: AgentDefinition } | undefined {
  const match = FRONTMATTER_PATTERN.exec(contents);
  if (!match) return undefined;
  const prompt = contents.slice(match[0].length).trim();
  if (prompt.length === 0) return undefined;
  const fields = new Map<string, string>();
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator === -1 || line.trimStart().startsWith("#")) continue;
    fields.set(
      line.slice(0, separator).trim().toLowerCase(),
      unquote(line.slice(separator + 1).trim()),
    );
  }
  const name = fields.get("name") || fileName.slice(0, -extension.length).replace(/[\s_]+/g, "-");
  return { name, definition: { description: fields.get("description") ?? "", prompt } };
}

/** Subagents in the user's `~/.cursor/agents` folder, keyed by name. */
export const cursorUserSubagents = Effect.fn("cursorUserSubagents")(function* (
  environment: NodeJS.ProcessEnv = process.env,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const userHome =
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    (yield* HostProcess.HomeDirectory);
  const directory = path.join(userHome, ".cursor", "agents");
  const entries = yield* fileSystem.readDirectory(directory).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([]),
    ),
  );
  const agents = new Map<string, AgentDefinition>();
  for (const entry of entries.toSorted()) {
    const extension = path.extname(entry).toLowerCase();
    if (!SUBAGENT_EXTENSIONS.has(extension)) continue;
    const contents = yield* fileSystem
      .readFileString(path.join(directory, entry))
      .pipe(Effect.orElseSucceed(() => undefined));
    const subagent =
      contents === undefined ? undefined : parseCursorSubagent(entry, extension, contents);
    if (subagent !== undefined && !agents.has(subagent.name)) {
      agents.set(subagent.name, subagent.definition);
    }
  }
  return Object.fromEntries(agents);
});
