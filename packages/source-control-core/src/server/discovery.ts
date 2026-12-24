import * as NodeUtil from "node:util";
import type {
  SourceControlProviderAuth,
  SourceControlProviderDiscoveryItem,
  SourceControlProviderInfo,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import {
  type VcsError,
  VcsProcessExitError,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type * as SourceControlProvider from "./SourceControlProvider.ts";
import type * as SourceControlHost from "./SourceControlHost.ts";

export interface SourceControlAuthProbeInput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: SourceControlHost.SourceControlProcessOutput["exitCode"];
}

export interface SourceControlUnknownRemoteRefinementInput {
  readonly cwd: string;
  readonly context: SourceControlProvider.SourceControlProviderContext;
  readonly auth: SourceControlAuthProbeInput;
}

interface SourceControlDiscoverySpecBase {
  readonly kind: SourceControlProviderKind;
  readonly label: string;
  readonly installHint: string;
}

export type SourceControlCliDiscoverySpec = SourceControlDiscoverySpecBase & {
  readonly type: "cli";
  readonly executable: string;
  readonly versionArgs: ReadonlyArray<string>;
  /** Another program shares the executable's name; one that rejects `versionArgs` is not this CLI. */
  readonly rejectedVersionMeansMissing?: boolean;
  readonly authArgs: ReadonlyArray<string>;
  /** Asked in order while the answer is signed out; one counts only when it finds a sign-in. */
  readonly authRetryArgs?: (environment: NodeJS.ProcessEnv) => ReadonlyArray<ReadonlyArray<string>>;
  /** Environment overrides for one auth or remote probe. */
  readonly probeEnv?: (
    args: ReadonlyArray<string>,
    environment: NodeJS.ProcessEnv,
  ) => Record<string, string>;
  readonly remoteRefinementArgs?: (
    context: SourceControlProvider.SourceControlProviderContext,
  ) => ReadonlyArray<string>;
  readonly probeTimeoutMs?: number;
  readonly parseAuth: (input: SourceControlAuthProbeInput) => SourceControlProviderAuth;
  /** `null` when the CLI holds nothing for the remote; `undefined` when its output cannot say. */
  readonly refineUnknownRemote?: (
    input: SourceControlUnknownRemoteRefinementInput,
  ) => SourceControlProviderInfo | null | undefined;
  /**
   * Claims the remote from what the CLI has stored, for a remote probe that waits on the remote's
   * host. Asked only when that probe gives no quick answer; `undefined` leaves the probe to decide.
   */
  readonly claimRemoteOffline?: (
    context: SourceControlProvider.SourceControlProviderContext,
    run: (
      args: ReadonlyArray<string>,
    ) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, VcsError>,
  ) => Effect.Effect<SourceControlProviderInfo | undefined, VcsError>;
};

export type SourceControlApiDiscoverySpec = SourceControlDiscoverySpecBase & {
  readonly type: "api";
  readonly probeAuth: Effect.Effect<SourceControlProviderAuth, never>;
  /** For a host whose server URL is a setting. Failure means unknown, as for a managed CLI. */
  readonly refineUnknownRemote?: SourceControlManagedCliDiscoverySpec["refineUnknownRemote"];
};

export type SourceControlManagedCliDiscoverySpec = SourceControlDiscoverySpecBase & {
  readonly type: "managed-cli";
  readonly probe: (cwd: string) => Effect.Effect<SourceControlProviderDiscoveryItem>;
  /** Null includes missing CLIs. Failure means unknown and must not be cached by the registry. */
  readonly refineUnknownRemote: (input: {
    readonly cwd: string;
    readonly context: SourceControlProvider.SourceControlProviderContext;
  }) => Effect.Effect<SourceControlProviderInfo | null, Cause.YieldableError>;
};

export type SourceControlProviderDiscoverySpec =
  | SourceControlCliDiscoverySpec
  | SourceControlManagedCliDiscoverySpec
  | SourceControlApiDiscoverySpec;

type SourceControlCliRemoteRefinementSpec = SourceControlCliDiscoverySpec & {
  readonly refineUnknownRemote: NonNullable<SourceControlCliDiscoverySpec["refineUnknownRemote"]>;
};

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
/** Ample for a CLI that answers without the network, as it does for a host it has no login for. */
const QUICK_REMOTE_PROBE_TIMEOUT = "1 second";
/** An API host that stalls must not hold the whole discovery answer behind it. */
const API_PROBE_TIMEOUT = "3 seconds";

function probeTimeoutMs(spec: SourceControlCliDiscoverySpec): number {
  return spec.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
}

interface DiscoveryProbeResult {
  readonly kind: SourceControlProviderKind;
  readonly label: string;
  readonly executable: string;
  readonly status: "available" | "missing";
  readonly version: Option.Option<string>;
  readonly installHint: string;
  readonly detail: Option.Option<string>;
}

export function firstNonEmptyLine(text: string): Option.Option<string> {
  const line = NodeUtil.stripVTControlCharacters(text)
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  return line === undefined ? Option.none() : Option.some(line);
}

export function detailFromCause(cause: unknown): Option.Option<string> {
  if (cause instanceof Error && cause.message.trim().length > 0) {
    return Option.some(cause.message.trim());
  }
  return Option.none();
}

function authAccount(account: string | undefined): Option.Option<string> {
  const trimmed = account?.trim();
  return trimmed === undefined || trimmed.length === 0 ? Option.none() : Option.some(trimmed);
}

function authHost(host: string | undefined): Option.Option<string> {
  const trimmed = host?.trim();
  return trimmed === undefined || trimmed.length === 0 ? Option.none() : Option.some(trimmed);
}

function authDetail(detail: string | undefined): Option.Option<string> {
  const trimmed = detail?.trim();
  return trimmed === undefined || trimmed.length === 0 ? Option.none() : Option.some(trimmed);
}

export function providerAuth(input: {
  readonly status: SourceControlProviderAuth["status"];
  readonly account?: string | undefined;
  readonly host?: string | undefined;
  readonly detail?: string | undefined;
}): SourceControlProviderAuth {
  return {
    status: input.status,
    account: authAccount(input.account),
    host: authHost(input.host),
    detail: authDetail(input.detail),
  };
}

function unknownAuth(detail?: string): SourceControlProviderAuth {
  return providerAuth({ status: "unknown", detail });
}

export function combinedAuthOutput(input: SourceControlAuthProbeInput): string {
  const parts: string[] = [];
  for (const entry of [input.stdout, input.stderr]) {
    if (entry.trim().length > 0) {
      parts.push(entry);
    }
  }
  return parts.join("\n");
}

function sanitizedAuthLines(text: string): ReadonlyArray<string> {
  const lines: string[] = [];
  for (const entry of text.split(/\r?\n/)) {
    const line = entry.trim();
    if (line.length === 0) continue;
    if (/^[-\s]*token(?:\s+scopes?)?:/iu.test(line)) continue;
    lines.push(line);
  }
  return lines;
}

export function firstSafeAuthLine(text: string): string | undefined {
  return sanitizedAuthLines(text)[0];
}

export function parseCliHost(text: string): string | undefined {
  return sanitizedAuthLines(text)
    .map((line) => line.replace(/^[^a-z0-9]+/iu, ""))
    .find((line) => /^[a-z0-9][a-z0-9.-]*(?::\d+)?$/iu.test(line));
}

export function matchFirst(text: string, patterns: ReadonlyArray<RegExp>): string | undefined {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    const value = match?.[1]?.trim();
    if (value && value.length > 0) return value;
  }
  return undefined;
}

function isCliRemoteRefinementSpec(
  spec: SourceControlProviderDiscoverySpec,
): spec is SourceControlCliRemoteRefinementSpec {
  return spec.type === "cli" && spec.refineUnknownRemote !== undefined;
}

const isVcsProcessTimeoutError = Schema.is(VcsProcessTimeoutError);
const isVcsProcessExitError = Schema.is(VcsProcessExitError);

/** Checked before a probe spawns, so a CLI that is not installed records no failed process span. */
export const isExecutableOnPath = Effect.fnUntraced(function* (executable: string) {
  const resolveExecutable = yield* SpawnExecutableResolution;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const path = yield* Effect.promise(async () => resolveExecutable(executable, platform, env));
  return path !== undefined;
});

function probeCli(input: {
  readonly spec: SourceControlCliDiscoverySpec;
  readonly process: SourceControlHost.SourceControlHost["Service"]["process"];
  readonly cwd: string;
}): Effect.Effect<DiscoveryProbeResult> {
  return input.process
    .run({
      operation: "source-control.discovery.probe",
      command: input.spec.executable,
      args: input.spec.versionArgs,
      cwd: input.cwd,
      timeoutMs: probeTimeoutMs(input.spec),
      maxOutputBytes: 8_000,
      appendTruncationMarker: true,
    })
    .pipe(
      Effect.map(
        (result) =>
          ({
            kind: input.spec.kind,
            label: input.spec.label,
            executable: input.spec.executable,
            status: "available" as const,
            version: Option.orElse(firstNonEmptyLine(result.stdout), () =>
              firstNonEmptyLine(result.stderr),
            ),
            installHint: input.spec.installHint,
            detail: Option.none<string>(),
          }) satisfies DiscoveryProbeResult,
      ),
      Effect.catch((cause) =>
        Effect.gen(function* () {
          return {
            kind: input.spec.kind,
            label: input.spec.label,
            executable: input.spec.executable,
            status: "missing" as const,
            version: Option.none<string>(),
            installHint: yield* failedProbeHint(input.spec, cause),
            detail: detailFromCause(cause),
          } satisfies DiscoveryProbeResult;
        }),
      ),
    );
}

export function probeSourceControlProvider(input: {
  readonly spec: SourceControlProviderDiscoverySpec;
  readonly process: SourceControlHost.SourceControlHost["Service"]["process"];
  readonly cwd: string;
}): Effect.Effect<SourceControlProviderDiscoveryItem> {
  if (input.spec.type === "managed-cli") return input.spec.probe(input.cwd);
  if (input.spec.type === "api") {
    return input.spec.probeAuth.pipe(
      Effect.timeoutOption(API_PROBE_TIMEOUT),
      Effect.map(
        Option.getOrElse(() =>
          unknownAuth("The hosting service did not answer in time. Refresh to try again."),
        ),
      ),
      Effect.map(
        (auth) =>
          ({
            kind: input.spec.kind,
            label: input.spec.label,
            status: "available" as const,
            version: Option.none<string>(),
            installHint: input.spec.installHint,
            detail: Option.none<string>(),
            auth,
          }) satisfies SourceControlProviderDiscoveryItem,
      ),
    );
  }

  const spec = input.spec;
  const runAuth = (args: ReadonlyArray<string>, environment: NodeJS.ProcessEnv) =>
    input.process
      .run({
        operation: "source-control.discovery.auth",
        command: spec.executable,
        args,
        cwd: input.cwd,
        ...(spec.probeEnv ? { env: spec.probeEnv(args, environment) } : {}),
        allowNonZeroExit: true,
        timeoutMs: probeTimeoutMs(spec),
        maxOutputBytes: 8_000,
        appendTruncationMarker: true,
      })
      .pipe(
        Effect.map(spec.parseAuth),
        Effect.catch((cause) =>
          Effect.succeed(unknownAuth(Option.getOrUndefined(detailFromCause(cause)))),
        ),
      );
  const auth = Effect.gen(function* () {
    const environment = yield* HostProcess.Environment;
    const first = yield* runAuth(spec.authArgs, environment);
    if (first.status !== "unauthenticated") return first;
    for (const retryArgs of spec.authRetryArgs?.(environment) ?? []) {
      const retry = yield* runAuth(retryArgs, environment);
      if (retry.status === "authenticated") return retry;
    }
    return first;
  });

  const missing = (item: DiscoveryProbeResult): SourceControlProviderDiscoveryItem => ({
    ...item,
    auth: unknownAuth(item.installHint),
  });
  // A CLI that is not installed is never spawned. Version and auth run together because a slow
  // version command would otherwise hold the whole answer. A `gt` on PATH may be Graphite, so
  // its auth waits until the version probe says which CLI it is.
  return isExecutableOnPath(spec.executable).pipe(
    Effect.flatMap((found): Effect.Effect<SourceControlProviderDiscoveryItem> => {
      if (!found) {
        return Effect.succeed(
          missing({
            kind: spec.kind,
            label: spec.label,
            executable: spec.executable,
            status: "missing",
            version: Option.none(),
            installHint: spec.installHint,
            detail: Option.none(),
          }),
        );
      }
      const version = probeCli({ spec, process: input.process, cwd: input.cwd });
      if (spec.rejectedVersionMeansMissing === true) {
        return Effect.flatMap(version, (item) =>
          item.status === "available"
            ? Effect.map(auth, (auth) => ({ ...item, auth }))
            : Effect.succeed(missing(item)),
        );
      }
      return Effect.all([version, auth], { concurrency: "unbounded" }).pipe(
        Effect.map(([item, auth]) =>
          item.status === "available" ? { ...item, auth } : missing(item),
        ),
      );
    }),
  );
}

const isVcsProcessSpawnError = Schema.is(VcsProcessSpawnError);

/** The spawner checks cwd first, so ChildProcess NotFound identifies the executable. */
export function isMissingExecutable(error: unknown): boolean {
  return (
    isVcsProcessSpawnError(error) &&
    PlatformError.isPlatformError(error.cause) &&
    error.cause.reason._tag === "NotFound" &&
    error.cause.reason.module === "ChildProcess"
  );
}

// macOS's EBADARCH, which Node has no name for: the binary is built for another CPU, such as an
// Intel-only `gh` on Apple Silicon without Rosetta.
const BAD_CPU_TYPE_ERRNO = -86;

const unavailableInstallHint = Effect.fn("discovery.unavailableInstallHint")(function* (
  executable: string,
  installHint: string,
  cause: unknown,
) {
  const platform = yield* HostProcess.Platform;
  if (
    platform !== "darwin" ||
    !isVcsProcessSpawnError(cause) ||
    !(cause.cause instanceof Error) ||
    !("errno" in cause.cause) ||
    cause.cause.errno !== BAD_CPU_TYPE_ERRNO
  ) {
    return installHint;
  }
  const resolveExecutable = yield* SpawnExecutableResolution;
  const env = yield* HostProcess.Environment;
  const path = yield* Effect.promise(async () => resolveExecutable(executable, platform, env));
  const architecture = yield* HostProcess.Architecture;
  return `\`${path ?? executable}\` is built for another CPU architecture, so this ${architecture} machine cannot run it. Remove or replace it. ${installHint}`;
});

/** An installed CLI whose version probe failed needs a repair, not install advice. */
function probeFailureHint(
  probe: { readonly executable: string; readonly versionArgs: ReadonlyArray<string> },
  cause: unknown,
): string {
  const command = `\`${[probe.executable, ...probe.versionArgs].join(" ")}\``;
  const outcome = isVcsProcessTimeoutError(cause)
    ? `timed out after ${cause.timeoutMs}ms`
    : isVcsProcessExitError(cause)
      ? `exited with status ${cause.exitCode}`
      : "failed";
  return `${command} ${outcome}. Check the \`${probe.executable}\` that the server's PATH resolves.`;
}

export const failedProbeHint = Effect.fn("discovery.failedProbeHint")(function* (
  probe: {
    readonly executable: string;
    readonly versionArgs: ReadonlyArray<string>;
    readonly rejectedVersionMeansMissing?: boolean;
    readonly installHint: string;
  },
  cause: unknown,
) {
  const hint = yield* unavailableInstallHint(probe.executable, probe.installHint, cause);
  // A wrong-CPU hint or an absent executable keeps its advice; other failures need repair.
  return hint !== probe.installHint ||
    isMissingExecutable(cause) ||
    (probe.rejectedVersionMeansMissing === true && isVcsProcessExitError(cause))
    ? hint
    : probeFailureHint(probe, cause);
});

class UnknownRemoteUnanswered extends Schema.TaggedError<UnknownRemoteUnanswered>()(
  "UnknownRemoteUnanswered",
  {},
) {}

export interface UnknownRemoteVerdict {
  readonly provider: SourceControlProviderInfo | null;
  readonly settled: boolean;
  /** Claimed from a stored login because the host did not confirm it; its API may not answer. */
  readonly unconfirmed?: boolean;
}

type RemoteClaim = Omit<UnknownRemoteVerdict, "settled">;

function refineWithSpec(input: {
  readonly spec: SourceControlProviderDiscoverySpec;
  readonly process: SourceControlHost.SourceControlHost["Service"]["process"];
  readonly cwd: string;
  readonly context: SourceControlProvider.SourceControlProviderContext;
}): Effect.Effect<RemoteClaim, Cause.YieldableError> {
  const { spec, context } = input;
  const confirmed = (provider: SourceControlProviderInfo | null): RemoteClaim => ({ provider });
  if (spec.type === "managed-cli") {
    return spec.refineUnknownRemote({ cwd: input.cwd, context }).pipe(Effect.map(confirmed));
  }
  if (spec.type === "api") {
    return (spec.refineUnknownRemote?.({ cwd: input.cwd, context }) ?? Effect.succeed(null)).pipe(
      Effect.map(confirmed),
    );
  }
  if (!isCliRemoteRefinementSpec(spec)) return Effect.succeed(confirmed(null));
  const run = (args: ReadonlyArray<string>) =>
    Effect.service(HostProcess.Environment).pipe(
      Effect.flatMap((environment) =>
        input.process.run({
          operation: "source-control.discovery.refine-unknown-remote",
          command: spec.executable,
          args,
          cwd: input.cwd,
          ...(spec.probeEnv ? { env: spec.probeEnv(args, environment) } : {}),
          allowNonZeroExit: true,
          timeoutMs: probeTimeoutMs(spec),
          maxOutputBytes: 8_000,
          appendTruncationMarker: true,
        }),
      ),
    );
  const probe = run(spec.remoteRefinementArgs?.(context) ?? spec.authArgs).pipe(
    Effect.catchIf(isMissingExecutable, () => Effect.void),
    Effect.flatMap((auth) => {
      const provider =
        auth === undefined ? null : spec.refineUnknownRemote({ cwd: input.cwd, context, auth });
      return provider === undefined
        ? Effect.fail(new UnknownRemoteUnanswered())
        : Effect.succeed(confirmed(provider));
    }),
  );
  const { claimRemoteOffline } = spec;
  const refined =
    claimRemoteOffline === undefined
      ? probe
      : Effect.gen(function* () {
          const probing = yield* Effect.forkChild(probe);
          const quick = yield* Fiber.await(probing).pipe(
            Effect.timeoutOption(QUICK_REMOTE_PROBE_TIMEOUT),
          );
          if (Option.isSome(quick) && Exit.isSuccess(quick.value)) return quick.value.value;
          const provider = yield* claimRemoteOffline(context, run).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          if (provider === undefined) return yield* Fiber.join(probing);
          yield* Fiber.interrupt(probing);
          return { provider, unconfirmed: true };
        });
  return refined.pipe(
    Effect.when(isExecutableOnPath(spec.executable)),
    Effect.map(Option.getOrElse(() => confirmed(null))),
  );
}

export const refineUnknownRemoteProvider = Effect.fn("refineUnknownRemoteProvider")(
  function* (input: {
    readonly specs: ReadonlyArray<SourceControlProviderDiscoverySpec>;
    readonly process: SourceControlHost.SourceControlHost["Service"]["process"];
    readonly cwd: string;
    readonly context: SourceControlProvider.SourceControlProviderContext;
  }): Effect.fn.Return<UnknownRemoteVerdict> {
    const results = yield* Effect.forEach(input.specs, (spec) =>
      refineWithSpec({ ...input, spec }).pipe(Effect.result),
    );
    // An earlier integration that could not answer might have claimed this host.
    let settled = true;
    for (const result of results) {
      if (Result.isFailure(result)) settled = false;
      else if (result.success.provider !== null) return { ...result.success, settled };
    }
    return { provider: null, settled };
  },
);
