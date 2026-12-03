import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { BotId, BotProfile, BOT_MEMORY_NOTE_MAX_CHARS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as BotStore from "./BotStore.ts";
import { MemoryNotesService, layer as memoryNotesLayer } from "./MemoryNotesService.ts";

type MemoryNotesServiceApi = {
  readonly append: (input: {
    readonly botId: BotId;
    readonly text: string;
    readonly untrusted: boolean;
  }) => Effect.Effect<{ readonly date: string }, never>;
  readonly read: (input: {
    readonly botId: BotId;
    readonly days: number;
    readonly query?: string;
  }) => Effect.Effect<
    {
      readonly notes: ReadonlyArray<{ readonly date: string; readonly line: string }>;
      readonly truncated: boolean;
    },
    never
  >;
};

const decodeProfile = Schema.decodeUnknownSync(BotProfile);

const profile = (id: string): BotProfile =>
  decodeProfile({
    id,
    name: "Night Watch",
    enabled: true,
    projectId: "project-1",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    approvalMode: "auto-safe",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });

// One shared BotStore instance: the notes layer consumes it, and the test body
// writes bots through it, so appends always see them.
const layerFor = (baseDir: string) => {
  const botsLayer = BotStore.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
  );
  return memoryNotesLayer.pipe(
    Layer.provide(botsLayer),
    Layer.provideMerge(botsLayer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
  );
};

const withNotes = <A, E>(
  body: (
    notes: MemoryNotesServiceApi,
    ctx: {
      readonly store: {
        readonly write: (profile: BotProfile) => Effect.Effect<unknown, never, never>;
      };
      readonly fs: FileSystem.FileSystem;
      readonly path: Path.Path;
      readonly baseDir: string;
    },
  ) => Effect.Effect<
    A,
    E,
    MemoryNotesService | BotStore.BotStore | FileSystem.FileSystem | Path.Path | Scope.Scope
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-notes-" });
    return yield* Effect.gen(function* () {
      const notes = yield* MemoryNotesService;
      const store = yield* BotStore.BotStore;
      return yield* body(notes as never, { store: store as never, fs, path, baseDir });
    }).pipe(Effect.provide(layerFor(baseDir)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const botId = BotId.make("night-watch");

it.effect("append writes one line per note into today's UTC daily log", () =>
  withNotes((notes, { store, fs, path, baseDir }) =>
    Effect.gen(function* () {
      yield* store.write(profile(botId));
      const first = yield* notes.append({
        botId,
        text: " prefers concise answers ",
        untrusted: false,
      });
      const second = yield* notes.append({
        botId,
        text: "deploys freeze on Fridays",
        untrusted: false,
      });
      expect(first.date).toBe(second.date);
      const raw = yield* fs.readFileString(
        path.join(baseDir, "bots", botId, "memory", `${first.date}.md`),
      );
      const lines = raw.trimEnd().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/^- \d{2}:\d{2}Z prefers concise answers$/);
      expect(lines[1]).toMatch(/^- \d{2}:\d{2}Z deploys freeze on Fridays$/);
    }),
  ),
);

it.effect("untrusted notes carry the provenance tag in the stored line", () =>
  withNotes((notes, { store, fs, path, baseDir }) =>
    Effect.gen(function* () {
      yield* store.write(profile(botId));
      const { date } = yield* notes.append({ botId, text: "from a webhook", untrusted: true });
      const raw = yield* fs.readFileString(
        path.join(baseDir, "bots", botId, "memory", `${date}.md`),
      );
      expect(raw).toContain("[untrusted-input] from a webhook");
    }),
  ),
);

it.effect("blank and oversized notes are rejected before touching disk", () =>
  withNotes((notes, { store, fs, path, baseDir }) =>
    Effect.gen(function* () {
      yield* store.write(profile(botId));
      const blank = yield* notes
        .append({ botId, text: "   ", untrusted: false })
        .pipe(Effect.result);
      expect(blank._tag).toBe("Failure");
      const long = yield* notes
        .append({ botId, text: "x".repeat(BOT_MEMORY_NOTE_MAX_CHARS + 1), untrusted: false })
        .pipe(Effect.result);
      expect(long._tag).toBe("Failure");
      const stat = yield* fs.stat(path.join(baseDir, "bots", botId, "memory")).pipe(Effect.result);
      expect(stat._tag).toBe("Failure");
    }),
  ),
);

it.effect("read returns the notes and honors the query filter", () =>
  withNotes((notes, { store }) =>
    Effect.gen(function* () {
      yield* store.write(profile(botId));
      yield* notes.append({ botId, text: "alpha lesson", untrusted: false });
      yield* notes.append({ botId, text: "beta lesson", untrusted: false });
      const all = yield* notes.read({ botId, days: 7 });
      expect(all.truncated).toBe(false);
      expect(all.notes).toHaveLength(2);
      const filtered = yield* notes.read({ botId, days: 7, query: "alpha" });
      expect(filtered.notes).toHaveLength(1);
      expect(filtered.notes[0]?.line).toContain("alpha lesson");
      const missing = yield* notes.read({ botId, days: 7, query: "zzz" });
      expect(missing.notes).toHaveLength(0);
    }),
  ),
);

it.effect("append and read reject unknown bots", () =>
  withNotes((notes) =>
    Effect.gen(function* () {
      const ghost = BotId.make("ghost");
      const appended = yield* notes
        .append({ botId: ghost, text: "hi", untrusted: false })
        .pipe(Effect.result);
      expect(appended._tag).toBe("Failure");
      const read = yield* notes.read({ botId: ghost, days: 7 }).pipe(Effect.result);
      expect(read._tag).toBe("Failure");
    }),
  ),
);
