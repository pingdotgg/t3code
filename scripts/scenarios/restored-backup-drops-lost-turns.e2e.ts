import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { expect } from "e2e";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";

import { APP_DIR } from "../e2e.config.ts";
import { SECOND_HOME } from "./second-server.ts";
import { run } from "./shell.ts";
import { prepareHome, SCENARIO_MACHINE_ENV, start } from "./start-app.ts";
import { environmentId, makeState, runPromise, test, WEB } from "./t3.ts";

const BACKUP = `${SECOND_HOME}-backup`;
const freePort = () =>
  Effect.runPromise(
    Effect.flatMap(NetService.NetService, (net) => net.reserveLoopbackPort()).pipe(
      Effect.provide(NetService.layer),
    ),
  );

/** The machine under test on whatever its home holds now. */
const boot = (devUrl: string, port: number) => {
  const ready = Promise.withResolvers<string>();
  const fiber = Effect.runFork(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const env = yield* HostProcess.Environment;
      const token = yield* Deferred.make<string>();
      yield* start({
        cwd: APP_DIR,
        command: yield* HostProcess.ExecutablePath,
        args: [
          "apps/server/src/bin.ts",
          "serve",
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
          "--base-dir",
          SECOND_HOME,
          "--dev-url",
          devUrl,
        ],
        env: {
          PATH: `${path.join(SECOND_HOME, "bin")}:${env.PATH ?? ""}`,
          HOME: env.HOME,
          T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
          ...SCENARIO_MACHINE_ENV,
        },
        onLine: (line) => {
          const value = /^Token:\s*(\S+)/.exec(line)?.[1];
          return value === undefined ? Effect.void : Effect.asVoid(Deferred.succeed(token, value));
        },
      });
      ready.resolve(yield* Deferred.await(token));
      return yield* Effect.never;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  return { ready: ready.promise, stop: () => Effect.runPromise(Fiber.interrupt(fiber)) };
};

test(
  "Restoring an older backup removes the turns it does not have",
  WEB,
  async ({ t3, app, screen }) => {
    await t3.project("local-demo");
    const devUrl = app.baseUrl ?? "";
    const machine = makeState(SECOND_HOME);
    const port = await freePort();
    const send = (id: string, text: string) =>
      runPromise(machine.cli(["thread", "send", id, text, "--wait", "--json"], [0, 2]));
    const copy = (from: string, to: string) =>
      runPromise(Effect.andThen(run("rm", ["-rf", to]), run("cp", ["-Rp", from, to])));

    await runPromise(prepareHome(SECOND_HOME));
    let server = boot(devUrl, port);
    try {
      const token = await server.ready;
      const project = await machine.state.project("remote-demo");
      const thread = await machine.state.thread({
        project,
        title: "Restored",
        messages: ["kept message"],
      });
      const id = await runPromise(environmentId(`http://127.0.0.1:${port}`));

      await t3.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(`http://127.0.0.1:${port}`);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("dialog", { name: "Backend added" }).waitFor();

      // The nightly backup.
      await server.stop();
      await copy(SECOND_HOME, BACKUP);

      server = boot(devUrl, port);
      await server.ready;
      await app.open(`/${id}/${thread.threadId}`);
      await screen.getByText("kept message").first().waitFor();
      await send(thread.threadId, "lost message");
      await screen.getByText("lost message").first().waitFor();
      await app.screenshot("1-before-the-restore");
      await server.stop();

      // The disk is restored, and work goes on while this device is away.
      await copy(BACKUP, SECOND_HOME);
      server = boot(devUrl, await freePort());
      await server.ready;
      await send(thread.threadId, "new message one");
      await send(thread.threadId, "new message two");
      await server.stop();

      server = boot(devUrl, port);
      await server.ready;
      await screen.getByText("new message two").first().waitFor({ timeout: 60_000 });
      await app.screenshot("2-after-the-restore");
      // Reloading the page shows the right list, so the check comes first.
      await expect(screen.getByText("lost message")).toHaveCount(0);
      await expect(screen.getByText("new message one")).toHaveCount(1);
    } finally {
      await server.stop();
    }
  },
);
