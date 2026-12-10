import {
  isBuiltInBotTemplateId,
  TemplateError,
  TemplateManifest,
  type TemplateVersion,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../../config.ts";
import { ProcessRunner } from "../../processRunner.ts";
import { parseCredentialRef } from "../credentials/parseCredentialRef.ts";
import { builtInTemplates } from "./builtIns.ts";

const isTemplateId = (value: string) =>
  /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value) && value === value.trim();
const manifestCodec = Schema.fromJsonString(TemplateManifest);
const decodeManifest = Schema.decodeEffect(manifestCodec);
const encodeManifest = Schema.encodeSync(manifestCodec);
const digestInput = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.String,
      Schema.String,
      Schema.String,
      Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
    ]),
  ),
);
const isTemplateError = Schema.is(TemplateError);
const invalidTemplate = () =>
  new TemplateError({ message: "The Bot Template is missing or invalid." });

export const make = Effect.gen(function* () {
  const { baseDir } = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner;
  const digest = yield* Digest.Digest;
  const sha256 = (bytes: Uint8Array) =>
    digest.digest(Digest.sha256, bytes).pipe(Effect.map(Hex.encode));
  const templatesRoot = path.join(baseDir, "bot-templates");
  const builtInsRoot = path.join(baseDir, "builtin-bot-templates");

  yield* Effect.forEach(builtInTemplates, ({ manifest, soul, prompt }) =>
    Effect.gen(function* () {
      const dir = path.join(builtInsRoot, manifest.id);
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(path.join(dir, "template.json"), encodeManifest(manifest));
      yield* fs.writeFileString(path.join(dir, "soul.md"), soul);
      yield* fs.writeFileString(path.join(dir, "prompt.md"), prompt);
    }),
  ).pipe(Effect.orDie);
  yield* fs.makeDirectory(templatesRoot, { recursive: true }).pipe(Effect.orDie);

  const readManifest = Effect.fn("TemplateLoader.readManifest")(function* (dir: string) {
    const entries = yield* fs.readDirectoryEntries(dir);
    if (
      !["template.json", "soul.md", "prompt.md"].every((name) =>
        entries.some((entry) => entry.name === name && entry.type === "File"),
      )
    )
      return yield* invalidTemplate();
    const manifestText = yield* fs.readFileString(path.join(dir, "template.json"));
    const manifest = yield* decodeManifest(manifestText);
    if (
      !isTemplateId(manifest.id) ||
      !manifest.displayName.trim() ||
      manifest.credentialRefs.some((ref) => typeof parseCredentialRef(ref) !== "string")
    ) {
      return yield* invalidTemplate();
    }
    return { manifest, manifestText, entries };
  });

  const readDefinition = Effect.fn("TemplateLoader.readDefinition")(function* (dir: string) {
    const definition = yield* readManifest(dir);
    const [soul, prompt] = yield* Effect.all([
      fs.readFileString(path.join(dir, "soul.md")),
      fs.readFileString(path.join(dir, "prompt.md")),
    ]);
    return { ...definition, soul, prompt };
  });

  const skillFiles = Effect.fn("TemplateLoader.skillFiles")(function* (
    dir: string,
    relative: string,
  ): Effect.fn.Return<
    ReadonlyArray<readonly [string, Uint8Array]>,
    TemplateError | import("effect/PlatformError").PlatformError
  > {
    const entries = yield* fs.readDirectoryEntries(path.join(dir, relative));
    const groups = yield* Effect.forEach(
      entries.toSorted((a, b) => a.name.localeCompare(b.name)),
      (entry) => {
        const name = relative + "/" + entry.name;
        if (entry.type === "Directory") return skillFiles(dir, name);
        if (entry.type === "File")
          return fs
            .readFile(path.join(dir, name))
            .pipe(Effect.map((data) => [[name, data] as const]));
        return Effect.fail(invalidTemplate());
      },
    );
    return groups.flat();
  });

  const readSkills = (dir: string, entries: ReadonlyArray<FileSystem.DirectoryEntry>) => {
    const skills = entries.find((entry) => entry.name === "skills");
    if (!skills) return Effect.succeed([]);
    return skills.type === "Directory" ? skillFiles(dir, "skills") : Effect.fail(invalidTemplate());
  };

  const load = Effect.fn("TemplateLoader.load")(function* (templateId: string) {
    if (!isTemplateId(templateId)) return yield* invalidTemplate();
    const builtIn = isBuiltInBotTemplateId(templateId);
    const root = builtIn ? builtInsRoot : templatesRoot;
    const entries = yield* fs.readDirectoryEntries(root);
    if (!entries.some((entry) => entry.name === templateId && entry.type === "Directory")) {
      return yield* invalidTemplate();
    }
    const dir = path.join(root, templateId);
    const {
      manifest,
      manifestText,
      entries: definitionEntries,
      soul,
      prompt,
    } = yield* readDefinition(dir);
    if (manifest.id !== templateId) return yield* invalidTemplate();
    const skills = yield* readSkills(dir, definitionEntries);
    const sha = builtIn
      ? null
      : yield* Effect.gen(function* () {
          const result = yield* processRunner.run({
            command: "git",
            cwd: dir,
            args: ["rev-parse", "--show-toplevel", "HEAD"],
            timeout: "5 seconds",
          });
          if (result.code !== 0) return null;
          const output = result.stdout.trimEnd();
          const separator = output.lastIndexOf("\n");
          const gitRoot = output.slice(0, separator).replace(/\r$/, "");
          const templateDir = yield* fs.realPath(dir);
          return path.relative(templateDir, gitRoot) === "" ? output.slice(separator + 1) : null;
        }).pipe(Effect.orElseSucceed(() => null));
    if (sha) {
      const version: TemplateVersion = { kind: "git", sha };
      return { manifest, soul, prompt, version, dir };
    }
    const skillDigests = yield* Effect.forEach(skills, ([name, content]) =>
      sha256(content).pipe(Effect.map((hex) => [name, hex] as const)),
    );
    const bytes = new TextEncoder().encode(digestInput([manifestText, soul, prompt, skillDigests]));
    const version: TemplateVersion = { kind: "digest", sha256: yield* sha256(bytes) };
    return { manifest, soul, prompt, version, dir };
  }, Effect.mapError(invalidTemplate));

  const list = Effect.fn("TemplateLoader.list")(function* () {
    const imported = yield* fs.readDirectoryEntries(templatesRoot);
    const definitions = yield* Effect.forEach(
      imported
        .filter(
          (entry) =>
            entry.type === "Directory" &&
            isTemplateId(entry.name) &&
            !isBuiltInBotTemplateId(entry.name),
        )
        .toSorted((a, b) => a.name.localeCompare(b.name)),
      (entry) =>
        readManifest(path.join(templatesRoot, entry.name)).pipe(
          Effect.map(({ manifest }) => (manifest.id === entry.name ? [manifest] : [])),
          Effect.orElseSucceed(() => []),
        ),
    );
    return [...builtInTemplates.map(({ manifest }) => manifest), ...definitions.flat()];
  }, Effect.mapError(invalidTemplate));

  const importDir = Effect.fn("TemplateLoader.importDir")(
    function* (sourceDir: string) {
      const {
        manifest,
        manifestText,
        entries: definitionEntries,
        soul,
        prompt,
      } = yield* readDefinition(sourceDir);
      if (isBuiltInBotTemplateId(manifest.id))
        return yield* new TemplateError({ message: "This Template ID is reserved." });
      const skills = yield* readSkills(sourceDir, definitionEntries);
      const target = path.join(templatesRoot, manifest.id);
      if (yield* fs.exists(target))
        return yield* new TemplateError({ message: "A Template with this ID already exists." });
      const stage = yield* fs.makeTempDirectory({ directory: templatesRoot, prefix: ".import-" });
      return yield* Effect.gen(function* () {
        yield* fs.writeFileString(path.join(stage, "template.json"), manifestText);
        yield* fs.writeFileString(path.join(stage, "soul.md"), soul);
        yield* fs.writeFileString(path.join(stage, "prompt.md"), prompt);
        for (const [name, data] of skills) {
          const file = path.join(stage, name);
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFile(file, data);
        }
        yield* fs.rename(stage, target);
        return manifest;
      }).pipe(
        Effect.ensuring(fs.remove(stage, { recursive: true, force: true }).pipe(Effect.ignore)),
      );
    },
    Effect.mapError((error) => (isTemplateError(error) ? error : invalidTemplate())),
  );

  return { list, load, importDir };
});
