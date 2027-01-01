import * as NodeUtil from "node:util";

import type { Form, Integration } from "@opencode/client/effect";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderAuthMethod } from "@t3tools/contracts/providerSetup";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { isLoopbackHost } from "@t3tools/shared/preview";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as OpenCode2Server from "./OpenCode2Server.ts";

/**
 * Sign-in asks the OpenCode 2 server which integrations it knows and runs their connect flows, so
 * T3 Code keeps no catalogue of OpenCode's providers. OpenCode stores the credentials.
 */
type ConnectMethod = Exclude<Integration.Method, { readonly type: "env" }>;
type Location = { readonly directory: string } | undefined;
type Field = Form.Fields[number];

const RPC_TIMEOUT = "30 seconds";
const POLL_INTERVAL = "1500 millis";
const isSetupError = Schema.is(ProviderSetupError);
const plainInstructions = (message: string) =>
  NodeUtil.stripVTControlCharacters(message.slice(-16_384)).trim();
// The "Popular" group `opencode auth login` shows first; OpenCode lists the rest by name.
const POPULAR = [
  "opencode",
  "opencode-go",
  "google-ai-plan",
  "openai",
  "anthropic",
  "claude-agent",
  "github-copilot",
  "google",
];
const popularRank = (integration: Integration.Info) => {
  const rank = POPULAR.indexOf(integration.id);
  return rank === -1 ? POPULAR.length : rank;
};

// T3's credentials step shows plain text fields only.
const isPlainField = (field: Field) =>
  field.type === "string" || field.type === "number" || field.type === "integer";
const isSupported = (method: ConnectMethod) =>
  method.type === "command" ||
  (method.form ?? []).every(
    (field) =>
      field.type !== "external" &&
      (field.when?.length ?? 0) === 0 &&
      (field.hidden === true
        ? field.required !== true || field.default !== undefined
        : isPlainField(field)),
  );
const visibleFields = (method: ConnectMethod) =>
  method.type === "command"
    ? []
    : (method.form ?? []).filter(
        (field) => field.type !== "external" && field.hidden !== true && isPlainField(field),
      );

const methodId = (integration: Integration.Info, method: ConnectMethod) =>
  method.type === "key" ? `key:${integration.id}` : `${method.type}:${integration.id}:${method.id}`;

function methodName(integration: Integration.Info, method: ConnectMethod) {
  const name = integration.name.trim() || integration.id;
  const label = method.label?.trim() || (method.type === "key" ? "API key" : "");
  return label && !name.toLowerCase().includes(label.toLowerCase()) ? `${name} · ${label}` : name;
}

function localAccount(integrations: ReadonlyArray<Integration.Info>) {
  const connections = integrations.flatMap((integration) => integration.connections);
  const only = connections[0];
  return connections.length === 1 &&
    only?.type === "credential" &&
    only.method === "oauth" &&
    !only.status
    ? { id: only.id, name: only.label }
    : undefined;
}

export const make = Effect.fn("OpenCode2Auth.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  /** Instances that open the same OpenCode data share one sign-in. */
  readonly credentialKey: string;
  readonly locationOf: (connection: OpenCode2Server.OpenCode2Connection) => Location;
  /** Re-probes the provider after its sign-in changed. */
  readonly onChanged: Effect.Effect<void>;
}) {
  const server = yield* OpenCode2Server.OpenCode2Server;
  const { instanceId } = options;
  let loadedUrl: string | undefined;
  const listIntegrations = Effect.fn("OpenCode2Auth.listIntegrations")(function* (
    connection: OpenCode2Server.OpenCode2Connection,
  ) {
    const location = options.locationOf(connection);
    let previous = loadedUrl === connection.url ? undefined : 0;
    // A cold server lists nothing at first, then everything but its plugins' integrations, which
    // follow within 300 ms. Its first list counts once a second read has the same length.
    return yield* connection.client.integration.list(location ? { location } : undefined).pipe(
      Effect.map((listed) => listed.data),
      Effect.repeat({
        schedule: Schedule.spaced("500 millis"),
        until: (listed) => {
          const complete = listed.length > 0 && (previous ?? listed.length) === listed.length;
          previous = listed.length;
          if (complete) loadedUrl = connection.url;
          return complete;
        },
      }),
      Effect.timeout(RPC_TIMEOUT),
    );
  });
  const choices = server.withConnection(listIntegrations).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderSetupError({
          instanceId,
          operation: "methods",
          detail: "Could not read OpenCode's sign-in methods. Check that OpenCode 2 is running.",
          cause,
        }),
    ),
    Effect.map((integrations) =>
      integrations.flatMap((integration) =>
        integration.methods
          .filter((method): method is ConnectMethod => method.type !== "env" && isSupported(method))
          .map((method) => ({ integration, method, id: methodId(integration, method) })),
      ),
    ),
  );
  const methods = choices.pipe(
    Effect.map((available) =>
      available
        // The auth state carries at most 32 methods, so lead with OpenCode's own picks, and with
        // account sign-ins before API keys so the default method is a subscription.
        .toSorted(
          (a, b) =>
            popularRank(a.integration) - popularRank(b.integration) ||
            Number(a.method.type === "key") - Number(b.method.type === "key"),
        )
        .slice(0, 32)
        .map(({ integration, method, id }): ProviderAuthMethod => ({
          id,
          name: methodName(integration, method),
          description: null,
          type: method.type === "key" ? "credentials" : "agent",
        })),
    ),
  );

  const authenticate = Effect.fn("OpenCode2Auth.authenticate")(function* (
    selectedId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const found = (yield* choices).find(({ id }) => id === selectedId);
    if (!found)
      return yield* new ProviderSetupError({
        instanceId,
        operation: "start",
        detail: "OpenCode no longer offers this sign-in method.",
      });
    const { integration, method } = found;
    const integrationID = integration.id;
    const name = integration.name.trim() || integration.id;
    const fields = visibleFields(method)
      .filter((field) => method.type !== "key" || field.key !== "key")
      .map((field) => ({
        name: field.key,
        label: field.title?.trim() || field.key,
        secret: /key|token|secret|password/i.test(field.key),
      }));
    if (method.type === "key") {
      fields.unshift({ name: "key", label: method.label?.trim() || "API key", secret: true });
    }
    let values: Readonly<Record<string, string>> = {};
    if (fields.length > 0) {
      const submitted = yield* Deferred.make<Readonly<Record<string, string>>>();
      yield* context.setInteraction(
        { type: "credentials", id: context.flowId, fields },
        (response) =>
          response.type === "credentials"
            ? Deferred.succeed(submitted, response.values).pipe(Effect.asVoid)
            : new ProviderSetupError({
                instanceId,
                operation: "respond",
                detail: "Enter the requested values to continue.",
              }),
      );
      values = yield* Deferred.await(submitted);
      yield* context.verifying;
    }
    const answer: Record<string, string | number | boolean | ReadonlyArray<string>> = {};
    for (const field of method.type === "command" ? [] : (method.form ?? [])) {
      if (field.type === "external") continue;
      const raw = field.hidden === true ? "" : (values[field.key]?.trim() ?? "");
      if (!raw) {
        if (field.default !== undefined) answer[field.key] = field.default;
        else if (field.required === true)
          return yield* new ProviderSetupError({
            instanceId,
            operation: "respond",
            detail: `Enter ${field.title ?? field.key} to continue.`,
          });
        continue;
      }
      const value = field.type === "string" ? raw : Number(raw);
      if (typeof value === "number" && !Number.isFinite(value))
        return yield* new ProviderSetupError({
          instanceId,
          operation: "respond",
          detail: `${field.title ?? field.key} must be a number.`,
        });
      answer[field.key] = value;
    }
    const extra = Object.keys(answer).length > 0 ? { answer } : {};
    // OpenCode's errors can repeat what the user entered, and causes end up in the trace file.
    let hasSecret = fields.length > 0;
    const failed = (cause: unknown) =>
      new ProviderSetupError({
        instanceId,
        operation: "start",
        detail: `${name} sign-in failed. Try again.`,
        ...(hasSecret ? {} : { cause }),
      });
    const call = <A, E>(request: Effect.Effect<A, E>) =>
      request.pipe(Effect.timeout(RPC_TIMEOUT), Effect.mapError(failed));

    // OpenCode holds attempts in memory. Keep the server borrowed while the user signs in.
    yield* server
      .withConnection(
        Effect.fnUntraced(function* (connection) {
          const api = connection.client.integration;
          const location = options.locationOf(connection);
          const target = { integrationID, ...(location ? { location } : {}) };
          if (method.type === "key") {
            const key = values.key?.trim();
            if (!key)
              return yield* new ProviderSetupError({
                instanceId,
                operation: "respond",
                detail: `${name} requires an API key.`,
              });
            return yield* call(api.connect.key({ ...target, key, ...extra }));
          }
          const params = { ...target, methodID: method.id, ...extra };
          if (method.type === "external") return yield* call(api.connect.external(params));

          const flow = api[method.type];
          const attempt =
            method.type === "oauth" ? (yield* call(api.oauth.connect(params))).data : undefined;
          const attemptID =
            attempt?.attemptID ?? (yield* call(api.command.connect(params))).data.attemptID;
          const request = { ...target, attemptID };
          yield* Effect.addFinalizer((exit) =>
            exit._tag === "Failure" ? call(flow.cancel(request)).pipe(Effect.ignore) : Effect.void,
          );
          if (attempt) {
            const url = URL.parse(attempt.url);
            if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
              return yield* new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: `${name} did not return a sign-in page. Try again.`,
              });
            }
            const browser = {
              type: "browser",
              id: attemptID,
              url: url.href,
              requiresConsent: false,
            } as const;
            if (attempt.mode === "code") {
              const pasted = yield* Deferred.make<string>();
              yield* context.setInteraction(
                { ...browser, acceptsCallback: true, callbackKind: "code" },
                undefined,
                (value) =>
                  Deferred.succeed(
                    pasted,
                    URL.parse(value)?.searchParams.get("code")?.trim() || value.trim(),
                  ).pipe(Effect.asVoid),
              );
              const code = yield* Deferred.await(pasted);
              hasSecret = true;
              yield* context.verifying;
              yield* call(api.oauth.complete({ ...request, code }));
            } else {
              const redirect = URL.parse(url.searchParams.get("redirect_uri") ?? "");
              if (
                redirect &&
                isLoopbackHost(redirect.hostname) &&
                (context.callbackMode !== "server" ||
                  !isLoopbackHost(URL.parse(connection.url)?.hostname ?? ""))
              ) {
                return yield* new ProviderSetupError({
                  instanceId,
                  operation: "start",
                  detail:
                    "This sign-in needs a browser on the OpenCode server. Choose a device code or API key instead.",
                });
              }
              const instructions = plainInstructions(attempt.instructions);
              const userCode = /\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/.exec(instructions)?.[0];
              if (userCode) {
                yield* context.setInteraction({
                  type: "deviceCode",
                  id: attemptID,
                  url: url.href,
                  userCode,
                });
              } else if (instructions) {
                yield* context.setInstructions(instructions, url.href);
              } else {
                yield* context.setInteraction(browser);
              }
            }
          }
          let lastMessage: string | undefined;
          // Completing an already expired code also returns HTTP success.
          const { data } = yield* call(flow.status(request)).pipe(
            Effect.tap(({ data }) => {
              if (
                attempt ||
                data.status !== "pending" ||
                !("message" in data) ||
                typeof data.message !== "string"
              )
                return Effect.void;
              const message = plainInstructions(data.message);
              if (!message || message === lastMessage) return Effect.void;
              lastMessage = message;
              // Commands give us free text, including device codes in provider-specific formats.
              const link = /https?:\/\/[^\s<>"'`]+(?<![.,;:!?)\]}])/i.exec(message)?.[0];
              const url = link && URL.parse(link);
              return context.setInstructions(
                message,
                url && url.href.length <= 16_384 ? url.href : undefined,
              );
            }),
            Effect.repeat({
              schedule: Schedule.spaced(POLL_INTERVAL),
              while: (result) => result.data.status === "pending",
            }),
          );
          if (data.status !== "complete")
            return yield* new ProviderSetupError({
              instanceId,
              operation: "start",
              detail: `${name} sign-in ${data.status}.`,
            });
        }, Effect.scoped),
      )
      .pipe(Effect.catchTags({ OpenCodeRuntimeError: (cause) => Effect.fail(failed(cause)) }));
    yield* options.onChanged;
  });

  const readSignIn = server
    .withConnection((connection) => {
      return listIntegrations(connection).pipe(
        Effect.map((data) => {
          const names = data
            .filter((item) => item.connections.some((entry) => !entry.status))
            .map((item) => item.name.trim() || item.id);
          const account = connection.external ? undefined : localAccount(data);
          return names.length > 0
            ? {
                status: "authenticated" as const,
                type: "opencode",
                label: names.join(", "),
                canLogout: !!account,
                ...(account ? { profileId: account.id } : {}),
              }
            : {
                status: "unknown" as const,
                type: "opencode-free",
                label: "Free models",
                canLogout: false,
              };
        }),
      );
    })
    .pipe(Effect.timeout("5 seconds"));

  const bounded = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.timeout(RPC_TIMEOUT),
      Effect.mapError((cause) =>
        isSetupError(cause)
          ? cause
          : new ProviderSetupError({
              instanceId,
              operation: "logout",
              detail: "Manage these accounts directly in OpenCode.",
              cause,
            }),
      ),
    );
  // A generic sign-out cannot select among accounts or remove keys from a shared server.
  const logout = Effect.fn("OpenCode2Auth.logout")(function* (
    stopSessions: Effect.Effect<void, ProviderSetupError>,
    profileId: string | undefined,
  ) {
    const credentialID = yield* bounded(
      server.withConnection(
        Effect.fnUntraced(function* (connection) {
          const account = localAccount(yield* listIntegrations(connection));
          if (connection.external || !account || profileId === undefined)
            return yield* new ProviderSetupError({
              instanceId,
              operation: "logout",
              detail: "Manage these accounts directly in OpenCode.",
            });
          if (account.id !== profileId)
            return yield* new ProviderSetupError({
              instanceId,
              operation: "logout",
              detail: `OpenCode is now signed in with another account (${account.name}). Sign out again to remove that one.`,
            });
          return account.id;
        }),
      ),
    );
    yield* stopSessions;
    // By id, so an account that signed in meanwhile stays.
    yield* bounded(
      server.withConnection((connection) => connection.client.credential.remove({ credentialID })),
    );
    return "Signed out of OpenCode.";
  }, Effect.ensuring(options.onChanged));

  const controller = yield* ProviderAuthFlow.make({
    instanceId,
    credentialBinding: { owner: "provider", key: options.credentialKey },
    methods,
    refreshMethodsOnCreate: false,
    timeoutMs: 15 * 60_000,
    authenticate,
    logout,
  });
  return { controller, readSignIn };
});
