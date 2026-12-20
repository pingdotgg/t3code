import type { DesktopDiscoveredSshHost } from "@t3tools/contracts";
import { resolveEntryType } from "@t3tools/shared/directoryEntries";

import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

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

function isMissingOrUnreadable(error: PlatformError.PlatformError): boolean {
  return error.reason._tag === "NotFound" || error.reason._tag === "PermissionDenied";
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

// One parsed config line. `patterns: null` is a Match block or an unparseable
// Host line; `paths: null` is an Include we cannot expand. Either may apply to
// any alias and set any directive.
type SshConfigEntry =
  | {
      readonly kind: "host";
      readonly patterns: ReadonlyArray<string> | null;
      readonly matches: ((alias: string) => boolean) | null;
    }
  | {
      readonly kind: "set";
      readonly directive: "hostname" | "port";
      readonly value: string | null;
    }
  | { readonly kind: "include"; readonly paths: ReadonlyArray<string> | null };

type SshConfigFiles = Map<string, Array<SshConfigEntry>>;

// Compiled once per Host line: every alias is matched against it.
function hostPatternsMatcher(patterns: ReadonlyArray<string>): (alias: string) => boolean {
  const compiled = patterns.map((pattern) => {
    const negated = pattern.startsWith("!");
    const hostPattern = negated ? pattern.slice(1) : pattern;
    const matches =
      hostPattern === "*"
        ? () => true
        : hasSshPattern(hostPattern)
          ? globMatcher(hostPattern)
          : (alias: string) => hostPattern === alias;
    return { negated, matches };
  });
  return (alias) => {
    let matched = false;
    for (const { negated, matches } of compiled) {
      if (!matches(alias)) continue;
      if (negated) return false;
      matched = true;
    }
    return matched;
  };
}

function namesAlias(pattern: string): boolean {
  return pattern.length > 0 && !hasSshPattern(pattern);
}

// An included file that names no alias and sets no HostName or Port changes
// nothing for discovery, so its Includes are dropped rather than matched
// against every alias. A file on an Include cycle is kept.
function dropInertIncludes(files: SshConfigFiles) {
  const inert = new Set<string>();
  for (let changed = true; changed;) {
    changed = false;
    for (const [filePath, entries] of files) {
      if (inert.has(filePath)) continue;
      const isInert = entries.every((entry) =>
        entry.kind === "host"
          ? !entry.patterns?.some(namesAlias)
          : entry.kind === "include" && entry.paths?.every((path) => inert.has(path)) === true,
      );
      if (!isInert) continue;
      inert.add(filePath);
      changed = true;
    }
  }
  for (const entries of files.values()) {
    for (const [index, entry] of entries.entries()) {
      if (entry.kind !== "include" || entry.paths === null) continue;
      entries[index] = { kind: "include", paths: entry.paths.filter((path) => !inert.has(path)) };
    }
  }
}

// Reads each config file once, however often and under whatever Host blocks it is included.
const loadSshConfigFile = Effect.fnUntraced(function* (
  file: IncludePath,
  homeDir: string,
  files: SshConfigFiles,
): Effect.fn.Return<string | null, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolvedPath = path.resolve(file.path);
  if (files.has(resolvedPath)) return resolvedPath;
  const kind = yield* resolveEntryType(fs, resolvedPath, file.type).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
  );
  if (kind === undefined || kind === "Directory") return null;
  const entries: Array<SshConfigEntry> = [];
  files.set(resolvedPath, entries);

  const directory = path.dirname(resolvedPath);
  const raw = yield* fs.readFileString(resolvedPath);

  for (const line of raw.split(/\r?\n/u)) {
    const parsed = parseSshConfigLine(line);
    if (!parsed) continue;
    const { directive, args } = parsed;

    if (directive === "host") {
      entries.push({
        kind: "host",
        patterns: args,
        matches: args === null ? null : hostPatternsMatcher(args),
      });
    } else if (directive === "match") {
      entries.push({ kind: "host", patterns: null, matches: null });
    } else if (directive === "hostname") {
      entries.push({
        kind: "set",
        directive: "hostname",
        value: args?.length === 1 ? args[0]! : null,
      });
    } else if (directive === "port") {
      const port = args?.length === 1 ? Number(args[0]) : Number.NaN;
      entries.push({
        kind: "set",
        directive: "port",
        value: Number.isInteger(port) && port >= 1 && port <= 65535 ? String(port) : null,
      });
    } else if (directive === "include") {
      if (args === null) {
        entries.push({ kind: "include", paths: null });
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
          entries.push({ kind: "include", paths: null });
          continue;
        }
        const paths: Array<string> = [];
        for (const includedPath of yield* expandGlob(resolvedPattern)) {
          const loaded = yield* loadSshConfigFile(includedPath, homeDir, files);
          if (loaded !== null) paths.push(loaded);
        }
        entries.push({ kind: "include", paths });
      }
    }
  }
  return resolvedPath;
});

// undefined: not set. null: set, but to a value we cannot determine.
type ConfiguredValue = string | null | undefined;

interface AliasConfig {
  // A matching Host line names the alias literally.
  readonly declared: boolean;
  readonly hostname: ConfiguredValue;
  readonly port: ConfiguredValue;
}

// What `ssh <alias>` takes from one file, read the way OpenSSH reads it: an
// Include applies only inside a block that matches the alias, the included
// file starts matching again, and the first value of a directive wins.
function resolveAliasConfig(
  alias: string,
  filePath: string,
  files: SshConfigFiles,
  resolved: Map<string, AliasConfig>,
): AliasConfig {
  const known = resolved.get(filePath);
  if (known !== undefined) return known;
  // OpenSSH rejects an Include cycle, so a file reached again from itself settles nothing.
  resolved.set(filePath, { declared: false, hostname: null, port: null });

  let declared = false;
  let matches: ((alias: string) => boolean) | null = () => true;
  // null: inside a block that may or may not match. undefined: not worked out yet.
  let active: boolean | null | undefined = true;
  // Matching a block is the expensive step, so it waits for a line that needs the answer.
  const blockApplies = () => {
    if (active === undefined) {
      active = matches === null ? null : matches(alias);
    }
    return active;
  };
  const values: { hostname: ConfiguredValue; port: ConfiguredValue } = {
    hostname: undefined,
    port: undefined,
  };
  const set = (directive: "hostname" | "port", value: string | null) => {
    if (values[directive] !== undefined) return;
    const applies = blockApplies();
    if (applies !== false) values[directive] = applies === null ? null : value;
  };

  for (const entry of files.get(filePath) ?? []) {
    if (entry.kind === "host") {
      matches = entry.matches;
      active = undefined;
      if (!declared && entry.patterns?.includes(alias) && blockApplies() === true) declared = true;
    } else if (entry.kind === "set") {
      set(entry.directive, entry.value);
    } else if (entry.paths === null) {
      set("hostname", null);
      set("port", null);
    } else if (entry.paths.length > 0 && blockApplies() !== false) {
      for (const includedPath of entry.paths) {
        const included = resolveAliasConfig(alias, includedPath, files, resolved);
        declared ||= included.declared;
        if (included.hostname !== undefined) set("hostname", included.hostname);
        if (included.port !== undefined) set("port", included.port);
      }
    }
  }

  const config = { declared, ...values };
  resolved.set(filePath, config);
  return config;
}

function resolveConfiguredHostname(alias: string, configured: ConfiguredValue) {
  const hostname = configured ?? null;
  if (hostname === null || /%(?!h)/u.test(hostname) || hostname.includes("$")) return null;
  return hostname.replaceAll("%h", alias);
}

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
    const files: SshConfigFiles = new Map();
    const configPath = yield* loadSshConfigFile(
      { path: path.join(sshDirectory, "config"), type: "Unknown" },
      homeDir,
      files,
    );
    dropInertIncludes(files);
    const knownHosts = yield* readKnownHosts(path.join(sshDirectory, "known_hosts"));
    const discovered = new Map<string, DesktopDiscoveredSshHost>();

    const configAliases = new Set<string>();
    for (const entries of files.values()) {
      for (const entry of entries) {
        if (entry.kind !== "host") continue;
        for (const alias of entry.patterns ?? []) {
          if (namesAlias(alias)) configAliases.add(alias);
        }
      }
    }

    const configuredNames = new Set<string>();
    const configuredDestinations = new Set<string>();
    for (const alias of configAliases) {
      if (configPath === null) break;
      const config = resolveAliasConfig(alias, configPath, files, new Map());
      if (!config.declared) continue;
      const hostname = resolveConfiguredHostname(alias, config.hostname);
      // "*" when the port is uncertain, so the alias still covers every known_hosts port.
      const port = config.port === undefined ? "22" : (config.port ?? "*");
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
