import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { listLiveInitiatives } from "../pluginCards/dispatch/liveRegistry.ts";
import { createTranscriptJsonReader } from "../project/AgentSessionJson.ts";

export type InitiativeAttributionRule =
  | "pair-seat"
  | "registry-orchestrator"
  | "registry-worktree"
  | "pair-dir"
  | "initiative-dir";

export interface SessionTranscript {
  readonly sessionId: string;
  readonly transcriptPath: string;
}

export interface InitiativeAttribution {
  readonly slug: string;
  readonly rule: InitiativeAttributionRule;
}

const PairRole = Schema.Struct({
  session_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  previous: Schema.optionalKey(
    Schema.NullOr(Schema.Array(Schema.Struct({ session_id: Schema.String }))),
  ),
});

const PairRecord = Schema.Struct({
  initiative: Schema.NonEmptyString,
  dir: Schema.String,
  roles: Schema.Record(Schema.String, Schema.NullOr(PairRole)),
});

const decodePairRecord = Schema.decodeUnknownOption(Schema.fromJsonString(PairRecord));
const CWD_SCAN_BYTES = 64 * 1024;
const TRANSCRIPT_EXTENSION = ".jsonl";
const WINDOWS_VOLUME = /^(?:[a-z]:[/\\]|\\\\[^/\\]+[/\\][^/\\]+[/\\])/i;

function parseTranscriptPath(transcriptPath: string) {
  const parts = transcriptPath.replace(WINDOWS_VOLUME, "").split(/[/\\]/);
  const file = parts.at(-1) ?? "";
  if (!file.endsWith(TRANSCRIPT_EXTENSION) || file.length === TRANSCRIPT_EXTENSION.length) {
    return undefined;
  }
  if (parts.at(-2) === "subagents") {
    const parentSessionId = parts.at(-3);
    if (!parentSessionId || parentSessionId === "." || parentSessionId === ".." || !parts.at(-4)) {
      return undefined;
    }
    return { sessionId: parentSessionId, subagent: true };
  }
  return parts.at(-2)
    ? { sessionId: file.slice(0, -TRANSCRIPT_EXTENSION.length), subagent: false }
    : undefined;
}

export const sessionIdFromTranscriptPath = (transcriptPath: string): string | undefined =>
  parseTranscriptPath(transcriptPath)?.sessionId;

function relativeWithin(path: Path.Path, directory: string, target: string): string | undefined {
  const relative = path.relative(directory, target);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
    ? undefined
    : relative;
}

/** Resolved cwd of each transcript, valid while the file's mtime and size are unchanged. */
export type TranscriptCwdCache = Map<
  string,
  { readonly mtimeMs: number; readonly size: bigint; readonly cwd: string | undefined }
>;

const readTranscriptCwd = Effect.fn("UsageInitiativeAttribution.readTranscriptCwd")(
  function* (
    transcriptPath: string,
    normalize: (location: string) => Effect.Effect<string>,
    cache: TranscriptCwdCache | undefined,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.stat(transcriptPath);
    if (info.type !== "File" || info.size === 0n) return undefined;
    const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
    const cached = cache?.get(transcriptPath);
    if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === info.size) {
      return cached.cwd;
    }
    const file = yield* fs.open(transcriptPath, { flag: "r" });
    const bytes = new Uint8Array(Math.min(CWD_SCAN_BYTES, Number(info.size)));
    let offset = 0;
    while (offset < bytes.length) {
      const size = yield* file.read(bytes.subarray(offset));
      if (size === 0) break;
      offset += size;
    }

    let cwd: string | undefined;
    for (const line of new TextDecoder().decode(bytes.subarray(0, offset)).split("\n")) {
      if (!line.includes('"cwd"') && !line.includes("\\u")) continue;
      const reader = createTranscriptJsonReader(
        () => {},
        (keys) => keys.length === 0 || (keys.length === 1 && keys[0] === "cwd"),
        {
          maxDepth: Infinity,
          onTopLevelString: (key, value) => {
            if (key === "cwd") cwd ??= value;
          },
        },
      );
      reader.write(line);
      if (cwd !== undefined) break;
    }
    const resolved = cwd ? yield* normalize(cwd) : undefined;
    if (mtimeMs !== undefined)
      cache?.set(transcriptPath, { mtimeMs, size: info.size, cwd: resolved });
    return resolved;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => undefined),
);

export const attributeSessionsToInitiatives = Effect.fn(
  "UsageInitiativeAttribution.attributeSessionsToInitiatives",
)(function* (
  initiativesRoot: string,
  sessions: ReadonlyArray<SessionTranscript>,
  cwdCache?: TranscriptCwdCache,
): Effect.fn.Return<
  ReadonlyMap<string, InitiativeAttribution>,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const result = new Map<string, InitiativeAttribution>();
  if (sessions.length === 0) return result;

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(initiativesRoot).pipe(Effect.orElseSucceed(() => undefined));
  const normalize = (location: string) =>
    fs.realPath(location).pipe(Effect.orElseSucceed(() => location));
  const resolveRegistryPath = (location: string) =>
    fs.realPath(location).pipe(
      Effect.map((resolved) =>
        root !== undefined && relativeWithin(path, root, resolved) ? resolved : undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );

  const readRegistryDirectory = (location: string) =>
    resolveRegistryPath(location).pipe(
      Effect.flatMap((resolved) =>
        resolved === undefined ? Effect.succeed([]) : fs.readDirectory(resolved),
      ),
      Effect.orElseSucceed(() => []),
    );
  const readRegistryFile = Effect.fn("UsageInitiativeAttribution.readRegistryFile")(function* (
    location: string,
  ) {
    const resolved = yield* resolveRegistryPath(location);
    if (resolved === undefined) return "";
    const info = yield* fs.stat(resolved);
    return info.type === "File" ? yield* fs.readFileString(resolved) : "";
  });

  // Keep the dispatch decoder while applying the same resolved-path boundary to both registries.
  const registryFs = FileSystem.FileSystem.of({
    ...fs,
    readDirectory: readRegistryDirectory,
    readFileString: readRegistryFile,
  });

  const seats = new Map<string, string>();
  const pairDirs: Array<{ slug: string; directory: string }> = [];
  const pairs = path.join(initiativesRoot, ".pairs");
  for (const name of (yield* readRegistryDirectory(pairs)).toSorted()) {
    const pair = yield* readRegistryFile(path.join(pairs, name, "record.json")).pipe(
      Effect.map(decodePairRecord),
      Effect.orElseSucceed(Option.none),
    );
    if (Option.isNone(pair)) continue;
    const { initiative: slug, dir, roles } = pair.value;
    if (dir) pairDirs.push({ slug, directory: yield* normalize(dir) });
    for (const role of Object.values(roles)) {
      if (!role) continue;
      for (const { session_id } of [role, ...(role.previous ?? [])]) {
        if (session_id && !seats.has(session_id)) seats.set(session_id, slug);
      }
    }
  }

  const orchestrators = new Map<string, string>();
  const worktrees: Array<{ slug: string; directory: string; started: number }> = [];
  const live = yield* listLiveInitiatives(initiativesRoot).pipe(
    Effect.provideService(FileSystem.FileSystem, registryFs),
  );
  for (const { slug, orchestratorSession, repos, started } of live) {
    if (!slug) continue;
    if (orchestratorSession && !orchestrators.has(orchestratorSession)) {
      orchestrators.set(orchestratorSession, slug);
    }
    const time = Date.parse(started);
    const startedAt = Number.isNaN(time) ? -Infinity : time;
    for (const repo of repos ?? []) {
      for (const worktree of repo.worktrees) {
        if (worktree)
          worktrees.push({ slug, directory: yield* normalize(worktree), started: startedAt });
      }
    }
  }
  worktrees.sort((a, b) => b.directory.length - a.directory.length || b.started - a.started);

  const transcripts = new Map<string, string | undefined>();
  for (const { sessionId, transcriptPath } of sessions) {
    const parsed = parseTranscriptPath(transcriptPath);
    const id = parsed?.subagent ? parsed.sessionId : sessionId;
    if (!id || transcripts.has(id)) continue;
    const parentPath = parsed?.subagent
      ? path.join(path.dirname(transcriptPath), "..", "..", `${id}${TRANSCRIPT_EXTENSION}`)
      : transcriptPath;
    transcripts.set(id, parsed === undefined ? undefined : parentPath);
  }

  const matches = yield* Effect.forEach(
    transcripts,
    ([id, transcriptPath]) =>
      Effect.gen(function* (): Effect.fn.Return<
        InitiativeAttribution | undefined,
        never,
        FileSystem.FileSystem
      > {
        const seat = seats.get(id);
        if (seat !== undefined) return { slug: seat, rule: "pair-seat" };
        const orchestrator = orchestrators.get(id);
        if (orchestrator !== undefined)
          return { slug: orchestrator, rule: "registry-orchestrator" };
        if (transcriptPath === undefined) return undefined;

        const cwd = yield* readTranscriptCwd(transcriptPath, normalize, cwdCache);
        if (cwd === undefined) return undefined;
        const containsCwd = ({ directory }: { directory: string }) =>
          relativeWithin(path, directory, cwd) !== undefined;
        const worktree = worktrees.find(containsCwd);
        if (worktree !== undefined) return { slug: worktree.slug, rule: "registry-worktree" };
        const pair = pairDirs.find(containsCwd);
        if (pair !== undefined) return { slug: pair.slug, rule: "pair-dir" };

        const relative = relativeWithin(path, root ?? initiativesRoot, cwd);
        const slug = relative?.split(path.sep, 1)[0];
        return slug && !slug.startsWith(".") ? { slug, rule: "initiative-dir" } : undefined;
      }).pipe(Effect.map((match) => [id, match] as const)),
    { concurrency: 16 },
  );
  for (const [id, match] of matches) {
    if (match !== undefined) result.set(id, match);
  }
  return result;
});
