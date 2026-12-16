import {
  PonytailLevel,
  type PonytailBand as PonytailBandSnapshot,
  type PonytailBandInput,
} from "@t3tools/contracts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { parseClaudeLine } from "../provider/Drivers/claudeUsage.ts";
import * as UsageService from "../usage/UsageService.ts";
import {
  DEFINITION_PATH_ENV,
  DEFINITION_PATHS,
  EMPTY_REUSE_TALLY,
  GREP_DEFINITIONS,
  parseDefinitions,
  reusePercent,
  tallyEdit,
} from "./reuse.ts";

const CLAUDE_DRIVER = "claudeAgent";
const isLevel = Schema.is(PonytailLevel);

const HIDDEN: PonytailBandSnapshot = {
  shown: false,
  level: "off",
  costUsd: null,
  lastTurnCostUsd: null,
  tokens: 0,
  turns: 0,
  agentMs: 0,
  reused: 0,
  created: 0,
  reusePercent: null,
};

export class PonytailBand extends Context.Service<
  PonytailBand,
  { readonly read: (input: PonytailBandInput) => Effect.Effect<PonytailBandSnapshot> }
>()("t3/ponytail/PonytailBand") {}

interface Edit {
  readonly file: string;
  readonly before: string;
  readonly after: string;
}

/** The edits and API usage a Claude Code transcript records, the inputs of ponytail's band. */
export function readTranscript(text: string) {
  const usage = new Map<string, UsageRecord>();
  const edits: Edit[] = [];
  let cwd: string | null = null;
  for (const line of text.split("\n")) {
    if (line.length === 0) continue;
    for (const record of parseClaudeLine(line)) {
      // A message repeats its usage per content block; count it once, at its largest.
      const key = record.dedupeKey ?? `${usage.size}`;
      const seen = usage.get(key);
      usage.set(
        key,
        seen === undefined
          ? record
          : {
              ...record,
              totals: {
                uncachedInputTokens: Math.max(
                  seen.totals.uncachedInputTokens,
                  record.totals.uncachedInputTokens,
                ),
                cachedInputTokens: Math.max(
                  seen.totals.cachedInputTokens,
                  record.totals.cachedInputTokens,
                ),
                cacheCreationTokens: Math.max(
                  seen.totals.cacheCreationTokens,
                  record.totals.cacheCreationTokens,
                ),
                outputTokens: Math.max(seen.totals.outputTokens, record.totals.outputTokens),
                reasoningTokens: Math.max(
                  seen.totals.reasoningTokens,
                  record.totals.reasoningTokens,
                ),
              },
            },
      );
    }
    if (!line.includes('"toolUseResult"')) continue;
    let entry: { cwd?: unknown; toolUseResult?: Record<string, unknown> };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry.cwd === "string") cwd = entry.cwd;
    const result = entry.toolUseResult;
    if (typeof result !== "object" || result === null || typeof result.filePath !== "string") {
      continue;
    }
    // Edit records the replaced snippet; Write records the whole file before and after.
    if (typeof result.oldString === "string" && typeof result.newString === "string") {
      edits.push({ file: result.filePath, before: result.oldString, after: result.newString });
    } else if (
      typeof result.content === "string" &&
      (result.type === "create" || result.type === "update")
    ) {
      const before = typeof result.originalFile === "string" ? result.originalFile : "";
      edits.push({ file: result.filePath, before, after: result.content });
    }
  }
  return { records: [...usage.values()], edits, cwd };
}

const inProject = (file: string, root: string) => {
  const f = file.replace(/\\/g, "/").toLowerCase();
  const r = root.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return f === r || f.startsWith(`${r}/`);
};

const tokensOf = (record: UsageRecord) =>
  record.totals.uncachedInputTokens +
  record.totals.cachedInputTokens +
  record.totals.cacheCreationTokens +
  record.totals.outputTokens;

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const usage = yield* UsageService.UsageService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const transcriptPaths = new Map<string, string>();

  const readText = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => null));

  // Claude Code names the folder after the session's cwd, which /cd and worktrees change; search them all.
  const findTranscript = Effect.fn("PonytailBand.findTranscript")(function* (
    home: string,
    session: string,
  ) {
    const known = transcriptPaths.get(session);
    if (known !== undefined) return known;
    const projects = path.join(home, "projects");
    const folders = yield* fs.readDirectory(projects).pipe(Effect.orElseSucceed(() => []));
    for (const folder of folders) {
      const file = path.join(projects, folder, `${session}.jsonl`);
      if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) {
        transcriptPaths.set(session, file);
        return file;
      }
    }
    return null;
  });

  const knownDefinitions = Effect.fn("PonytailBand.knownDefinitions")(function* (cwd: string) {
    const output = yield* runner
      .run({
        command: "git",
        args: ["grep", "-I", "--untracked", "-nE", GREP_DEFINITIONS, "--", ...DEFINITION_PATHS],
        cwd,
        env: { ...process.env, ...DEFINITION_PATH_ENV },
        timeout: Duration.seconds(20),
        outputMode: "truncate",
      })
      .pipe(Effect.orElseSucceed(() => null));
    return parseDefinitions(output?.stdout ?? "");
  });

  const read = Effect.fn("PonytailBand.read")(function* (input: PonytailBandInput) {
    const home = yield* resolveClaudeHomePath({ homePath: "" }, process.env).pipe(
      Effect.provideService(Path.Path, path),
    );
    const installed = yield* readText(path.join(home, "plugins", "installed_plugins.json"));
    if (installed === null || !installed.includes('"ponytail@')) return HIDDEN;
    // `/ponytail band off` hides ponytail's own band; it hides this one too.
    if ((yield* readText(path.join(home, ".ponytail-band")))?.trim() === "off") return HIDDEN;
    const flag = (yield* readText(path.join(home, ".ponytail-active")))?.trim() ?? "off";
    const level = isLevel(flag) ? flag : "off";

    const projection = yield* projections
      .getThreadProjection(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (projection === null) return { ...HIDDEN, shown: true, level };
    const claudeThreads = new Set(
      projection.providerThreads
        .filter((thread) => thread.driver === CLAUDE_DRIVER)
        .map((thread) => thread.id),
    );
    const turns = projection.providerTurns
      .filter((turn) => claudeThreads.has(turn.providerThreadId) && turn.completedAt !== null)
      .toSorted(
        (a, b) => DateTime.toEpochMillis(a.completedAt!) - DateTime.toEpochMillis(b.completedAt!),
      );
    const sessions = new Set(
      [
        ...projection.providerThreads
          .filter((thread) => claudeThreads.has(thread.id))
          .map((thread) => thread.nativeThreadRef?.nativeId),
        ...turns.map((turn) => turn.nativeThreadRef?.nativeId),
      ].filter((id): id is string => typeof id === "string"),
    );

    const records: UsageRecord[] = [];
    const edits: Edit[] = [];
    let cwd: string | null = null;
    for (const session of sessions) {
      const file = yield* findTranscript(home, session);
      const text = file === null ? null : yield* readText(file);
      if (text === null) continue;
      const transcript = readTranscript(text);
      records.push(...transcript.records);
      edits.push(...transcript.edits);
      cwd = transcript.cwd ?? cwd;
    }

    // shortcut: ponytail snapshots definitions at session start; this reads them now and drops the
    // ones the session created, so a definition the session removed no longer counts as reuse.
    let tally = EMPTY_REUSE_TALLY;
    if (cwd !== null) {
      const root = cwd;
      const projectEdits = edits.filter((edit) => inProject(edit.file, root));
      const known = yield* knownDefinitions(root);
      const created = projectEdits.reduce(
        (next, edit) => tallyEdit(next, edit, known),
        EMPTY_REUSE_TALLY,
      ).created;
      for (const name of created) known.delete(name);
      tally = projectEdits.reduce((next, edit) => tallyEdit(next, edit, known), EMPTY_REUSE_TALLY);
    }

    const costs = yield* usage.priceRecords(records);
    const lastTurn = turns.at(-1);
    const lastStartMs = lastTurn?.startedAt ? DateTime.toEpochMillis(lastTurn.startedAt) : null;
    const sum = (values: ReadonlyArray<number | null>) =>
      values.some((value) => value !== null)
        ? values.reduce<number>((total, value) => total + (value ?? 0), 0)
        : null;

    return {
      shown: true,
      level,
      costUsd: sum(costs),
      lastTurnCostUsd:
        lastStartMs === null
          ? null
          : sum(costs.filter((_, index) => records[index]!.timestampMs >= lastStartMs)),
      tokens: records.reduce((total, record) => total + tokensOf(record), 0),
      turns: turns.length,
      agentMs: turns.reduce(
        (total, turn) =>
          turn.startedAt && turn.completedAt
            ? total +
              Math.max(
                0,
                DateTime.toEpochMillis(turn.completedAt) - DateTime.toEpochMillis(turn.startedAt),
              )
            : total,
        0,
      ),
      reused: tally.reused.size,
      created: tally.created.size,
      reusePercent: reusePercent(tally) ?? null,
    } satisfies PonytailBandSnapshot;
  });

  return PonytailBand.of({ read });
});

export const layer = Layer.effect(PonytailBand, make);
