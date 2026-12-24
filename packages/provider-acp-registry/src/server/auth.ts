import { graphemePrefix } from "@t3tools/shared/graphemes";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderAuthMethod } from "@t3tools/contracts/providerSetup";
import type { AcpRegistrySettings } from "../settings.ts";
import * as NodeUtil from "node:util";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { normalizeAcpRegistryAuthMethods, nativeSessionCapabilities } from "./probe.ts";

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

const MAX_ERROR_MESSAGE_LENGTH = 500;

const appendDetail = (detail: string, reason: string): string => {
  let message = reason.trim();
  if (message.length > MAX_ERROR_MESSAGE_LENGTH) {
    message = `${graphemePrefix(message, MAX_ERROR_MESSAGE_LENGTH).trimEnd()}…`;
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
  if (error.operation === "verify") return error.detail;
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
  | "initialize"
  | "authenticate"
  | "start"
  | "listSessions"
  | "verifyReadAccess"
  | "handleElicitation"
  | "logout"
>;

export function usableAcpAuthMethods(
  methods: ReadonlyArray<AcpSchema.AuthMethod> | undefined,
  terminal: boolean,
) {
  return normalizeAcpRegistryAuthMethods(methods)
    .filter((method) => method.id.length <= 128 && (method.type !== "terminal" || terminal))
    .slice(0, 32);
}

export const makeAcpRegistryAuth = Effect.fn("makeAcpRegistryAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly settings: AcpRegistrySettings;
  readonly cwd: string;
  readonly sessionExtraRoots?: AcpSessionRuntime.AcpSessionRuntimeOptions["sessionExtraRoots"];
  readonly environment: NodeJS.ProcessEnv;
  readonly onChanged: (authenticated: boolean) => Effect.Effect<void>;
  readonly recoverySessionIds?: Effect.Effect<ReadonlyArray<string>>;
  readonly sessionDirectory?: (id: string) => string | undefined;
  readonly beginVerification?: (
    id: string,
  ) => Effect.Effect<
    (outcome: "readable" | "denied" | "missing") => Effect.Effect<boolean>,
    never,
    Scope.Scope
  >;
  readonly makeRuntime?: (
    spawn: AcpSessionRuntime.AcpSpawnInput,
  ) => Effect.Effect<Runtime, ProviderSetupError, Scope.Scope>;
}) {
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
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
  // The runtime and probe pull in the ACP client and generated schemas; an instance that never
  // signs in must not load them.
  const load = <A>(operation: string, module: () => Promise<A>) =>
    Effect.tryPromise({
      try: module,
      catch: (cause) => failure(operation, "Could not load the ACP runtime.", cause),
    });
  const resolve = catalog
    .resolve(options.settings, options.cwd, options.environment)
    .pipe(
      Effect.mapError((cause) =>
        failure("start", "Could not prepare the selected ACP agent.", cause),
      ),
    );
  const sessionVerificationFailure = (detail: string, cause: unknown) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation: "verify", detail, cause });
  const makeRuntime =
    options.makeRuntime ??
    ((spawn) =>
      Effect.gen(function* () {
        const AcpRuntime = yield* load(
          "start",
          () => import("@t3tools/provider-acp/server/AcpSessionRuntime"),
        );
        const context = yield* Layer.build(
          AcpRuntime.layer({
            spawn,
            cwd: options.cwd,
            ...(options.sessionExtraRoots ? { sessionExtraRoots: options.sessionExtraRoots } : {}),
            authenticateOnAuthRequired: false,
            clientCapabilities: {
              auth: { terminal: Option.isSome(pty) },
              elicitation: { url: {} },
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "t3-code-provider-auth", version: "0.0.0" },
          }).pipe(Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner))),
        );
        return yield* Effect.service(AcpRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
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
      const inspected = yield* catalog
        .inspect(options.settings, options.environment)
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
      const advertised = usableAcpAuthMethods(initialized.authMethods, Option.isSome(pty)).map(
        (method) => ({
          id: method.id,
          name: method.name,
          description: method.description,
          type: method.type === "env_var" ? ("credentials" as const) : method.type,
        }),
      );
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
    const process = yield* pty.value
      .spawn({
        shell: resolved.spawn.command,
        args: [...resolved.spawn.args, ...(method.args ?? [])],
        cwd: options.cwd,
        cols: 80,
        rows: 24,
        env: { ...options.environment, ...resolved.spawn.env, ...method.env },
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
        const { normalizeAcpRegistryWebUrl } = yield* load("start", () => import("./probe.ts"));
        const resolved = yield* resolve;
        const owner = yield* Scope.Scope;
        let runtimeScope = yield* Scope.fork(owner);
        const openRuntime = () =>
          makeRuntime(resolved.spawn).pipe(
            Effect.provideService(Scope.Scope, runtimeScope),
            Effect.tap(registerInteraction),
          );
        const replaceRuntime = Effect.gen(function* () {
          yield* Scope.close(runtimeScope, Exit.void);
          runtimeScope = yield* Scope.fork(owner);
          return yield* openRuntime();
        });
        const registerInteraction = (runtime: Runtime) =>
          runtime.handleElicitation((request) =>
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
              yield* context.setInteraction(
                { type: "browser", id, url, requiresConsent: true },
                (response) =>
                  response.type === "browser"
                    ? Deferred.succeed(consent, response.action === "accept").pipe(Effect.asVoid)
                    : Effect.void,
              );
              return (yield* Deferred.await(consent))
                ? ({ action: "accept" } as const)
                : ({ action: "decline" } as const);
            }),
          );
        const runtime = yield* openRuntime();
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
        const verify = Effect.fn("AcpRegistryAuth.verify")(function* (
          session: Runtime,
          response: AcpSchema.InitializeResponse,
          message: string,
        ) {
          const ids = yield* options.recoverySessionIds ?? Effect.succeed([]);
          const { canList, canLoad, canResume } = nativeSessionCapabilities(response);
          const listing = canList
            ? yield* Effect.result(
                session.listSessions().pipe(Effect.timeout("30 seconds"), Effect.asVoid),
              )
            : undefined;
          if (ids.length > 0 && (!canList || canLoad || canResume)) {
            let lastFailure: EffectAcpErrors.AcpError | undefined;
            let verified = false;
            let reader: Runtime | undefined =
              listing?._tag === "Failure" &&
              listing.failure._tag !== "TimeoutError" &&
              !isAcpRequestError(listing.failure)
                ? undefined
                : session;
            for (const id of ids) {
              if (!reader) {
                const replacement = yield* Effect.result(replaceRuntime);
                if (replacement._tag === "Failure") break;
                reader = replacement.success;
              }
              const record = options.beginVerification
                ? yield* options.beginVerification(id)
                : undefined;
              const read = yield* Effect.result(
                reader.verifyReadAccess(id, options.sessionDirectory?.(id)),
              );
              if (read._tag === "Success") {
                if (record && !(yield* record("readable"))) continue;
                yield* context.onSessionReadVerified?.(id) ?? Effect.void;
                verified = true;
                continue;
              }
              lastFailure = read.failure;
              if (!isAcpRequestError(lastFailure)) {
                reader = undefined;
                continue;
              }
              if (lastFailure.method !== "session/load" && lastFailure.method !== "session/resume")
                continue;
              if (lastFailure.code === -32002) {
                yield* record?.("missing") ?? Effect.void;
              } else if (lastFailure.code === -32000) {
                yield* record?.("denied") ?? Effect.void;
              }
            }
            if (verified) return;
            if (!listing)
              return yield* sessionVerificationFailure(
                "The provider could not reopen the conversation after sign-in.",
                lastFailure,
              );
          }
          if (listing) {
            if (listing._tag === "Failure")
              return yield* sessionVerificationFailure(
                "The provider could not list sessions after sign-in.",
                listing.failure,
              );
            return;
          }
          yield* session
            .start()
            .pipe(Effect.mapError((cause) => sessionVerificationFailure(message, cause)));
        });
        if (method.type === "terminal") {
          yield* Scope.close(runtimeScope, Exit.void);
          yield* runTerminal(resolved, method, context).pipe(Effect.scoped);
          // Terminal login is a separate invocation. Reconnect after it exits so
          // the ACP process reads the credentials its login command persisted.
          const verifiedRuntime = yield* replaceRuntime;
          yield* context.verifying;
          const afterLogin = yield* verifiedRuntime
            .initialize()
            .pipe(
              Effect.mapError((cause) =>
                sessionVerificationFailure(
                  "The ACP agent could not initialize after terminal sign-in.",
                  cause,
                ),
              ),
            );
          yield* verify(
            verifiedRuntime,
            afterLogin,
            "The provider could not create a session after terminal sign-in.",
          );
        } else {
          if (method.type === undefined || method.type === "agent") {
            if (!runtime.authenticate)
              return yield* failure("start", "This runtime does not support explicit ACP sign-in.");
            yield* runtime
              .authenticate(methodId)
              .pipe(
                Effect.mapError((cause) =>
                  failure("start", "The ACP agent could not complete sign-in.", cause),
                ),
              );
          }
          // Legacy env_var methods use the secret-backed environment fields in
          // provider settings. Never send their ID to authenticate.
          yield* context.verifying;
          yield* verify(
            runtime,
            initialized,
            "The provider could not create a session after sign-in.",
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
      const resolved = yield* resolve;
      const runtime = yield* makeRuntime(resolved.spawn);
      yield* runtime.logout.pipe(
        Effect.mapError((cause) =>
          failure(
            "logout",
            "This ACP agent could not sign out. It may not advertise logout support.",
            cause,
          ),
        ),
      );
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
