import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { msg } from "gt-i18n";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { m } from "../i18n/messages.ts";
import { APP_BASE_NAME } from "./DesktopAppName.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const MARKER_FILE_NAME = "t3-data-import-offered";
const DATABASE_FILE_NAME = "statev2.sqlite";
/** Owned by the running server or dev runner that wrote them; a copy would claim their lock. */
const RUNTIME_FILE_NAMES = new Set([
  "server-owner.sqlite",
  "server-owner.sqlite-journal",
  "server-runtime.json",
  "dev-runner.sqlite",
  "dev-runner-owner.txt",
  "logs",
]);

const NOEHARNESS_ONLY_FILE_NAMES = ["vault.json", "client-state"];

/**
 * NoeHarness keeps its data in ~/.noeharness, apart from T3 Code's ~/.t3. Once, it offers to copy
 * the newest T3 Code data folder in, so moving to NoeHarness does not start from nothing. The
 * source is only read; NoeHarness's own folder is kept beside it as a backup.
 */
export const offerT3DataImport = Effect.fn("desktop.t3DataImport.offer")(
  function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dialog = yield* ElectronDialog.ElectronDialog;

    if (environment.isDevelopment) return;
    if (environment.baseDir !== path.join(environment.homeDirectory, ".noeharness")) return;
    const marker = path.join(environment.baseDir, MARKER_FILE_NAME);
    if (yield* fs.exists(marker)) return;

    const databaseMtime = (directory: string) =>
      fs.stat(path.join(directory, DATABASE_FILE_NAME)).pipe(
        Effect.map((info) =>
          Option.getOrElse(
            Option.map(info.mtime, (date) => date.getTime()),
            () => 0,
          ),
        ),
        Effect.option,
      );
    let source: { readonly directory: string; readonly mtime: number } | null = null;
    for (const name of ["userdata", "dev"]) {
      const directory = path.join(environment.homeDirectory, ".t3", name);
      const mtime = yield* databaseMtime(directory);
      if (Option.isSome(mtime) && (source === null || mtime.value > source.mtime)) {
        source = { directory, mtime: mtime.value };
      }
    }

    yield* fs.makeDirectory(environment.baseDir, { recursive: true });
    yield* fs.writeFileString(marker, "");
    if (source === null) return;

    const hasOwnData = Option.isSome(yield* databaseMtime(environment.stateDir));
    const { response } = yield* dialog.showMessageBox({
      type: "question",
      title: m(msg`Import your T3 Code threads?`),
      message: m(msg`Copy your threads and projects from T3 Code into ${{ app: APP_BASE_NAME }}?`),
      detail: hasOwnData
        ? m(
            msg`They are copied from ${{ source: source.directory }}, which stays as it is. ${{ app: APP_BASE_NAME }}'s current threads are replaced and kept in a backup folder beside them. Quit T3 Code first. This is asked only once.`,
          )
        : m(
            msg`They are copied from ${{ source: source.directory }}, which stays as it is. Quit T3 Code first. This is asked only once.`,
          ),
      buttons: [m(msg("Import")), m(msg("Not now"))],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return;

    const stamp = DateTime.formatIso(yield* DateTime.now).replaceAll(":", "-");
    const backup = `${environment.stateDir}-backup-${stamp}`;
    const hadOwnFolder = yield* fs.exists(environment.stateDir);
    if (hadOwnFolder) yield* fs.rename(environment.stateDir, backup);
    yield* fs.makeDirectory(environment.stateDir, { recursive: true });
    for (const name of yield* fs.readDirectory(source.directory)) {
      if (RUNTIME_FILE_NAMES.has(name)) continue;
      yield* fs.copy(path.join(source.directory, name), path.join(environment.stateDir, name));
    }
    // T3 Code has no vault or board of its own, so NoeHarness's stay.
    for (const name of hadOwnFolder ? NOEHARNESS_ONLY_FILE_NAMES : []) {
      const kept = path.join(backup, name);
      if (yield* fs.exists(kept)) yield* fs.copy(kept, path.join(environment.stateDir, name));
    }
    yield* Effect.logInfo("Imported T3 Code data", { source: source.directory });
  },
  // An import that goes wrong must never keep the app from starting.
  Effect.catchCause((cause) => Effect.logWarning("Could not import T3 Code data", cause)),
);
