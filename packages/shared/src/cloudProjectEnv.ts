import { sha256 } from "@noble/hashes/sha2";
import {
  CloudEnvError,
  cloudRepositoryPath,
  cloudWorkspaceVolume,
  parseCloudEnv,
  serializeCloudEnv,
  type CloudEnvSnapshot,
  type CloudProjectEnvSpec,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Hex from "effect/encoding/Hex";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

type Stage = CloudEnvError["stage"];
type Run = (
  args: readonly string[],
  stage?: Stage,
  output?: "capture" | "inherit" | "ignore",
) => Effect.Effect<string, CloudEnvError>;
export const cloudEnvDigest = (value: unknown) =>
  Hex.encode(sha256(new TextEncoder().encode(JSON.stringify(value))));
const owner = "dev.t3code.cloud-project";
const base = "dev.t3code.cloud-image";

export const makeDockerRunner = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const run: Run = Effect.fn("CloudEnv.docker")(
    function* (args, stage = "docker", output = "capture") {
      const child = yield* spawner.spawn(
        ChildProcess.make("docker", args, {
          stdout: output === "capture" ? "pipe" : output,
          stderr: output === "inherit" ? "inherit" : "ignore",
          stdin: "ignore",
        }),
      );
      const stdout = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.runFold(
          () => "",
          (s, line) => (s.length < 8192 ? s + line.slice(0, 8192) : s),
        ),
      );
      if ((yield* child.exitCode) !== 0) return yield* new CloudEnvError({ stage });
      return stdout.trim();
    },
    Effect.scoped,
    (effect) =>
      effect.pipe(
        Effect.mapError((e) =>
          e._tag === "CloudEnvError" ? e : new CloudEnvError({ stage: "docker" }),
        ),
      ),
  );
  return run;
});

export const readCloudEnv = Effect.fn("CloudEnv.read")(
  function* (file: string) {
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fs.exists(file))) return null;
    const info = yield* fs.stat(file);
    if (
      info.type !== "File" ||
      info.size > 262144n ||
      (yield* fs.readLink(file).pipe(Effect.isSuccess))
    )
      return yield* new CloudEnvError({ stage: "invalid" });
    const source = yield* fs.readFileString(file);
    return yield* Effect.try({
      try: () => parseCloudEnv(source),
      catch: () => new CloudEnvError({ stage: "invalid" }),
    });
  },
  Effect.mapError((e) => (e._tag === "CloudEnvError" ? e : new CloudEnvError({ stage: "read" }))),
);

export const writeCloudEnv = Effect.fn("CloudEnv.write")(
  function* (file: string, spec: CloudProjectEnvSpec, expected: CloudProjectEnvSpec | null) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temp = yield* fs.makeTempDirectoryScoped({
      directory: path.dirname(file),
      prefix: ".cloud-env-",
    });
    const staged = path.join(temp, "manifest");
    const source = serializeCloudEnv(spec);
    if (new TextEncoder().encode(source).length > 262144)
      return yield* new CloudEnvError({ stage: "invalid" });
    yield* fs.writeFileString(staged, source);
    if (!Equal.equals(yield* readCloudEnv(file), expected))
      return yield* new CloudEnvError({ stage: "changed" });
    if (expected === null) yield* fs.link(staged, file);
    else yield* fs.rename(staged, file);
  },
  Effect.scoped,
  Effect.mapError((e) => (e._tag === "CloudEnvError" ? e : new CloudEnvError({ stage: "write" }))),
);

const toolPath =
  "/opt/t3-python/bin:/opt/t3-node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

const checkout = `set -eu
if [ -n "\${GH_TOKEN:-}" ]; then
  export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.https://github.com.helper
  export GIT_CONFIG_VALUE_0='!f() { if [ "$1" = get ]; then echo username=x-access-token; echo "password=$GH_TOKEN"; fi; }; f'
fi
dir=$1 url=$2 branch=$3 shallow=$4
if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
  set -- git clone
  if [ "$shallow" = true ]; then set -- "$@" --depth 1; fi
  if [ -n "$branch" ]; then set -- "$@" --branch "$branch"; fi
  "$@" -- "$url" "$dir"
  exit
fi
test ! -L "$dir" && test -d "$dir/.git" || exit 1
cd "$dir"
test "$(git remote get-url origin)" = "$url"
current=$(git symbolic-ref -q --short HEAD) || exit 0
if [ -n "$branch" ] && [ "$branch" != "$current" ]; then exit 0; fi
changes=$(git status --porcelain)
if [ -n "$changes" ]; then exit 0; fi
if [ -z "$branch" ]; then
  tracking=$(git rev-parse --abbrev-ref '@{upstream}' 2>/dev/null) || exit 0
  test "$tracking" = "origin/$current" || exit 0
fi
git fetch origin "refs/heads/$current"
git merge --ff-only FETCH_HEAD`;

const repoStatus = `set -eu
test ! -L "$1" && test -d "$1/.git" || { echo missing; exit; }
cd "$1"
if [ "$(git remote get-url origin)" != "$2" ]; then echo conflict
elif [ -n "$3" ] && [ "$(git branch --show-current)" != "$3" ]; then echo other-branch
elif [ -n "$(git --no-optional-locks status --porcelain)" ]; then echo dirty
else git --no-optional-locks status --porcelain -b | head -1; fi`;

export function cloudDocker(run: Run) {
  const inspect = Effect.fn("CloudEnv.inspect")(function* (spec: CloudProjectEnvSpec) {
    const name = "t3-cloud-" + spec.projectSlug;
    const defaultVolume = name + "-workspace";
    const volume = cloudWorkspaceVolume(spec);
    // Keep the original fingerprint for existing default-volume installations.
    const fingerprint = cloudEnvDigest(
      volume === defaultVolume ? spec.runtime.baseImage : [spec.runtime.baseImage, volume],
    );
    const record = yield* run([
      "ps",
      "-a",
      "--no-trunc",
      "--filter",
      "name=^/" + name + "$",
      "--format",
      `{{.ID}}|{{.State}}|{{.Label "${owner}"}}|{{.Label "${base}"}}`,
    ]);
    const [id, state, slug, image] = record.split("|");
    const existing =
      volume === null
        ? ""
        : yield* run([
            "volume",
            "ls",
            "--filter",
            "name=^" + volume + "$",
            "--format",
            "{{.Name}}",
          ]);
    const volumeOwner =
      existing === volume
        ? yield* run(["volume", "inspect", "--format", `{{index .Labels "${owner}"}}`, volume])
        : null;
    const conflict = Boolean(
      (record &&
        (!id || slug !== spec.projectSlug || (image === fingerprint && volume && !existing))) ||
      (existing && volumeOwner !== spec.projectSlug),
    );
    return {
      name,
      volume,
      id: id || null,
      running: state === "running",
      conflict,
      fingerprint,
      changed: image !== fingerprint,
      hasVolume: !!existing,
    };
  });
  const status = Effect.fn("CloudEnv.status")(function* (
    spec: CloudProjectEnvSpec,
  ): Effect.fn.Return<CloudEnvSnapshot, CloudEnvError> {
    const info = yield* inspect(spec);
    const state = info.conflict
      ? "conflict"
      : !info.id
        ? "missing"
        : info.changed
          ? "rebuild-required"
          : info.running
            ? "running"
            : "stopped";
    const repositories = [];
    if (!info.conflict && info.running && info.id) {
      for (const repo of spec.repositories) {
        const path = cloudRepositoryPath(repo);
        const status = yield* run([
          "exec",
          info.id,
          "sh",
          "-c",
          repoStatus,
          "status",
          path,
          repo.url,
          repo.branch ?? "",
        ]).pipe(Effect.orElseSucceed(() => "unknown"));
        repositories.push({ path, status });
      }
    }
    return {
      spec,
      state,
      repositories,
      ...(!info.conflict && info.id ? { running: info.running } : {}),
    };
  });
  const reconcile = Effect.fn("CloudEnv.reconcile")(function* (
    spec: CloudProjectEnvSpec,
    rebuild = false,
    githubAuth = false,
  ) {
    const info = yield* inspect(spec);
    if (info.conflict) return yield* new CloudEnvError({ stage: "conflict" });
    let id = info.id;
    if (id && rebuild) {
      yield* run(["pull", spec.runtime.baseImage], "docker", "ignore");
      if (info.running) yield* run(["stop", id]);
      yield* run(["rm", id]);
      id = null;
    }
    if (id && info.changed) return yield* new CloudEnvError({ stage: "rebuild-required" });
    const label = owner + "=" + spec.projectSlug;
    if (!id) {
      if (info.volume && !info.hasVolume)
        yield* run(["volume", "create", "--label", label, info.volume]);
      id = yield* run([
        "run",
        "-d",
        "--name",
        info.name,
        "--label",
        label,
        "--label",
        base + "=" + info.fingerprint,
        ...(info.volume ? ["--mount", "type=volume,src=" + info.volume + ",dst=/workspace"] : []),
        "--env",
        "PATH=" + toolPath,
        "--workdir",
        "/workspace",
        "--init",
        "--restart",
        "unless-stopped",
        "--user",
        "0:0",
        "--entrypoint",
        "sleep",
        spec.runtime.baseImage,
        "infinity",
      ]);
    } else if (!info.running) yield* run(["start", id]);
    const exec = (stage: Stage, ...args: string[]) => run(["exec", id, ...args], stage, "ignore");
    const rt = spec.runtime;
    const fingerprint = cloudEnvDigest(rt);
    const installed =
      (yield* run(["exec", id, "sh", "-c", "cat /var/lib/t3-cloud-runtime 2>/dev/null || :"])) ===
      fingerprint;
    if (!installed) {
      yield* exec("install", "rm", "-f", "/var/lib/t3-cloud-runtime");
      const apt = new Set(["git", "ca-certificates", ...rt.aptPackages]);
      if (rt.pythonPackages.length) apt.add("python3-venv");
      yield* exec("install", "apt-get", "update");
      yield* exec(
        "install",
        "env",
        "DEBIAN_FRONTEND=noninteractive",
        "apt-get",
        "install",
        "-y",
        "--no-install-recommends",
        ...apt,
      );
      if (rt.nodeVersion || rt.npmPackages.length)
        yield* exec("install", "sh", "-ec", "command -v npm || apt-get install -y npm");
      if (rt.nodeVersion)
        yield* exec(
          "install",
          "npm",
          "install",
          "--prefix",
          "/opt/t3-node",
          "-g",
          "node@" + rt.nodeVersion,
        );
      if (rt.npmPackages.length)
        yield* exec(
          "install",
          "npm",
          "install",
          "--prefix",
          "/opt/t3-node",
          "-g",
          "--",
          ...rt.npmPackages,
        );
      if (rt.pythonPackages.length) {
        yield* exec("install", "python3", "-m", "venv", "/opt/t3-python");
        yield* exec("install", "/opt/t3-python/bin/pip", "install", "--", ...rt.pythonPackages);
      }
    }
    for (const repo of spec.repositories)
      yield* run(
        [
          "exec",
          ...(githubAuth ? ["-e", "GH_TOKEN"] : []),
          id,
          "sh",
          "-c",
          checkout,
          "checkout",
          cloudRepositoryPath(repo),
          repo.url,
          repo.branch ?? "",
          String(repo.shallow ?? false),
        ],
        "sync",
        "ignore",
      );
    if (!installed) {
      for (const command of rt.setupCommands) yield* exec("setup", "sh", "-ec", command);
      yield* exec(
        "install",
        "sh",
        "-ec",
        'echo "$1" > /var/lib/t3-cloud-runtime',
        "stamp",
        fingerprint,
      );
    }
  });
  const control = Effect.fn("CloudEnv.control")(function* (
    spec: CloudProjectEnvSpec,
    command?: readonly string[],
    forward = false,
  ) {
    const { conflict, id, running } = yield* inspect(spec);
    if (conflict) return yield* new CloudEnvError({ stage: "conflict" });
    if (command) {
      if (!id || !running || !command.length) return yield* new CloudEnvError({ stage: "exec" });
      yield* run(
        [
          "exec",
          ...(forward ? spec.runtime.envVarNames.flatMap((name) => ["-e", name]) : []),
          id,
          ...command,
        ],
        "exec",
        "inherit",
      );
    } else if (id && running) yield* run(["stop", id]);
  });
  return { status, reconcile, control };
}
