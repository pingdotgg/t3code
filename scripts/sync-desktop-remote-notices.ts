#!/usr/bin/env node
// Writes the license text of every crate in native/desktop-remote/Cargo.lock. Run it after
// the lock file changes; the crate's `notices` test fails until the two agree.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const LICENSE_FILE = /^(?:licen[cs]e|copying|unlicense)/i;
// Crates published without their license file, by repository.
const FALLBACK_LICENSES: Readonly<Record<string, string>> = {
  "https://github.com/madsmtm/objc2": "licenses/objc2.txt",
};

const Crate = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  license: Schema.NullOr(Schema.String),
  repository: Schema.NullOr(Schema.String),
  manifest_path: Schema.String,
  source: Schema.NullOr(Schema.String),
});
type Crate = typeof Crate.Type;

const decodeMetadata = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ packages: Schema.Array(Crate) })),
);

export class CrateLicenseMissingError extends Schema.TaggedError<CrateLicenseMissingError>()(
  "CrateLicenseMissingError",
  { crate: Schema.String, version: Schema.String },
) {
  override get message(): string {
    return `${this.crate} ${this.version} ships no license file; add a fallback.`;
  }
}

const licenseTexts = Effect.fn("licenseTexts")(function* (crate: Crate, crateDirectory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(crate.manifest_path);
  const files = (yield* fs.readDirectory(directory))
    .filter((file) => LICENSE_FILE.test(file))
    .toSorted();
  // Every dual-licensed crate here offers MIT; terms joined by AND (IJG, Unicode) ship as well.
  const mit = files.filter((file) => /mit/i.test(file));
  const chosen =
    mit.length > 0
      ? [...mit, ...files.filter((file) => !/mit|apache|unlicense|copying/i.test(file))]
      : files;
  if (chosen.length > 0) {
    return yield* Effect.forEach(chosen, (file) => fs.readFileString(path.join(directory, file)));
  }
  const fallback = FALLBACK_LICENSES[crate.repository ?? ""];
  if (fallback === undefined) {
    return yield* new CrateLicenseMissingError({ crate: crate.name, version: crate.version });
  }
  return [yield* fs.readFileString(path.join(crateDirectory, fallback))];
});

export const syncDesktopRemoteNotices = Effect.fn("syncDesktopRemoteNotices")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const crateDirectory = yield* path.fromFileUrl(
    new URL("../native/desktop-remote/", import.meta.url),
  );
  const metadata = yield* spawner
    .string(
      ChildProcess.make("cargo", ["metadata", "--locked", "--format-version", "1"], {
        cwd: crateDirectory,
        stderr: "inherit",
      }),
    )
    .pipe(Effect.flatMap(decodeMetadata));

  // Crates that share a license file share a section.
  const sections = new Map<string, Array<string>>();
  for (const crate of metadata.packages
    .filter((crate) => crate.source !== null)
    .toSorted((left, right) =>
      `${left.name} ${left.version}`.localeCompare(`${right.name} ${right.version}`),
    )) {
    const text = (yield* licenseTexts(crate, crateDirectory))
      .map((license) => license.replaceAll("\r\n", "\n").trim())
      .join("\n\n");
    const crates = sections.get(text) ?? [];
    crates.push(`${crate.name} ${crate.version} (${crate.license ?? "see below"})`);
    sections.set(text, crates);
  }

  const rule = "=".repeat(72);
  const notices = path.join(crateDirectory, "THIRD_PARTY_NOTICES.txt");
  yield* fs.writeFileString(
    notices,
    [
      // jpeg-encoder's IJG license asks for this sentence wherever only the binary ships.
      "t3-desktop-remote is built from these Rust crates. This software is based in part on the work of the Independent JPEG Group.",
      ...[...sections].map(([text, crates]) => `${rule}\n${crates.join("\n")}\n${rule}\n\n${text}`),
    ].join("\n\n") + "\n",
  );
  yield* Effect.log(`[desktop-remote-notices] Wrote ${notices}`);
});

const command = Command.make("sync-desktop-remote-notices", {}, syncDesktopRemoteNotices).pipe(
  Command.withDescription("Write the license notices of the remote desktop helper's crates."),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
