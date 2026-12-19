import { MachineLauncher, MachineLaunchRequest, MachineLaunchResult } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { msg } from "gt-i18n";

import { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import { ElectronDialog } from "../../electron/ElectronDialog.ts";
import { m } from "../../i18n/messages.ts";
import { DesktopAppSettings } from "../../settings/DesktopAppSettings.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeInput = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      repository: Schema.String,
      branch: Schema.NullOr(Schema.String),
    }),
  ),
);

export const list = makeIpcMethod({
  channel: IpcChannels.LIST_MACHINE_LAUNCHERS,
  payload: Schema.Void,
  result: Schema.Array(MachineLauncher),
  handler: Effect.fn("desktop.machineLaunchers.list")(function* () {
    const settings = yield* DesktopAppSettings;
    return (yield* settings.get).machineLaunchers;
  }),
});

export const save = makeIpcMethod({
  channel: IpcChannels.SAVE_MACHINE_LAUNCHER,
  payload: MachineLauncher,
  result: Schema.NullOr(Schema.Boolean),
  handler: Effect.fn("desktop.machineLaunchers.save")(function* (launcher) {
    const settings = yield* DesktopAppSettings;
    const dialog = yield* ElectronDialog;
    const environment = yield* DesktopEnvironment;
    const executable = launcher.executable.startsWith("~/")
      ? environment.path.join(environment.homeDirectory, launcher.executable.slice(2))
      : launcher.executable;
    if (!environment.path.isAbsolute(executable)) return null;
    const confirmation = yield* dialog.showMessageBox({
      type: "warning",
      message: m(msg("Trust this machine launcher?")),
      detail: [
        launcher.name,
        yield* encodeCommand([executable, ...launcher.args]),
        m(
          msg(
            "When selected, this command runs on your computer and connects T3 Code to the machine it returns.",
          ),
        ),
      ].join("\n\n"),
      buttons: [m(msg("Cancel")), m(msg("Trust and Use"))],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (confirmation.response !== 1) return false;
    yield* settings.updateMachineLaunchers((current) => [
      ...current.filter((item) => item.name !== launcher.name),
      { ...launcher, executable },
    ]);
    return true;
  }),
});

export const remove = makeIpcMethod({
  channel: IpcChannels.REMOVE_MACHINE_LAUNCHER,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.machineLaunchers.remove")(function* (name) {
    const settings = yield* DesktopAppSettings;
    yield* settings.updateMachineLaunchers((current) =>
      current.filter((item) => item.name !== name),
    );
  }),
});

const pending = new Map<string, Deferred.Deferred<void>>();
const decodeResult = Schema.decodeEffect(Schema.fromJsonString(MachineLaunchResult));

const run = Effect.fn("desktop.machineLaunchers.run")(function* (
  launcher: MachineLauncher,
  request: typeof MachineLaunchRequest.Type,
) {
  const environment = yield* DesktopEnvironment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const input = yield* encodeInput({ repository: request.repository, branch: request.branch });
  const child = yield* spawner.spawn(
    ChildProcess.make(launcher.executable, launcher.args, {
      cwd: environment.homeDirectory,
      stdin: Stream.encodeText(Stream.make(input + "\n")),
      stderr: "ignore",
      forceKillAfter: "2 seconds",
    }),
  );
  const [stdout, code] = yield* Effect.all(
    [
      child.stdout.pipe(
        Stream.decodeText(),
        Stream.runFold(
          (): string | null => "",
          (out, chunk) => (out === null || out.length + chunk.length > 65536 ? null : out + chunk),
        ),
      ),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  if (stdout === null || Number(code) !== 0) return null;
  return yield* decodeResult(stdout);
});

export const launch = makeIpcMethod({
  channel: IpcChannels.LAUNCH_MACHINE,
  payload: MachineLaunchRequest,
  result: Schema.NullOr(MachineLaunchResult),
  handler: Effect.fn("desktop.machineLaunchers.launch")(function* (request) {
    const settings = yield* DesktopAppSettings;
    const launcher = (yield* settings.get).machineLaunchers.find(
      (item) => item.name === request.name,
    );
    if (!launcher || pending.has(request.requestId)) return null;
    const cancelled = yield* Deferred.make<void>();
    pending.set(request.requestId, cancelled);
    return yield* run(launcher, request).pipe(
      Effect.scoped,
      Effect.raceFirst(Deferred.await(cancelled).pipe(Effect.as(null))),
      Effect.timeout("10 minutes"),
      Effect.orElseSucceed(() => null),
      Effect.ensuring(Effect.sync(() => pending.delete(request.requestId))),
    );
  }),
});

export const cancel = makeIpcMethod({
  channel: IpcChannels.CANCEL_MACHINE_LAUNCH,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.machineLaunchers.cancel")(function* (requestId) {
    const cancelled = pending.get(requestId);
    if (cancelled) yield* Deferred.succeed(cancelled, undefined);
  }),
});
