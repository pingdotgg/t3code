import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderInstanceEnvironment,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import type { AcpRegistrySettings } from "../settings.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as NodeUtil from "node:util";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { normalizeAcpRegistryAuthMethods, normalizeAcpRegistryWebUrl } from "./probe.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import { mergeAcpRegistryEnvVars, readAcpRegistryEnvVar } from "./envCredentialStore.ts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const isUnsupportedLogout = (cause: unknown): boolean =>
  isAcpRequestError(cause) && cause.code === -32601 && cause.method !== "initialize";

const MAX_ERROR_MESSAGE_LENGTH = 500;
const errorGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const appendDetail = (detail: string, reason: string): string => {
  let message = reason.trim();
  if (message.length > MAX_ERROR_MESSAGE_LENGTH) {
    let end = 0;
    for (const { index, segment } of errorGraphemes.segment(message)) {
      if (index + segment.length > MAX_ERROR_MESSAGE_LENGTH) break;
      end = index + segment.length;
    }
    message = `${message.slice(0, end).trimEnd()}…`;
  }
  if (message.length === 0) return detail;
  const trimmed = detail.trimEnd();
  const prefix = trimmed.endsWith(".") ? `${trimmed} ` : `${trimmed}. `;
  return `${prefix}${message}`;
};

const requestError = (cause: unknown) => {
  const unwrapped = Cause.isCause(cause) ? Cause.squash(cause) : cause;
  return isAcpRequestError(unwrapped) ? unwrapped : undefined;
};

const formatFailureDetail = (detail: string, cause?: unknown): string => {
  const error = requestError(cause);
  return error ? appendDetail(detail, error.errorMessage) : detail;
};

// JSON-RPC leaves `data` open. The ACP SDKs put the reason behind a generic message there, as a
// string or as `details`. It stays in the cause and is only read to present the failed state.
const describeFailure = (error: ProviderSetupError): string => {
  const data = requestError(error.cause)?.data;
  const details =
    typeof data === "string"
      ? data
      : Predicate.hasProperty(data, "details") && typeof data.details === "string"
        ? data.details
        : "";
  return error.detail.includes(details.trim()) ? error.detail : appendDetail(error.detail, details);
};

const MAX_LOGIN_OUTPUT_LINES = 5;

const lastPrintedLines = (output: string): string => {
  const lines = NodeUtil.stripVTControlCharacters(output)
    .split("\n")
    .map((line) => line.trimEnd())
    // A carriage return inside a line redraws it, so only the text after the last one is visible.
    .map((line) => line.slice(line.lastIndexOf("\r") + 1).trim())
    .filter((line) => line.length > 0)
    .slice(-MAX_LOGIN_OUTPUT_LINES)
    .join(" ");
  if (lines.length <= MAX_ERROR_MESSAGE_LENGTH) return lines;
  let tail = lines.slice(-(MAX_ERROR_MESSAGE_LENGTH - 1));
  const firstCodeUnit = tail.charCodeAt(0);
  if (firstCodeUnit >= 0xdc00 && firstCodeUnit <= 0xdfff) {
    tail = tail.slice(1);
  }
  return `…${tail.trimStart()}`;
};

type Runtime = Pick<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  "initialize" | "authenticate" | "start" | "handleElicitation" | "logout"
>;

export const makeAcpRegistryAuth = Effect.fn("makeAcpRegistryAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly settings: AcpRegistrySettings;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly getEnvironment?: Effect.Effect<NodeJS.ProcessEnv, ProviderSetupError>;
  readonly getEnvironmentWithVars?: (
    vars: Readonly<Record<string, string>>,
  ) => Effect.Effect<NodeJS.ProcessEnv, ProviderSetupError>;
  readonly instanceEnvironment?: ProviderInstanceEnvironment;
  readonly saveEnvVars?: (
    vars: Readonly<Record<string, string>>,
  ) => Effect.Effect<void, ProviderSetupError>;
  readonly clearEnvVars?: Effect.Effect<void, ProviderSetupError>;
  readonly hasSavedEnvVars?: Effect.Effect<boolean, ProviderSetupError>;
  readonly onChanged: (authenticated: boolean) => Effect.Effect<void>;
  readonly makeRuntime?: (
    spawn: AcpSessionRuntime.AcpSpawnInput,
  ) => Effect.Effect<Runtime, ProviderSetupError, Scope.Scope>;
}) {
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;
  const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  const coordinator = yield* Effect.serviceOption(
    AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
  );
  const agentKey =
    options.settings.source === "local" ? `local:${options.instanceId}` : options.settings.agentId;
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail: formatFailureDetail(detail, cause),
      cause,
    });
  const windows = (yield* HostProcess.Platform) === "win32";
  const instanceEnvNames = options.instanceEnvironment
    ? new Set(
        options.instanceEnvironment.map((entry) =>
          windows ? entry.name.toUpperCase() : entry.name,
        ),
      )
    : undefined;
  const getEnvironment = options.getEnvironment ?? Effect.succeed(options.environment);
  const getEnvironmentWithVars =
    options.getEnvironmentWithVars ??
    ((vars: Readonly<Record<string, string>>) =>
      getEnvironment.pipe(
        Effect.map((baseEnv) => mergeAcpRegistryEnvVars(baseEnv, vars, windows)),
      ));
  const resolveWith = (environment: NodeJS.ProcessEnv) =>
    catalog
      .resolve(options.settings, options.cwd, environment)
      .pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not prepare the selected ACP agent.", cause),
        ),
      );
  const resolve = getEnvironment.pipe(Effect.flatMap(resolveWith));
  const makeRuntime =
    options.makeRuntime ??
    ((spawn) =>
      Effect.gen(function* () {
        const context = yield* Layer.build(
          AcpSessionRuntime.layer({
            spawn,
            cwd: options.cwd,
            authenticateOnAuthRequired: false,
            clientCapabilities: {
              auth: { terminal: Option.isSome(pty) },
              elicitation: { url: {} },
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "t3-code-provider-auth", version: "0.0.0" },
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Layer.succeed(SecureRandom.SecureRandom, random),
              ),
            ),
          ),
        );
        return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
          Effect.provide(context),
        );
      }).pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not start the selected ACP agent.", cause),
        ),
      ));

  let knownMethods:
    | { readonly version: string | null; readonly methods: ReadonlyArray<ProviderAuthMethod> }
    | undefined;
  const discoverMethods = Effect.scoped(
    Effect.gen(function* () {
      const currentEnvironment = yield* getEnvironment;
      const inspected = yield* catalog
        .inspect(options.settings, currentEnvironment)
        .pipe(
          Effect.mapError((cause) =>
            failure("methods", "Could not inspect the selected ACP agent.", cause),
          ),
        );
      if (inspected.status !== "ready")
        return yield* failure("methods", "Prepare this ACP agent before signing in.");
      // Path overrides can change in place; cache discovery only for registry versions.
      if (inspected.version !== null && knownMethods?.version === inspected.version)
        return knownMethods.methods;
      const resolved = yield* resolve;
      const runtime = yield* makeRuntime(resolved.spawn);
      const initialized = yield* runtime
        .initialize()
        .pipe(
          Effect.mapError((cause) =>
            failure("methods", "Could not discover this agent's sign-in methods.", cause),
          ),
        );
      const advertised = normalizeAcpRegistryAuthMethods(initialized.authMethods)
        .filter(
          (method) => method.id.length <= 128 && (method.type !== "terminal" || Option.isSome(pty)),
        )
        .slice(0, 32)
        .map((method) => ({
          id: method.id,
          name: method.name,
          description: method.description,
          type: method.type === "env_var" ? ("credentials" as const) : method.type,
        }));
      knownMethods = { version: inspected.version, methods: advertised };
      return advertised;
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(failure("methods", "The ACP agent did not advertise sign-in methods in time.")),
    }),
  );

  const methods = Option.isSome(coordinator)
    ? coordinator.value
        .runBackgroundProbe(agentKey, discoverMethods)
        .pipe(
          Effect.flatMap((result) =>
            Effect.fromOption(result, () =>
              failure(
                "methods",
                "Sign-in discovery was interrupted by an active provider session. Try again.",
              ),
            ),
          ),
        )
    : discoverMethods;

  const runTerminal = Effect.fnUntraced(function* (
    resolved: AcpRegistrySupport.ResolvedAcpRegistryAgent,
    method: Extract<AcpSchema.AuthMethod, { readonly type: "terminal" }>,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    if (Option.isNone(pty))
      return yield* failure(
        "start",
        "Interactive provider login is unavailable on this environment.",
      );
    const exited = yield* Deferred.make<number>();
    const output = yield* Queue.sliding<string>(64);
    const currentEnvironment = yield* getEnvironment;
    yield* context.markCredentialsChanged;
    const process = yield* pty.value
      .spawn({
        shell: resolved.spawn.command,
        args: [...resolved.spawn.args, ...(method.args ?? [])],
        cwd: options.cwd,
        cols: 80,
        rows: 24,
        env: { ...currentEnvironment, ...resolved.spawn.env, ...method.env },
      })
      .pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not open the provider sign-in terminal.", cause),
        ),
      );
    // Kept in the callback so output that arrives just before exit is not lost to the reader.
    let printed = "";
    const detachData = process.onData((data) => {
      printed = (printed + data).slice(-4_096);
      Queue.offerUnsafe(output, data.slice(-16_384));
    });
    const detachExit = process.onExit(({ exitCode }) => {
      Deferred.doneUnsafe(exited, Effect.succeed(exitCode));
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        detachData();
        detachExit();
        try {
          process.kill();
        } catch {}
      }),
    );
    let transcript = "";
    let outputOffset = 0;
    const update = () =>
      context.setInteraction(
        { type: "terminal", id: "terminal", output: transcript, outputOffset },
        (response) =>
          response.type === "terminal"
            ? Effect.try({
                try: () => {
                  if (response.size) process.resize(response.size.cols, response.size.rows);
                  if (response.data)
                    process.write(PtyAdapter.ptyInput(response.data, response.binary));
                },
                catch: () =>
                  failure("respond", "The provider sign-in terminal is no longer available."),
              })
            : Effect.void,
      );
    yield* update();
    yield* Queue.take(output).pipe(
      Effect.flatMap((data) => {
        outputOffset += data.length;
        transcript = (transcript + data).slice(-16_384);
        return update();
      }),
      Effect.forever,
      Effect.forkScoped,
    );
    if ((yield* Deferred.await(exited)) !== 0)
      return yield* new ProviderSetupError({
        instanceId: options.instanceId,
        operation: "start",
        detail: appendDetail(
          "The provider login command did not finish successfully.",
          lastPrintedLines(printed),
        ),
      });
  });

  const authenticate = Effect.fn("AcpRegistryAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    if (!options.settings.enabled)
      return yield* failure("start", "Enable this provider before signing in.");
    const login = Effect.scoped(
      Effect.gen(function* () {
        const resolved = yield* resolve;
        const runtimeScope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(runtimeScope, Exit.void));
        const runtime = yield* makeRuntime(resolved.spawn).pipe(
          Effect.provideService(Scope.Scope, runtimeScope),
        );
        yield* runtime.handleElicitation((request) =>
          Effect.gen(function* () {
            if (
              request.mode !== "url" ||
              !("url" in request) ||
              !("elicitationId" in request) ||
              typeof request.url !== "string" ||
              typeof request.elicitationId !== "string"
            )
              return { action: "decline" } as const;
            const url = normalizeAcpRegistryWebUrl(request.url);
            const id = request.elicitationId.trim();
            if (!url || !id || id.length > 128) return { action: "decline" } as const;
            const consent = yield* Deferred.make<boolean>();
            const published = yield* context.setInteraction(
              { type: "browser", id, url, requiresConsent: true },
              (response) =>
                response.type === "browser"
                  ? Deferred.succeed(consent, response.action === "accept").pipe(Effect.asVoid)
                  : Effect.void,
            );
            if (!published) return { action: "decline" } as const;
            return (yield* Deferred.await(consent))
              ? ({ action: "accept" } as const)
              : ({ action: "decline" } as const);
          }),
        );
        const initialized = yield* runtime
          .initialize()
          .pipe(
            Effect.mapError((cause) =>
              failure("start", "Could not initialize the selected ACP agent.", cause),
            ),
          );
        const method = initialized.authMethods?.find((method) => method.id === methodId);
        if (!method)
          return yield* failure("start", "The agent no longer advertises this sign-in method.");
        if (method.type === "terminal") {
          yield* Scope.close(runtimeScope, Exit.void);
          yield* runTerminal(resolved, method, context).pipe(Effect.scoped);
          // Terminal login is a separate invocation. Reconnect after it exits so
          // the ACP process reads the credentials its login command persisted.
          const verifiedRuntime = yield* makeRuntime(resolved.spawn);
          yield* context.verifying;
          yield* verifiedRuntime
            .start()
            .pipe(
              Effect.mapError((cause) =>
                failure(
                  "verify",
                  "The provider could not create a session after terminal sign-in.",
                  cause,
                ),
              ),
            );
        } else if (method.type === "env_var") {
          const fields = method.vars
            .flatMap((variable) => {
              const name = variable.name.trim();
              if (!name || name.length > 128) return [];
              const label = variable.label?.trim() || name;
              return [{ name, label, secret: true as const }];
            })
            .slice(0, 16);
          if (fields.length === 0) {
            return yield* failure(
              "start",
              "This sign-in method did not specify any environment variables.",
            );
          }
          const submitted = yield* Deferred.make<Readonly<Record<string, string>>>();
          yield* context.setInteraction(
            {
              type: "credentials",
              id: context.flowId,
              fields,
            },
            (response) => {
              if (response.type !== "credentials") return Effect.void;
              const entered: Record<string, string> = {};
              for (const field of fields) {
                const value = response.values[field.name]?.trim() ?? "";
                if (!value) {
                  return Effect.fail(failure("respond", `Enter a value for ${field.label}.`));
                }
                entered[field.name] = value;
              }
              return Deferred.succeed(submitted, entered).pipe(Effect.asVoid);
            },
          );
          const enteredVars = yield* Deferred.await(submitted);
          yield* Scope.close(runtimeScope, Exit.void);
          yield* context.verifying;
          const verifyEnv = yield* getEnvironmentWithVars(enteredVars);
          const shadowed = Object.entries(enteredVars)
            .filter(([name, value]) => {
              if (instanceEnvNames?.has(windows ? name.toUpperCase() : name)) return true;
              return readAcpRegistryEnvVar(verifyEnv, name, windows) !== value;
            })
            .map(([name]) => name);
          if (shadowed.length > 0) {
            return yield* failure(
              "verify",
              `${shadowed.join(", ")} ${shadowed.length === 1 ? "is" : "are"} configured in this instance's environment variables, which overrides saved sign-in credentials. Update or remove ${shadowed.length === 1 ? "it" : "them"} in provider settings.`,
            );
          }
          const verifiedResolved = yield* resolveWith(verifyEnv);
          const spawnEnv = verifiedResolved.spawn.env;
          if (spawnEnv !== undefined) {
            const distributionShadowed = Object.entries(enteredVars)
              .filter(([name, value]) => readAcpRegistryEnvVar(spawnEnv, name, windows) !== value)
              .map(([name]) => name);
            if (distributionShadowed.length > 0) {
              return yield* failure(
                "verify",
                `${distributionShadowed.join(", ")} ${distributionShadowed.length === 1 ? "is" : "are"} overridden by the ACP agent's launch environment, so saved sign-in credentials cannot take effect.`,
              );
            }
          }
          const verifiedRuntime = yield* makeRuntime(verifiedResolved.spawn);
          yield* verifiedRuntime.start().pipe(
            // Do not append agent error text to detail: it may repeat submitted credentials.
            Effect.mapError(
              (cause) =>
                new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "verify",
                  detail: "The provider could not create a session with those credentials.",
                  cause,
                }),
            ),
          );
          if (options.saveEnvVars) {
            yield* context.markCredentialsChanged;
            yield* options.saveEnvVars(enteredVars);
          }
        } else {
          if (method.type === undefined || method.type === "agent") {
            if (!runtime.authenticate)
              return yield* failure("start", "This runtime does not support explicit ACP sign-in.");
            yield* context.markCredentialsChanged;
            yield* runtime
              .authenticate(methodId)
              .pipe(
                Effect.mapError((cause) =>
                  failure("start", "The ACP agent could not complete sign-in.", cause),
                ),
              );
          }
          yield* context.verifying;
          yield* runtime
            .start()
            .pipe(
              Effect.mapError((cause) =>
                failure("verify", "The provider could not create a session after sign-in.", cause),
              ),
            );
        }
      }),
    );
    yield* Option.isSome(coordinator)
      ? coordinator.value.withForegroundStartup(agentKey, login)
      : login;
    yield* options.onChanged(true);
  });
  const logout = Effect.scoped(
    Effect.gen(function* () {
      const hadSavedEnvVarsResult = yield* Effect.result(
        options.hasSavedEnvVars ?? Effect.succeed(false),
      );
      if (Result.isFailure(hadSavedEnvVarsResult)) {
        if (options.clearEnvVars) {
          yield* options.clearEnvVars;
          return;
        }
        return yield* hadSavedEnvVarsResult.failure;
      }
      const currentEnvironmentResult = yield* Effect.result(getEnvironment);
      if (Result.isFailure(currentEnvironmentResult)) {
        if (options.clearEnvVars) {
          yield* options.clearEnvVars;
          return;
        }
        return yield* currentEnvironmentResult.failure;
      }
      const hadSavedEnvVars = hadSavedEnvVarsResult.success;
      const resolved = yield* resolveWith(currentEnvironmentResult.success);
      const runtime = yield* makeRuntime(resolved.spawn);
      yield* runtime.logout.pipe(
        Effect.catch((cause) =>
          hadSavedEnvVars && isUnsupportedLogout(cause)
            ? Effect.void
            : Effect.fail(
                failure(
                  "logout",
                  isUnsupportedLogout(cause)
                    ? "This ACP agent could not sign out. It may not advertise logout support."
                    : "This ACP agent could not sign out.",
                  cause,
                ),
              ),
        ),
      );
      if (options.clearEnvVars) {
        yield* options.clearEnvVars;
      }
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "60 seconds",
      orElse: () =>
        Effect.fail(failure("logout", "The ACP agent did not finish signing out in time.")),
    }),
  );
  const signOut = (
    Option.isSome(coordinator) ? coordinator.value.withForegroundStartup(agentKey, logout) : logout
  ).pipe(Effect.andThen(options.onChanged(false)));
  return yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    // ACP omits credential scope; assume an agent's instances share credentials in this environment.
    credentialBinding: { owner: "provider", key: `acp:${agentKey}` },
    methods,
    ...(options.settings.authMethodId ? { defaultMethodId: options.settings.authMethodId } : {}),
    authenticate,
    logout: signOut,
    describeFailure,
  });
});
