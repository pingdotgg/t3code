/**
 * proxySignIn - the identity gateway this server trusts and who may sign in through it. Read from
 * `limits.proxySignIn` in the managed policy or, on a standalone headless host, from the file
 * `T3CODE_PROXY_CONFIG` names. Never from a project or a client.
 *
 * @module proxySignIn
 */
import {
  AuthStandardClientScopes,
  ManagedProxySignIn,
  SERVER_EXIT_CODE_MANAGED_POLICY,
  type AuthGrantScope,
  type ManagedPolicyDocument,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

const PROXY_CONFIG_ENV = "T3CODE_PROXY_CONFIG";
// The fork this replaces configured trust with these. Starting without them read would run a
// machine its administrator believes is protected with no gateway trusted at all.
const LEGACY_ENV_PREFIX = "T3CODE_PROXY_JWT_";

export class ProxySignInConfigError extends Schema.TaggedError<ProxySignInConfigError>()(
  "ProxySignInConfigError",
  {
    /** The file or environment variable the settings came from. */
    source: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_MANAGED_POLICY;

  override get message(): string {
    return `T3 Code cannot use the proxy sign-in settings in ${this.source}: ${this.reason}. It will not start until an administrator fixes this.`;
  }
}

export interface ProxySignInTrust {
  /** Where the settings were read from, for `t3 policy show`. */
  readonly source: string;
  readonly mode: ManagedProxySignIn["mode"];
  readonly publicOrigin: string;
  readonly provider: ManagedProxySignIn["provider"];
  /** The issuer every assertion must name. The provider fixes it. */
  readonly issuer: string;
  /** Scopes by the provider's exact, case-sensitive subject. */
  readonly assignments: ReadonlyMap<string, ReadonlyArray<AuthGrantScope>>;
}

/** Settings read from the file `T3CODE_PROXY_CONFIG` names, before they are checked. */
export interface StandaloneProxySignIn {
  readonly source: string;
  readonly settings: ManagedProxySignIn;
}

function providerIssuer(provider: ManagedProxySignIn["provider"]): string {
  switch (provider.kind) {
    case "aws-alb":
      return provider.issuer;
    case "cloudflare-access":
      return `https://${provider.teamDomain}`;
    case "google-iap":
      return "https://cloud.google.com/iap";
  }
}

const decodeConfigJsonExit = Schema.decodeUnknownExit(Schema.fromJsonString(ManagedProxySignIn), {
  onExcessProperty: "error",
});

/**
 * The standalone settings, when `T3CODE_PROXY_CONFIG` names a file. Also refuses the variables the
 * earlier fork read, which would otherwise be ignored without a word.
 */
export const readStandalone = Effect.fn("proxySignIn.readStandalone")(function* () {
  const env = yield* HostProcess.Environment;
  const legacy = Object.keys(env).find((name) => name.startsWith(LEGACY_ENV_PREFIX));
  if (legacy !== undefined) {
    return yield* new ProxySignInConfigError({
      source: legacy,
      reason: `${LEGACY_ENV_PREFIX}* variables are no longer read; move the provider, public origin and each person's subject to limits.proxySignIn in the managed policy or to the file ${PROXY_CONFIG_ENV} names, then remove these variables`,
    });
  }
  const path = env[PROXY_CONFIG_ENV]?.trim();
  if (path === undefined || path.length === 0) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const source = `${PROXY_CONFIG_ENV} (${path})`;
  const raw = yield* fs
    .readFileString(path)
    .pipe(
      Effect.mapError(
        (cause) => new ProxySignInConfigError({ source, reason: "the file cannot be read", cause }),
      ),
    );
  const decoded = decodeConfigJsonExit(raw);
  if (Exit.isSuccess(decoded)) {
    return { source, settings: decoded.value } satisfies StandaloneProxySignIn;
  }
  const error = Cause.squash(decoded.cause);
  const detail = Schema.isSchemaError(error) ? ` (${error.message.replace(/\s*\n\s*/g, " ")})` : "";
  return yield* new ProxySignInConfigError({
    source,
    reason: `it is not valid JSON or does not match the proxy sign-in schema${detail}`,
    cause: decoded.cause,
  });
});

/**
 * What a session issued to `subject` was issued under: the provider, the origin, and the scopes.
 * A session whose stored digest of this no longer matches is revoked at startup.
 */
export function assignmentFingerprintInput(trust: ProxySignInTrust, subject: string): string {
  // Key order is fixed here, so the same settings always read the same.
  return JSON.stringify([
    Object.entries(trust.provider).toSorted(([left], [right]) => left.localeCompare(right)),
    trust.publicOrigin,
    subject,
    (trust.assignments.get(subject) ?? []).toSorted(),
  ]);
}

/**
 * The trust this server runs with, or undefined when no gateway is configured. Fails when the
 * settings come from two places or contradict the managed limits.
 */
export const resolve = Effect.fn("proxySignIn.resolve")(function* (
  policyPath: string,
  document: ManagedPolicyDocument | undefined,
  standalone?: StandaloneProxySignIn,
) {
  const fromPolicy = document?.limits?.proxySignIn;
  if (standalone !== undefined && fromPolicy !== undefined) {
    return yield* new ProxySignInConfigError({
      source: standalone.source,
      reason: `the managed policy at ${policyPath} also sets limits.proxySignIn; keep one of the two`,
    });
  }
  const source = standalone?.source ?? policyPath;
  const settings = standalone?.settings ?? fromPolicy;
  if (settings === undefined) return undefined;
  const clients = document?.limits?.clients;
  if (clients !== undefined && !clients.includes("remote")) {
    return yield* new ProxySignInConfigError({
      source,
      reason:
        "proxy sign-in lets people in from other devices, and limits.clients leaves out remote",
    });
  }
  if (settings.mode === "required" && document?.limits?.connect === true) {
    return yield* new ProxySignInConfigError({
      source,
      reason:
        "required proxy sign-in turns T3 Connect off, and limits.connect is true; remove limits.connect or set it to false",
    });
  }
  return {
    source,
    mode: settings.mode,
    publicOrigin: settings.publicOrigin,
    provider: settings.provider,
    issuer: providerIssuer(settings.provider),
    assignments: new Map(
      settings.assignments.map((assignment) => [
        assignment.sub,
        [
          ...new Set<AuthGrantScope>(
            assignment.grant === "standard" ? AuthStandardClientScopes : assignment.grant,
          ),
        ],
      ]),
    ),
  } satisfies ProxySignInTrust;
});

/**
 * Required mode is for a headless host. Fails before the server listens when it was started by
 * the desktop app or to open a browser on this machine, since neither can sign in at the gateway.
 */
export const checkStartup = Effect.fn("proxySignIn.checkStartup")(function* (
  trust: ProxySignInTrust | undefined,
  server: {
    readonly mode: "web" | "desktop";
    readonly startupPresentation: "browser" | "headless";
  },
) {
  if (trust?.mode !== "required") return;
  if (server.mode === "desktop") {
    return yield* new ProxySignInConfigError({
      source: trust.source,
      reason:
        "required proxy sign-in runs only on a headless server, and the desktop app started this one",
    });
  }
  if (server.startupPresentation !== "headless") {
    return yield* new ProxySignInConfigError({
      source: trust.source,
      reason:
        "required proxy sign-in runs only on a headless server; start it with `t3 serve` or as the background service",
    });
  }
});
