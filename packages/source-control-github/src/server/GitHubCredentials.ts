import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  hostAccountsFor,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  requireSettingsSecretLiteral,
  type SettingsSecretUnresolvedError,
} from "@t3tools/contracts/settingsSecretValue";

import * as GitHubClient from "../shared/definition.ts";
import { makeGhProcess } from "./gitHubCliProcess.ts";

/**
 * Every gh run on the server shares this. A burst of them (a status poll across many checkouts)
 * otherwise starts enough at once to trip GitHub's secondary rate limit.
 */
export const GH_PROCESS_CONCURRENCY = { key: "gh", limit: 4 } as const;
// Keep local credential lookups off the shared network gh lane so slow API/status sweeps
// cannot starve `gh auth token` into a 10s timeout.
const GH_AUTH_PROCESS_CONCURRENCY = { key: "gh-auth", limit: 4 } as const;

interface GhHostsYamlEntry {
  readonly user?: string;
  readonly oauthToken?: string;
  readonly users: Readonly<Record<string, string>>;
}

function parseStrictYamlScalar(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"')) {
    const match = /^"([^"\\#\r\n]+)"$/u.exec(trimmed);
    return match ? match[1]!.trim() : null;
  }
  if (trimmed.startsWith("'")) {
    const match = /^'([^'#\r\n]+)'$/u.exec(trimmed);
    return match ? match[1]!.trim() : null;
  }
  // Reject inline comments, quotes, flow syntax, multiline blocks, and anchors.
  if (/[#"'{},[\]&*|>!%@`]/u.test(trimmed)) return null;
  return trimmed;
}

function parseStrictYamlKey(trimmed: string): string | null {
  if (!trimmed.endsWith(":")) return null;
  const rawKey = trimmed.slice(0, -1).trim();
  if (!rawKey) return null;
  const parsed = parseStrictYamlScalar(rawKey);
  return parsed && !/\s/u.test(parsed) ? parsed : null;
}

const PLAIN_YAML_FIELD = /^[A-Za-z0-9_]+$/u;

function parseStrictYamlFieldLine(
  trimmed: string,
): { readonly field: string; readonly value: string } | null {
  const colon = trimmed.indexOf(":");
  if (colon <= 0) return null;
  const field = trimmed.slice(0, colon);
  // Reject quoted, flow-style, or whitespace-padded field names.
  if (!PLAIN_YAML_FIELD.test(field)) return null;
  const rest = trimmed.slice(colon + 1);
  if (rest.length > 0 && rest[0] !== " ") return null;
  const value = parseStrictYamlScalar(rest);
  if (value === null) return null;
  return { field, value };
}

/**
 * Strict fail-closed parser for `gh`'s `hosts.yml` (`<host>:` → `user:`, `oauth_token:`,
 * `users: <login>: oauth_token:`). Enforces exact nesting depths and plain field names; any
 * ambiguous, nested, or malformed YAML returns an empty map so callers fall through to `gh`.
 */
export function parseGhHostsYaml(text: string): ReadonlyMap<string, GhHostsYamlEntry> {
  const result = new Map<
    string,
    { user?: string; oauthToken?: string; users: Record<string, string> }
  >();
  let currentHost: string | null = null;
  let hostFieldIndent: number | null = null;
  let seenHostFields = new Set<string>();
  let inUsers = false;
  let usersIndent = 0;
  let userKeyIndent: number | null = null;
  let seenUserLogins = new Set<string>();
  let currentUser: string | null = null;
  let userFieldIndent: number | null = null;
  let seenUserFields = new Set<string>();

  for (const rawLine of text.split(/\r?\n/u)) {
    if (rawLine.includes("\t")) return new Map();
    if (!rawLine.trim() || rawLine.trimStart().startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (indent === 0) {
      inUsers = false;
      userKeyIndent = null;
      currentUser = null;
      userFieldIndent = null;
      hostFieldIndent = null;
      seenHostFields = new Set();
      seenUserLogins = new Set();
      seenUserFields = new Set();
      const hostKey = parseStrictYamlKey(trimmed);
      if (hostKey === null) return new Map();
      const host = hostKey.toLowerCase();
      if (result.has(host)) return new Map();
      currentHost = host;
      result.set(host, { users: {} });
      continue;
    }

    if (!currentHost) return new Map();
    const entry = result.get(currentHost)!;

    if (inUsers && indent <= usersIndent) {
      inUsers = false;
      userKeyIndent = null;
      currentUser = null;
      userFieldIndent = null;
      seenUserFields = new Set();
    }

    if (inUsers) {
      if (userKeyIndent === null) {
        if (indent <= usersIndent) return new Map();
        userKeyIndent = indent;
      }
      if (indent === userKeyIndent) {
        const login = parseStrictYamlKey(trimmed);
        if (login === null || seenUserLogins.has(login)) return new Map();
        seenUserLogins.add(login);
        currentUser = login;
        userFieldIndent = null;
        seenUserFields = new Set();
        continue;
      }
      if (currentUser === null || indent < userKeyIndent) return new Map();
      if (userFieldIndent === null) {
        userFieldIndent = indent;
      } else if (indent !== userFieldIndent) {
        // Deeper nesting inside a user entry (e.g. a nested mapping) is rejected.
        return new Map();
      }
      // Reject nested mapping headers (e.g. `work:` inside `users.personal`).
      if (trimmed.endsWith(":")) return new Map();
      const parsed = parseStrictYamlFieldLine(trimmed);
      if (parsed === null || parsed.value === "" || seenUserFields.has(parsed.field)) {
        return new Map();
      }
      seenUserFields.add(parsed.field);
      if (parsed.field === "oauth_token") {
        entry.users[currentUser] = parsed.value;
      }
      continue;
    }

    if (hostFieldIndent === null) {
      hostFieldIndent = indent;
    } else if (indent !== hostFieldIndent) {
      return new Map();
    }

    if (trimmed === "users:") {
      if (seenHostFields.has("users")) return new Map();
      seenHostFields.add("users");
      inUsers = true;
      usersIndent = indent;
      userKeyIndent = null;
      currentUser = null;
      userFieldIndent = null;
      seenUserFields = new Set();
      continue;
    }
    if (trimmed.startsWith("users:")) {
      return new Map();
    }
    const parsed = parseStrictYamlFieldLine(trimmed);
    if (parsed === null || seenHostFields.has(parsed.field)) return new Map();
    seenHostFields.add(parsed.field);
    if (parsed.field === "user" && parsed.value) {
      entry.user = parsed.value;
    } else if (parsed.field === "oauth_token" && parsed.value) {
      entry.oauthToken = parsed.value;
    }
  }

  return result;
}

const TOKEN_TTL = Duration.minutes(5);
const MISSING_TTL = Duration.seconds(10);

export const GitHubCredentialSource = Schema.Literals(["settings", "app", "env", "gh"]);
export type GitHubCredentialSource = typeof GitHubCredentialSource.Type;

export interface GitHubCredential {
  readonly host: string;
  readonly token: Redacted.Redacted<string>;
  readonly source: GitHubCredentialSource;
  /** The gh login the token belongs to, when gh named it. */
  readonly account?: string;
  readonly fingerprint: string;
  /** An owner or repository rule in Settings picked this login, not the host's own choice. */
  readonly ruled?: boolean;
}

const SETTINGS = "Settings → Source control & issues";

/**
 * Follows the access hint in errors an agent reads. Without it an agent that gets the work done
 * through gh in a shell says nothing, and the repository stays unreachable from T3 Code.
 */
export const ACCESS_HINT_STAKES =
  "Until then T3 Code's own features stay broken for this repository, even if gh in a shell works, so the user needs to know.";

/** A GitHub login, with the underscore enterprise-managed ones carry. Tokens are longer. */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;

/**
 * Which credential a refused request carried and how to change it, for errors an agent or user
 * reads. Built from the source and login only, never from the token.
 */
export function credentialAccessHint(input: {
  readonly host: string;
  readonly source?: GitHubCredentialSource | undefined;
  readonly account?: string | undefined;
}): string {
  const { host, source, account } = input;
  const as = account === undefined ? "" : ` (account ${account})`;
  switch (source) {
    case "gh":
      return `T3 Code used ${account === undefined ? "the active gh account" : `the gh account ${account}`} for ${host}. If another account can see it, pick that account in ${SETTINGS}.`;
    case "settings":
      return `T3 Code used the token saved in Settings for ${host}${as}. If another account can see it, replace the token in ${SETTINGS}.`;
    case "env":
      return `T3 Code used the server's environment token for ${host}${as}, which outranks the account picked in ${SETTINGS}. If another account can see it, change or unset that token.`;
    case "app":
      return `T3 Code used its ${GitHubClient.APP_SIGN_IN.appName} sign-in for ${host}${as}, which reaches only repositories where the app is installed. Change how T3 Code signs in under ${SETTINGS}.`;
    case undefined:
      return `If another GitHub account can see it, pick that account in ${SETTINGS}.`;
  }
}

export function missingCredentialMessage(host: string): string {
  const variables = isGitHubDotCom(host) ? "GH_TOKEN" : "GH_ENTERPRISE_TOKEN and GH_HOST";
  return `No GitHub credential for ${host}: set ${variables}, or install the GitHub CLI and run \`gh auth login --hostname ${host}\`.`;
}

/** A saved token outranks GH_TOKEN and the gh login, so neither of those replaces it. */
export function savedTokenRefusedDetail(host: string): string {
  return `GitHub refused the token saved in Settings for ${host}. Replace or remove it in ${SETTINGS}.`;
}

export class GitHubCliMissingError extends Schema.TaggedError<GitHubCliMissingError>()(
  "GitHubCliMissingError",
  { host: Schema.String },
) {
  override get message(): string {
    return missingCredentialMessage(this.host);
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

export class GitHubNotSignedInError extends Schema.TaggedError<GitHubNotSignedInError>()(
  "GitHubNotSignedInError",
  { host: Schema.String, account: Schema.optional(Schema.String) },
) {
  override get message(): string {
    return this.account === undefined
      ? `No GitHub credential for ${this.host}: run \`gh auth login --hostname ${this.host}\`.`
      : `No GitHub credential for ${this.account} on ${this.host}: run \`gh auth login --hostname ${this.host}\` for that account or pick another in Settings → Source control & issues.`;
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

export class GitHubHostDisabledError extends Schema.TaggedError<GitHubHostDisabledError>()(
  "GitHubHostDisabledError",
  { host: Schema.String },
) {
  override get message(): string {
    return `GitHub host ${this.host} is turned off in Settings → Source control & issues.`;
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

export class GitHubCliFailedError extends Schema.TaggedError<GitHubCliFailedError>()(
  "GitHubCliFailedError",
  { host: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The GitHub CLI could not hand over a credential for ${this.host}. Check \`gh auth status\` on the server.`;
  }
}

export class GitHubCliOutdatedError extends Schema.TaggedError<GitHubCliOutdatedError>()(
  "GitHubCliOutdatedError",
  { host: Schema.String },
) {
  override get message(): string {
    return `The GitHub CLI on the server is too old to retrieve a credential for ${this.host}. Update \`gh\` to 2.40.0 or newer and try again.`;
  }
}

export class GitHubCliTimeoutError extends Schema.TaggedError<GitHubCliTimeoutError>()(
  "GitHubCliTimeoutError",
  { host: Schema.String, timeoutMs: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The GitHub CLI did not hand over a credential for ${this.host} within ${this.timeoutMs / 1000} seconds. The server may be overloaded; try again.`;
  }
}

export type GitHubCredentialUnavailableError =
  | GitHubCliMissingError
  | GitHubNotSignedInError
  | GitHubHostDisabledError
  | GitHubCliFailedError
  | GitHubCliOutdatedError
  | GitHubCliTimeoutError
  | SettingsSecretUnresolvedError;

export class GitHubCredentials extends Context.Service<
  GitHubCredentials,
  {
    /**
     * The token for a repository on `host`, given as `owner/name` or just its owner. Without one,
     * or for one Settings have no rule for, it is the host's account.
     */
    readonly get: (
      host: string,
      repository?: string | null,
    ) => Effect.Effect<GitHubCredential, GitHubCredentialUnavailableError>;
    /** The token saved in Settings for `host`, which outranks every other source. */
    readonly saved: (
      host: string,
    ) => Effect.Effect<
      Option.Option<GitHubCredential>,
      GitHubHostDisabledError | GitHubNotSignedInError | SettingsSecretUnresolvedError
    >;
    readonly fingerprint: (host: string, token: string) => Effect.Effect<string>;
    readonly invalidate: (host: string) => Effect.Effect<void>;
  }
>()("@t3tools/source-control-github/server/GitHubCredentials") {}

const HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/;

/** API URLs are built from the host text, so anything but a bare hostname could redirect a token. */
export function isGitHubHost(host: string): boolean {
  return HOSTNAME.test(host);
}

/** Hosts gh treats as GitHub.com-like for `GH_TOKEN`: github.com and GHE.com data residency. */
export function isGitHubDotCom(host: string): boolean {
  return host === "github.com" || host.endsWith(".ghe.com");
}

/** Restrict GH_ENTERPRISE_TOKEN to GH_HOST to prevent remote URLs from leaking it. */
export function environmentToken(
  host: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (!isGitHubHost(host)) return null;
  const names = isGitHubDotCom(host)
    ? ["GH_TOKEN", "GITHUB_TOKEN"]
    : env.GH_HOST?.trim().toLowerCase() === host
      ? ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]
      : [];
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return null;
}

/** @public */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const process = yield* makeGhProcess;
  const crypto = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const workingDirectory = yield* HostProcess.WorkingDirectory;

  const joinPath = (...parts: ReadonlyArray<string>) => {
    const sep = platform === "win32" ? "\\" : "/";
    return parts
      .map((part, index) =>
        index === 0 ? part.replace(/[\\/]+$/u, "") : part.replace(/^[\\/]+|[\\/]+$/gu, ""),
      )
      .filter((part) => part.length > 0)
      .join(sep);
  };

  const ghHostsFilePath = () => {
    const ghConfigDir = environment.GH_CONFIG_DIR?.trim();
    if (ghConfigDir) return joinPath(ghConfigDir, "hosts.yml");
    if (platform === "win32") {
      const appData = environment.APPDATA?.trim();
      if (appData) return joinPath(appData, "GitHub CLI", "hosts.yml");
    }
    const xdgConfigHome = environment.XDG_CONFIG_HOME?.trim();
    if (xdgConfigHome) return joinPath(xdgConfigHome, "gh", "hosts.yml");
    return joinPath(homeDirectory, ".config", "gh", "hosts.yml");
  };

  const readHostsYamlEntry = (host: string) =>
    fileSystem.readFileString(ghHostsFilePath()).pipe(
      Effect.map((content) => parseGhHostsYaml(content).get(host) ?? null),
      Effect.orElseSucceed(() => null),
    );

  const tokenFromHostsYaml = (
    entry: GhHostsYamlEntry | null,
    account: string | undefined,
  ): { readonly token: string; readonly account: string | undefined } | null => {
    if (!entry) return null;
    if (account !== undefined) {
      const direct = entry.users[account];
      if (direct) return { token: direct, account };
      if (entry.user === account && entry.oauthToken) return { token: entry.oauthToken, account };
      return null;
    }
    const activeUser = entry.user && LOGIN.test(entry.user) ? entry.user : undefined;
    const token = (activeUser ? entry.users[activeUser] : undefined) ?? entry.oauthToken;
    if (!token) return null;
    return { token, account: activeUser && activeUser !== token ? activeUser : undefined };
  };

  const fingerprintOf = (host: string, token: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(token)).pipe(
      Effect.map((digest) => `${host}:${Hex.encode(digest)}`),
      Effect.orDie,
    );

  const fromGh = (host: string, account: string | undefined) =>
    process
      .run({
        operation: "GitHubCredentials.get",
        command: "gh",
        args: [
          "auth",
          "token",
          "--hostname",
          host,
          ...(account === undefined ? [] : ["--user", account]),
        ],
        cwd: workingDirectory,
        // Never let gh print the token into a debug log. gh answers any host but github.com with
        // the enterprise variables, which would undo the GH_HOST restriction above.
        env: {
          GH_DEBUG: "",
          GH_PROMPT_DISABLED: "1",
          GH_ENTERPRISE_TOKEN: "",
          GITHUB_ENTERPRISE_TOKEN: "",
        },
        timeoutMs: 10_000,
        concurrency: GH_AUTH_PROCESS_CONCURRENCY,
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "VcsProcessSpawnError" &&
          error.cause instanceof PlatformError.PlatformError &&
          error.cause.reason._tag === "NotFound"
            ? new GitHubCliMissingError({ host })
            : error._tag === "VcsProcessTimeoutError"
              ? new GitHubCliTimeoutError({ host, timeoutMs: error.timeoutMs, cause: error })
              : new GitHubCliFailedError({ host, cause: error }),
        ),
        Effect.flatMap(
          (output): Effect.Effect<string, GitHubCliOutdatedError | GitHubNotSignedInError> => {
            const token = output.stdout.trim();
            if (output.exitCode === 0 && token !== "") return Effect.succeed(token);
            // gh before 2.17 has no `auth token`, and before 2.40 no `--user`; its parser rejects the flag.
            if (output.exitCode !== 0 && output.stderr.includes("unknown flag: --")) {
              return Effect.fail(new GitHubCliOutdatedError({ host }));
            }
            // gh exits non-zero with "no oauth token" when it has no login for the host.
            return Effect.fail(
              new GitHubNotSignedInError({ host, ...(account === undefined ? {} : { account }) }),
            );
          },
        ),
      );

  /** The login gh uses for `host` when none is asked for, read from its config without a request. */
  const activeAccount = (host: string) =>
    process
      .run({
        operation: "GitHubCredentials.activeAccount",
        command: "gh",
        args: ["config", "get", "user", "--host", host],
        cwd: workingDirectory,
        env: { GH_DEBUG: "", GH_PROMPT_DISABLED: "1" },
        timeoutMs: 3_000,
        concurrency: GH_AUTH_PROCESS_CONCURRENCY,
      })
      .pipe(
        Effect.map((output) => output.stdout.trim()),
        Effect.orElseSucceed(() => ""),
      );

  // A named lookup can stall on a locked keyring. Check hosts.yml first so plaintext gh tokens
  // resolve in <1ms without spawning gh or touching D-Bus; otherwise let gh check its config first
  // and drop the account label if the active login changes during the lookup.
  const fromActive = Effect.fn("GitHubCredentials.fromActive")(function* (
    host: string,
    preloadedEntry?: GhHostsYamlEntry | null,
  ) {
    const hostsEntry =
      preloadedEntry !== undefined ? preloadedEntry : yield* readHostsYamlEntry(host);
    const direct = tokenFromHostsYaml(hostsEntry, undefined);
    if (direct !== null) return direct;
    const yamlUser = hostsEntry?.user && LOGIN.test(hostsEntry.user) ? hostsEntry.user : undefined;
    const login = yamlUser ?? (yield* activeAccount(host));
    const token = yield* fromGh(host, undefined);
    // Always re-verify the active login after gh returns so an account switch during a
    // keychain lookup never attributes the new token to the previous login.
    const confirmedLogin =
      yamlUser !== undefined
        ? ((yield* readHostsYamlEntry(host))?.user ?? "")
        : yield* activeAccount(host);
    const account =
      LOGIN.test(login) && login !== token && confirmedLogin === login ? login : undefined;
    return { token, account };
  });

  const readSettings = (settings: ServerSettings) =>
    readSourceControlHostSettings(
      GitHubClient.settings,
      settings.sourceControlHosts[GitHubClient.definition.kind],
    );

  const hostChoice = (host: string) =>
    sourceControlHost.settings.get.pipe(
      Effect.map((settings) => readSettings(settings).hosts[host]),
      Effect.orElseSucceed(() => undefined),
    );

  const savedToken = (host: string) =>
    sourceControlHost.settings.getWithSecrets(GitHubClient.definition.kind).pipe(
      Effect.map((settings) => ({
        token: readSettings(settings).tokens[host],
        secretProviders: settings.secretProviders,
      })),
      Effect.orElseSucceed(() => ({ token: undefined, secretProviders: {} })),
      Effect.flatMap(({ token, secretProviders }) =>
        requireSettingsSecretLiteral(token, secretProviders),
      ),
      Effect.map((token) => token.trim() || null),
    );

  const cacheKey = (host: string, accounts: ReadonlyArray<string>) =>
    [host, ...accounts].join("\u0000");

  const lookup = Effect.fn("GitHubCredentials.lookup")(function* (key: string) {
    const [host = key, ...accounts] = key.split("\u0000");
    const fromEnv = environmentToken(host, environment);
    let selected: { readonly token: string; readonly account: string | undefined } | null =
      fromEnv === null ? null : { token: fromEnv, account: undefined };
    const hostsEntry = fromEnv === null ? yield* readHostsYamlEntry(host) : null;
    for (const choice of accounts) {
      if (selected !== null) break;
      const direct = tokenFromHostsYaml(hostsEntry, choice);
      if (direct !== null) {
        selected = direct;
        break;
      }
      selected = yield* fromGh(host, choice).pipe(
        Effect.map((token) => ({ token, account: choice as string | undefined })),
        Effect.catchTags({
          GitHubNotSignedInError: () => Effect.succeed(null),
          // Older versions of gh can read the active login but cannot select one with --user.
          GitHubCliOutdatedError: () => fromActive(host, hostsEntry),
        }),
      );
    }
    const { token, account } = selected ?? (yield* fromActive(host, hostsEntry));
    return {
      host,
      token: Redacted.make(token),
      source: fromEnv !== null ? "env" : "gh",
      ...(account === undefined ? {} : { account }),
      fingerprint: yield* fingerprintOf(host, token),
    } satisfies GitHubCredential;
  });

  const cache = yield* Cache.makeWith(lookup, {
    capacity: 32,
    // A timeout is remembered like a missing login: a gh that hangs once (e.g. on a stuck
    // keyring) hangs for the next reader too, and each retry holds a gh slot for the full timeout.
    timeToLive: (exit) =>
      Exit.isSuccess(exit)
        ? TOKEN_TTL
        : Exit.findErrorOption(exit).pipe(
              Option.exists((error) => error._tag === "GitHubCliFailedError"),
            )
          ? Duration.zero
          : MISSING_TTL,
  });

  const saved = Effect.fn("GitHubCredentials.saved")(function* (rawHost: string) {
    const host = normalizeHost(rawHost);
    if (!isGitHubHost(host)) return yield* new GitHubNotSignedInError({ host });
    if ((yield* hostChoice(host))?.enabled === false) {
      return yield* new GitHubHostDisabledError({ host });
    }
    const token = yield* savedToken(host);
    if (token === null) return Option.none<GitHubCredential>();
    return Option.some<GitHubCredential>({
      host,
      token: Redacted.make(token),
      source: "settings",
      fingerprint: yield* fingerprintOf(host, token),
    });
  });

  return GitHubCredentials.of({
    get: Effect.fn("GitHubCredentials.get")(function* (rawHost, repository) {
      const host = normalizeHost(rawHost);
      const fromSettings = yield* saved(host);
      if (Option.isSome(fromSettings)) return fromSettings.value;
      const choice = yield* hostChoice(host);
      const credential = yield* Cache.get(
        cache,
        cacheKey(host, hostAccountsFor(choice, repository)),
      );
      const { account: _hostAccount, ...rules } = choice ?? {};
      return credential.source === "gh" &&
        credential.account !== undefined &&
        hostAccountsFor({ enabled: true, ...rules }, repository).includes(credential.account)
        ? { ...credential, ruled: true }
        : credential;
    }),
    saved,
    fingerprint: fingerprintOf,
    invalidate: Effect.fn("GitHubCredentials.invalidate")(function (rawHost) {
      const host = normalizeHost(rawHost);
      return Cache.keys(cache).pipe(
        Effect.flatMap((keys) =>
          Effect.forEach(
            [...keys].filter((key) => key === host || key.startsWith(`${host}\u0000`)),
            (key) => Cache.invalidate(cache, key),
            { discard: true },
          ),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(GitHubCredentials, make);
