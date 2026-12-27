import type { DesktopDiscoveredSshHost } from "@t3tools/contracts/ipc";
import { resolveEntryType } from "@t3tools/shared/directoryEntries";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";

import { SshHostDiscoveryError } from "./errors.ts";

// Mirrors OpenSSH readconf: the keyword may be followed by one optional "=",
// then the arguments are split like misc.c argv_split() with quotes, the
// escapes \\ \" \' and unquoted "\ ", and "#" starting a comment only at
// the start of a token. Invalid quoting leaves hostname resolution uncertain.
function parseSshConfigLine(line: string) {
  const match = /^[ \t\r]*([^ \t\r=]+)[ \t\r]*=?[ \t\r]*(.*)$/su.exec(
    line.replace(/[ \t\r\f]+$/u, ""),
  );
  if (!match) {
    return null;
  }

  const directive = match[1]!.toLowerCase();
  const args: Array<string> = [];
  const rest = match[2]!;
  let token: string | null = null;
  let quote: string | null = null;
  for (let index = 0; index < rest.length; index += 1) {
    const char = rest[index]!;
    const next = rest[index + 1];
    if (
      char === "\\" &&
      (next === '"' || next === "'" || next === "\\" || (quote === null && next === " "))
    ) {
      token = (token ?? "") + next;
      index += 1;
    } else if (quote !== null) {
      if (char === quote) {
        quote = null;
      } else {
        token = (token ?? "") + char;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
      token ??= "";
    } else if (/[ \t]/u.test(char)) {
      if (token !== null) {
        args.push(token);
        token = null;
      }
    } else if (char === "#" && token === null) {
      break;
    } else {
      token = (token ?? "") + char;
    }
  }
  if (quote !== null) {
    return { directive, args: null };
  }
  if (token !== null) {
    args.push(token);
  }
  return { directive, args };
}

function expandHomePath(input: string, homeDir: string): string {
  return input.replace(/^~(?=$|\/|\\)/u, () => homeDir);
}

const resolveSshConfigIncludePattern = Effect.fnUntraced(function* (
  includePattern: string,
  _directory: string,
  homeDir: string,
) {
  const path = yield* Path.Path;
  const expandedPattern = expandHomePath(includePattern, homeDir);
  return path.isAbsolute(expandedPattern)
    ? expandedPattern
    : path.resolve(path.join(homeDir, ".ssh"), expandedPattern);
});

function hasSshPattern(value: string): boolean {
  return value.includes("*") || value.includes("?") || value.startsWith("!");
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

const utf8 = new TextEncoder();

function globBytes(value: string): string {
  return Array.from(utf8.encode(value), (byte) => String.fromCharCode(byte)).join("");
}

// OpenSSH matches Include globs and Host patterns on UTF-8 bytes, so `?` consumes one byte.
function globMatcher(pattern: string): (value: string) => boolean {
  const regex = new RegExp(
    `^${escapeRegex(globBytes(pattern)).replace(/\\\*/gu, "[^]*").replace(/\\\?/gu, ".")}$`,
    "u",
  );
  return (value) => regex.test(globBytes(value));
}

function hasGlobWildcard(value: string): boolean {
  return value.includes("*") || value.includes("?");
}

interface IncludePath {
  readonly path: string;
  readonly type: FileSystem.File.Type;
}

// A symlink loop (ELOOP, mapped to BadResource) resolves nowhere, like a dangling link.
function isMissingOrUnreadable(error: PlatformError.PlatformError): boolean {
  const { reason } = error;
  return (
    reason._tag === "NotFound" ||
    reason._tag === "PermissionDenied" ||
    (Predicate.hasProperty(reason.cause, "code") && reason.cause.code === "ELOOP")
  );
}

const expandGlob = Effect.fnUntraced(function* (
  pattern: string,
): Effect.fn.Return<
  ReadonlyArray<IncludePath>,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!hasGlobWildcard(pattern)) {
    return [{ path: pattern, type: "Unknown" }];
  }

  const directoryPattern = path.dirname(pattern);
  const basePattern = path.basename(pattern);
  const directoryIsGlob = hasGlobWildcard(directoryPattern);
  const directories = yield* expandGlob(directoryPattern);

  const matches = globMatcher(basePattern);
  const matchedPaths: IncludePath[] = [];
  for (const { path: directory, type } of directories) {
    const kind = yield* resolveEntryType(fs, directory, type).pipe(
      Effect.catchIf(isMissingOrUnreadable, () => Effect.undefined),
    );
    if (kind !== "Directory") continue;
    // Like OpenSSH's glob, a directory we cannot read matches nothing.
    const entries = directoryIsGlob
      ? yield* fs.readDirectoryEntries(directory).pipe(Effect.orElseSucceed(() => []))
      : yield* fs
          .readDirectoryEntries(directory)
          .pipe(Effect.catchIf(isMissingOrUnreadable, () => Effect.succeed([])));
    for (const { name, type } of entries) {
      if (name.startsWith(".") && !basePattern.startsWith(".")) continue;
      if (!matches(name)) continue;
      matchedPaths.push({ path: path.join(directory, name), type });
    }
  }
  // OpenSSH's glob sorts matches by UTF-8 bytes, not UTF-16 code units.
  return matchedPaths.toSorted((left, right) => {
    const leftBytes = globBytes(left.path);
    const rightBytes = globBytes(right.path);
    return leftBytes < rightBytes ? -1 : leftBytes > rightBytes ? 1 : 0;
  });
});

type HostCondition = ReadonlyArray<string> | null;

interface HostRule {
  readonly conditions: ReadonlyArray<HostCondition>;
  // null: an unreadable Include that may set any directive.
  readonly directive: "hostname" | "port" | null;
  readonly value: string | null;
}

function matchesHostPatterns(alias: string, patterns: ReadonlyArray<string>): boolean {
  let matched = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    const hostPattern = negated ? pattern.slice(1) : pattern;
    const matches =
      hostPattern === "*" ||
      (hasSshPattern(hostPattern) ? globMatcher(hostPattern)(alias) : hostPattern === alias);
    if (!matches) continue;
    if (negated) return false;
    matched = true;
  }
  return matched;
}

function resolveConfiguredValue(
  alias: string,
  directive: "hostname" | "port",
  rules: ReadonlyArray<HostRule>,
) {
  for (const rule of rules) {
    if (
      (rule.directive !== null && rule.directive !== directive) ||
      rule.conditions.some(
        (condition) => condition !== null && !matchesHostPatterns(alias, condition),
      )
    ) {
      continue;
    }
    // SSH takes the first value; an uncertain earlier value blocks later fallbacks.
    if (rule.conditions.includes(null) || rule.value === null) return null;
    return rule.value;
  }
  return undefined;
}

function resolveConfiguredHostname(alias: string, rules: ReadonlyArray<HostRule>) {
  const hostname = resolveConfiguredValue(alias, "hostname", rules) ?? null;
  if (hostname === null || /%(?!h)/u.test(hostname) || hostname.includes("$")) return null;
  return hostname.replaceAll("%h", alias);
}

// "*" when the port is uncertain, so the alias still covers every known_hosts port.
function resolveConfiguredPort(alias: string, rules: ReadonlyArray<HostRule>) {
  const port = resolveConfiguredValue(alias, "port", rules);
  return port === undefined ? "22" : (port ?? "*");
}

const collectSshConfigAliasesFromFile = Effect.fnUntraced(function* (
  file: IncludePath,
  visited: Set<string>,
  homeDir: string,
  aliases: Set<string>,
  hostNameRules: Array<HostRule>,
  inheritedConditions: ReadonlyArray<HostCondition>,
): Effect.fn.Return<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolvedPath = path.resolve(file.path);
  if (visited.has(resolvedPath)) {
    // Read each file once, but never reuse its rules under a different Include context.
    hostNameRules.push({ conditions: inheritedConditions, directive: null, value: null });
    return;
  }
  const kind = yield* resolveEntryType(fs, resolvedPath, file.type).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
  );
  if (kind === undefined || kind === "Directory") return;
  visited.add(resolvedPath);

  const directory = path.dirname(resolvedPath);
  const raw = yield* fs.readFileString(resolvedPath);
  let condition: HostCondition = ["*"];

  for (const line of raw.split(/\r?\n/u)) {
    const parsed = parseSshConfigLine(line);
    if (!parsed) continue;
    const { directive, args } = parsed;
    const conditions = [...inheritedConditions, condition];

    if (directive === "host") {
      condition = args;
      for (const alias of args ?? []) {
        if (alias.length > 0 && !hasSshPattern(alias)) aliases.add(alias);
      }
    } else if (directive === "match") {
      condition = null;
    } else if (directive === "hostname") {
      hostNameRules.push({
        conditions,
        directive: "hostname",
        value: args?.length === 1 ? args[0]! : null,
      });
    } else if (directive === "port") {
      const port = args?.length === 1 ? Number(args[0]) : Number.NaN;
      hostNameRules.push({
        conditions,
        directive: "port",
        value: Number.isInteger(port) && port >= 1 && port <= 65535 ? String(port) : null,
      });
    } else if (directive === "include") {
      if (args === null) {
        hostNameRules.push({ conditions, directive: null, value: null });
        continue;
      }
      for (const includePattern of args) {
        const resolvedPattern = yield* resolveSshConfigIncludePattern(
          includePattern,
          directory,
          homeDir,
        );
        if (
          /%|\$\{|\[/u.test(includePattern) ||
          (includePattern.startsWith("~") && !/^~(?=$|\/|\\)/u.test(includePattern))
        ) {
          hostNameRules.push({ conditions, directive: null, value: null });
          continue;
        }
        const includedPaths = yield* expandGlob(resolvedPattern);
        for (const includedPath of includedPaths) {
          yield* collectSshConfigAliasesFromFile(
            includedPath,
            visited,
            homeDir,
            aliases,
            hostNameRules,
            conditions,
          );
        }
      }
    }
  }
});

const FORWARD_DIRECTIVES = new Set([
  "localforward",
  "remoteforward",
  "dynamicforward",
  "clearallforwardings",
]);
// readconf.c READCONF_MAX_DEPTH
const MAX_INCLUDE_DEPTH = 16;

function quoteSshConfigArg(value: string): string {
  return `"${value.replace(/[\\"]/gu, "\\$&")}"`;
}

/**
 * Copies the user's and the system's SSH config into `directory` without port forwards and returns
 * the file to pass to `ssh -F`. OpenSSH has no option that drops configured forwards but keeps a
 * command-line `-L`, and Windows has no ControlMaster to add one through.
 */
export const writeSshConfigWithoutForwards = Effect.fn("ssh/config.writeSshConfigWithoutForwards")(
  function* (directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const homeDir = yield* HostProcess.HomeDirectory;
    const windows = (yield* HostProcess.Platform) === "win32";
    let copies = 0;

    const writeCopy = Effect.fnUntraced(function* (name: string, lines: ReadonlyArray<string>) {
      const copy = path.join(directory, name);
      // ssh refuses a config that its group or others can write.
      yield* fs.writeFileString(copy, lines.join("\n"), { mode: 0o600 });
      // Include globs its argument, where a backslash escapes.
      return windows ? copy.replaceAll("\\", "/") : copy;
    });

    // Returns the lines of `source` without forwards, its Includes pointing at copies. The
    // enclosing operation's span covers every file.
    const filterFile: (
      source: string,
      baseDir: string,
      depth: number,
    ) => Effect.Effect<
      ReadonlyArray<string> | undefined,
      PlatformError.PlatformError,
      FileSystem.FileSystem | Path.Path
    > = Effect.fnUntraced(function* (source, baseDir, depth) {
      // A missing file, or a directory a glob matched, configures nothing.
      const raw = yield* fs.readFileString(source).pipe(Effect.orElseSucceed(() => undefined));
      if (raw === undefined) return undefined;
      const lines: string[] = [];
      for (const line of raw.split(/\r?\n/u)) {
        const parsed = parseSshConfigLine(line);
        if (parsed !== null && FORWARD_DIRECTIVES.has(parsed.directive)) continue;
        if (parsed?.directive !== "include" || parsed.args === null || depth >= MAX_INCLUDE_DEPTH) {
          lines.push(line);
          continue;
        }
        for (const pattern of parsed.args) {
          // Left to ssh, which expands what expandGlob cannot. Forwards in such a file still apply.
          if (
            /%|\$\{|\[/u.test(pattern) ||
            /^~[^/\\]/u.test(pattern) ||
            (!windows && pattern.includes("\\"))
          ) {
            // -F resolves every relative Include against ~/.ssh, the system config's too.
            const absolute = /^[~%$]/u.test(pattern) || path.isAbsolute(pattern);
            lines.push(
              `Include ${quoteSshConfigArg(absolute ? pattern : path.join(baseDir, pattern))}`,
            );
            continue;
          }
          const included = yield* expandGlob(
            path.resolve(baseDir, expandHomePath(pattern, homeDir)),
          );
          for (const file of included) {
            const copy = yield* filterFile(file.path, baseDir, depth + 1);
            if (copy === undefined) continue;
            lines.push(`Include ${quoteSshConfigArg(yield* writeCopy(`${copies++}.conf`, copy))}`);
          }
        }
      }
      return lines;
    });

    const userDir = path.join(homeDir, ".ssh");
    const systemDir = windows
      ? path.join((yield* HostProcess.Environment).PROGRAMDATA ?? "C:\\ProgramData", "ssh")
      : "/etc/ssh";
    // -F replaces both default files, which ssh reads in this order. They share one file, since
    // an Include of each would leave their own Includes one level short of ssh's depth limit.
    return yield* writeCopy("config", [
      ...((yield* filterFile(path.join(userDir, "config"), userDir, 0)) ?? []),
      // The system config starts outside the user config's last Host or Match block.
      "Host *",
      ...((yield* filterFile(path.join(systemDir, "ssh_config"), systemDir, 0)) ?? []),
    ]);
  },
);

interface KnownHost {
  readonly hostname: string;
  readonly port: number | null;
}

function parseKnownHostsHost(rawHost: string): KnownHost | null {
  const bracketMatch = /^\[([^\]]+)\]:(\d+)$/u.exec(rawHost);
  if (bracketMatch?.[1]) {
    const port = Number(bracketMatch[2]);
    return port >= 1 && port <= 65535 ? { hostname: bracketMatch[1], port } : null;
  }

  if (!rawHost.includes(":")) {
    return { hostname: rawHost, port: null };
  }

  const firstColonIndex = rawHost.indexOf(":");
  const lastColonIndex = rawHost.lastIndexOf(":");
  return {
    hostname: firstColonIndex === lastColonIndex ? rawHost.slice(0, lastColonIndex) : rawHost,
    port: null,
  };
}

export function parseKnownHosts(raw: string): ReadonlyArray<KnownHost> {
  const hosts = new Map<string, KnownHost>();

  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }

    const withoutMarker = trimmed.replace(/^@cert-authority\s+/u, "");
    const [hostField = ""] = withoutMarker.split(/\s+/u);
    if (hostField.length === 0 || hostField.startsWith("|") || hostField.startsWith("@")) {
      continue;
    }

    for (const rawHost of hostField.split(",")) {
      const parsed = parseKnownHostsHost(rawHost.trim());
      if (parsed === null) continue;
      const hostname = parsed.hostname.trim();
      if (hostname.length === 0 || hasSshPattern(hostname)) {
        continue;
      }
      hosts.set(`${hostname}\u0000${parsed.port ?? ""}`, { hostname, port: parsed.port });
    }
  }

  return [...hosts.values()].toSorted(
    (left, right) =>
      left.hostname.localeCompare(right.hostname) || (left.port ?? 0) - (right.port ?? 0),
  );
}

const readKnownHosts = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(filePath))) {
    return [];
  }
  return parseKnownHosts(yield* fs.readFileString(filePath));
});

export const discoverSshHosts = Effect.fnUntraced(
  function* (input: { readonly homeDir?: string }) {
    const path = yield* Path.Path;
    const env = yield* Config.all({
      home: Config.String("HOME").pipe(Config.option),
      userProfile: Config.String("USERPROFILE").pipe(Config.option),
    });
    const homeDir =
      input?.homeDir ??
      Option.getOrUndefined(env.home) ??
      Option.getOrUndefined(env.userProfile) ??
      "";
    if (homeDir.trim().length === 0) {
      return [];
    }

    const sshDirectory = path.join(homeDir, ".ssh");
    const configAliases = new Set<string>();
    const hostNameRules: Array<HostRule> = [];
    yield* collectSshConfigAliasesFromFile(
      { path: path.join(sshDirectory, "config"), type: "Unknown" },
      new Set<string>(),
      homeDir,
      configAliases,
      hostNameRules,
      [],
    );
    const knownHosts = yield* readKnownHosts(path.join(sshDirectory, "known_hosts"));
    const discovered = new Map<string, DesktopDiscoveredSshHost>();

    const configuredNames = new Set<string>();
    const configuredDestinations = new Set<string>();
    for (const alias of configAliases) {
      const hostname = resolveConfiguredHostname(alias, hostNameRules);
      const port = resolveConfiguredPort(alias, hostNameRules);
      for (const name of hostname === null ? [alias] : [alias, hostname]) {
        configuredNames.add(name.toLowerCase());
        configuredDestinations.add(`${name.toLowerCase()}\u0000${port}`);
      }
      discovered.set(alias, {
        alias,
        hostname: hostname ?? alias,
        username: null,
        port: null,
        source: "ssh-config",
      });
    }

    for (const { hostname, port } of knownHosts) {
      const name = hostname.toLowerCase();
      // A port-less entry connects as `ssh <host>`, so a matching alias's Port applies to it.
      if (
        port === null
          ? configuredNames.has(name)
          : configuredDestinations.has(`${name}\u0000${port}`) ||
            configuredDestinations.has(`${name}\u0000*`)
      ) {
        continue;
      }
      discovered.set(`${hostname}\u0000${port ?? ""}`, {
        alias: hostname,
        hostname,
        username: null,
        port,
        source: "known-hosts",
      });
    }

    return [...discovered.values()].toSorted((left, right) =>
      left.alias.localeCompare(right.alias),
    );
  },
  Effect.mapError(
    (cause) =>
      new SshHostDiscoveryError({
        message: "Failed to discover SSH hosts.",
        cause,
      }),
  ),
);
