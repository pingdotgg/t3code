import { HAS_PROVIDER_WORK } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { msg } from "gt-i18n";

import { DesktopEnvironment } from "../app/DesktopEnvironment.ts";
import { ElectronDialog } from "../electron/ElectronDialog.ts";
import { ElectronShell } from "../electron/ElectronShell.ts";
import { m } from "../i18n/messages.ts";

// Only consulted while a restart is scheduled. A missing or unreadable projection
// must never count as idle, including when the bundled backend is restarting.
const localThreadsIdle = Effect.fn("SanuCodeUpdate.localThreadsIdle")(
  function* (database: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const result = yield* spawner.string(
      ChildProcess.make(
        "/usr/bin/sqlite3",
        [
          "-batch",
          "-init",
          "/dev/null",
          "-cmd",
          ".timeout 2000",
          "-readonly",
          database,
          `SELECT ${HAS_PROVIDER_WORK};`,
        ],
        { stdin: "ignore", stderr: "ignore" },
      ),
    );
    return result.trim() === "0" ? true : result.trim() === "1" ? false : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

// Two consecutive idle checks avoid restarting between turns of a running task.
export const waitForIdle = Effect.fn("SanuCodeUpdate.waitForIdle")(function* (
  idle: Effect.Effect<boolean | undefined>,
  scheduled: () => boolean,
) {
  let wasIdle = false;
  while (scheduled()) {
    const current = yield* idle;
    if (!scheduled()) return "cancelled" as const;
    if (current === undefined) return "unknown" as const;
    if (wasIdle && current) return "idle" as const;
    wasIdle = current;
    yield* Effect.sleep("5 seconds");
  }
  return "cancelled" as const;
});

export const make = Effect.gen(function* () {
  const { path, resourcesPath, baseDir, stateDir } = yield* DesktopEnvironment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const dialog = yield* ElectronDialog;
  const shell = yield* ElectronShell;
  const fs = yield* FileSystem.FileSystem;
  const script = path.join(resourcesPath, "sanucode-update", "sanucode");
  const log = path.join(baseDir, "build.log");
  const idle = localThreadsIdle(path.join(stateDir, "statev2.sqlite")).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
  const run = (command: "menu-build" | "menu-update") =>
    spawner
      .exitCode(
        ChildProcess.make("/bin/sh", [script, command], {
          cwd: baseDir,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          extendEnv: true,
        }),
      )
      .pipe(
        Effect.map((code) => code === 0),
        Effect.orElseSucceed(() => false),
      );

  let ready = yield* fs
    .exists(path.join(baseDir, "menu-build"))
    .pipe(Effect.orElseSucceed(() => false));
  let building = false;
  let installing = false;
  let prompting = false;
  let waiting: object | undefined;

  const failure = Effect.fn("SanuCodeUpdate.failure")(function* (message: string, file: string) {
    const { response } = yield* dialog.showMessageBox({
      type: "error",
      message,
      detail: file,
      buttons: [m(msg("Show Log in Finder")), m(msg("OK"))],
      cancelId: 1,
      defaultId: 1,
    });
    if (response === 0) yield* shell.showItemInFolder(file);
  });

  const restart = Effect.fn("SanuCodeUpdate.restart")(function* (refresh: Effect.Effect<void>) {
    if (!ready || prompting || installing || building || waiting) return;
    prompting = true;
    const { response } = yield* dialog
      .showMessageBox({
        type: "info",
        message: m(msg("Restart Sanu Code to install the new build?")),
        detail: m(
          msg(
            "Restarting interrupts local work. Waiting includes threads paused for your input. You can cancel the restart from the Sanu Code menu.",
          ),
        ),
        buttons: [m(msg("When Threads Finish")), m(msg("Restart Now")), m(msg("Later"))],
        cancelId: 2,
        defaultId: 2,
      })
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            prompting = false;
          }),
        ),
      );
    if (response === 0) {
      const request = {};
      waiting = request;
      yield* refresh;
      const result = yield* waitForIdle(idle, () => waiting === request);
      if (waiting !== request || result === "cancelled") return;
      waiting = undefined;
      if (result === "unknown") {
        yield* refresh;
        yield* dialog.showMessageBox({
          type: "warning",
          message: m(msg("Couldn’t check local threads. Restart cancelled.")),
          buttons: [m(msg("OK"))],
        });
        return;
      }
    } else if (response !== 1) return;
    installing = true;
    yield* refresh;
    // A successful handoff exits this process. Recover the menu if the detached swap fails.
    if (yield* run("menu-update")) yield* Effect.sleep("65 seconds");
    installing = false;
    yield* refresh;
    yield* failure(m(msg("Couldn’t start the update.")), path.join(baseDir, "update.log"));
  });

  const build = Effect.fn("SanuCodeUpdate.build")(function* (refresh: Effect.Effect<void>) {
    if (building) return yield* shell.showItemInFolder(log);
    if (prompting || installing || waiting) return;
    prompting = true;
    const { response } = yield* dialog
      .showMessageBox({
        type: "info",
        message: m(msg("Build the latest Sanu Code?")),
        detail: m(
          msg(
            "This downloads and builds main from github.com/batchema/sanucode in a separate folder. You can keep working and choose when to restart.",
          ),
        ),
        buttons: [m(msg("Build Latest")), m(msg("Cancel"))],
        cancelId: 1,
      })
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            prompting = false;
          }),
        ),
      );
    if (response !== 0) return;
    building = true;
    yield* refresh;
    const success = yield* run("menu-build");
    building = false;
    if (success) ready = true;
    yield* refresh;
    if (!success) return yield* failure(m(msg("Couldn’t build Sanu Code.")), log);
    yield* restart(refresh);
  });

  return (
    refresh: Effect.Effect<void>,
    dispatch: (action: Effect.Effect<void, unknown>) => void,
  ) => {
    if (waiting)
      return [
        {
          label: m(msg("Cancel Scheduled Restart")),
          click: () => {
            waiting = undefined;
            dispatch(refresh);
          },
        },
      ];
    if (installing) return [{ label: m(msg("Restarting…")), enabled: false }];
    return [
      ...(ready && !building
        ? [{ label: m(msg("Restart & Update…")), click: () => dispatch(restart(refresh)) }]
        : []),
      {
        label: building ? m(msg("Building… Show Log in Finder")) : m(msg("Build Latest…")),
        click: () => dispatch(build(refresh)),
      },
    ];
  };
});
