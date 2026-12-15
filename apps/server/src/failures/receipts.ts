// @effect-diagnostics nodeBuiltinImport:off -- A read-only local CLI also works when the daemon has stopped.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as Schema from "effect/Schema";
import { printJson } from "../cli/thread.ts";
import * as Effect from "effect/Effect";
import { Command, Flag, GlobalFlag } from "effect/cli";
import { authLocationFlags, resolveCliAuthConfig } from "../cli/config.ts";
import { classifyEffortRefusal } from "../provider/CodexEffortRefusal.ts";
import { exportFailure } from "./failureExport.ts";
import type { FailureCauseKey } from "./causeKey.ts";

const digest = (domain: string, value: string) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([domain, value]))
    .digest("hex");

interface LocalRow {
  seq: number;
  attempt_id: string;
  class: string;
  stage: string;
  producer: string;
  code: string | null;
  masked_template: string;
  occurred_at: string;
  thread: string | null;
  provider: string | null;
  account: string | null;
  build: string | null;
  config: string | null;
  ingested_at: string;
  advertised: "true" | "false" | null;
  cause_id: string;
  recovered: string | null;
}

function category(row: LocalRow) {
  if (row.recovered) return row.recovered === "usage_limit" ? "rotation" : row.class;
  if (row.code === "mcp_is_error") return "mcp";
  if (row.class === "required_operation_failed")
    return row.stage === "scheduled_final" ? "schedule" : "gate";
  if (row.class === "contract_violation") return "contract";
  if (row.class === "usage_limit" || row.class === "cancelled" || row.class === "command_duplicate")
    return "metric";
  switch (row.class) {
    case "heal":
    case "rotation":
    case "success":
    case "security":
    case "integrity":
    case "pipeline":
    case "drill":
    case "exhausted":
    case "outage":
    case "stall":
      return row.class;
    default:
      return "runtime";
  }
}

/** Only opaque identifiers and fixed vocabulary cross the boundary. The caller owns the ack. */
export function receiptPage(db: NodeSqlite.DatabaseSync, after: number) {
  if (!Number.isSafeInteger(after) || after < 0) throw new RangeError("Invalid failure cursor");
  // A newer head with an older empty page would acknowledge a concurrent insert as already pruned.
  db.exec("SAVEPOINT receipt_page");
  try {
    return readReceiptPage(db, after);
  } finally {
    db.exec("RELEASE receipt_page");
  }
}

function readReceiptPage(db: NodeSqlite.DatabaseSync, after: number) {
  const machine = db
    .prepare("SELECT machine_alias FROM failure_runtime WHERE id=1")
    .get()?.machine_alias;
  if (typeof machine !== "string" || !machine) throw new Error("Missing local source identity");
  const source = digest("machine", machine);
  const local = (domain: string, value: string) =>
    NodeCrypto.createHmac("sha256", machine)
      .update(JSON.stringify([domain, value]))
      .digest("hex");
  const rows = db
    .prepare(`
    SELECT e.seq,e.attempt_id,e.class,coalesce(p.stage,e.stage) stage,
      coalesce(p.producer,e.producer) producer,
      CASE WHEN p.seq IS NULL THEN e.code ELSE p.code END AS code,
      coalesce(p.masked_template,e.masked_template) masked_template,e.occurred_at,
      coalesce(p.attempt_id,CASE WHEN e.class IN ('heal','success','rotation') THEN e.retry_of END,e.attempt_id) AS cause_id,
      coalesce(p.class, CASE WHEN e.class IN ('heal','success','rotation') THEN e.class END) AS recovered,
      json_extract(coalesce(p.facets,e.facets),'$.catalogVerdict') AS advertised,
      json_extract(coalesce(p.evidence,e.evidence),'$.threadId') AS thread,
      json_extract(coalesce(p.facets,e.facets),'$.provider') AS provider,
      json_extract(e.facets,'$.accountAlias') AS account,
      json_extract(e.environment,'$.codeshipSha') AS build,
      json_extract(e.environment,'$.agentConfigSha') AS config,e.ingested_at
    FROM failure_events e
    LEFT JOIN failure_events p ON p.attempt_id=e.retry_of AND e.class IN ('heal','success','rotation')
    WHERE e.seq>? ORDER BY e.seq LIMIT 256
  `)
    .all(after) as unknown as LocalRow[];
  const receipts = rows.map((row) => {
    const message = row.masked_template === "[masked]" ? null : row.masked_template;
    const refusal = classifyEffortRefusal({
      code: row.code,
      message,
      variant: { provider: row.provider },
    });
    const input = {
      component: refusal ? "delegation" : row.producer,
      operation: refusal ? "delegate_task" : row.stage,
      // An exit status alone is not a shared cause across unrelated commands.
      code: row.class === "command_failed" ? local("command", row.cause_id) : row.code,
      catalogAdvertised:
        row.advertised === "true" ? true : row.advertised === "false" ? false : null,
      message,
      variant: {
        provider: row.provider,
        account: row.account ? local("account", row.account) : null,
      },
      producer: row.producer,
      machine,
      time: row.occurred_at,
      evidence: row.attempt_id,
    };
    // Opaque fallback keys stay unique even when masking removes every useful character.
    const exported =
      exportFailure(
        input,
        undefined,
        row.code == null && /^fpv1:[a-f0-9]{64}$/.test(row.masked_template)
          ? (row.masked_template as FailureCauseKey)
          : undefined,
      ) ??
      exportFailure({
        ...input,
        code: digest("unknown", row.cause_id),
        message: null,
      });
    if (!exported) {
      // Old or incompatible producers must not block a whole page. Keep the sequence and signal one pipeline defect.
      const ingested = Date.parse(row.ingested_at);
      return {
        seq: row.seq,
        source,
        attempt: local("attempt", row.attempt_id),
        cause: digest("pipeline", "invalid_record_v1"),
        kind: "pipeline",
        at: Number.isSafeInteger(ingested) ? ingested : 0,
        chat: null,
        account: null,
        build: null,
        config: null,
      };
    }
    return {
      seq: row.seq,
      source,
      cause: exported.fingerprintTag.slice(3),
      attempt: local("attempt", row.attempt_id),
      chat: row.thread ? local("thread", row.thread) : null,
      account: exported.variant.account?.split(":")[1] ?? null,
      kind:
        !row.recovered && (refusal || row.code === "option_not_supported")
          ? "contract"
          : category(row),
      at: Date.parse(exported.firstSeen),
      config: row.config && /^[0-9a-f]{40}$/.test(row.config) ? row.config : null,
      build: row.build && /^[0-9a-f]{40}$/.test(row.build) ? row.build : null,
    };
  });
  const dead = db.prepare("SELECT count(*) AS depth FROM failure_deadletter").get();
  const head = db
    .prepare(
      "SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='failure_events'),0) AS head",
    )
    .get();
  const state = db
    .prepare("SELECT generation,pruned_through FROM failure_ledger_state WHERE id=1")
    .get();
  if (typeof state?.generation !== "string") throw new Error("Missing ledger generation");
  const cursorAttempt = db
    .prepare("SELECT attempt_id FROM failure_events WHERE seq=?")
    .get(after)?.attempt_id;
  return {
    source,
    generation: state.generation,
    // Everything at or below this sequence is gone. A cursor below it has lost coverage.
    prunedThrough: Number(state.pruned_through),
    // Lets the consumer prove its cursor still names the record it acknowledged, which a restored backup does not.
    anchor: typeof cursorAttempt === "string" ? local("attempt", cursorAttempt) : null,
    receipts,
    deadLetters: Number(dead?.depth),
    head: Number(head?.head),
  };
}

class ReceiptReadError extends Schema.TaggedError<ReceiptReadError>()("ReceiptReadError", {}) {
  override get message() {
    return "Could not read the local failure ledger. Check the cursor and database version.";
  }
}

export const failureReceiptsCommand = Command.make("failure-receipts", {
  ...authLocationFlags,
  after: Flag.Int("after").pipe(Flag.withDefault(0)),
}).pipe(
  Command.withDescription(
    "Read one bounded, redacted failure ledger page after a confirmed sequence number.",
  ),
  Command.withHandler(
    Effect.fn("cli.failureReceipts")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
      });
      const page = yield* Effect.try({
        try: () => {
          using db = new NodeSqlite.DatabaseSync(config.dbPath, { readOnly: true, timeout: 5000 });
          return receiptPage(db, flags.after);
        },
        catch: () => new ReceiptReadError({}),
      });
      yield* printJson(page);
    }),
  ),
);
