import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { MeituanCodeSignInIssue } from "@t3tools/contracts";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  isMissingExecutable,
  providerAuth,
  type SourceControlAuthProbeInput,
  type SourceControlCliDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import { definition } from "../shared/definition.ts";

export class MCodeError extends Schema.TaggedError<MCodeError, { readonly brand: unique symbol }>()(
  "MCodeError",
  {
    operation: Schema.String,
    reason: Schema.Literals([
      "missing-tool",
      "unauthenticated",
      "rate-limited",
      "not-found",
      "failed",
      "invalid-json",
      "invalid-response",
      "invalid-repository",
      "unsupported",
      "same-branch",
      "issue-required",
      "self-review",
    ]),
    cause: Schema.optional(Schema.Defect()),
    meituanSignIn: Schema.optional(MeituanCodeSignInIssue),
    userFacingDetail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "missing-tool":
        return "Meituan Code requires code-cli 0.1.27 or newer on the server PATH.";
      case "unauthenticated":
        return "Meituan Code is not authenticated. Run code-cli auth login on the server.";
      case "rate-limited":
        return "Meituan Code rate limit exceeded.";
      case "not-found":
        return "The Meituan Code repository, branch, or pull request was not found.";
      case "invalid-json":
      case "invalid-response": {
        const detail =
          this.reason === "invalid-json"
            ? "Meituan Code returned invalid JSON."
            : "Meituan Code returned unexpected response fields.";
        return this.operation === "createChangeRequest"
          ? `${detail} The pull request may already have been created; check the repository before retrying.`
          : `${detail} Check the server logs for details.`;
      }
      case "invalid-repository":
        return "Select a Meituan Code repository in project/repository format.";
      case "unsupported":
        return "This operation is not supported by the Meituan Code integration.";
      case "same-branch":
        return "The source and target branches must differ.";
      case "issue-required":
        return "This repository requires an ONES work item linked to the source branch before creating a pull request.";
      case "self-review":
        return "Meituan Code does not allow authors to approve or request changes on their own pull requests.";
      case "failed":
        return "The Meituan Code command failed.";
    }
  }
}

export function parseMCodeAuth(input: SourceControlAuthProbeInput) {
  const match = /Logged in to (https?:\/\/[^\s]+) as ([^\s(]+)/u.exec(input.stdout);
  const host = match ? URL.parse(match[1]!)?.hostname : undefined;
  if (input.exitCode !== 0)
    return providerAuth({
      status: /no token|invalid|expired|not authenticated|auth login/iu.test(input.stderr)
        ? "unauthenticated"
        : "unknown",
      detail: /no token|invalid|expired|not authenticated|auth login/iu.test(input.stderr)
        ? "Run code-cli auth login on the server."
        : "Could not verify the Meituan Code account.",
    });
  if (!match || host !== "git.sankuai.com")
    return providerAuth({
      status: "unknown",
      detail: "Could not verify the Meituan Code account.",
    });
  return providerAuth({
    status: /\boffline\b/iu.test(input.stdout) ? "unknown" : "authenticated",
    account: match[2],
    host,
    ...(/\boffline\b/iu.test(input.stdout)
      ? { detail: "Cached login found; connect to the Meituan network to verify it." }
      : {}),
  });
}

export const discovery = {
  type: "cli",
  kind: definition.kind,
  label: definition.label,
  executable: "code-cli",
  versionArgs: ["--version"],
  authArgs: ["auth", "status"],
  // MOA token exchange and MCode verification routinely exceed the 5s default probe timeout.
  probeTimeoutMs: 15_000,
  parseAuth: parseMCodeAuth,
  installHint:
    "Install code-cli 0.1.27 or newer: npm install -g @ee/code-cli@latest --registry=http://r.npm.sankuai.com; then run code-cli auth login.",
} satisfies SourceControlCliDiscoverySpec;

export interface CommandInput {
  readonly cwd: string;
  readonly operation: string;
  readonly args: ReadonlyArray<string>;
  readonly maxOutputBytes?: number;
}

export class MCodeCli extends Context.Service<
  MCodeCli,
  {
    readonly run: (
      input: CommandInput,
    ) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, MCodeError>;
    readonly json: <A>(
      input: CommandInput,
      schema: Schema.Codec<A, unknown, never, never>,
    ) => Effect.Effect<A, MCodeError>;
    /** Drop cached read results for one repository, or every scope when omitted. */
    readonly invalidate: (repository?: string) => Effect.Effect<void>;
    /** Monotonic revision bumped whenever global invalidation drops cached auth or read state. */
    readonly cacheRevision: () => Effect.Effect<number>;
  }
>()("@t3tools/source-control-meituan/server/MCodeCli") {}

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const READ_CACHE_TTL = Duration.seconds(15);
// Authenticated account checks are expensive (MOA token refresh + network) and change rarely.
const AUTH_READ_CACHE_TTL = Duration.minutes(30);
const READ_CACHE_CAPACITY = 256;
const MAX_CACHED_OUTPUT_BYTES = 512 * 1024;
/** Every CLI read is capped so a runaway command cannot allocate tens of megabytes at once. */
export const DEFAULT_MAX_OUTPUT_BYTES = 2_000_000;
export const MAX_OUTPUT_BYTES = 8_000_000;
const PR_READ_SUBCOMMANDS = new Set(["view", "list", "checks", "diff", "comments"]);
const REPO_READ_SUBCOMMANDS = new Set(["view", "settings", "reviewers"]);

export interface MCodeCommandClassification {
  readonly cacheable: boolean;
  readonly scope: string;
  readonly repository: string | null;
  readonly ignoreCwd: boolean;
}

const repositoryScope = (repository: string) => `repo:${repository.toLowerCase()}`;

const GLOBAL_FLAGS = new Set(["--verbose", "-v"]);
const REPOSITORY_FLAG = /^(?:-R|--repo)(?:=(.*))?$/u;

/**
 * Whether a command only reads remote state, and the cache scope it belongs to. Everything else
 * (writes or unknown commands) is treated as a mutation and never cached.
 */
export function classifyMCodeCommand(args: ReadonlyArray<string>): MCodeCommandClassification {
  const uncacheable = (repository: string | null): MCodeCommandClassification => ({
    cacheable: false,
    scope: "global",
    repository,
    ignoreCwd: false,
  });
  // Collect the repository wherever the selector appears before `--`: a write must still drop
  // that repository's reads even though it is never cached itself.
  let repository: string | null = null;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") break;
    const match = REPOSITORY_FLAG.exec(arg);
    if (match === null) continue;
    if (match[1] !== undefined) {
      repository = match[1].toLowerCase() || null;
      continue;
    }
    const value = args[index + 1];
    if (value !== undefined && value !== "--" && !value.startsWith("-")) {
      repository = value.toLowerCase() || null;
      index++;
    }
  }
  // Read-only commands are recognized strictly by position: an unknown flag anywhere before a
  // positional means the layout is not understood, so the result may not be cached.
  let index = 0;
  while (index < args.length && GLOBAL_FLAGS.has(args[index]!)) index++;
  const command = args[index];
  if (command === undefined || command.startsWith("-")) return uncacheable(repository);
  index++;
  const nextPositional = (): string | undefined => {
    while (index < args.length) {
      const match = REPOSITORY_FLAG.exec(args[index]!);
      if (match === null) break;
      if (match[1] !== undefined) {
        index++;
        continue;
      }
      const value = args[index + 1];
      if (value === undefined || value === "--" || value.startsWith("-")) return undefined;
      index += 2;
    }
    const value = args[index];
    if (value === undefined || value === "--" || value.startsWith("-")) return undefined;
    index++;
    return value;
  };
  const subcommand = nextPositional();
  const read = (ignoreCwd: boolean): MCodeCommandClassification => ({
    cacheable: true,
    scope: repository ? repositoryScope(repository) : "global",
    repository,
    ignoreCwd,
  });
  if (command === "auth" && subcommand === "status")
    return { cacheable: true, scope: "auth", repository: null, ignoreCwd: true };
  if (command === "pr" && subcommand !== undefined && PR_READ_SUBCOMMANDS.has(subcommand))
    return read(repository !== null);
  if (command === "repo") {
    if (subcommand !== undefined && REPO_READ_SUBCOMMANDS.has(subcommand))
      return read(repository !== null);
    if (subcommand === "branch") {
      const nested = nextPositional();
      if (nested === "view" || nested === "default") return read(repository !== null);
    }
  }
  return uncacheable(repository);
}

function outputLimit(input: CommandInput): number {
  const requested = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  return Math.min(Math.max(1, Math.trunc(requested)), MAX_OUTPUT_BYTES);
}

class MCodeReadKey {
  readonly globalGeneration: number;
  readonly scopeGeneration: number;
  readonly scope: string;
  readonly cwd: string;
  readonly maxOutputBytes: number;
  readonly argsJson: string;
  readonly input: CommandInput;
  constructor(
    globalGeneration: number,
    scopeGeneration: number,
    scope: string,
    cwd: string,
    input: CommandInput,
  ) {
    this.globalGeneration = globalGeneration;
    this.scopeGeneration = scopeGeneration;
    this.scope = scope;
    this.cwd = cwd;
    this.maxOutputBytes = outputLimit(input);
    this.argsJson = JSON.stringify(input.args);
    this.input = input;
  }
  [Equal.symbol](that: unknown): boolean {
    return (
      that instanceof MCodeReadKey &&
      this.globalGeneration === that.globalGeneration &&
      this.scopeGeneration === that.scopeGeneration &&
      this.cwd === that.cwd &&
      this.maxOutputBytes === that.maxOutputBytes &&
      this.argsJson === that.argsJson
    );
  }
  [Hash.symbol](): number {
    return Hash.string(
      `${this.globalGeneration}:${this.scopeGeneration}:${this.cwd}:${this.maxOutputBytes}:${this.argsJson}`,
    );
  }
}

const make = Effect.gen(function* () {
  const host = yield* SourceControlHost.SourceControlHost;
  const execute = Effect.fn("MCodeCli.execute")(function* (input: CommandInput) {
    let signInIssue: MeituanCodeSignInIssue | undefined;
    return yield* host.process
      .run({
        ...input,
        command: "code-cli",
        timeoutMs: 30_000,
        // Match code-cli's production endpoint; the platform serves this API over HTTP.
        env: { MCODE_HOST: "http://git.sankuai.com" },
        maxOutputBytes: outputLimit(input),
        classifyFailure: (stderr) => {
          if (/all tokens are invalid or expired/iu.test(stderr)) {
            signInIssue = "unverified";
          } else if (
            /token.*(?:invalid|expired)|not authenticated|\b(?:HTTP|status)\s+401\b/iu.test(stderr)
          ) {
            signInIssue = "expired";
          } else if (/no token|auth login/iu.test(stderr)) {
            signInIssue = "unverified";
          }
          return signInIssue !== undefined
            ? "authentication"
            : /not found|does not exist/iu.test(stderr)
              ? "not-found"
              : null;
        },
        concurrency: { key: "meituan-code-cli", limit: 4 },
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new MCodeError({
              operation: input.operation,
              reason: isMissingExecutable(cause)
                ? "missing-tool"
                : cause._tag === "VcsProcessExitError" && cause.failureKind === "authentication"
                  ? "unauthenticated"
                  : cause._tag === "VcsProcessExitError" && cause.failureKind === "not-found"
                    ? "not-found"
                    : cause._tag === "VcsProcessExitError" && cause.failureKind === "rate-limited"
                      ? "rate-limited"
                      : "failed",
              cause,
              ...(cause._tag === "VcsProcessExitError" && cause.failureKind === "authentication"
                ? { meituanSignIn: signInIssue ?? "expired" }
                : {}),
            }),
        ),
      );
  });
  let globalGeneration = 0;
  const scopeGeneration = new Map<string, number>();
  const keysByScope = new Map<string, Set<MCodeReadKey>>();
  const cache = yield* Cache.makeWith((key: MCodeReadKey) => execute(key.input), {
    capacity: READ_CACHE_CAPACITY,
    // Never reuse a failure, a truncated response, or one too large to keep in memory.
    timeToLive: (exit, key) => {
      if (
        !Exit.isSuccess(exit) ||
        exit.value.stdoutTruncated ||
        exit.value.stderrTruncated ||
        exit.value.stdout.length + exit.value.stderr.length > MAX_CACHED_OUTPUT_BYTES
      ) {
        return Duration.zero;
      }
      if (key.scope === "auth") {
        return parseMCodeAuth(exit.value).status === "authenticated"
          ? AUTH_READ_CACHE_TTL
          : Duration.zero;
      }
      return READ_CACHE_TTL;
    },
  });
  const readKey = (classified: MCodeCommandClassification, input: CommandInput) =>
    new MCodeReadKey(
      globalGeneration,
      scopeGeneration.get(classified.scope) ?? 0,
      classified.scope,
      classified.ignoreCwd ? "" : input.cwd,
      input,
    );
  const trackKey = (classified: MCodeCommandClassification, key: MCodeReadKey) => {
    const keys = keysByScope.get(classified.scope) ?? new Set<MCodeReadKey>();
    keysByScope.set(classified.scope, keys);
    keys.add(key);
    // Bound the bookkeeping set; the cache itself already caps live entries.
    while (keys.size > READ_CACHE_CAPACITY) {
      const oldest = keys.values().next().value;
      if (oldest === undefined) break;
      keys.delete(oldest);
    }
    return key;
  };
  const invalidate = (repository?: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (repository === undefined) {
        // Global invalidation is part of every key, so it drops repo-scoped reads too. Clear the
        // whole cache: the bookkeeping set may have pruned keys that are still live.
        globalGeneration += 1;
        keysByScope.clear();
        return Cache.invalidateAll(cache);
      }
      const scope = repositoryScope(repository);
      scopeGeneration.set(scope, (scopeGeneration.get(scope) ?? 0) + 1);
      const keys = [...(keysByScope.get(scope) ?? [])];
      keysByScope.delete(scope);
      return Effect.forEach(keys, (key) => Cache.invalidate(cache, key), { discard: true });
    });
  const run = Effect.fn("MCodeCli.run")(function* (input: CommandInput) {
    const classified = classifyMCodeCommand(input.args);
    const repository = classified.repository ?? undefined;
    const executeCommand = () => {
      if (!classified.cacheable) {
        // Bracket the mutation so reads started before it never seed the post-write cache.
        return invalidate(repository).pipe(
          Effect.andThen(execute(input)),
          Effect.ensuring(invalidate(repository)),
        );
      }
      const key = trackKey(classified, readKey(classified, input));
      return Cache.get(cache, key).pipe(
        Effect.catchTags({
          // A concurrent caller may share the pending lookup; report this caller's operation.
          MCodeError: (error) =>
            Effect.fail(
              error.operation === input.operation
                ? error
                : new MCodeError({
                    operation: input.operation,
                    reason: error.reason,
                    ...(error.cause === undefined ? {} : { cause: error.cause }),
                    ...(error.meituanSignIn === undefined
                      ? {}
                      : { meituanSignIn: error.meituanSignIn }),
                    ...(error.userFacingDetail === undefined
                      ? {}
                      : { userFacingDetail: error.userFacingDetail }),
                  }),
            ),
        }),
      );
    };
    return yield* executeCommand().pipe(
      Effect.tapError((error) => (error.reason === "unauthenticated" ? invalidate() : Effect.void)),
    );
  });
  const json = <A>(input: CommandInput, schema: Schema.Codec<A, unknown, never, never>) =>
    run(input).pipe(
      Effect.flatMap((output) =>
        decodeJson(output.stdout).pipe(
          Effect.mapError(
            (cause) =>
              new MCodeError({ operation: input.operation, reason: "invalid-json", cause }),
          ),
          Effect.flatMap((value) =>
            Schema.decodeEffect(schema)(value).pipe(
              Effect.mapError(
                (cause) =>
                  new MCodeError({ operation: input.operation, reason: "invalid-response", cause }),
              ),
            ),
          ),
        ),
      ),
    );
  const cacheRevision = () => Effect.sync(() => globalGeneration);
  return MCodeCli.of({ run, json, invalidate, cacheRevision });
});

export const layer = Layer.effect(MCodeCli, make);
