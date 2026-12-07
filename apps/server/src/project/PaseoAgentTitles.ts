import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

// Paseo keeps one small JSON per agent; these bounds keep a huge or odd folder from slowing an import.
const MAX_AGENT_FILES = 5_000;
const MAX_AGENT_FILE_BYTES = 1_000_000;

const FORK_SUFFIX = /(?:\s*\(fork\))+\s*$/i;

/** Forking a session in Paseo or Claude Code appends " (fork)" to its title, once per fork. */
export const withoutForkSuffix = (title: string): string => title.replace(FORK_SUFFIX, "").trim();

const agentTitle = (contents: string): readonly [string, string] | undefined => {
  let agent: unknown;
  try {
    agent = JSON.parse(contents);
  } catch {
    return undefined;
  }
  if (typeof agent !== "object" || agent === null) return undefined;
  const { title, persistence } = agent as { title?: unknown; persistence?: unknown };
  const sessionId =
    typeof persistence === "object" && persistence !== null
      ? (persistence as { sessionId?: unknown }).sessionId
      : undefined;
  if (typeof title !== "string" || typeof sessionId !== "string") return undefined;
  const name = withoutForkSuffix(title);
  return name === "" || sessionId === "" ? undefined : [sessionId, name];
};

/**
 * The agent names Paseo gave its sessions, by the provider session id the transcript carries
 * (`persistence.sessionId`). Paseo's folder is `$PASEO_HOME` or `~/.paseo`; without one, the
 * map is empty.
 */
export const readPaseoAgentTitles = Effect.fn("PaseoAgentTitles.read")(
  function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environment = yield* HostProcess.Environment;
    const home =
      environment.PASEO_HOME?.trim() || path.join(yield* HostProcess.HomeDirectory, ".paseo");
    const agentsDir = path.join(home, "agents");
    const titles = new Map<string, string>();
    if (!(yield* fileSystem.exists(agentsDir))) return titles;
    const files: Array<string> = [];
    for (const workspace of yield* fileSystem.readDirectory(agentsDir)) {
      if (files.length >= MAX_AGENT_FILES) break;
      const workspaceDir = path.join(agentsDir, workspace);
      const entries = yield* fileSystem
        .readDirectory(workspaceDir)
        .pipe(Effect.orElseSucceed((): Array<string> => []));
      for (const entry of entries) {
        if (files.length >= MAX_AGENT_FILES) break;
        if (entry.endsWith(".json")) files.push(path.join(workspaceDir, entry));
      }
    }
    yield* Effect.forEach(
      files,
      (file) =>
        fileSystem.stat(file).pipe(
          Effect.flatMap((info) =>
            info.type === "File" && Number(info.size) <= MAX_AGENT_FILE_BYTES
              ? fileSystem.readFileString(file)
              : Effect.succeed(""),
          ),
          Effect.map((contents) => {
            const entry = agentTitle(contents);
            if (entry !== undefined) titles.set(entry[0], entry[1]);
          }),
          // Paseo rewrites these files while it runs; a file read mid-write is skipped.
          Effect.ignore,
        ),
      { concurrency: 16, discard: true },
    );
    return titles;
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Paseo's agent names could not be read; imports keep their own titles", {
      cause,
    }).pipe(Effect.as(new Map<string, string>())),
  ),
);
