import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import * as ProgressReporterService from "./ProgressReporterService.ts";

const testLayer = ProgressReporterService.layer.pipe(
  Layer.provide(Layer.succeed(ServerConfig, { port: 13773 } as unknown as ServerConfig["Service"])),
);

describe("ProgressReporterService", () => {
  it.effect(
    "ingests HTTP and terminal OSC/Ninja progress, computes env, and dismisses cleanly",
    () =>
      Effect.gen(function* () {
        const svc = yield* ProgressReporterService.ProgressReporterService;
        const env = svc.terminalEnvFor({ threadId: "th-1", terminalId: "term-1" });
        assert.strictEqual(env.AKCODE_PROGRESS, "1");
        assert.strictEqual(env.T3CODE_PROGRESS_URL, "http://127.0.0.1:13773/api/progress");
        assert.strictEqual(env.T3CODE_PROGRESS_TOKEN, svc.token);

        yield* svc.reportHttp({
          id: "oneios-build",
          threadId: "th-1",
          label: "oneios-tool",
          detail: "Packaging firmware",
          percent: 45,
          etaSeconds: 90,
        });

        svc.ingestTerminalOutput({
          threadId: "th-1",
          terminalId: "term-1",
          chunk: "[ 60% 600/1000] target C++: surfaceflinger\r\n",
        });

        const list = yield* svc.listTasks({ threadId: "th-1" });
        assert.strictEqual(list.tasks.length, 2);
        const httpTask = list.tasks.find((t) => t.id === "oneios-build");
        const termTask = list.tasks.find((t) => t.id === "term:th-1:term-1");
        assert.strictEqual(httpTask?.percent, 45);
        assert.strictEqual(httpTask?.etaSeconds, 90);
        assert.strictEqual(termTask?.percent, 60);
        assert.strictEqual(termTask?.current, 600);
        assert.strictEqual(termTask?.total, 1000);

        const dismissed = yield* svc.dismissTask({ id: "oneios-build" });
        assert.isTrue(dismissed.dismissed);
        const after = yield* svc.listTasks({ threadId: "th-1" });
        assert.strictEqual(after.tasks.length, 1);
      }).pipe(Effect.provide(testLayer)),
  );
});
