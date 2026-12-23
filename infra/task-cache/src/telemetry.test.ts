import { expect, it } from "vite-plus/test";
import { summarize } from "./telemetry.ts";

const success = { infra_error: null, tracking_incomplete: false, upload_error: null };
const spawned = (cache_status: unknown, outcome: unknown = { Success: success }) => ({
  package_name: "@t3tools/monorepo",
  task_name: "test-cache:a",
  result: { Spawned: { cache_status, outcome } },
});

// Shapes captured from Vite+ 1.8 `last-summary.json` files.
it("reports why native tasks missed without paths, env values, or error text", () => {
  const tasks = summarize({
    tasks: [
      spawned({ Miss: "NotFound" }),
      spawned({
        Miss: {
          Changed: {
            changes: [{ File: { kind: "Added", path: "apps/server/src/new.txt" } }],
            changes_partial: true,
          },
        },
      }),
      spawned({
        Miss: {
          Changed: {
            changes: [{ File: { kind: "ContentModified", path: "apps/server/src/a.ts" } }],
            changes_partial: true,
          },
        },
      }),
      spawned({
        Miss: {
          Changed: {
            changes: [
              { Env: { mismatch: { Changed: { name: "SECRET" } }, source: "Fingerprinted" } },
            ],
          },
        },
      }),
      spawned({ Miss: { Changed: { changes: [{ Args: { from: ["a"], to: ["SECRET"] } }] } } }),
      spawned(
        {
          Miss: {
            RemoteReadFailed: {
              message: "remote cache fetch failed",
              causes: ["HTTP status 503", "Service unavailable (concurrency_limit)"],
            },
          },
        },
        {
          Success: {
            ...success,
            upload_error: { message: "HTTP status 403", causes: ["Write not permitted"] },
          },
        },
      ),
      spawned({ Miss: { RemoteReadFailed: { message: "error sending request", causes: [] } } }),
      spawned({ Miss: { SomethingNew: {} } }),
      spawned("Disabled"),
      { package_name: "p", task_name: "hit", result: { CacheHit: { saved_duration_ms: 5 } } },
    ],
  });
  expect(tasks.map(({ miss, upload }) => [miss, upload])).toEqual([
    ["cold", undefined],
    ["directory", undefined],
    ["content", undefined],
    ["config", undefined],
    ["config", undefined],
    ["remote_unavailable", "denied"],
    ["remote_failed", undefined],
    ["unknown", undefined],
    [undefined, undefined],
  ]);
  expect(JSON.stringify(tasks)).not.toMatch(/apps\/|SECRET|HTTP|concurrency_limit|Write/);
});
