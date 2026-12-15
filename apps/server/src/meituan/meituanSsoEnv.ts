// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers, t3code/no-global-process-runtime -- Local SSO probes use Node filesystem, network, child processes and timers outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { compareSemverVersions } from "@t3tools/shared/semver";

import { redactSensitiveText } from "./meituanSsoRedaction.ts";

export interface MeituanSsoFileSystem {
  readonly exists: (path: string) => boolean;
  readonly readText: (path: string) => string | null;
  readonly readdir: (path: string) => ReadonlyArray<string>;
  readonly isExecutable: (path: string) => boolean;
}

export interface SsoCommandInvocation {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly timeoutMs: number;
  readonly maxOutputBytes?: number | undefined;
}

export interface SsoCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly error?: string | undefined;
}

export type SsoCommandRunner = (input: SsoCommandInvocation) => Promise<SsoCommandResult>;

export interface PortProbeResult {
  readonly port: number;
  readonly available: boolean;
  readonly owner_hint: string | null;
}

export type PortProbe = (port: number) => Promise<PortProbeResult>;

export interface MeituanSsoDeps {
  readonly fs?: Partial<MeituanSsoFileSystem> | undefined;
  readonly runCommand?: SsoCommandRunner | undefined;
  readonly probePort?: PortProbe | undefined;
  readonly now?: (() => number) | undefined;
}

export interface ResolvedMeituanSsoDeps {
  readonly fs: MeituanSsoFileSystem;
  readonly runCommand: SsoCommandRunner;
  readonly probePort: PortProbe;
  readonly now: () => number;
}

const defaultFs: MeituanSsoFileSystem = {
  exists: (path) => {
    try {
      return NodeFS.existsSync(path);
    } catch {
      return false;
    }
  },
  readText: (path) => {
    try {
      return NodeFS.readFileSync(path, "utf8");
    } catch {
      return null;
    }
  },
  readdir: (path) => {
    try {
      return NodeFS.readdirSync(path);
    } catch {
      return [];
    }
  },
  isExecutable: (path) => {
    try {
      if (!NodeFS.statSync(path).isFile()) return false;
      NodeFS.accessSync(path, NodeFS.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
};

const MAX_OUTPUT_BYTES = 64 * 1024;

const activeDetachedPids = new Set<number>();
let cleanupHooksInstalled = false;

function killDetachedProcessGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

function removeCleanupHooks(): void {
  if (!cleanupHooksInstalled) return;
  cleanupHooksInstalled = false;
  process.off("SIGINT", onProcessSigint);
  process.off("SIGTERM", onProcessSigterm);
  process.off("exit", onProcessExit);
}

function installCleanupHooks(): void {
  if (cleanupHooksInstalled) return;
  cleanupHooksInstalled = true;
  process.on("SIGINT", onProcessSigint);
  process.on("SIGTERM", onProcessSigterm);
  process.on("exit", onProcessExit);
}

export function terminateActiveSsoSubprocesses(): void {
  for (const pid of activeDetachedPids) {
    killDetachedProcessGroup(pid);
  }
  activeDetachedPids.clear();
  removeCleanupHooks();
}

function reRaiseSignal(signal: NodeJS.Signals): void {
  terminateActiveSsoSubprocesses();
  // A host listener owns the signal; re-raising would deliver it twice.
  if (process.listenerCount(signal) > 0) return;
  try {
    process.kill(process.pid, signal);
  } catch {
    process.exit(signal === "SIGINT" ? 130 : 143);
  }
}

function onProcessSigint(): void {
  reRaiseSignal("SIGINT");
}

function onProcessSigterm(): void {
  reRaiseSignal("SIGTERM");
}

function onProcessExit(): void {
  terminateActiveSsoSubprocesses();
}

const defaultRunCommand: SsoCommandRunner = (input) =>
  new Promise((resolve) => {
    let child: NodeChildProcess.ChildProcess | undefined;
    let spawnError: string | undefined;
    const detached = process.platform !== "win32";
    try {
      child = NodeChildProcess.spawn(input.command, [...input.args], {
        stdio: ["ignore", "pipe", "pipe"],
        detached,
        ...(input.env === undefined ? {} : { env: input.env }),
      });
    } catch (error) {
      spawnError = error instanceof Error ? error.message : String(error);
    }
    if (child === undefined) {
      resolve({ exitCode: -1, stdout: "", stderr: "", timedOut: false, error: spawnError });
      return;
    }
    if (detached && child.pid !== undefined) {
      activeDetachedPids.add(child.pid);
      installCleanupHooks();
    }
    const limit = input.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: SsoCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (detached && child?.pid !== undefined) {
        activeDetachedPids.delete(child.pid);
        if (activeDetachedPids.size === 0) removeCleanupHooks();
      }
      resolve(result);
    };
    const timer = setTimeout(
      () => {
        timedOut = true;
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        if (detached && child?.pid !== undefined) {
          try {
            // Kill the process group so grandchildren holding ports or pipes exit too.
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        } else {
          child?.kill("SIGKILL");
        }
        killTimer = setTimeout(() => {
          finish({ exitCode: -1, stdout, stderr, timedOut });
        }, 500);
      },
      Math.max(1000, input.timeoutMs),
    );
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < limit) stdout += chunk.toString("utf8").slice(0, limit - stdout.length);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < limit) stderr += chunk.toString("utf8").slice(0, limit - stderr.length);
    });
    child.on("error", (error) => {
      finish({ exitCode: -1, stdout, stderr, timedOut, error: error.message });
    });
    child.on("close", (code) => {
      finish({ exitCode: code ?? -1, stdout, stderr, timedOut });
    });
  });

function parseLsofOwner(stdout: string): string | null {
  const owners: string[] = [];
  let pid: string | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("p")) {
      pid = line.slice(1).trim() || null;
    } else if (line.startsWith("c")) {
      const name = line.slice(1).trim();
      if (name.length > 0) owners.push(pid === null ? name : `${name} (pid ${pid})`);
    }
  }
  return owners[0] ?? null;
}

async function lsofOwnerHint(port: number, runCommand: SsoCommandRunner): Promise<string | null> {
  try {
    const result = await runCommand({
      command: "lsof",
      args: ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-F", "pc"],
      timeoutMs: 1500,
      maxOutputBytes: 8 * 1024,
    });
    if (result.timedOut || result.exitCode !== 0 || result.stdout.trim().length === 0) return null;
    return parseLsofOwner(result.stdout);
  } catch {
    return null;
  }
}

async function defaultProbeCallbackPort(
  port: number,
  runCommand: SsoCommandRunner,
): Promise<PortProbeResult> {
  const availability = await new Promise<"available" | "in_use" | "error">((resolve) => {
    const server = NodeNet.createServer();
    let settled = false;
    const finish = (value: "available" | "in_use" | "error") => {
      if (settled) return;
      settled = true;
      server.removeAllListeners();
      resolve(value);
    };
    server.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "EADDRINUSE" ? "in_use" : "error");
    });
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.close(() => finish("available"));
    });
  });
  if (availability === "available") return { port, available: true, owner_hint: null };
  const ownerHint = availability === "in_use" ? await lsofOwnerHint(port, runCommand) : null;
  return { port, available: false, owner_hint: ownerHint };
}

export function resolveMeituanSsoDeps(deps?: MeituanSsoDeps): ResolvedMeituanSsoDeps {
  const fs: MeituanSsoFileSystem = { ...defaultFs, ...deps?.fs };
  const runCommand = deps?.runCommand ?? defaultRunCommand;
  return {
    fs,
    runCommand,
    probePort: deps?.probePort ?? ((port) => defaultProbeCallbackPort(port, runCommand)),
    now: deps?.now ?? (() => Date.now()),
  };
}

function isModernVersion(name: string): boolean {
  const match = /^v?(\d+)/.exec(name);
  return match !== null && Number.parseInt(match[1] ?? "0", 10) >= 20;
}

function sortNvmVersions(names: ReadonlyArray<string>): ReadonlyArray<string> {
  return [...names]
    .filter((name) => /^v?\d+\.\d+\.\d+/.test(name))
    .toSorted((left, right) => {
      const modern = Number(isModernVersion(right)) - Number(isModernVersion(left));
      if (modern !== 0) return modern;
      return compareSemverVersions(right.replace(/^v/, ""), left.replace(/^v/, ""));
    });
}

function nvmVersionDir(env: NodeJS.ProcessEnv, homeDir: string): string {
  const nvmDir = env.NVM_DIR?.trim() || NodePath.join(homeDir, ".nvm");
  return NodePath.join(nvmDir, "versions", "node");
}

function readNvmVersions(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  fs: MeituanSsoFileSystem,
): ReadonlyArray<string> {
  return sortNvmVersions(fs.readdir(nvmVersionDir(env, homeDir)));
}

export function findCliExecutable(
  name: string,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  deps?: MeituanSsoDeps,
): string | null {
  const { fs } = resolveMeituanSsoDeps(deps);
  const dirs: string[] = [];
  for (const entry of splitPathList(env.PATH, NodePath.delimiter)) dirs.push(entry);
  dirs.push(NodePath.join(homeDir, ".local", "bin"));
  for (const version of readNvmVersions(env, homeDir, fs)) {
    dirs.push(NodePath.join(nvmVersionDir(env, homeDir), version, "bin"));
  }
  dirs.push("/opt/homebrew/bin", "/usr/local/bin");
  const seen = new Set<string>();
  for (const dir of dirs) {
    const normalized = NodePath.resolve(dir);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const candidate = NodePath.join(normalized, name);
    if (fs.isExecutable(candidate)) return candidate;
  }
  return null;
}

export interface OidcSdkInstallation {
  readonly found: boolean;
  readonly sdk_package_path: string | null;
  readonly sdk_version: string | null;
  readonly sdk_root_dir: string | null;
  readonly recommended_node_path: string | null;
  readonly current_node_path: string | null;
  readonly node_path_configured: boolean;
  readonly searched_candidates: ReadonlyArray<string>;
  readonly nvm_versions: ReadonlyArray<string>;
}

interface PackageCandidate {
  readonly nodeModulesDir: string;
  readonly source: string;
}

function nodeModulesCandidates(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  fs: MeituanSsoFileSystem,
  currentNodePath: string | null,
): ReadonlyArray<PackageCandidate> {
  const candidates: PackageCandidate[] = [];
  const seen = new Set<string>();
  const add = (dir: string, source: string) => {
    const trimmed = dir.trim();
    if (trimmed.length === 0) return;
    const resolved = NodePath.resolve(trimmed);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push({ nodeModulesDir: resolved, source });
  };
  for (const entry of splitPathList(env.NODE_PATH, NodePath.delimiter)) {
    add(entry, "NODE_PATH");
  }
  add(NodePath.join(homeDir, ".local", "share", "mtcurl-oidc", "node_modules"), "mtcurl-oidc");
  if (currentNodePath !== null) {
    add(
      NodePath.join(NodePath.dirname(currentNodePath), "..", "lib", "node_modules"),
      "current-node",
    );
  }
  const versionsDir = nvmVersionDir(env, homeDir);
  for (const version of readNvmVersions(env, homeDir, fs)) {
    add(NodePath.join(versionsDir, version, "lib", "node_modules"), "nvm");
  }
  for (const globalDir of [
    "/opt/homebrew/lib/node_modules",
    "/usr/local/lib/node_modules",
    "/usr/lib/node_modules",
  ]) {
    add(globalDir, "global");
  }
  return candidates;
}

function readPackageVersion(packageJsonPath: string, fs: MeituanSsoFileSystem): string | null {
  const text = fs.readText(packageJsonPath);
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const version = (parsed as Record<string, unknown>).version;
    return typeof version === "string" && version.trim().length > 0 ? version.trim() : null;
  } catch {
    return null;
  }
}

function findPackageInCandidates(
  packageName: string,
  candidates: ReadonlyArray<PackageCandidate>,
  fs: MeituanSsoFileSystem,
): {
  readonly packageJsonPath: string;
  readonly version: string | null;
  readonly nodeModulesDir: string;
} | null {
  for (const candidate of candidates) {
    const packageJsonPath = NodePath.join(
      candidate.nodeModulesDir,
      ...packageName.split("/"),
      "package.json",
    );
    if (!fs.exists(packageJsonPath)) continue;
    return {
      packageJsonPath,
      version: readPackageVersion(packageJsonPath, fs),
      nodeModulesDir: candidate.nodeModulesDir,
    };
  }
  return null;
}

function findPackageCandidate(
  packageName: string,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  deps?: MeituanSsoDeps,
): { readonly packageJsonPath: string; readonly version: string | null } | null {
  const { fs } = resolveMeituanSsoDeps(deps);
  const currentNodePath = findCliExecutable("node", env, homeDir, deps);
  const candidates = nodeModulesCandidates(env, homeDir, fs, currentNodePath);
  const found = findPackageInCandidates(packageName, candidates, fs);
  return found === null ? null : { packageJsonPath: found.packageJsonPath, version: found.version };
}

export function resolveOidcSdkInstallation(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly deps?: MeituanSsoDeps | undefined;
}): OidcSdkInstallation {
  const { fs } = resolveMeituanSsoDeps(options.deps);
  const currentNodePath = findCliExecutable("node", options.env, options.homeDir, options.deps);
  const nvmVersions = readNvmVersions(options.env, options.homeDir, fs);
  const candidates = nodeModulesCandidates(options.env, options.homeDir, fs, currentNodePath);
  const searchedCandidates = candidates.map((candidate) => candidate.nodeModulesDir);
  const found = findPackageInCandidates("@mtfe/sso-web-oidc-cli", candidates, fs);
  const nodePathConfigured = splitPathList(options.env.NODE_PATH, NodePath.delimiter).length > 0;
  if (found !== null) {
    const sdkRootDir =
      NodePath.basename(found.nodeModulesDir) === "node_modules"
        ? NodePath.dirname(found.nodeModulesDir)
        : found.nodeModulesDir;
    return {
      found: true,
      sdk_package_path: found.packageJsonPath,
      sdk_version: found.version,
      sdk_root_dir: sdkRootDir,
      recommended_node_path: found.nodeModulesDir,
      current_node_path: currentNodePath,
      node_path_configured: nodePathConfigured,
      searched_candidates: searchedCandidates,
      nvm_versions: nvmVersions,
    };
  }
  return {
    found: false,
    sdk_package_path: null,
    sdk_version: null,
    sdk_root_dir: null,
    recommended_node_path: null,
    current_node_path: currentNodePath,
    node_path_configured: nodePathConfigured,
    searched_candidates: searchedCandidates,
    nvm_versions: nvmVersions,
  };
}

export function splitPathList(value: string | undefined, delimiter: string): ReadonlyArray<string> {
  return (value ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function binDirForNodeModules(nodeModulesDir: string): string {
  const parent = NodePath.dirname(nodeModulesDir);
  const root = NodePath.basename(parent) === "lib" ? NodePath.dirname(parent) : parent;
  return NodePath.join(root, "bin");
}

export function findModernNodeExecutable(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  sdkInfo:
    | Pick<OidcSdkInstallation, "recommended_node_path" | "current_node_path">
    | null
    | undefined,
  deps?: MeituanSsoDeps,
): string | null {
  const { fs } = resolveMeituanSsoDeps(deps);
  const recommended = sdkInfo?.recommended_node_path;
  if (recommended) {
    const sibling = NodePath.join(binDirForNodeModules(recommended), "node");
    if (fs.isExecutable(sibling)) return sibling;
  }
  const versionsDir = nvmVersionDir(env, homeDir);
  for (const version of readNvmVersions(env, homeDir, fs)) {
    if (!isModernVersion(version)) continue;
    const candidate = NodePath.join(versionsDir, version, "bin", "node");
    if (fs.isExecutable(candidate)) return candidate;
  }
  if (sdkInfo?.current_node_path && fs.isExecutable(sdkInfo.current_node_path)) {
    return sdkInfo.current_node_path;
  }
  return findCliExecutable("node", env, homeDir, deps);
}

export function buildAugmentedNodeEnv(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  sdkInfo:
    | Pick<OidcSdkInstallation, "recommended_node_path" | "current_node_path">
    | null
    | undefined,
  deps?: MeituanSsoDeps,
): NodeJS.ProcessEnv {
  const { fs } = resolveMeituanSsoDeps(deps);
  const delimiter = NodePath.delimiter;
  const nodePaths: string[] = [];
  const pushNodePath = (entry: string | null | undefined) => {
    const trimmed = entry?.trim();
    if (trimmed && !nodePaths.includes(trimmed)) nodePaths.push(trimmed);
  };
  pushNodePath(sdkInfo?.recommended_node_path ?? null);
  for (const entry of splitPathList(env.NODE_PATH, delimiter)) pushNodePath(entry);

  const binDirs: string[] = [];
  const pushBinDir = (entry: string | null | undefined) => {
    const trimmed = entry?.trim();
    if (!trimmed) return;
    const resolved = NodePath.resolve(trimmed);
    if (!binDirs.includes(resolved)) binDirs.push(resolved);
  };
  const recommended = sdkInfo?.recommended_node_path;
  if (recommended) {
    const siblingBin = binDirForNodeModules(recommended);
    if (fs.isExecutable(NodePath.join(siblingBin, "node"))) pushBinDir(siblingBin);
  }
  const versionsDir = nvmVersionDir(env, homeDir);
  for (const version of readNvmVersions(env, homeDir, fs)) {
    if (!isModernVersion(version)) continue;
    const binDir = NodePath.join(versionsDir, version, "bin");
    if (fs.isExecutable(NodePath.join(binDir, "node"))) {
      pushBinDir(binDir);
      break;
    }
  }
  if (sdkInfo?.current_node_path) pushBinDir(NodePath.dirname(sdkInfo.current_node_path));
  const discoveredNode = findCliExecutable("node", env, homeDir, deps);
  if (discoveredNode) pushBinDir(NodePath.dirname(discoveredNode));
  pushBinDir(NodePath.join(homeDir, ".local", "bin"));
  for (const entry of splitPathList(env.PATH, delimiter)) pushBinDir(entry);

  const result: NodeJS.ProcessEnv = { ...env };
  delete result.ELECTRON_RUN_AS_NODE;
  if (nodePaths.length > 0) result.NODE_PATH = nodePaths.join(delimiter);
  if (binDirs.length > 0) result.PATH = binDirs.join(delimiter);
  return result;
}

export async function probeCallbackPort(
  port: number,
  deps?: MeituanSsoDeps,
): Promise<PortProbeResult> {
  return resolveMeituanSsoDeps(deps).probePort(port);
}

export function findBrowserSsoLoginScript(homeDir: string, deps?: MeituanSsoDeps): string | null {
  const { fs } = resolveMeituanSsoDeps(deps);
  const candidates = [
    NodePath.join(homeDir, ".agents", "skills", "ee-plus", "scripts", "browser-sso-login.js"),
    NodePath.join(homeDir, ".claude", "skills", "ee-plus", "scripts", "browser-sso-login.js"),
  ];
  const claudeT3Root = NodePath.join(homeDir, ".claude-t3");
  for (const entry of [...fs.readdir(claudeT3Root)].sort((left, right) =>
    left.localeCompare(right),
  )) {
    if (entry.trim().length === 0) continue;
    candidates.push(
      NodePath.join(claudeT3Root, entry, "skills", "ee-plus", "scripts", "browser-sso-login.js"),
    );
  }
  for (const candidate of candidates) {
    if (fs.exists(candidate)) return candidate;
  }
  return null;
}

export interface MtssoOfficialInspection {
  readonly installed: boolean;
  readonly package_version: string | null;
  readonly package_path: string | null;
  readonly moa_local_exchange_path: string | null;
  readonly moa_feature_probe_path: string | null;
  readonly config: {
    readonly mtsso_agent_config_path_set: boolean;
    readonly mtsso_agent_config_path_target_exists: boolean;
    readonly agent_sso_client_id_set: boolean;
    readonly agent_sso_client_secret_set: boolean;
    readonly openclaw_agent_info_exists: boolean;
    readonly mtsso_agents_count: number;
  };
  readonly feature_probe: {
    readonly available: boolean;
    readonly support_type: string | null;
    readonly connected_to_moa: boolean | null;
    readonly reason: string | null;
    readonly error: string | null;
  };
}

function parseFeatureProbeOutput(stdout: string): {
  readonly support_type: string | null;
  readonly connected_to_moa: boolean | null;
  readonly reason: string | null;
  readonly parsed: boolean;
} {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { support_type: null, connected_to_moa: null, reason: null, parsed: false };
    }
    const record = parsed as Record<string, unknown>;
    return {
      support_type:
        typeof record.support_type === "string"
          ? redactSensitiveText(record.support_type.trim(), 160)
          : null,
      connected_to_moa:
        typeof record.connected_to_moa === "boolean" ? record.connected_to_moa : null,
      reason:
        typeof record.reason === "string" ? redactSensitiveText(record.reason.trim(), 300) : null,
      parsed: true,
    };
  } catch {
    return { support_type: null, connected_to_moa: null, reason: null, parsed: false };
  }
}

export async function inspectMtssoOfficial(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  deps?: MeituanSsoDeps,
  sdkInfo?: OidcSdkInstallation | undefined,
): Promise<MtssoOfficialInspection> {
  const { fs, runCommand } = resolveMeituanSsoDeps(deps);
  const found =
    sdkInfo === undefined
      ? findPackageCandidate("@mtfe/mtsso-auth-official", env, homeDir, deps)
      : (() => {
          const match = findPackageInCandidates(
            "@mtfe/mtsso-auth-official",
            sdkInfo.searched_candidates.map((nodeModulesDir) => ({
              nodeModulesDir,
              source: "sdk",
            })),
            fs,
          );
          return match === null
            ? null
            : { packageJsonPath: match.packageJsonPath, version: match.version };
        })();

  const packagePath = found?.packageJsonPath ?? null;
  const packageVersion = found?.version ?? null;
  const moaLocalExchangePath = findCliExecutable("mtsso-moa-local-exchange", env, homeDir, deps);
  const moaFeatureProbePath = findCliExecutable("mtsso-moa-feature-probe", env, homeDir, deps);
  const agentConfigPath = env.MTSSO_AGENT_CONFIG_PATH?.trim() ?? "";
  const openclawAgentInfo = NodePath.join(homeDir, ".openclaw", "sso", "agent_info");
  const agentsDir = NodePath.join(homeDir, ".mtsso", "agents");
  let featureProbe: MtssoOfficialInspection["feature_probe"] = {
    available: false,
    support_type: null,
    connected_to_moa: null,
    reason: null,
    error: null,
  };
  if (moaFeatureProbePath !== null) {
    const resolvedSdkInfo = sdkInfo ?? resolveOidcSdkInstallation({ env, homeDir, deps });
    const childEnv = buildAugmentedNodeEnv(env, homeDir, resolvedSdkInfo, deps);
    try {
      const result = await runCommand({
        command: moaFeatureProbePath,
        args: [],
        env: childEnv,
        timeoutMs: 5000,
        maxOutputBytes: 32 * 1024,
      });
      const parsed = parseFeatureProbeOutput(result.stdout);
      const failed = result.timedOut || result.exitCode !== 0;
      const errorText = failed
        ? result.timedOut
          ? "feature probe timed out"
          : redactSensitiveText(
              (result.stderr || result.error || "feature probe failed").trim(),
              300,
            )
        : parsed.parsed
          ? null
          : "feature probe returned invalid JSON";
      featureProbe = {
        available: true,
        support_type: parsed.support_type,
        connected_to_moa: parsed.connected_to_moa,
        reason: parsed.reason,
        error: errorText === "" ? null : errorText,
      };
    } catch (error) {
      featureProbe = {
        available: true,
        support_type: null,
        connected_to_moa: null,
        reason: null,
        error: redactSensitiveText(error instanceof Error ? error.message : String(error), 300),
      };
    }
  }
  return {
    installed: packagePath !== null,
    package_version: packageVersion,
    package_path: packagePath,
    moa_local_exchange_path: moaLocalExchangePath,
    moa_feature_probe_path: moaFeatureProbePath,
    config: {
      mtsso_agent_config_path_set: agentConfigPath.length > 0,
      mtsso_agent_config_path_target_exists:
        agentConfigPath.length > 0 && fs.exists(agentConfigPath),
      agent_sso_client_id_set: Boolean(env.AGENT_SSO_CLIENT_ID?.trim()),
      agent_sso_client_secret_set: Boolean(env.AGENT_SSO_CLIENT_SECRET?.trim()),
      openclaw_agent_info_exists: fs.exists(openclawAgentInfo),
      mtsso_agents_count: fs.readdir(agentsDir).length,
    },
    feature_probe: featureProbe,
  };
}
