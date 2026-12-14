// @effect-diagnostics nodeBuiltinImport:off -- fixtures write a native session database.
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { expect } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  listActiveDetachedAntigravityChildren,
  readAntigravityChildrenAtWork,
} from "./AntigravityChildWork.ts";

export const ROOT = "7d40e54d-5977-4239-940b-246cdd81a12b";
export const CHILD = "a357bf2720914589dd1ec49f7a816115";
export const LAUNCH = { role: "Readme Reader", prompt: "Read README.md and report the marker" };
export const T0 = Date.parse("2026-12-01T10:00:00Z");

// Windows MAX_PATH leaves 259 characters. The Windows check's temp folder takes 63 of
// them (scripts/check-changed.ts), and SQLite adds "-journal" to a database path.
const DATABASE_PATH_BELOW_TEMP = 259 - 63 - "-journal".length;

// Mirrors the 1.4.5 runtime: Step{5: metadata{4: tool call{1 id, 2 name}}, 20: planner{7: calls},
// 143: invoke_subagent{9: specs{2 role, 3 prompt}, 10: results{1 conversation, 2 log uri}}}.
const varint = (value: number): number[] => {
  const bytes: number[] = [];
  while (value >= 0x80) {
    bytes.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 0x80);
  }
  return [...bytes, value];
};
const field = (number: number, value: string | Uint8Array) => {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
};
const proto = (...parts: number[][]) => Uint8Array.from(parts.flat());
const toolCall = (id: string) => proto(field(1, id), field(2, "invoke_subagent"));

export const invokeStep = (input: {
  readonly callId: string;
  readonly launches: ReadonlyArray<typeof LAUNCH>;
  readonly children: ReadonlyArray<{ readonly id: string; readonly logUri: string }>;
}) =>
  proto(
    [...varint(1 * 8), ...varint(127)],
    field(5, proto(field(4, toolCall(input.callId)))),
    field(
      143,
      proto(
        ...input.launches.map((launch) =>
          field(9, proto(field(1, "research"), field(2, launch.role), field(3, launch.prompt))),
        ),
        ...input.children.map((child) =>
          field(10, proto(field(1, child.id), field(2, child.logUri))),
        ),
      ),
    ),
  );
export const plannerStep = (callIds: ReadonlyArray<string>) =>
  proto(field(20, proto(...callIds.map((id) => field(7, toolCall(id))))));

export const transcriptLines = [
  // Trimmed from 1.4.5: the launch envelope around the prompt the parent record already holds.
  {
    step_index: 0,
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    content: `<USER_REQUEST sender="7d40e54d-5977-4239-940b-246cdd81a12b" timestamp="2026-10-31T18:00:00Z">\n${LAUNCH.prompt}\n</USER_REQUEST>`,
  },
  {
    step_index: 1,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    // The runtime stores each argument value as JSON text.
    tool_calls: [{ name: "view_file", args: { AbsolutePath: '"/project/README.md"' } }],
  },
  { step_index: 2, type: "VIEW_FILE", status: "DONE", content: "2: child read marker 4242" },
  { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "marker 4242 found" },
];

export const makeProfile = Effect.fn("makeProfile")(function* (input: {
  /** Defaults to a scoped temp directory. */
  readonly profile?: string;
  readonly steps: (logUri: string) => ReadonlyArray<readonly [number, number, Uint8Array]>;
  readonly transcript?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profile = input.profile ?? (yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-child-" }));
  const acp = path.join(profile, "antigravity-acp");
  const logs = path.join(acp, "brain", CHILD, ".system_generated", "logs");
  const conversations = path.join(acp, "conversations");
  yield* fs.makeDirectory(conversations, { recursive: true });
  yield* fs.makeDirectory(logs, { recursive: true });
  const transcriptPath = path.join(logs, "transcript.jsonl");
  yield* fs.writeFileString(
    transcriptPath,
    input.transcript ?? transcriptLines.map((line) => JSON.stringify(line)).join("\n") + "\n",
  );
  const logUri = NodeURL.pathToFileURL(transcriptPath).href;
  const databasePath = path.join(conversations, `${ROOT}.db`);
  const belowTemp = path.relative(
    yield* fs.realPath(NodeOS.tmpdir()),
    yield* fs.realPath(conversations),
  );
  expect(
    path.join(belowTemp, path.basename(databasePath)).length,
    "SQLite cannot open this database on Windows: shorten the temp folder prefix",
  ).toBeLessThanOrEqual(DATABASE_PATH_BELOW_TEMP);
  const database = new NodeSqlite.DatabaseSync(databasePath);
  database.exec(
    "CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_format integer NOT NULL DEFAULT 0, step_payload blob)",
  );
  const insert = database.prepare(
    "INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)",
  );
  for (const [idx, type, payload] of input.steps(logUri)) insert.run(idx, type, payload);
  database.close();
  return { profile, transcriptPath, logUri };
});

export const autoApproved = (logUri: string) =>
  [
    [1, 15, plannerStep(["call-a"])],
    [
      2,
      127,
      invokeStep({ callId: "call-a", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
    ],
  ] as const;

/** A 1.5 profile whose root keeps a record of each detached child, with times set per file. */
export const detachedProfile = Effect.fn("detachedProfile")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-live-" });
  const at = (atMs: number) => DateTime.toDateUtc(DateTime.makeUnsafe(atMs));
  // A directory changes when an entry is added; reads see the fixture's time, not the test's.
  const directoryTimes = new Map<string, number>();
  const write = (segments: ReadonlyArray<string>, body: string, atMs: number) => {
    const file = path.join(profile, "antigravity-acp", "brain", ...segments);
    const directory = path.dirname(file);
    directoryTimes.set(directory, Math.max(directoryTimes.get(directory) ?? atMs, atMs));
    return fs
      .makeDirectory(directory, { recursive: true })
      .pipe(
        Effect.andThen(fs.writeFileString(file, body)),
        Effect.andThen(fs.utimes(file, at(atMs), at(atMs))),
      );
  };
  const settle = Effect.suspend(() =>
    Effect.forEach(
      directoryTimes,
      ([directory, atMs]) => fs.utimes(directory, at(atMs), at(atMs)),
      { discard: true },
    ),
  );
  const message = (sender: string, toolCall?: { readonly id: string; readonly name: string }) =>
    JSON.stringify({
      sender,
      content: "work",
      sourceMetadata:
        toolCall === undefined ? undefined : { tool: { conversationId: ROOT, toolCall } },
    });
  const child = (conversationId: string, callId: string, state = "SUBAGENT_STATE_ALIVE") =>
    Effect.all([
      write(
        [ROOT, ".system_generated", "subagents", `${conversationId}.json`],
        JSON.stringify({
          conversationId,
          subagentDescriptor: { typeName: "research", role: LAUNCH.role },
          state,
        }),
        T0,
      ),
      write(
        [conversationId, ".system_generated", "messages", "launch.json"],
        message(ROOT, { id: callId, name: "invoke_subagent" }),
        T0,
      ),
    ]);
  const report = (conversationId: string, name: string, atMs: number) =>
    write([ROOT, ".system_generated", "messages", `${name}.json`], message(conversationId), atMs);
  const ask = (conversationId: string, name: string, atMs: number) =>
    write(
      [conversationId, ".system_generated", "messages", `${name}.json`],
      message(ROOT, { id: `call_${name}`, name: "send_message" }),
      atMs,
    );
  const transcript = (
    conversationId: string,
    lines: ReadonlyArray<Record<string, unknown>>,
    atMs: number,
  ) =>
    write(
      [conversationId, ".system_generated", "logs", "transcript.jsonl"],
      lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
      atMs,
    );
  const list = settle.pipe(
    Effect.andThen(
      listActiveDetachedAntigravityChildren({ profileDirectory: profile, rootSessionId: ROOT }),
    ),
  );
  const atWork = (toolCallIds: ReadonlyArray<string>) =>
    settle.pipe(
      Effect.andThen(
        readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds,
        }),
      ),
    );
  return { profile, settle, write, message, child, report, ask, transcript, list, atWork };
});
