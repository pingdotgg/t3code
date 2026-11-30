import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Clock from "effect/Clock";
import * as FileSystem from "effect/FileSystem";
import * as Semaphore from "effect/Semaphore";
// @effect-diagnostics-next-line nodeBuiltinImport:off - fj storage paths use explicit Windows and POSIX layouts, independently of this process's platform.
import * as NodePath from "node:path";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { VcsProcessExitError } from "@t3tools/contracts";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type { SourceControlProviderContext } from "@t3tools/source-control-core/server/SourceControlProvider";

// A Gitea list page can hold 50 pull request bodies; gt's output is otherwise capped at 1 MB.
const API_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

const UNTRUSTED_CERTIFICATE_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

// Node's fetch wraps TLS and socket error codes inside generic TypeErrors.
function nodeErrorCode(cause: unknown): string | undefined {
  let current = cause;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (
      Predicate.hasProperty(current, "code") &&
      typeof current.code === "string" &&
      /^[A-Z0-9_]{1,64}$/.test(current.code)
    ) {
      return current.code;
    }
    current = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
  }
  return undefined;
}

// Keep fj transport details bounded to failure kind or Node code so tokens never leak.
function describeFjRequestFailure(error: unknown): string {
  if (Cause.isTimeoutError(error)) return "Forgejo API request timed out.";
  if (HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError") {
    const code = nodeErrorCode(error.reason.cause);
    if (code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)) {
      return `Forgejo TLS certificate is not trusted (${code}). If this server uses a private CA, add that CA to NODE_EXTRA_CA_CERTS.`;
    }
    if (code !== undefined) return `Forgejo API request failed (${code}).`;
  }
  return "Forgejo API request failed.";
}

const encodeApiBody = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isVcsProcessExitError = Schema.is(VcsProcessExitError);

export class ForgejoCliError extends Schema.TaggedError<ForgejoCliError>()("ForgejoCliError", {
  command: Schema.Literals(["fj", "gt"]),
  cwd: Schema.String,
  detail: Schema.String,
  userFacingDetail: Schema.optional(Schema.String),
  reason: Schema.optional(
    Schema.Literals([
      "missing-cli",
      // The executable on PATH is another program of the CLI's name.
      "wrong-cli",
      "authentication",
      "forbidden",
      "not-found",
      "rate-limit",
      "invalid-response",
    ]),
  ),
  httpStatus: Schema.optional(Schema.Int),
  cause: Schema.optional(Schema.Defect()),
}) {}

export const ForgejoLoginSchema = Schema.Struct({
  name: Schema.String,
  url: Schema.String,
  ssh_host: Schema.optional(Schema.String),
  user: Schema.String,
  default: Schema.String,
});

/** The fields of `gt auth status --json` that say which account each instance uses. */
export const GT_ACCOUNT_FIELDS = "host,user,active";

const GtAccountsSchema = Schema.Array(
  Schema.Struct({
    host: Schema.String,
    user: Schema.String,
    active: Schema.Boolean,
    verified: Schema.optional(Schema.NullOr(Schema.Boolean)),
    error: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);

/** Undefined for anything but gt's JSON; signed out, gt prints an empty list. */
export function parseGtAccounts(raw: string) {
  const decoded = decodeJsonResult(GtAccountsSchema)(raw);
  return Result.isSuccess(decoded) ? decoded.success : undefined;
}

export function parseForgejoLogins(raw: string): ReadonlyArray<typeof ForgejoLoginSchema.Type> {
  return (parseGtAccounts(raw) ?? []).map((account) => ({
    name: account.user,
    url: account.host,
    user: account.user,
    default: String(account.active),
  }));
}

export const ForgejoKeysSchema = Schema.Struct({
  hosts: Schema.Record(
    Schema.String,
    Schema.Struct({
      type: Schema.Literals(["Application", "OAuth"]),
      token: Schema.String,
    }),
  ),
  aliases: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const parseForgejoKeys = decodeJsonResult(ForgejoKeysSchema);

function forgejoKeysPaths(input: {
  readonly platform: string;
  readonly home: string;
  readonly dataHome?: string;
  readonly appData?: string;
}) {
  if (input.platform === "darwin")
    return ["forgejo-cli", "Cyborus"].map((organization) =>
      NodePath.join(
        input.home,
        "Library",
        "Application Support",
        `${organization}.forgejo-cli`,
        "keys.json",
      ),
    );
  if (input.platform === "win32")
    return ["forgejo-cli", "Cyborus"].map((organization) =>
      NodePath.win32.join(
        input.appData || NodePath.win32.join(input.home, "AppData", "Roaming"),
        organization,
        "forgejo-cli",
        "data",
        "keys.json",
      ),
    );
  return [
    NodePath.join(
      input.dataHome && NodePath.isAbsolute(input.dataHome)
        ? input.dataHome
        : NodePath.join(input.home, ".local", "share"),
      "forgejo-cli",
      "keys.json",
    ),
  ];
}

// Within a resolved SSH context, retain which CLI vouched for a plaintext origin.
export const gtHttpOrigin = Symbol("ForgejoCli.gtHttpOrigin");

export interface ForgejoRepositoryInput {
  readonly cwd: string;
  readonly context?: SourceControlProviderContext;
  readonly repository?: string;
  readonly reference?: string;
  readonly host?: string;
  readonly webBaseUrl?: string;
}

export interface ForgejoRepository {
  readonly command?: "fj" | "gt";
  readonly login: string;
  readonly repository: string;
  readonly baseUrl: string;
}

export interface ForgejoApiInput extends ForgejoRepositoryInput {
  readonly path: string;
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly body?: unknown;
}

export class ForgejoCli extends Context.Service<
  ForgejoCli,
  {
    readonly execute: (input: {
      readonly command?: "fj" | "gt";
      readonly cwd: string;
      readonly args: ReadonlyArray<string>;
      readonly stdin?: string;
      readonly allowNonZeroExit?: boolean;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
    }) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, ForgejoCliError>;
    readonly listLogins?: (input: {
      readonly cwd: string;
      readonly command: "fj" | "gt";
      readonly remoteUrl?: string;
    }) => Effect.Effect<ReturnType<typeof parseForgejoLogins>, ForgejoCliError>;
    readonly getAccount?: (input: {
      readonly cwd: string;
      readonly baseUrl: string;
    }) => Effect.Effect<string, ForgejoCliError>;
    readonly resolveRepository: (
      input: ForgejoRepositoryInput,
    ) => Effect.Effect<ForgejoRepository, ForgejoCliError>;
    readonly api: (
      input: ForgejoApiInput,
    ) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, ForgejoCliError>;
  }
>()("@t3tools/source-control-forgejo/server/ForgejoCli") {}

export const NO_DEFAULT_GT_SERVER =
  "Several gt servers are signed in and gt's default server has no account. Choose one with `gt config set default_host <server-url>`.";

/**
 * The gt login a repository named without its server goes to, as it went to tea's default
 * login: an account on gt's default instance, else on the only instance signed in.
 */
export function defaultGtLogin(
  logins: ReadonlyArray<typeof ForgejoLoginSchema.Type>,
  defaultHost: string,
) {
  const server = (url: string) => url.replace(/\/+$/, "").toLowerCase();
  const onDefault = logins.filter((login) => server(login.url) === server(defaultHost));
  const candidates = onDefault.length > 0 ? onDefault : logins;
  return new Set(candidates.map((login) => server(login.url))).size === 1
    ? (candidates.find((login) => login.default === "true") ?? candidates[0])
    : undefined;
}

/** Selects the account a resolved repository belongs to; an environment token names no user. */
export const gtAccountArgs = (repository: Pick<ForgejoRepository, "login" | "baseUrl">) => [
  "--host",
  repository.baseUrl,
  ...(repository.login ? ["--user", repository.login] : []),
];

export function parseForgejoRemote(value: string) {
  if (/^(?:https?|ssh):\/\//i.test(value)) {
    try {
      const url = new URL(value);
      return {
        host: url.host.toLowerCase(),
        hostname: url.hostname.toLowerCase(),
        ssh: url.protocol === "ssh:",
        path: url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, ""),
      };
    } catch {
      return null;
    }
  }
  // SCP remotes may omit the username; URL treats these as a custom scheme.
  const ssh = /^(?:[^@/]+@)?([^:/]+):([^/].*)$/.exec(value);
  return ssh?.[1] && ssh[2]
    ? {
        host: ssh[1].toLowerCase(),
        hostname: ssh[1].toLowerCase(),
        ssh: true,
        path: ssh[2].replace(/\.git$/, ""),
      }
    : null;
}

export function matchForgejoLogin(
  logins: ReturnType<typeof parseForgejoLogins>,
  remote: NonNullable<ReturnType<typeof parseForgejoRemote>>,
  requestedHost?: string,
  hostOnly = false,
) {
  let matches = [
    ...new Map(
      logins
        .filter((login) => {
          const url = parseForgejoRemote(login.url);
          if (!url) return false;
          if (requestedHost !== undefined && url.host !== requestedHost.toLowerCase()) return false;
          return remote.ssh
            ? login.ssh_host?.toLowerCase() === remote.host ||
                login.ssh_host?.toLowerCase() === remote.hostname ||
                url.hostname === remote.hostname
            : url.host === remote.host &&
                ((hostOnly && !remote.path) ||
                  !url.path ||
                  remote.path === url.path ||
                  remote.path.startsWith(`${url.path}/`));
        })
        .map((login) => [`${login.url}\n${login.name}`, login]),
    ).values(),
  ];
  if (!remote.ssh && remote.path) {
    // A root login matches every path on its host; the instance mounted deepest owns the remote.
    const depth = (login: (typeof matches)[number]) =>
      parseForgejoRemote(login.url)?.path.length ?? 0;
    const deepest = Math.max(...matches.map(depth));
    matches = matches.filter((login) => depth(login) === deepest);
  }
  if (matches.length === 1) return matches[0];
  if (new Set(matches.map((login) => login.url)).size !== 1) return undefined;
  const active = matches.filter((login) => login.default === "true");
  return active.length === 1 ? active[0] : undefined;
}

const ForgejoKeysConfig = Config.all({
  dataHome: Config.String("XDG_DATA_HOME").pipe(Config.option),
  appData: Config.String("APPDATA").pipe(Config.option),
});

export const make = Effect.gen(function* () {
  // Optional strings cannot fail to decode.
  const { dataHome, appData } = yield* Effect.suspend(() => ForgejoKeysConfig).pipe(Effect.orDie);
  const { process } = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const httpClient = yield* HttpClient.HttpClient;
  const authLock = yield* Semaphore.make(1);
  const authenticated = new Map<string, { token: string; time: number }>();
  const execute: ForgejoCli["Service"]["execute"] = (input) =>
    process
      .run({
        ...input,
        operation: "ForgejoCli.execute",
        command: input.command ?? "gt",
        timeoutMs: input.timeoutMs ?? 30_000,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ForgejoCliError({
              command: input.command ?? "gt",
              cwd: input.cwd,
              ...(input.command === "fj" ? {} : { cause }),
              ...(cause._tag === "VcsProcessSpawnError"
                ? { reason: "missing-cli" as const }
                : cause._tag === "VcsProcessExitError" && cause.failureKind === "authentication"
                  ? { reason: "authentication" as const }
                  : {}),
              detail:
                cause._tag === "VcsProcessSpawnError"
                  ? "Install Forgejo CLI (`fj` 0.6 or later) or Gitea CLI (`gt` 2.0 or later) and retry."
                  : cause._tag === "VcsProcessExitError" && cause.failureKind === "authentication"
                    ? "Authenticate this server with `fj auth login`, `fj auth add-token`, or `gt auth login`."
                    : "Forgejo CLI command failed.",
            }),
        ),
      );

  const readKeys = Effect.fn("ForgejoCli.readKeys")(function* (cwd: string) {
    for (const path of forgejoKeysPaths({
      platform: yield* HostProcess.Platform,
      home: yield* HostProcess.HomeDirectory,
      ...(Option.isSome(dataHome) ? { dataHome: dataHome.value } : {}),
      ...(Option.isSome(appData) ? { appData: appData.value } : {}),
    })) {
      const exists = yield* fileSystem.exists(path).pipe(
        Effect.mapError(
          () =>
            new ForgejoCliError({
              command: "fj",
              cwd,
              reason: "authentication",
              detail: "Could not read fj authentication storage.",
            }),
        ),
      );
      if (!exists) continue;
      const raw = yield* fileSystem.readFileString(path).pipe(
        Effect.mapError(
          () =>
            new ForgejoCliError({
              command: "fj",
              cwd,
              reason: "authentication",
              detail: "Could not read fj authentication storage.",
            }),
        ),
      );
      const decoded = parseForgejoKeys(raw);
      if (Result.isFailure(decoded))
        return yield* new ForgejoCliError({
          command: "fj",
          cwd,
          reason: "authentication",
          detail: "fj authentication storage is invalid. Authenticate again with fj.",
        });
      return decoded.success;
    }
    const empty: typeof ForgejoKeysSchema.Type = { hosts: {}, aliases: {} };
    return empty;
  });

  const publicLogins = (
    keys: typeof ForgejoKeysSchema.Type,
    remoteUrl?: string,
  ): ReturnType<typeof parseForgejoLogins> => {
    const remote = remoteUrl ? parseForgejoRemote(remoteUrl) : null;
    return Object.keys(keys.hosts).flatMap((host) => {
      const url = parseForgejoRemote(`https://${host}`);
      // fj drops URL mounts during whoami and OAuth renewal; gt supports them.
      if (!url || url.path) return [];
      // fj omits the scheme in storage. Only an explicit matching HTTP remote opts into HTTP.
      const scheme =
        remote && !remote.ssh && remote.host === url.host && /^http:\/\//i.test(remoteUrl ?? "")
          ? "http"
          : "https";
      const login = { name: host, url: `${scheme}://${host}`, user: "", default: "false" };
      const aliases = Object.entries(keys.aliases ?? {})
        .filter(([, target]) => target === host)
        .map(([alias]) => ({ ...login, ssh_host: alias }));
      return aliases.length ? aliases : [login];
    });
  };

  const listLogins: NonNullable<ForgejoCli["Service"]["listLogins"]> = Effect.fn(
    "ForgejoCli.listLogins",
  )(function* (input) {
    if (input.command === "fj") {
      const keys = yield* readKeys(input.cwd).pipe(Effect.result);
      if (Result.isFailure(keys)) {
        // Stale credentials from an uninstalled fj must not disable an available gt login.
        const available = yield* execute({ command: "fj", cwd: input.cwd, args: ["version"] }).pipe(
          Effect.result,
        );
        if (Result.isFailure(available) && available.failure.reason === "missing-cli") return [];
        return yield* keys.failure;
      }
      return publicLogins(keys.success, input.remoteUrl);
    }
    const accounts = yield* execute({
      cwd: input.cwd,
      args: ["auth", "status", "--json", GT_ACCOUNT_FIELDS],
      allowNonZeroExit: true,
    });
    if (Number(accounts.exitCode) !== 0) {
      // With --json gt exits 0 even signed out. One that also rejects `version` is another
      // program of that name, such as Graphite's CLI; a Gitea CLI that answers it is broken.
      const version = yield* execute({ cwd: input.cwd, args: ["version"] }).pipe(Effect.result);
      if (Result.isSuccess(version))
        return yield* new ForgejoCliError({
          command: "gt",
          cwd: input.cwd,
          detail: "`gt auth status` failed. Run it on the T3 Code server to see what gt reports.",
        });
      // Only a rejected command says so; a gt that could not be asked fails as it did.
      if (!isVcsProcessExitError(version.failure.cause)) return yield* version.failure;
      return yield* new ForgejoCliError({
        command: "gt",
        cwd: input.cwd,
        reason: "wrong-cli",
        detail:
          "The `gt` on this server's PATH is not the Gitea CLI. Install Forgejo CLI (`fj` 0.6 or later) or Gitea CLI (`gt` 2.0 or later) and retry.",
      });
    }
    const logins = parseForgejoLogins(accounts.stdout);
    const remote = input.remoteUrl ? parseForgejoRemote(input.remoteUrl) : null;
    if (!remote?.ssh) return logins;
    // Only an instance's `ssh_host` setting maps an SSH alias to it. One named after the
    // remote matches without it; every other instance is asked.
    const sshHosts = new Map(
      yield* Effect.forEach(
        new Set(
          logins
            .map((login) => login.url)
            .filter((url) => parseForgejoRemote(url)?.hostname !== remote.hostname),
        ),
        (url) =>
          execute({
            cwd: input.cwd,
            args: ["config", "get", "ssh_host", "--host", url],
            allowNonZeroExit: true,
          }).pipe(
            Effect.map(
              (result) => [url, Number(result.exitCode) === 0 ? result.stdout.trim() : ""] as const,
            ),
          ),
        { concurrency: 4 },
      ),
    );
    return logins.map((login) => {
      const ssh_host = sshHosts.get(login.url);
      return ssh_host ? { ...login, ssh_host } : login;
    });
  });

  const requestFj = Effect.fn("ForgejoCli.requestFj")(
    function* (input: {
      readonly cwd: string;
      readonly baseUrl: string;
      readonly token: string;
      readonly path: string;
      readonly method?: ForgejoApiInput["method"];
      readonly body?: string;
    }) {
      const base = new URL(`${input.baseUrl}/api/v1/`);
      const apiUrl = (path: string, from: string) => {
        const url = URL.parse(path, from);
        return url &&
          url.origin === base.origin &&
          url.pathname.startsWith(base.pathname) &&
          !url.username &&
          !url.password
          ? url
          : undefined;
      };
      const requested = apiUrl(input.path, base.href);
      if (!requested)
        return yield* new ForgejoCliError({
          command: "fj",
          cwd: input.cwd,
          detail: "Invalid Forgejo API path.",
        });
      let url = requested;
      const send = (target: URL) => {
        let request = HttpClientRequest.make(input.method ?? "GET")(target.toString()).pipe(
          HttpClientRequest.setHeader("Authorization", `token ${input.token}`),
        );
        if (input.body !== undefined)
          request = request.pipe(HttpClientRequest.bodyText(input.body, "application/json"));
        return httpClient
          .execute(request)
          .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
      };
      let response = yield* send(url);
      // Forgejo redirects a renamed repository's API paths before running the handler,
      // so the same method and body are re-sent. The token never leaves the API base.
      for (let hops = 0; hops < 5; hops++) {
        const location = response.headers.location;
        const next =
          location && [301, 302, 307, 308].includes(response.status)
            ? apiUrl(location, url.href)
            : undefined;
        if (!next) break;
        url = next;
        response = yield* send(url);
      }
      const status = response.status;
      const body =
        status === 204 || status === 205
          ? { text: "", truncated: false, invalidUtf8: false }
          : yield* collectUint8StreamText({
              stream: response.stream,
              maxBytes: 8 * 1024 * 1024,
            });
      if (body.truncated || body.invalidUtf8)
        return yield* new ForgejoCliError({
          command: "fj",
          cwd: input.cwd,
          reason: "invalid-response",
          detail: "Forgejo returned an oversized or invalid response.",
        });
      if (status < 200 || status >= 300) {
        const detail =
          status === 404
            ? "Forgejo repository or pull request was not found."
            : body.text
              ? `Forgejo API request failed (HTTP ${status}): ${body.text}`
              : `Forgejo API request failed (HTTP ${status}). Check this server's fj credentials and permissions.`;
        return yield* new ForgejoCliError({
          command: "fj",
          cwd: input.cwd,
          httpStatus: status,
          ...(status === 401
            ? { reason: "authentication" as const }
            : status === 403
              ? { reason: "forbidden" as const }
              : status === 404
                ? { reason: "not-found" as const }
                : status === 429
                  ? { reason: "rate-limit" as const }
                  : {}),
          detail,
        });
      }
      return {
        exitCode: ChildProcessSpawner.ExitCode(0),
        stdout: body.text,
        stderr: `HTTP/1.1 ${status}\n${response.headers.link ? `link: ${response.headers.link}\n` : ""}${response.headers["x-total-count"] ? `x-total-count: ${response.headers["x-total-count"]}\n` : ""}`,
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    },
    (effect, input) =>
      effect.pipe(
        Effect.timeout(30_000),
        Effect.mapError((error) =>
          error._tag === "ForgejoCliError"
            ? error
            : new ForgejoCliError({
                command: "fj",
                cwd: input.cwd,
                detail: describeFjRequestFailure(error),
              }),
        ),
      ),
  );

  const authenticateFj = Effect.fn("ForgejoCli.authenticateFj")(function* (
    cwd: string,
    login: typeof ForgejoLoginSchema.Type,
  ) {
    const keys = yield* readKeys(cwd);
    const token = keys.hosts[login.name]?.token;
    const now = yield* Clock.currentTimeMillis;
    const cached = authenticated.get(login.url);
    if (token && cached?.token === token && now - cached.time < 30_000) return token;
    // fj reads the cwd repository even with --host and fails on an unborn branch.
    yield* execute({
      command: "fj",
      cwd: yield* HostProcess.HomeDirectory,
      args: ["--host", login.url, "whoami"],
    });
    // fj owns OAuth renewal. Re-read the file after it has refreshed an expired token.
    const refreshed = (yield* readKeys(cwd)).hosts[login.name]?.token;
    if (!refreshed)
      return yield* new ForgejoCliError({
        command: "fj",
        cwd,
        reason: "authentication",
        detail: "fj has no credentials for this server. Authenticate again with fj.",
      });
    authenticated.set(login.url, { token: refreshed, time: now });
    return refreshed;
  }, authLock.withPermits(1));

  const getAccount: NonNullable<ForgejoCli["Service"]["getAccount"]> = Effect.fn(
    "ForgejoCli.getAccount",
  )(function* (input) {
    const logins = yield* listLogins({ cwd: input.cwd, command: "fj", remoteUrl: input.baseUrl });
    const login = logins.find(
      (item) => item.url.replace(/\/+$/, "") === input.baseUrl.replace(/\/+$/, ""),
    );
    if (!login)
      return yield* new ForgejoCliError({
        command: "fj",
        cwd: input.cwd,
        reason: "authentication",
        detail: "fj has no credentials for this server.",
      });
    const token = yield* authenticateFj(input.cwd, login);
    const currentUser = yield* requestFj({
      cwd: input.cwd,
      baseUrl: login.url.replace(/\/+$/, ""),
      token,
      path: "user",
    });
    const user = decodeJsonResult(Schema.Struct({ login: Schema.String }))(currentUser.stdout);
    if (Result.isFailure(user) || !user.success.login.trim())
      return yield* new ForgejoCliError({
        command: "fj",
        cwd: input.cwd,
        reason: "invalid-response",
        detail: "Forgejo returned an invalid account response.",
      });
    return user.success.login;
  });

  const resolveTarget = Effect.fn("ForgejoCli.resolveTarget")(function* (
    input: ForgejoRepositoryInput,
    hostOnly = false,
  ) {
    const referenceRemote = input.reference ? parseForgejoRemote(input.reference) : null;
    let remoteUrl = [input.reference, input.repository, input.context?.remoteUrl].find(
      (value) => value && parseForgejoRemote(value),
    );
    let remote =
      referenceRemote ??
      (input.repository ? parseForgejoRemote(input.repository) : null) ??
      (input.context ? parseForgejoRemote(input.context.remoteUrl) : null);
    if (!remote && (!input.repository || input.host)) {
      const result = yield* process
        .run({
          operation: "ForgejoCli.remote",
          command: "git",
          args: input.host ? ["remote", "-v"] : ["remote", "get-url", "origin"],
          cwd: input.cwd,
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ForgejoCliError({
                command: "gt",
                cwd: input.cwd,
                detail: "Could not resolve the Forgejo repository remote.",
                cause,
              }),
          ),
        );
      if (input.host) {
        const matchingUrls = [
          ...new Set(
            result.stdout.split("\n").flatMap((line) => {
              // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
              const url = /^\S+\s+(https?:\/\/\S+)\s+\(fetch\)(?:\s+\[[^\]]+\])?$/.exec(
                line.trim(),
              )?.[1];
              return url && parseForgejoRemote(url)?.host === input.host?.toLowerCase()
                ? [url]
                : [];
            }),
          ),
        ];
        const origins = [...new Set(matchingUrls.map((url) => new URL(url).origin))];
        remoteUrl =
          matchingUrls.length === 1
            ? matchingUrls[0]
            : origins.length === 1
              ? origins[0]
              : undefined;
        if (!remoteUrl && matchingUrls.length === 0) {
          const origin = result.stdout
            .split("\n")
            .map((line) => /^origin\s+(\S+)\s+\(fetch\)(?:\s+\[[^\]]+\])?$/.exec(line.trim())?.[1])
            .find((url) => url !== undefined && parseForgejoRemote(url)?.ssh);
          if (origin) remoteUrl = origin;
        }
      } else {
        remoteUrl = result.stdout.trim();
      }
      remote = remoteUrl ? parseForgejoRemote(remoteUrl) : null;
    }
    if (
      input.host &&
      !remote?.ssh &&
      remote?.host !== input.host.toLowerCase() &&
      remote?.hostname !== input.host.toLowerCase()
    )
      remote = {
        host: input.host.toLowerCase(),
        hostname: input.host.split(":")[0] ?? input.host,
        ssh: false,
        path: remote?.path ?? "",
      };
    // A reference or repository URL names the host; the project's own remote decides the scheme.
    const callerNamedRemote =
      referenceRemote ?? (input.repository ? parseForgejoRemote(input.repository) : null);
    const requestedUrl =
      callerNamedRemote && !callerNamedRemote.ssh ? URL.parse(remoteUrl ?? "") : null;
    const schemeSource = callerNamedRemote ? input.context?.remoteUrl : remoteUrl;
    const provider = input.context?.provider;
    const cachedGtBase = provider && gtHttpOrigin in provider ? URL.parse(provider.baseUrl) : null;
    const requestedRepositoryPath =
      referenceRemote?.path.replace(/^(.*)\/pulls\/\d+.*$/, "$1") ?? callerNamedRemote?.path;
    const requestedMount = requestedRepositoryPath?.split("/").slice(0, -2).join("/");
    const needsGt =
      cachedGtBase?.protocol === "http:" &&
      (!requestedUrl ||
        (requestedUrl.origin === cachedGtBase.origin &&
          requestedMount === cachedGtBase.pathname.replace(/^\/+|\/+$/g, ""))) &&
      (!input.host || input.host.toLowerCase() === cachedGtBase.host);
    const schemeRemoteUrl =
      schemeSource && parseForgejoRemote(schemeSource)?.ssh
        ? provider?.kind === "unknown" ||
          (cachedGtBase && !needsGt) ||
          (requestedUrl && !needsGt && URL.parse(provider?.baseUrl ?? "")?.protocol === "http:")
          ? undefined
          : provider?.baseUrl
        : schemeSource;
    const webHint = URL.parse(schemeRemoteUrl ?? "");
    // An issue binding retains its origin across rehydration. Only a matching HTTP fetch URL
    // can opt fj into plaintext outside an in-process provider context.
    const boundBase = URL.parse(input.webBaseUrl ?? "");
    const matchesBoundBase = (url: URL | null) =>
      input.webBaseUrl === undefined ||
      (boundBase !== null && url?.href.replace(/\/+$/, "") === boundBase.href.replace(/\/+$/, ""));
    // schemeSource comes from the checkout. remoteUrl can instead be a caller's reference.
    const boundHttpNeedsGt =
      boundBase?.protocol === "http:" && URL.parse(schemeSource ?? "")?.origin !== boundBase.origin;
    const fjListing = yield* (
      needsGt || boundHttpNeedsGt
        ? Effect.succeed([])
        : listLogins({
            cwd: input.cwd,
            command: "fj",
            ...(schemeRemoteUrl ? { remoteUrl: schemeRemoteUrl } : {}),
          })
    ).pipe(Effect.result);
    const fjStorageError = Result.isFailure(fjListing) ? fjListing.failure : undefined;
    if (fjStorageError && fjStorageError.reason !== "authentication") return yield* fjStorageError;
    // Older issue bindings can pass the origin's SSH name as their host.
    const fromSshBinding =
      remote?.ssh &&
      !input.context &&
      !callerNamedRemote &&
      (!input.repository || input.repository.toLowerCase() === remote.path.toLowerCase()) &&
      (input.host?.toLowerCase() === remote.host || input.host?.toLowerCase() === remote.hostname);
    const requestedHost = fromSshBinding ? undefined : (input.host ?? input.context?.requestedHost);
    const matchHostOnly = hostOnly || (!!input.host && !remote?.path);
    const matchesRemote = (logins: ReturnType<typeof parseForgejoLogins>) => {
      if (!remote) return undefined;
      const matched = matchForgejoLogin(logins, remote, requestedHost, matchHostOnly);
      if (
        matched ||
        !remote.ssh ||
        !requestedHost ||
        logins.some((entry) => matchForgejoLogin([entry], remote, requestedHost, matchHostOnly))
      )
        return matched;
      // A canonical link can name another authenticated server from an SSH checkout.
      return matchForgejoLogin(
        logins,
        {
          host: requestedHost.toLowerCase(),
          hostname: requestedHost.toLowerCase(),
          ssh: false,
          path: input.repository ?? "",
        },
        undefined,
        hostOnly,
      );
    };
    type Login = ReturnType<typeof parseForgejoLogins>[number];
    const eligibleLogins = (logins: ReadonlyArray<Login>, cli: "fj" | "gt") =>
      logins.filter((item) => {
        const url = URL.parse(item.url);
        if (!url || !matchesBoundBase(url)) return false;
        if (
          requestedUrl &&
          requestedMount !== undefined &&
          url.pathname.replace(/^\/+|\/+$/g, "") !== requestedMount
        )
          return false;
        if (needsGt) return item.url.replace(/\/+$/, "") === schemeRemoteUrl?.replace(/\/+$/, "");
        if (
          requestedUrl &&
          (cli === "gt" ||
            requestedUrl.protocol === "https:" ||
            requestedUrl.origin === cachedGtBase?.origin)
        )
          return url.origin === requestedUrl.origin;
        return !webHint || url.host !== webHint.host || url.protocol === webHint.protocol;
      });
    const selectLogin = (candidates: ReadonlyArray<Login>) => {
      if (remote) return matchesRemote(candidates);
      if (boundBase)
        return matchForgejoLogin(
          candidates,
          {
            host: boundBase.host.toLowerCase(),
            hostname: boundBase.hostname.toLowerCase(),
            ssh: false,
            path: boundBase.pathname.replace(/^\/+|\/+$/g, ""),
          },
          undefined,
          true,
        );
      return new Set(candidates.map((item) => item.url)).size === 1
        ? (candidates.find((item) => item.default === "true") ?? candidates[0])
        : undefined;
    };
    const fjCandidates = eligibleLogins(Result.isSuccess(fjListing) ? fjListing.success : [], "fj");
    let login = selectLogin(fjCandidates);
    let command: "fj" | "gt" = "fj";
    const readGtLogins = listLogins({
      cwd: input.cwd,
      command: "gt",
      ...(remote?.ssh && remoteUrl ? { remoteUrl } : {}),
    });
    let gtLogins: ReturnType<typeof parseForgejoLogins> | undefined;
    if (!login && fjCandidates.some((item) => selectLogin([item]))) {
      const available = yield* execute({ command: "fj", cwd: input.cwd, args: ["version"] }).pipe(
        Effect.result,
      );
      if (Result.isSuccess(available))
        return yield* new ForgejoCliError({
          command: "fj",
          cwd: input.cwd,
          reason: "authentication",
          detail: "Multiple fj logins match this repository. Specify its full server URL.",
        });
      if (available.failure.reason !== "missing-cli") return yield* available.failure;
    }
    if (
      login &&
      remote?.ssh &&
      (!schemeRemoteUrl ||
        webHint?.protocol === "http:" ||
        parseForgejoRemote(schemeRemoteUrl)?.host !== parseForgejoRemote(login.url)?.host)
    ) {
      const result = yield* readGtLogins.pipe(Effect.result);
      if (Result.isSuccess(result)) {
        gtLogins = result.success;
        const loginHost = new URL(login.url).host;
        const origin =
          boundBase?.origin ??
          (webHint?.protocol === "http:" && webHint.host === loginHost
            ? webHint.origin
            : undefined);
        const candidates = eligibleLogins(gtLogins, "gt").filter((account) => {
          const url = URL.parse(account.url);
          return (!origin || url?.origin === origin) && matchesRemote([account]);
        });
        if (candidates.some((account) => URL.parse(account.url)?.protocol === "http:")) {
          const explicit = selectLogin(candidates);
          if (
            !explicit ||
            parseForgejoRemote(explicit.url)?.host !== parseForgejoRemote(login.url)?.host
          )
            return yield* new ForgejoCliError({
              command: "gt",
              cwd: input.cwd,
              reason: "authentication",
              detail:
                "Conflicting Forgejo logins match this SSH remote. Specify its full server URL.",
            });
          // gt knows the scheme. Use its account without moving an fj token to another origin.
          login = explicit;
          command = "gt";
        }
      }
    }
    if (login && command === "fj") {
      const auth = yield* authenticateFj(input.cwd, login).pipe(Effect.result);
      if (Result.isFailure(auth)) {
        if (auth.failure.reason === "missing-cli") login = undefined;
        else return yield* auth.failure;
      }
    }
    if (!login) {
      command = "gt";
      gtLogins ??= yield* readGtLogins.pipe(Effect.mapError((error) => fjStorageError ?? error));
      login = selectLogin(eligibleLogins(gtLogins, "gt"));
      // Publishing a new repository names no server. One server answers for itself above;
      // with several, gt's default instance decides.
      if (!login && !remote && input.webBaseUrl === undefined && gtLogins.length > 0) {
        const answer = yield* execute({
          cwd: input.cwd,
          args: ["config", "get", "default_host"],
          allowNonZeroExit: true,
        });
        login = defaultGtLogin(gtLogins, Number(answer.exitCode) === 0 ? answer.stdout.trim() : "");
        if (!login)
          return yield* new ForgejoCliError({
            command: "gt",
            cwd: input.cwd,
            reason: "authentication",
            detail: NO_DEFAULT_GT_SERVER,
          });
      }
    }
    if (!login && fjStorageError) return yield* fjStorageError;
    if (!login)
      return yield* new ForgejoCliError({
        command: "gt",
        cwd: input.cwd,
        reason: "authentication",
        detail:
          "No matching Forgejo login. Use `fj auth login`, `fj auth add-token`, or `gt auth login` for this server. For a server under a URL subpath, use `gt auth login`. When several servers match, specify the repository's full server URL.",
      });
    if (hostOnly)
      return { command, login: login.name, repository: "", baseUrl: login.url.replace(/\/+$/, "") };
    const path =
      referenceRemote?.path ??
      (input.repository && !parseForgejoRemote(input.repository)
        ? input.repository
        : remote?.path) ??
      "";
    const basePath = new URL(login.url).pathname.replace(/^\/+|\/+$/g, "");
    const relativePath =
      basePath && path.split("/").length > 2 && path.startsWith(`${basePath}/`)
        ? path.slice(basePath.length + 1)
        : path;
    const repositoryPath = relativePath.replace(/\/pulls\/\d+.*$/, "").replace(/\.git$/, "");
    if (command === "fj" && !repositoryPath.includes("/")) {
      login = { ...login, user: yield* getAccount({ cwd: input.cwd, baseUrl: login.url }) };
    }
    const repository = repositoryPath.includes("/")
      ? repositoryPath
      : `${login.user}/${repositoryPath}`;
    if (!/^[^/\s]+\/[^/\s]+$/.test(repository))
      return yield* new ForgejoCliError({
        command,
        cwd: input.cwd,
        detail: "Specify a Forgejo repository as owner/repository or its full server URL.",
      });
    return { command, login: login.name, repository, baseUrl: login.url.replace(/\/+$/, "") };
  });
  const resolveRepository = (input: ForgejoRepositoryInput) => resolveTarget(input);
  const api = Effect.fn("ForgejoCli.api")(function* (input: ForgejoApiInput) {
    const repository = yield* resolveTarget(
      input,
      input.path.replace(/^\/+/, "") === "user" && (!input.method || input.method === "GET"),
    );
    const stdin =
      input.body === undefined
        ? undefined
        : yield* encodeApiBody(input.body).pipe(
            Effect.mapError(
              (cause) =>
                new ForgejoCliError({
                  command: "gt",
                  cwd: input.cwd,
                  detail: "Could not encode the Forgejo request body.",
                  cause,
                }),
            ),
          );
    let path = input.path.replace(/^\/+/, "");
    if (input.repository && input.repository !== repository.repository) {
      // Repository identities retain the server mount path; API routes do not.
      const prefix = `repos/${input.repository.split("/").map(encodeURIComponent).join("/")}`;
      if (path === prefix || path.startsWith(`${prefix}/`) || path.startsWith(`${prefix}?`)) {
        path = `repos/${repository.repository.split("/").map(encodeURIComponent).join("/")}${path.slice(prefix.length)}`;
      }
    }
    if (repository.command === "fj") {
      const token = (yield* readKeys(input.cwd)).hosts[repository.login]?.token;
      if (!token)
        return yield* new ForgejoCliError({
          command: "fj",
          cwd: input.cwd,
          reason: "authentication",
          detail: "fj has no credentials for this server.",
        });
      return yield* requestFj({
        cwd: input.cwd,
        baseUrl: repository.baseUrl,
        token,
        path,
        ...(input.method === undefined ? {} : { method: input.method }),
        ...(stdin === undefined ? {} : { body: stdin }),
      });
    }
    const result = yield* execute({
      cwd: input.cwd,
      args: [
        "api",
        "--include",
        ...gtAccountArgs(repository),
        "--method",
        input.method ?? "GET",
        ...(input.body === undefined ? [] : ["--input", "-"]),
        `${repository.baseUrl}/api/v1/${path}`,
      ],
      ...(stdin === undefined ? {} : { stdin }),
      allowNonZeroExit: true,
      maxOutputBytes: API_MAX_OUTPUT_BYTES,
    });
    // gt exits non-zero on an HTTP failure; the response status it printed says which.
    const status = Number(/^HTTP\/\S+ (\d{3})/m.exec(result.stderr)?.[1]);
    // Exit code 4 without a response: gt holds no usable credential for this server.
    const signedOut = !status && Number(result.exitCode) === 4;
    // gt follows a read's redirect itself, so any status outside 2xx is the final answer, and a
    // failed exit after a 2xx means the response did not arrive whole.
    if (!status || status < 200 || status >= 300 || Number(result.exitCode) !== 0) {
      const body = result.stdout.trim();
      return yield* new ForgejoCliError({
        command: "gt",
        cwd: input.cwd,
        ...(status ? { httpStatus: status } : {}),
        ...(status === 401 || signedOut
          ? { reason: "authentication" as const }
          : status === 403
            ? { reason: "forbidden" as const }
            : status === 404
              ? { reason: "not-found" as const }
              : status === 429
                ? { reason: "rate-limit" as const }
                : {}),
        detail:
          status === 401 || status === 403 || signedOut
            ? "Forgejo denied access. Check this server's `gt auth status` credentials and permissions."
            : status === 404
              ? "Forgejo repository or pull request was not found."
              : status === 429
                ? "Forgejo API rate limit exceeded."
                : !status
                  ? "Forgejo API request failed without an HTTP status."
                  : status < 300
                    ? `Forgejo CLI failed after the server answered (HTTP ${status}).`
                    : body
                      ? `Forgejo API request failed (HTTP ${status}): ${body}`
                      : `Forgejo API request failed (HTTP ${status}).`,
      });
    }
    if (result.stdoutTruncated)
      return yield* new ForgejoCliError({
        command: "gt",
        cwd: input.cwd,
        reason: "invalid-response",
        detail: "Forgejo API response exceeded the output size limit.",
      });
    return result;
  });
  return ForgejoCli.of({ execute, listLogins, getAccount, resolveRepository, api });
});

export const layer = Layer.effect(ForgejoCli, make);
