#!/usr/bin/env node
// Executed as "codex" in the sealed benchmark PATH. The real adapter multiplexes
// threads over one app-server process, so replay the handshake once per process.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const fixture = new URL("../../crates/conn-provider-codex/testdata/cli/simple.ndjson", import.meta.url);
const records = readFileSync(fixture, "utf8").trimEnd().split("\n").map(JSON.parse);
const nativeThread = records.find((row) => row.label === "thread/start" && row.type === "emit_inbound").frame.result.thread.id;
const nativeTurn = records.find((row) => row.label === "turn/completed").frame.params.turn.id;
const dir = process.env.CONN_BENCH_DIR;
const prefix = join(dir, String(process.pid));
const transcript = prefix + ".ndjson";
const lines = [];
for (let session = 0; session < 10; session++) {
  const thread = randomUUID();
  const turn = randomUUID();
  for (const row of records) {
    if (row.type === "runtime_exit") continue;
    if (session > 0 && (row.type === "transcript_start" || ["initialize", "initialized"].includes(row.label))) continue;
    lines.push(JSON.stringify(row).replaceAll(nativeThread, thread).replaceAll(nativeTurn, turn));
  }
}
writeFileSync(transcript, lines.join("\n"));
const config = prefix + ".json";
writeFileSync(config, JSON.stringify({ transcript, log: prefix + ".log", logEnv: false, version: "0.156.1", probes: true }));
process.argv.splice(2, 0, "--stub-config", config);
await import("../../crates/conn-provider-codex/tools/codex-stub.mjs");
