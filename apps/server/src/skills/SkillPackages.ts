import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as YAML from "yaml";
import { SkillManagerError, type SkillSource } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { routineSpan } from "@t3tools/shared/observability";
import { officialNpmRegistryArgs } from "@t3tools/shared/npmRegistry";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { sanitizeFailureText } from "@t3tools/provider-core/server/failure";
import * as NodeUtil from "node:util";
import * as ServerConfig from "../config.ts";
import { makeSkillInstallerNode } from "./skillInstallerNode.ts";

const metadataSchema = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/)),
  description: Schema.String.check(Schema.isMinLength(1)),
  version: Schema.optionalKey(Schema.String),
});
const decodeMetadata = Schema.decodeUnknownEffect(metadataSchema);
const isSkillManagerError = Schema.is(SkillManagerError);
interface PackageInput {
  readonly source: SkillSource;
  readonly locator: string;
  readonly skill: string;
  readonly staging: string;
}
interface FetchAllInput {
  readonly source: SkillSource;
  readonly locator: string;
  readonly skill?: string;
  readonly staging: string;
}
interface PackageFile {
  readonly path: string;
  readonly hash: string;
  readonly text: string;
  readonly truncated: boolean;
}
export const MAX_SKILL_TEXT_FILE_BYTES = 256 * 1024;
// Reading a slice of a long document may inspect a bigger file, but never unbounded.
const MAX_PAGED_SKILL_TEXT_FILE_BYTES = 4 * 1024 * 1024;
const RESERVED_SKILL_SEGMENTS = new Set([".git", "node_modules", ".cache"]);
/** A portable, package-relative path, or English diagnostics the caller can surface. */
export function validateRelativeSkillPath(
  relativePath: string,
  options?: { readonly forbidReserved?: boolean },
): string | null {
  if (relativePath.length === 0) return "A skill file path is required.";
  if (/^[/\\]|[/\\]$/.test(relativePath))
    return "Skill file paths must be relative and cannot start or end with a separator.";
  if (/[\\:\0]/.test(relativePath))
    return "Skill file paths cannot contain a backslash, `:` or NUL bytes.";
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
    return "Skill file paths cannot contain empty, `.` or `..` segments.";
  if (options?.forbidReserved) {
    const name = segments.at(-1) ?? "";
    if (
      segments.some((segment) => RESERVED_SKILL_SEGMENTS.has(segment)) ||
      name === ".DS_Store" ||
      (segments.at(-2) === "__pycache__" && name.endsWith(".pyc"))
    )
      return "This skill file path is reserved for skill tooling.";
  }
  return null;
}
interface PackageContents {
  readonly name: string;
  readonly description: string;
  readonly digest: string;
  readonly directory: string;
  readonly version?: string;
  readonly files: ReadonlyArray<PackageFile>;
  readonly truncated: boolean;
}
export class SkillPackages extends Context.Service<
  SkillPackages,
  {
    readonly prepare: (source: SkillSource) => Effect.Effect<string, SkillManagerError>;
    readonly metadata: (
      directory: string,
    ) => Effect.Effect<{ readonly name: string; readonly description: string }, SkillManagerError>;
    readonly inspect: (
      directory: string,
      destination?: string,
      includeRuntimeCache?: boolean,
    ) => Effect.Effect<PackageContents, SkillManagerError>;
    readonly readFileText: (
      directory: string,
      relativePath: string,
      options?: { readonly startLine?: number; readonly maxLines?: number },
    ) => Effect.Effect<{ readonly text: string; readonly truncated: boolean }, SkillManagerError>;
    readonly matchesDigest: (
      pkg: PackageContents,
      digest: string,
    ) => Effect.Effect<boolean, SkillManagerError>;
    readonly diagnose: (source: SkillSource) => Effect.Effect<void, SkillManagerError>;
    readonly fetch: (input: PackageInput) => Effect.Effect<PackageContents, SkillManagerError>;
    readonly fetchAll: (input: FetchAllInput) => Effect.Effect<
      {
        readonly root: string;
        readonly candidates: ReadonlyArray<{
          readonly name: string;
          readonly description: string;
          readonly directory: string;
        }>;
      },
      SkillManagerError
    >;
  }
>()("t3/skills/SkillPackages") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const digester = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const config = yield* ServerConfig.ServerConfig;
  const skillInstallerNode = yield* makeSkillInstallerNode;
  const inside = (root: string, file: string) => file === root || file.startsWith(root + path.sep);

  const readMetadata = Effect.fn("SkillPackages.readMetadata", { attributes: routineSpan })(
    function* (directory: string) {
      if (Number((yield* fs.stat(path.join(directory, "SKILL.md"))).size) > 1024 * 1024)
        return yield* new SkillManagerError({ operation: "metadata", reason: "invalid-package" });
      const contents = yield* fs.readFileString(path.join(directory, "SKILL.md"));
      const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(contents);
      if (!match?.[1])
        return yield* new SkillManagerError({ operation: "metadata", reason: "invalid-package" });
      const data = yield* Effect.try({
        try: () => YAML.parse(match[1]!),
        catch: (cause) =>
          new SkillManagerError({ operation: "metadata", reason: "invalid-package", cause }),
      });
      return yield* decodeMetadata(data);
    },
  );

  const run = Effect.fn("SkillPackages.runInstaller")(
    function* (binary: string, args: string[], cwd: string, registry: string) {
      const env = {
        ...environment,
        DISABLE_TELEMETRY: "1",
        DO_NOT_TRACK: "1",
        CI: "1",
        ...(registry ? { npm_config_registry: registry } : {}),
      };
      const executable = yield* resolveCommandPath(binary, { env }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      const invocation = executable
        ? yield* skillInstallerNode(executable, args, env).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          )
        : undefined;
      const spawnEnv = invocation?.env ?? env;
      const resolved = yield* resolveSpawnCommand(
        invocation?.command ?? binary,
        invocation?.args ?? args,
        { env: spawnEnv },
      );
      const result = yield* spawnAndCollect(
        binary,
        ChildProcess.make(resolved.command, resolved.args, {
          cwd,
          env: spawnEnv,
          shell: resolved.shell,
        }),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      if (result.code !== 0) {
        const diagnostic = `${result.stderr} ${result.stdout}`;
        const reason = /unauthori[sz]ed|authentication|login|\b401\b|\b403\b/i.test(diagnostic)
          ? "authentication"
          : /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network|fetch failed/i.test(diagnostic)
            ? "network"
            : "installer-failed";
        return yield* new SkillManagerError({
          operation: "install",
          reason,
          diagnostics: `Installer exited with exit code ${result.code}.\n${sanitizeFailureText(NodeUtil.stripVTControlCharacters(diagnostic), 4000)}`,
        });
      }
    },
    Effect.timeout("5 minutes"),
    Effect.scoped,
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({
            operation: "install",
            reason: cause._tag === "TimeoutError" ? "installer-failed" : "installer-missing",
            diagnostics: sanitizeFailureText(
              NodeUtil.stripVTControlCharacters(cause.message),
              4000,
            ),
            cause,
          }),
    ),
  );

  const prepare = Effect.fn("SkillPackages.prepare")(
    function* (source: SkillSource) {
      if (source.kind === "local") return "";
      const directory = path.join(config.stateDir, "skills", "tools", source.kind);
      yield* fs.makeDirectory(directory, { recursive: true });
      const spec = source.kind === "skills" ? "skills@1.7.4" : "@mtfe/mtskills@9.6.0";
      yield* run(
        "npm",
        [
          "install",
          "--prefix",
          directory,
          "--no-audit",
          "--no-fund",
          spec,
          ...(source.kind === "skills" ? officialNpmRegistryArgs("skills") : []),
        ],
        directory,
        source.registry,
      );
      return path.join(
        directory,
        "node_modules",
        ".bin",
        source.kind === "skills" ? "skills" : "mtskills",
      );
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "prepare", reason: "io", cause }),
    ),
  );

  const mapError = (cause: unknown) =>
    isSkillManagerError(cause)
      ? cause
      : new SkillManagerError({ operation: "package", reason: "io", cause });
  const metadata = Effect.fn("SkillPackages.metadata")(readMetadata, Effect.mapError(mapError));
  const inspect = Effect.fn("SkillPackages.inspect")(function* (
    directory: string,
    destination?: string,
    includeRuntimeCache = false,
  ) {
    const sourceRoot = yield* fs.realPath(directory);
    const selected = yield* readMetadata(sourceRoot);
    if (destination) yield* fs.makeDirectory(destination, { recursive: true });
    const manifest: PackageFile[] = [];
    let textBytes = 0;
    let truncated = false;
    const hashes: string[] = [];
    let bytes = 0;
    let files = 0;
    // The outer copy holds the SkillPackages.copy span so recursion avoids per-directory spans.
    const copyDirectory = Effect.fnUntraced(function* (
      directory: string,
      relative: string,
      ancestors: ReadonlySet<string>,
    ): Effect.fn.Return<void, SkillManagerError | import("effect/PlatformError").PlatformError> {
      const real = yield* fs.realPath(directory);
      if (!inside(sourceRoot, real) || ancestors.has(real))
        return yield* new SkillManagerError({ operation: "copy", reason: "invalid-package" });
      const next = new Set([...ancestors, real]);
      for (const name of (yield* fs.readDirectory(directory)).toSorted()) {
        if (name === ".git" || name === "node_modules") continue;
        const file = path.join(directory, name);
        const target = destination ? path.join(destination, relative, name) : undefined;
        if (!inside(sourceRoot, yield* fs.realPath(file)))
          return yield* new SkillManagerError({ operation: "copy", reason: "invalid-package" });
        const info = yield* fs.stat(file);
        if (info.type === "Directory") {
          if (!includeRuntimeCache && name === ".cache") continue;
          if (++files > 1000)
            return yield* new SkillManagerError({ operation: "copy", reason: "invalid-package" });
          if (target) yield* fs.makeDirectory(target, { recursive: true });
          yield* copyDirectory(file, path.join(relative, name), next);
        } else if (info.type === "File") {
          if (!includeRuntimeCache && name === ".DS_Store") continue;
          if (
            !includeRuntimeCache &&
            path.basename(relative) === "__pycache__" &&
            name.endsWith(".pyc")
          )
            continue;
          bytes += Number(info.size);
          if (++files > 1000 || bytes > 25 * 1024 * 1024)
            return yield* new SkillManagerError({ operation: "copy", reason: "invalid-package" });
          const contents = yield* fs.readFile(file);
          const digest = Hex.encode(
            yield* digester.digest(Digest.sha256, contents).pipe(Effect.orDie),
          );
          hashes.push(
            `${path.join(relative, name).split(path.sep).join("/")}\0${info.mode & 0o111}\0${digest}`,
          );
          const includeText =
            contents.length <= 8192 &&
            textBytes + contents.length <= 65536 &&
            !contents.includes(0);
          const text = includeText ? new TextDecoder().decode(contents) : "";
          textBytes += includeText ? contents.length : 0;
          truncated ||= !includeText;
          manifest.push({
            path: path.join(relative, name).split(path.sep).join("/"),
            hash: `${info.mode & 0o111}:${digest}`,
            text,
            truncated: !includeText,
          });
          if (target) {
            yield* fs.writeFile(target, contents);
            yield* fs.chmod(target, info.mode & 0o777);
          }
        } else
          return yield* new SkillManagerError({ operation: "copy", reason: "invalid-package" });
      }
    });
    yield* copyDirectory(sourceRoot, "", new Set()).pipe(Effect.withSpan("SkillPackages.copy"));
    const digest = Hex.encode(
      yield* digester
        .digest(Digest.sha256, new TextEncoder().encode(hashes.join("\0")))
        .pipe(Effect.orDie),
    );
    return {
      name: selected.name,
      description: selected.description,
      digest,
      directory: destination ?? sourceRoot,
      ...(selected.version ? { version: selected.version } : {}),
      files: manifest,
      truncated,
    };
  }, Effect.mapError(mapError));
  const diagnose = Effect.fn("SkillPackages.diagnose")(function* (source: SkillSource) {
    if (!source.enabled)
      return yield* new SkillManagerError({ operation: "diagnose", reason: "source-disabled" });
    if (source.kind === "local") return;
    const binary = source.executable || (source.kind === "mtskills" ? "mtskills" : "npx");
    yield* run(
      binary,
      !source.executable && source.kind === "skills"
        ? [...officialNpmRegistryArgs("skills"), "--no-install", "skills", "--version"]
        : ["--version"],
      config.stateDir,
      source.registry,
    );
  });

  const download = Effect.fn("SkillPackages.download")(function* (input: PackageInput) {
    if (!input.source.enabled)
      return yield* new SkillManagerError({ operation: "fetch", reason: "source-disabled" });
    if (input.locator.startsWith("-") || input.skill.startsWith("-"))
      return yield* new SkillManagerError({ operation: "fetch", reason: "invalid-package" });
    yield* fs.makeDirectory(input.staging, { recursive: true });
    let root: string;
    if (input.source.kind === "local") {
      root = yield* fs.realPath(expandHomePath(input.locator, home));
    } else if (input.source.kind === "mtskills") {
      root = path.join(input.staging, "download");
      const args = ["i", input.locator, "--target-dir", root, "-y"];
      if (input.locator === "mt") {
        if (!/^\d+$/.test(input.skill))
          return yield* new SkillManagerError({ operation: "fetch", reason: "invalid-package" });
        args.push("--id", input.skill);
      }
      yield* run(input.source.executable || "mtskills", args, input.staging, input.source.registry);
    } else {
      root = path.join(input.staging, ".agents", "skills");
      const args = [
        "add",
        input.locator,
        "--agent",
        "universal",
        "--yes",
        "--json",
        ...(input.skill ? ["--skill", input.skill] : ["--skill", "*"]),
      ];
      yield* run(
        input.source.executable || "npx",
        input.source.executable
          ? args
          : [...officialNpmRegistryArgs("skills"), "--yes", "skills@1.7.4", ...args],
        input.staging,
        input.source.registry,
      );
    }
    root = yield* fs.realPath(root);
    const candidates: Array<{ name: string; description: string; directory: string }> = [];
    const visited = new Set<string>();
    // The outer scan holds the SkillPackages.discover span so recursion avoids per-directory spans.
    const walk = Effect.fnUntraced(function* (
      directory: string,
      depth: number,
    ): Effect.fn.Return<
      void,
      | SkillManagerError
      | import("effect/PlatformError").PlatformError
      | import("effect/Schema").SchemaError
    > {
      const real = yield* fs.realPath(directory);
      if (!inside(root, real))
        return yield* new SkillManagerError({ operation: "discover", reason: "invalid-package" });
      if (visited.has(real) || visited.size >= 2000 || depth > 6) return;
      visited.add(real);
      const entries = yield* fs.readDirectory(directory);
      if (entries.includes("SKILL.md")) {
        const metadata = yield* readMetadata(directory).pipe(Effect.result);
        if (metadata._tag === "Failure") {
          if (directory === root) return yield* metadata.failure;
          // Nested SKILL.md files can be templates rather than installable skills.
          return;
        }
        const data = metadata.success;
        if (
          !input.skill ||
          input.locator === "mt" ||
          data.name === input.skill ||
          path.basename(directory) === input.skill
        )
          candidates.push({ ...data, directory });
        if (input.skill && candidates.length) return;
      }
      for (const entry of entries.toSorted()) {
        if (entry === ".git" || entry === "node_modules") continue;
        const child = path.join(directory, entry);
        if ((yield* fs.stat(child)).type === "Directory") yield* walk(child, depth + 1);
      }
    });
    yield* walk(root, 0).pipe(Effect.withSpan("SkillPackages.discover"));
    return { root, candidates };
  });
  const fetch = Effect.fn("SkillPackages.fetch")(
    function* (input: PackageInput) {
      const { candidates } = yield* download(input);
      if (candidates.length !== 1)
        return yield* new SkillManagerError({
          operation: "discover",
          reason: candidates.length ? "select-skill" : "invalid-package",
          choices: candidates.map((candidate) => candidate.name),
        });
      const selected = candidates[0]!;
      return yield* inspect(selected.directory, path.join(input.staging, "package"));
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "fetch", reason: "io", cause }),
    ),
  );
  const fetchAll = Effect.fn("SkillPackages.fetchAll")(
    function* (input: FetchAllInput) {
      return yield* download({ ...input, skill: input.skill ?? "" });
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "fetch", reason: "io", cause }),
    ),
  );
  const readFileText = Effect.fn("SkillPackages.readFileText")(function* (
    directory: string,
    relativePath: string,
    options?: { readonly startLine?: number; readonly maxLines?: number },
  ) {
    const problem = validateRelativeSkillPath(relativePath);
    if (problem)
      return yield* new SkillManagerError({
        operation: "inspect",
        reason: "invalid-package",
        diagnostics: problem,
      });
    const segments = relativePath.split("/");
    const sourceRoot = yield* fs.realPath(directory);
    const candidate = path.join(sourceRoot, ...segments);
    if (!(yield* fs.exists(candidate)))
      return yield* new SkillManagerError({ operation: "inspect", reason: "not-found" });
    const real = yield* fs.realPath(candidate);
    if (!inside(sourceRoot, real))
      return yield* new SkillManagerError({ operation: "inspect", reason: "invalid-package" });
    const info = yield* fs.stat(real);
    if (info.type !== "File")
      return yield* new SkillManagerError({ operation: "inspect", reason: "invalid-package" });
    // Paging through a long document needs a much higher ceiling than a one-shot read,
    // but still guards against unbounded files.
    const paged = options?.startLine !== undefined || options?.maxLines !== undefined;
    const limit = paged ? MAX_PAGED_SKILL_TEXT_FILE_BYTES : MAX_SKILL_TEXT_FILE_BYTES;
    if (Number(info.size) > limit) return { text: "", truncated: true };
    const contents = yield* fs.readFile(real);
    if (contents.length > limit || contents.includes(0)) return { text: "", truncated: true };
    const fullText = new TextDecoder().decode(contents);
    if (!paged) return { text: fullText, truncated: false };
    const lines =
      fullText === ""
        ? []
        : (fullText.match(/[^\r\n]*(?:\r?\n|$)/g) ?? []).filter(
            (line, index, all) => !(index === all.length - 1 && line === ""),
          );
    const start = Math.max(0, (options.startLine ?? 1) - 1);
    const end =
      options.maxLines === undefined
        ? lines.length
        : Math.min(lines.length, start + options.maxLines);
    const encoder = new TextEncoder();
    let text = "";
    let bytes = 0;
    let truncated = end < lines.length;
    for (let index = start; index < end; index++) {
      const line = lines[index]!;
      const lineBytes = encoder.encode(line).length;
      if (bytes + lineBytes > MAX_SKILL_TEXT_FILE_BYTES) {
        if (bytes === 0) {
          // A single line wider than the chunk limit still returns a valid UTF-8 prefix.
          let endOffset = 0;
          let chunkBytes = 0;
          for (const char of line) {
            const charBytes = encoder.encode(char).length;
            if (chunkBytes + charBytes > MAX_SKILL_TEXT_FILE_BYTES) break;
            chunkBytes += charBytes;
            endOffset += char.length;
          }
          text = line.slice(0, endOffset);
        }
        truncated = true;
        break;
      }
      text += line;
      bytes += lineBytes;
    }
    return { text, truncated };
  }, Effect.mapError(mapError));
  const matchesDigest = Effect.fn("SkillPackages.matchesDigest")(function* (
    pkg: PackageContents,
    digest: string,
  ) {
    return (
      pkg.digest === digest || (yield* inspect(pkg.directory, undefined, true)).digest === digest
    );
  });
  return SkillPackages.of({
    fetch,
    fetchAll,
    prepare,
    inspect,
    readFileText,
    matchesDigest,
    metadata,
    diagnose,
  });
});

export const layer = Layer.effect(SkillPackages, make);
