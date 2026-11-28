import {
  PluginRunPairState,
  type PluginRunCheckIn,
  type PluginRunFlag,
  type PluginRunFlagKind,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { decodeVersionedDpJson, type DpJsonRead } from "./dpCommand.ts";

// dp is Go: unset strings arrive as "", empty lists as null, and fields may be absent on older records.
const text = Schema.optionalKey(Schema.NullOr(Schema.String));
const count = Schema.optionalKey(Schema.NullOr(Schema.Number));

const RoleRecord = Schema.Struct({
  session_id: text,
  pane_id: text,
  socket: text,
  incarnation: count,
  model: text,
  name: text,
  previous: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({ session_id: Schema.String, incarnation: Schema.Number, ended_at: text }),
      ),
    ),
  ),
});
type RoleRecord = typeof RoleRecord.Type;

const PairRecordJson = Schema.Struct({
  initiative: Schema.String,
  dir: Schema.String,
  state: PluginRunPairState,
  state_reason: text,
  state_at: text,
  admission: Schema.Literals(["open", "closed"]),
  incarnation: count,
  spend_ceiling_usd: count,
  updated_at: Schema.String,
  closed_at: text,
  paths: Schema.optionalKey(Schema.NullOr(Schema.Struct({ checkins: text, done: text }))),
  roles: Schema.Struct({
    driver: Schema.optionalKey(Schema.NullOr(RoleRecord)),
    supervisor: Schema.optionalKey(Schema.NullOr(RoleRecord)),
  }),
});
type PairRecordJson = typeof PairRecordJson.Type;

const PairStatusJson = Schema.Struct({ pairs: Schema.NullOr(Schema.Array(Schema.Unknown)) });

const decodePairRecordJson = Schema.decodeUnknownOption(PairRecordJson);

const PairDigestJson = Schema.Struct({
  flags: Schema.NullOr(Schema.Array(Schema.String)),
  state: Schema.String,
});

export interface PairRole {
  readonly sessionId: string | null;
  readonly paneId: string | null;
  readonly socket: string | null;
  readonly incarnation: number;
  readonly model: string | null;
  readonly name: string | null;
  readonly previous: ReadonlyArray<{
    readonly sessionId: string;
    readonly incarnation: number;
    readonly endedAt: string | null;
  }>;
}

export interface PairRecord {
  readonly slug: string;
  readonly dir: string;
  readonly state: PluginRunPairState;
  readonly stateReason: string | null;
  readonly stateAt: string | null;
  readonly admission: "open" | "closed";
  readonly incarnation: number;
  /** Advisory; a pair is never stopped for exceeding it. */
  readonly spendCeilingUsd: number | null;
  readonly checkinsPath: string | null;
  readonly donePath: string | null;
  readonly updatedAt: string;
  readonly closedAt: string | null;
  readonly roles: { readonly driver: PairRole; readonly supervisor: PairRole };
}

const orNull = (value: string | null | undefined) =>
  value === undefined || value === null || value === "" ? null : value;

const toRole = (role: RoleRecord | null | undefined): PairRole => ({
  sessionId: orNull(role?.session_id),
  paneId: orNull(role?.pane_id),
  socket: orNull(role?.socket),
  incarnation: role?.incarnation ?? 0,
  model: orNull(role?.model),
  name: orNull(role?.name),
  previous: (role?.previous ?? []).map((entry) => ({
    sessionId: entry.session_id,
    incarnation: entry.incarnation,
    endedAt: orNull(entry.ended_at),
  })),
});

const toRecord = (record: PairRecordJson): PairRecord => ({
  slug: record.initiative,
  dir: record.dir,
  state: record.state,
  stateReason: orNull(record.state_reason),
  stateAt: orNull(record.state_at),
  admission: record.admission,
  incarnation: record.incarnation ?? 0,
  // Go writes 0 for a pair opened without a ceiling.
  spendCeilingUsd:
    record.spend_ceiling_usd === undefined ||
    record.spend_ceiling_usd === null ||
    record.spend_ceiling_usd <= 0
      ? null
      : record.spend_ceiling_usd,
  checkinsPath: orNull(record.paths?.checkins),
  donePath: orNull(record.paths?.done),
  updatedAt: record.updated_at,
  closedAt: orNull(record.closed_at),
  roles: { driver: toRole(record.roles.driver), supervisor: toRole(record.roles.supervisor) },
});

export function decodePairStatus(stdout: string): DpJsonRead<ReadonlyArray<PairRecord>> {
  const read = decodeVersionedDpJson(stdout, "pair-status", PairStatusJson);
  if (read.kind !== "ok") return read;
  return {
    kind: "ok",
    value: (read.value.pairs ?? []).flatMap((raw) => {
      const record = decodePairRecordJson(raw);
      return Option.isSome(record) ? [toRecord(record.value)] : [];
    }),
  };
}

const FLAG_PREFIXES: ReadonlyArray<readonly [string, PluginRunFlagKind]> = [
  ["needs-person-", "needs-person"],
  ["driver-waiting-", "driver-waiting"],
  ["status-stale-", "status-stale"],
  ["heartbeat-late-", "heartbeat-late"],
  ["spend-near-ceiling", "spend-near-ceiling"],
  ["run-done", "run-done"],
  ["arm-missing", "arm-missing"],
  ["watch-missing", "watch-missing"],
];

export function classifyFlag(raw: string): PluginRunFlagKind {
  return FLAG_PREFIXES.find(([prefix]) => raw.startsWith(prefix))?.[1] ?? "other";
}

export function decodePairDigest(
  stdout: string,
): DpJsonRead<{ readonly flags: ReadonlyArray<PluginRunFlag>; readonly state: string }> {
  const read = decodeVersionedDpJson(stdout, "pair-digest", PairDigestJson);
  if (read.kind !== "ok") return read;
  return {
    kind: "ok",
    value: {
      flags: (read.value.flags ?? []).map((raw) => ({ kind: classifyFlag(raw), raw })),
      state: read.value.state,
    },
  };
}

const CHECK_IN_LINE = /^- (\d{4}-\d{2}-\d{2}T\S+) (.*\S)\s*$/;

/** The last `- <RFC3339> <text>` line, which is how dp appends a check-in to checkins.md. */
export function parseLastCheckIn(tail: string): PluginRunCheckIn | null {
  const lines = tail.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index--) {
    const match = CHECK_IN_LINE.exec(lines[index]!);
    if (match === null) continue;
    const at = Option.map(DateTime.make(match[1]!), DateTime.formatIso);
    if (Option.isSome(at)) return { at: at.value, text: match[2]! };
  }
  return null;
}
