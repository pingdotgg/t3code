#!/usr/bin/env node
// Says whether a Chrome Web Store package differs from the one in the store in a way worth a
// review, and whether a person has to look at it first.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Esbuild from "esbuild";
import JSZip from "jszip";

export class ExtensionPackageError extends Schema.TaggedError<ExtensionPackageError>()(
  "ExtensionPackageError",
  { problem: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.problem;
  }
}

const decodeManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export interface PackageVerdict {
  /** `same`: nothing to submit. `ask`: a person decides first, for `reasons`. */
  readonly verdict: "same" | "submit" | "ask";
  readonly reasons: ReadonlyArray<string>;
}

// The store build is not minified, so the bundler's comment above each module is still there.
const MODULE_START = /^\/\/ (?:\.\.\/|src\/)/m;
const CONSENT_MODULE = "// src/popup/consentText.ts\n";

/** The code without comments and layout, where paths and versions of libraries would show. */
const codeOnly = (code: string) =>
  Effect.tryPromise({
    try: () =>
      Esbuild.transform(code, { minifyWhitespace: true, legalComments: "none", charset: "utf8" }),
    catch: (cause) =>
      new ExtensionPackageError({ problem: "A script in the package cannot be parsed.", cause }),
  }).pipe(Effect.map((result) => result.code));

const readPackage = Effect.fn("readExtensionPackage")(function* (bytes: Uint8Array) {
  const unzip = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        new ExtensionPackageError({ problem: "The package is not a readable zip.", cause }),
    });
  const zip = yield* unzip(() => JSZip.loadAsync(bytes));
  const files = new Map<string, Buffer>();
  for (const entry of Object.values(zip.files)) {
    if (!entry.dir) files.set(entry.name, yield* unzip(() => entry.async("nodebuffer")));
  }
  const { version, version_name, ...manifest } = yield* decodeManifest(
    files.get("manifest.json")?.toString("utf8"),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new ExtensionPackageError({ problem: "The package has no readable manifest.json.", cause }),
    ),
  );
  files.delete("manifest.json");
  // The build writes its own version into the code, which differs in every release.
  const versions = [version, version_name].filter((known) => typeof known === "string");
  const unversioned = (code: string) =>
    versions.reduce((text, known) => text.replaceAll(`"${known}"`, '"VERSION"'), code);

  let consent: string | undefined;
  const contents: Record<string, string> = {};
  for (const [name, content] of files) {
    if (!name.endsWith(".js")) {
      contents[name] = content.toString("base64");
      continue;
    }
    const code = content.toString("utf8");
    contents[name] = unversioned(yield* codeOnly(code));
    const at = code.indexOf(CONSENT_MODULE);
    if (at !== -1) {
      consent = yield* codeOnly(code.slice(at + CONSENT_MODULE.length).split(MODULE_START)[0]!);
    }
  }
  return { manifest: yield* encodeJson(manifest), consent, contents };
});

/** What to do with the package `next`, given the one the store has. */
export const compareExtensionPackages = Effect.fn("compareExtensionPackages")(function* (
  live: Uint8Array,
  next: Uint8Array,
): Effect.fn.Return<PackageVerdict, ExtensionPackageError | Schema.SchemaError> {
  const before = yield* readPackage(live);
  const after = yield* readPackage(next);
  const reasons: Array<string> = [];
  if (before.manifest !== after.manifest) {
    reasons.push(
      "The manifest changed. New permissions need a reason in the store's privacy form, and can turn the extension off until each user accepts them.",
    );
  }
  // Not finding the text counts as a change: a silent miss would submit one nobody checked.
  if (after.consent === undefined || before.consent !== after.consent) {
    reasons.push(
      "The text users agree to changed. The privacy policy and the store's privacy form must say the same, and users who agreed to the old text must be asked again.",
    );
  }
  if (reasons.length > 0) return { verdict: "ask", reasons };
  const names = new Set([...Object.keys(before.contents), ...Object.keys(after.contents)]);
  const changed = [...names].filter((name) => before.contents[name] !== after.contents[name]);
  return changed.length === 0
    ? { verdict: "same", reasons: [] }
    : { verdict: "submit", reasons: changed.toSorted().map((name) => `${name} changed.`) };
});

const command = Command.make(
  "compare-extension-packages",
  {
    live: Argument.File("live", { mustExist: true }).pipe(
      Argument.withDescription("The package of the version the store has."),
    ),
    next: Argument.File("next", { mustExist: true }).pipe(
      Argument.withDescription("The package that could be submitted."),
    ),
  },
  ({ live, next }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const verdict = yield* compareExtensionPackages(
        yield* fs.readFile(live),
        yield* fs.readFile(next),
      );
      yield* Console.log(yield* encodeJson(verdict));
    }),
).pipe(Command.withDescription("Compare two Chrome Web Store packages of the extension."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
