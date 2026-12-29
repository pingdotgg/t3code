// oxlint-disable effecttsgo/node-builtin-import -- Test checks the installed Blood helper binary and writes a temp OMP session fixture.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Sqlite from "../persistence/Sqlite.ts";
import { readUsageOutputSpeed, resolveOutputSpeedBinary } from "./outputSpeed.ts";

const makeTempDir = () =>
  Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-output-speed-test-"))),
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  );

describe("readUsageOutputSpeed", () => {
  it.effect(
    "aggregates timed turns and OMP sessions via the native Blood binary and matches fallback",
    () =>
      Effect.gen(function* () {
        const dir = yield* makeTempDir();
        const ompDir = NodePath.join(dir, "omp-sessions");
        yield* Effect.promise(() => NodeFSP.mkdir(ompDir, { recursive: true }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(ompDir, "session.jsonl"),
            `${JSON.stringify({
              type: "message",
              id: "omp-1",
              timestamp: "2026-12-28T16:00:00.000Z",
              message: {
                role: "assistant",
                provider: "openai",
                model: "9router/cmc/deepseek/deepseek-v4.1-flash-fast",
                duration: 10_000,
                usage: { output: 2_000 },
              },
            })}\n`,
          ),
        );

        const dbLayer = Sqlite.layerMemory.pipe(Layer.provide(NodeServices.layer));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const insertTurn = (
            id: string,
            ordinal: number,
            startedAt: string,
            completedAt: string,
            driver: string,
            outputTokens: number,
          ) => sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id,
            ordinal, status, started_at, completed_at, payload_json
          ) VALUES (
            ${id}, 't1', 'pt1', 'n1', 'ra1', ${ordinal}, 'completed', ${startedAt}, ${completedAt},
            ${JSON.stringify({
              nativeTurnRef: { driver, nativeId: id, strength: "weak" },
              model: "gemini-4-neon-high",
              turnTokenUsage: { outputTokens },
            })}
          )
        `;
          // Previous window [2026-12-27T00:00Z, 2026-12-28T00:00Z): 5000 out / 100s = 50.0 tok/s
          yield* insertTurn(
            "turn-prev",
            1,
            "2026-12-27T12:00:00.000Z",
            "2026-12-27T12:01:40.000Z",
            "antigravity",
            5_000,
          );
          // Current window [2026-12-28T00:00Z, 2026-12-29T00:00Z): 10000 out / 100s = 100.0 tok/s (+100%)
          yield* insertTurn(
            "turn-cur",
            2,
            "2026-12-28T12:00:00.000Z",
            "2026-12-28T12:01:40.000Z",
            "antigravity",
            10_000,
          );

          const serverSettings = { getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS) };
          const input = {
            sinceTime: "2026-12-28T00:00:00.000Z",
            untilTime: "2026-12-29T00:00:00.000Z",
            buckets: 12,
          };

          const binary = resolveOutputSpeedBinary();
          if (NodeFS.existsSync(binary)) {
            const bloodRes = yield* readUsageOutputSpeed(input, {
              sql,
              serverSettings,
              binaryPath: binary,
              ompSessionsDir: ompDir,
            });
            assert.strictEqual(bloodRes.engine, "blood");
            // Combined current: (10000 + 2000) / 110s = 109.1 tok/s; previous: 50.0 tok/s
            assert.strictEqual(bloodRes.tokPerSec, 109.1);
            assert.strictEqual(bloodRes.previousTokPerSec, 50);
            assert.strictEqual(bloodRes.sampleCount, 2);
            const ag = bloodRes.byProvider.find((p) => p.provider === "antigravity");
            assert.strictEqual(ag?.tokPerSec, 100);
            assert.strictEqual(ag?.previousTokPerSec, 50);
            assert.strictEqual(ag?.percentChange, 100);
            const nr = bloodRes.byProvider.find((p) => p.provider === "9router");
            assert.strictEqual(nr?.tokPerSec, 200);
          }

          const fallbackRes = yield* readUsageOutputSpeed(input, {
            sql,
            serverSettings,
            binaryPath: NodePath.join(dir, "missing-binary.exe"),
            ompSessionsDir: null,
          });
          assert.strictEqual(fallbackRes.engine, "fallback");
          assert.strictEqual(fallbackRes.tokPerSec, 100);
          assert.strictEqual(fallbackRes.previousTokPerSec, 50);
          assert.strictEqual(fallbackRes.percentChange, 100);
        }).pipe(Effect.provide(dbLayer));
      }),
  );
});
