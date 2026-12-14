// oxlint-disable effecttsgo/node-builtin-import -- Node boundary code with no Effect platform service for it
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";

import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import {
  MACHINE_TOOL_NAMES,
  type MachineTool,
  type MachineToolName,
  type MachineToolSource,
  type MachineToolsCheckResult,
  type MachineToolsUpdateResult,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";

interface CommandResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

const run = (command: string, args: ReadonlyArray<string>, timeoutMs = 30_000) =>
  new Promise<CommandResult>((resolve) => {
    NodeChildProcess.execFile(
      command,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          ...process.env,
          PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ""}`,
          HOMEBREW_NO_AUTO_UPDATE: "1",
          DEBIAN_FRONTEND: "noninteractive",
        },
      },
      (error, stdout, stderr) =>
        resolve({
          ok: error === null,
          stdout: stdout.trim(),
          stderr: (stderr || error?.message || "").trim(),
        }),
    );
  });

const versionIn = (text: string) => /\d+\.\d+\.\d+/.exec(text)?.[0] ?? null;

interface Install {
  readonly name: MachineToolName;
  readonly version: string | null;
  readonly source: MachineToolSource;
  /** The Homebrew formula or apt package that owns the tool. */
  readonly packageName: string;
}

async function locate(name: MachineToolName): Promise<Install> {
  const found = await run("sh", ["-c", `command -v ${name}`]);
  if (!found.ok || found.stdout === "") {
    return { name, version: null, source: "missing", packageName: name };
  }
  const real = await NodeFSP.realpath(found.stdout).catch(() => found.stdout);
  const version = versionIn((await run(name, ["--version"])).stdout);
  const formula = /\/Cellar\/([^/]+)\//.exec(real)?.[1];
  if (formula) return { name, version, source: "homebrew", packageName: formula };
  if (real.includes("/corepack/")) return { name, version, source: "corepack", packageName: name };
  if (real.includes(`/lib/node_modules/${name}/`)) {
    return { name, version, source: "npm", packageName: name };
  }
  const owner = await run("dpkg", ["-S", real]);
  if (owner.ok && process.getuid?.() === 0) {
    return { name, version, source: "apt", packageName: owner.stdout.split(":")[0] ?? name };
  }
  // Version managers and per-project shims choose their own versions.
  return { name, version, source: "other", packageName: name };
}

async function latestVersion(install: Install): Promise<string | null> {
  switch (install.source) {
    case "homebrew": {
      const info = await run("brew", ["info", "--json=v2", install.packageName]);
      try {
        const parsed = JSON.parse(info.stdout) as {
          formulae?: ReadonlyArray<{ versions?: { stable?: string } }>;
        };
        return parsed.formulae?.[0]?.versions?.stable ?? null;
      } catch {
        return null;
      }
    }
    case "npm":
    case "corepack":
      return versionIn((await run("npm", ["view", install.packageName, "version"])).stdout);
    case "apt": {
      const policy = await run("apt-cache", ["policy", install.packageName]);
      return versionIn(/Candidate:\s*(\S+)/.exec(policy.stdout)?.[1] ?? "");
    }
    default:
      return null;
  }
}

const isNewer = (latest: string | null, version: string | null) =>
  latest !== null &&
  version !== null &&
  parseSemver(latest) !== null &&
  parseSemver(version) !== null &&
  compareSemverVersions(latest, version) > 0;

/** Refreshes the package indexes once so each check sees today's releases. */
async function refreshIndexes(installs: ReadonlyArray<Install>) {
  if (installs.some((install) => install.source === "homebrew")) {
    await run("brew", ["update", "--quiet"], 180_000);
  }
  if (installs.some((install) => install.source === "apt")) {
    await run("apt-get", ["update", "-qq"], 180_000);
  }
}

async function check(): Promise<MachineToolsCheckResult> {
  const installs = await Promise.all(MACHINE_TOOL_NAMES.map(locate));
  await refreshIndexes(installs);
  const tools = await Promise.all(
    installs.map(async (install): Promise<MachineTool> => {
      const latest = await latestVersion(install);
      return {
        name: install.name,
        version: install.version,
        latestVersion: latest,
        source: install.source,
        updateAvailable: isNewer(latest, install.version),
      };
    }),
  );
  return { tools };
}

function updateCommand(install: Install): readonly [string, ReadonlyArray<string>] | null {
  switch (install.source) {
    case "homebrew":
      return ["brew", ["upgrade", install.packageName]];
    case "npm":
      return ["npm", ["install", "--global", `${install.packageName}@latest`]];
    case "corepack":
      return ["corepack", ["install", "--global", `${install.packageName}@latest`]];
    case "apt":
      return ["apt-get", ["install", "-y", "--only-upgrade", install.packageName]];
    default:
      return null;
  }
}

async function update(names: ReadonlyArray<MachineToolName>): Promise<MachineToolsUpdateResult> {
  const results: Array<MachineToolsUpdateResult["results"][number]> = [];
  // One at a time: Homebrew and apt each hold a lock.
  for (const name of names) {
    const install = await locate(name);
    const command = updateCommand(install);
    if (command === null) {
      results.push({
        name,
        ok: false,
        version: install.version,
        message: `${name} is managed by this machine's own tooling; update it there.`,
      });
      continue;
    }
    const outcome = await run(command[0], command[1], 600_000);
    const after = await locate(name);
    results.push({
      name,
      ok: outcome.ok,
      version: after.version,
      message: outcome.ok ? null : (outcome.stderr.split("\n").at(-1) ?? null),
    });
  }
  return { results };
}

export const checkMachineTools = Effect.fn("MachineTools.check")(function* () {
  return yield* Effect.promise(check);
});

export const updateMachineTools = Effect.fn("MachineTools.update")(function* (
  names: ReadonlyArray<MachineToolName>,
) {
  return yield* Effect.promise(() => update(names));
});
