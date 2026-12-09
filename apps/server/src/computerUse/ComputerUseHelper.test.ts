import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { ServerConfig } from "../config.ts";
import * as ComputerUseHelper from "./ComputerUseHelper.ts";

// Answers like the Swift helper: status succeeds, "nope" is not an app, act never answers.
const FAKE_HELPER = `#!/usr/bin/env node
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const reply = (body) => process.stdout.write(JSON.stringify({ id: request.id, ...body }) + "\\n");
  if (request.op === "status") reply({ ok: true, result: { pid: process.pid } });
  else if (request.op === "resolve" && request.app === "nope") reply({ ok: false, reason: "app_not_found" });
  else if (request.op === "resolve") reply({ ok: false, reason: "something_new", detail: "odd" });
});
`;

const helper = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-computer-use-" });
  const script = path.join(directory, "t3-computer-use");
  yield* fileSystem.writeFileString(script, FAKE_HELPER);
  yield* fileSystem.chmod(script, 0o755);
  return yield* ComputerUseHelper.make.pipe(
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(HostProcess.Environment, { T3CODE_COMPUTER_USE_HELPER: script }),
  );
}).pipe(
  Effect.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-computer-use-helper-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

const status = (service: ComputerUseHelper.ComputerUseHelper["Service"]) =>
  service.request<{ readonly pid: number }>({ operation: "status", op: "status" });

it.live("routes answers by id and keeps the helper's failure reasons", () =>
  Effect.gen(function* () {
    const service = yield* helper;
    expect(service.supported).toBe(true);
    const [first, second] = yield* Effect.all([status(service), status(service)], {
      concurrency: "unbounded",
    });
    expect(first.pid).toBe(second.pid);

    const missing = yield* service
      .request<null>({ operation: "snapshot", op: "resolve", params: { app: "nope" }, app: "nope" })
      .pipe(Effect.flip);
    expect(missing.reason).toBe("app_not_found");
    expect(missing.message).toContain("No app named nope");

    const unknown = yield* service
      .request<null>({ operation: "snapshot", op: "resolve", params: { app: "x" } })
      .pipe(Effect.flip);
    expect(unknown.reason).toBe("failed");
    expect(unknown.detail).toBe("odd");
  }).pipe(Effect.scoped),
);

it.live("stop fails what is in flight and the next request starts a fresh helper", () =>
  Effect.gen(function* () {
    const service = yield* helper;
    const before = yield* status(service);
    const hanging = yield* service
      .request<null>({ operation: "act", op: "act", params: { pid: 1, action: "click" } })
      .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
    yield* service.stop;
    expect((yield* Fiber.join(hanging)).reason).toBe("stopped");
    const after = yield* status(service);
    expect(after.pid).not.toBe(before.pid);

    const late = yield* service
      .request<null>({ operation: "act", op: "act", params: {}, timeout: "200 millis" })
      .pipe(Effect.flip);
    expect(late.reason).toBe("timeout");
  }).pipe(Effect.scoped),
);

it.effect("is unsupported off macOS even with a helper on disk", () =>
  ComputerUseHelper.make.pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Environment, { T3CODE_COMPUTER_USE_HELPER: "/bin/sh" }),
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-computer-use-helper-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.flatMap((service) =>
      Effect.gen(function* () {
        expect(service.supported).toBe(false);
        expect((yield* status(service).pipe(Effect.flip)).reason).toBe("unsupported");
      }),
    ),
    Effect.scoped,
  ),
);
