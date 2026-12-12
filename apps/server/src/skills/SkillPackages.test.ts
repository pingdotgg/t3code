import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as ServerConfig from "../config.ts";
import * as SkillPackages from "./SkillPackages.ts";

it.effect.each(["skills", "mtskills"] as const)(
  "prepares %s with the public or explicit enterprise registry",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${directory}/bin`);
      yield* fs.writeFileString(`${directory}/bin/npm`, "#!/bin/sh\n", { mode: 0o755 });
      const calls: ReadonlyArray<string>[] = [];
      yield* Effect.gen(function* () {
        const packages = yield* SkillPackages.SkillPackages;
        yield* packages.prepare({
          id: kind,
          label: kind,
          kind,
          enabled: true,
          executable: "",
          registry: "https://enterprise.example.test/",
        });
      }).pipe(
        Effect.provide(
          SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
        ),
        Effect.provideService(HostProcess.Environment, { PATH: `${directory}/bin` }),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
            calls.push(command.args.map(String));
            expect(command.options.env?.npm_config_registry).toBe(
              "https://enterprise.example.test/",
            );
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(0),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }),
        ),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]?.includes("--registry=https://registry.npmjs.org/")).toBe(kind === "skills");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "installs a custom mtskills package using its supported noninteractive target-directory protocol",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const environment = yield* HostProcess.Environment;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mtskills-protocol-" });
      const script = `${directory}/installer.mjs`;
      // mtskills 9.6 accepts --sync-agents, but does not define the negated option.
      yield* fs.writeFileString(
        script,
        `#!/usr/bin/env -S node --conditions=private-installer
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
if (!process.execArgv.includes("--conditions=private-installer")) process.exit(4);
if (spawnSync("node", ["--version"]).status !== 0) process.exit(3);
const { values, positionals } = parseArgs({ allowPositionals: true, options: { "target-dir": { type: "string" }, yes: { type: "boolean", short: "y" }, id: { type: "string" } } });
if (positionals[0] !== "i" || !values.yes || !values["target-dir"] || realpathSync(dirname(values["target-dir"])) !== realpathSync(process.cwd())) process.exit(2);
const target = join(values["target-dir"], "custom-skill");
mkdirSync(target, { recursive: true });
writeFileSync(join(target, "SKILL.md"), "---\\nname: custom-skill\\ndescription: Custom installer package\\n---\\n");
writeFileSync(join(target, "resource.txt"), "bundled");
`,
      );
      yield* fs.chmod(script, 0o755);
      const staleBin = `${directory}/stale-bin`;
      yield* fs.makeDirectory(staleBin);
      yield* fs.writeFileString(`${staleBin}/node`, "#!/bin/sh\nexit 42\n");
      yield* fs.chmod(`${staleBin}/node`, 0o755);
      const runtime = `${directory}/Electron`;
      yield* fs.symlink(process.execPath, runtime);
      const isolatedEnv = { ...environment, PATH: staleBin };
      const result = yield* Effect.gen(function* () {
        const packages = yield* SkillPackages.SkillPackages;
        return yield* packages.fetch({
          source: {
            id: "custom",
            label: "Internal market",
            kind: "mtskills",
            enabled: true,
            executable: script,
            registry: "",
          },
          locator: "custom-skill",
          skill: "",
          staging: `${directory}/staging`,
        });
      }).pipe(
        Effect.provide(
          SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
        ),
        Effect.provideService(HostProcess.Environment, isolatedEnv),
        Effect.provideService(HostProcess.ExecutablePath, runtime),
      );
      expect(result.name).toBe("custom-skill");
      expect(yield* fs.readFileString(`${result.directory}/resource.txt`)).toBe("bundled");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live("ignores runtime cache while still matching legacy digests", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-runtime-cache-" });
    const skill = `${directory}/skill`;
    yield* fs.makeDirectory(`${skill}/.cache`, { recursive: true });
    yield* fs.writeFileString(
      `${skill}/SKILL.md`,
      "---\nname: cached\ndescription: Cached skill\n---\n",
    );
    yield* fs.writeFileString(`${skill}/resource.txt`, "content");
    yield* fs.writeFileString(`${skill}/.cache/artifact.txt`, "runtime");
    yield* fs.writeFileString(`${skill}/.DS_Store`, "metadata");
    yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      const current = yield* packages.inspect(skill);
      const legacy = yield* packages.inspect(skill, undefined, true);
      expect(current.files.map((file) => file.path).toSorted()).toEqual([
        "SKILL.md",
        "resource.txt",
      ]);
      expect(legacy.files.map((file) => file.path).toSorted()).toEqual([
        ".DS_Store",
        ".cache/artifact.txt",
        "SKILL.md",
        "resource.txt",
      ]);
      expect(current.digest).not.toBe(legacy.digest);
      expect(yield* packages.matchesDigest(current, legacy.digest)).toBe(true);
    }).pipe(
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live("fetchAll returns every valid local skill in one pass", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-fetch-all-" });
    const repository = `${directory}/repository`;
    for (const [name, description] of [
      ["alpha", "Alpha skill"],
      ["beta", "Beta skill"],
    ] as const) {
      yield* fs.makeDirectory(`${repository}/${name}`, { recursive: true });
      yield* fs.writeFileString(
        `${repository}/${name}/SKILL.md`,
        `---\nname: ${name}\ndescription: ${description}\n---\n`,
      );
    }
    // Nested template SKILL.md files are not installable skills.
    yield* fs.makeDirectory(`${repository}/templates/nested`, { recursive: true });
    yield* fs.writeFileString(`${repository}/templates/nested/SKILL.md`, "# Template\n");
    yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      const source = {
        id: "local",
        label: "Local",
        kind: "local" as const,
        enabled: true,
        executable: "",
        registry: "",
      };
      const result = yield* packages.fetchAll({
        source,
        locator: repository,
        staging: `${directory}/staging`,
      });
      const root = yield* fs.realPath(repository);
      expect(result.root).toBe(root);
      expect(result.candidates.map((candidate) => candidate.name).toSorted()).toEqual([
        "alpha",
        "beta",
      ]);
      expect(result.candidates.map((candidate) => candidate.directory).toSorted()).toEqual([
        `${root}/alpha`,
        `${root}/beta`,
      ]);

      const filtered = yield* packages.fetchAll({
        source,
        locator: repository,
        skill: "beta",
        staging: `${directory}/staging-filtered`,
      });
      expect(filtered.candidates.map((candidate) => candidate.name)).toEqual(["beta"]);
    }).pipe(
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live("fetchAll discovers multiple skills from one installer download", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fetch-all-installer-" });
    const script = `${directory}/installer.mjs`;
    yield* fs.writeFileString(
      script,
      `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const root = join(process.cwd(), ".agents", "skills");
for (const [name, description] of [["alpha", "Alpha skill"], ["beta", "Beta skill"]]) {
  const target = join(root, name);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "SKILL.md"), "---\\nname: " + name + "\\ndescription: " + description + "\\n---\\n");
}
const template = join(root, "template");
mkdirSync(template, { recursive: true });
writeFileSync(join(template, "SKILL.md"), "# Template\\n");
`,
    );
    yield* fs.chmod(script, 0o755);
    const staging = `${directory}/staging`;
    yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      const result = yield* packages.fetchAll({
        source: {
          id: "custom",
          label: "Custom",
          kind: "skills",
          enabled: true,
          executable: script,
          registry: "",
        },
        locator: "owner/repo",
        staging,
      });
      expect(result.root).toBe(yield* fs.realPath(`${staging}/.agents/skills`));
      expect(result.candidates.map((candidate) => candidate.name).toSorted()).toEqual([
        "alpha",
        "beta",
      ]);
      for (const candidate of result.candidates) {
        const inspected = yield* packages.inspect(candidate.directory);
        expect(inspected.name).toBe(candidate.name);
        expect(inspected.description).toBe(candidate.description);
        expect(inspected.files.map((file) => file.path)).toContain("SKILL.md");
      }
    }).pipe(
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live("preserves installer diagnostics without credentials or terminal escapes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-failure-" });
    const script = `${directory}/installer.mjs`;
    yield* fs.writeFileString(
      script,
      `#!/usr/bin/env node
console.error("\\u001b[31mERR_UNKNOWN_BUILTIN_MODULE: node:stream/promises\\u001b[0m");
console.error("https://user:password@example.com/repo?token=private Bearer private-token");
console.log("x".repeat(10000));
process.exit(1);
`,
    );
    yield* fs.chmod(script, 0o755);
    const result = yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      return yield* packages.diagnose({
        id: "custom",
        label: "Custom",
        kind: "skills",
        enabled: true,
        executable: script,
        registry: "",
      });
    }).pipe(
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure._tag).toBe("SkillManagerError");
      if (result.failure._tag !== "SkillManagerError") return;
      expect(result.failure.diagnostics).toContain(
        "ERR_UNKNOWN_BUILTIN_MODULE: node:stream/promises",
      );
      expect(result.failure.diagnostics).toContain("exit code 1");
      expect(result.failure.diagnostics).not.toMatch(/password|private|\u001b/);
      expect(result.failure.diagnostics!.length).toBeLessThanOrEqual(4100);
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("validates relative skill paths and pages text files by line", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-path-" });
    const skill = `${directory}/skill`;
    yield* fs.makeDirectory(`${skill}/references`, { recursive: true });
    yield* fs.writeFileString(
      `${skill}/SKILL.md`,
      "---\nname: paged\ndescription: Paged skill\n---\n",
    );
    yield* fs.writeFileString(`${skill}/references/lines.txt`, "a\nb\nc\nd\n");
    yield* fs.writeFileString(`${directory}/outside.txt`, "outside");
    yield* fs.symlink(`${directory}/outside.txt`, `${skill}/references/escape.txt`);

    for (const path of [
      "",
      "/absolute.txt",
      "trailing/",
      "dir\\file.txt",
      "colon:name.txt",
      "nul\u0000name.txt",
      ".",
      "..",
      "./relative.txt",
      "empty//segment.txt",
    ])
      expect(SkillPackages.validateRelativeSkillPath(path), path).not.toBeNull();
    expect(SkillPackages.validateRelativeSkillPath("references/lines.txt")).toBeNull();
    expect(SkillPackages.validateRelativeSkillPath(".gitignore")).toBeNull();
    for (const path of [
      ".git/config",
      "node_modules/pkg/index.js",
      ".cache/artifact",
      ".DS_Store",
      "references/__pycache__/module.pyc",
    ])
      expect(
        SkillPackages.validateRelativeSkillPath(path, { forbidReserved: true }),
        path,
      ).not.toBeNull();

    yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      expect(yield* packages.readFileText(skill, "references/lines.txt")).toEqual({
        text: "a\nb\nc\nd\n",
        truncated: false,
      });
      expect(
        yield* packages.readFileText(skill, "references/lines.txt", {
          startLine: 2,
          maxLines: 2,
        }),
      ).toEqual({ text: "b\nc\n", truncated: true });
      expect(yield* packages.readFileText(skill, "references/lines.txt", { startLine: 4 })).toEqual(
        { text: "d\n", truncated: false },
      );

      const missing = yield* packages
        .readFileText(skill, "references/missing.txt")
        .pipe(Effect.result);
      expect(missing._tag).toBe("Failure");
      if (missing._tag === "Failure") expect(missing.failure.reason).toBe("not-found");
      const escaped = yield* packages
        .readFileText(skill, "references/escape.txt")
        .pipe(Effect.result);
      expect(escaped._tag).toBe("Failure");
      if (escaped._tag === "Failure") expect(escaped.failure.reason).toBe("invalid-package");
    }).pipe(
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("pages text files larger than the one-shot limit by line", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-paged-" });
    const skill = `${directory}/skill`;
    yield* fs.makeDirectory(`${skill}/references`, { recursive: true });
    yield* fs.writeFileString(
      `${skill}/SKILL.md`,
      "---\nname: paged\ndescription: Paged skill\n---\n",
    );
    // 9000 lines of 32 bytes: over the one-shot limit but well under the paging ceiling.
    const line = (index: number) => `${String(index).padStart(4, "0")}${"z".repeat(27)}\n`;
    const content = Array.from({ length: 9000 }, (_, index) => line(index)).join("");
    expect(new TextEncoder().encode(content).length).toBeGreaterThan(
      SkillPackages.MAX_SKILL_TEXT_FILE_BYTES,
    );
    yield* fs.writeFileString(`${skill}/references/long.txt`, content);

    yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      const read = (options?: { readonly startLine?: number; readonly maxLines?: number }) =>
        packages.readFileText(skill, "references/long.txt", options);
      expect(yield* read()).toEqual({ text: "", truncated: true });
      expect(yield* read({ startLine: 1, maxLines: 5 })).toEqual({
        text: Array.from({ length: 5 }, (_, index) => line(index)).join(""),
        truncated: true,
      });
      expect(yield* read({ startLine: 8999, maxLines: 2 })).toEqual({
        text: line(8998) + line(8999),
        truncated: false,
      });
      // The byte cap truncates on a line boundary instead of cutting a line in half.
      const capped = yield* read({ startLine: 1, maxLines: 9000 });
      expect(new TextEncoder().encode(capped.text).length).toBe(256 * 1024);
      expect(capped.text.endsWith("\n")).toBe(true);
      expect(capped.truncated).toBe(true);

      // A single line wider than the chunk limit still returns a valid UTF-8 prefix.
      const wideLine = "é".repeat(SkillPackages.MAX_SKILL_TEXT_FILE_BYTES);
      yield* fs.writeFileString(`${skill}/references/wide.txt`, wideLine);
      const wide = yield* packages.readFileText(skill, "references/wide.txt", {
        startLine: 1,
        maxLines: 1,
      });
      const wideBytes = new TextEncoder().encode(wide.text);
      expect(wide.text.length).toBeGreaterThan(0);
      expect(wideBytes.length).toBeLessThanOrEqual(SkillPackages.MAX_SKILL_TEXT_FILE_BYTES);
      expect(new TextDecoder("utf-8", { fatal: true }).decode(wideBytes)).toBe(wide.text);
      expect(wide.truncated).toBe(true);
    }).pipe(
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("emits a single SkillPackages.discover span across nested directories", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-discover-span-" });
    const repository = `${directory}/repository`;
    yield* fs.makeDirectory(`${repository}/nested/group/alpha`, { recursive: true });
    yield* fs.makeDirectory(`${repository}/nested/empty/deep`, { recursive: true });
    yield* fs.writeFileString(
      `${repository}/nested/group/alpha/SKILL.md`,
      "---\nname: alpha\ndescription: Nested skill\n---\n",
    );
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const result = yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      return yield* packages.fetchAll({
        source: {
          id: "local",
          label: "Local",
          kind: "local",
          enabled: true,
          executable: "",
          registry: "",
        },
        locator: repository,
        staging: `${directory}/staging`,
      });
    }).pipe(
      Effect.withTracer(tracer),
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
    expect(result.candidates.map((candidate) => candidate.name)).toEqual(["alpha"]);
    const discoverSpans = spans.filter((span) => span.name === "SkillPackages.discover");
    expect(discoverSpans).toHaveLength(1);
    expect(discoverSpans[0]?.status._tag).toBe("Ended");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("emits a single SkillPackages.copy span across nested directories", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-copy-span-" });
    const skill = `${directory}/skill`;
    const destination = `${directory}/destination`;
    yield* fs.makeDirectory(`${skill}/references/nested/deep`, { recursive: true });
    yield* fs.makeDirectory(`${skill}/scripts/helpers`, { recursive: true });
    yield* fs.writeFileString(
      `${skill}/SKILL.md`,
      "---\nname: nested-copy\ndescription: Nested copy skill\n---\n",
    );
    yield* fs.writeFileString(`${skill}/references/nested/deep/guide.md`, "# Guide\n");
    yield* fs.writeFileString(`${skill}/scripts/helpers/run.sh`, "#!/bin/sh\necho ok\n");
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const result = yield* Effect.gen(function* () {
      const packages = yield* SkillPackages.SkillPackages;
      return yield* packages.inspect(skill, destination);
    }).pipe(
      Effect.withTracer(tracer),
      Effect.provide(
        SkillPackages.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
      ),
    );
    expect(result.files.map((file) => file.path)).toEqual([
      "SKILL.md",
      "references/nested/deep/guide.md",
      "scripts/helpers/run.sh",
    ]);
    const copySpans = spans.filter((span) => span.name === "SkillPackages.copy");
    expect(copySpans).toHaveLength(1);
    expect(copySpans[0]?.status._tag).toBe("Ended");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
