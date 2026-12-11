import type { Form, Integration, OpenCodeClient } from "@opencode/client/effect";
import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import type * as OpenCode2Server from "./OpenCode2Server.ts";

/**
 * Sign-in asks the OpenCode 2 server which integrations it knows and runs their connect flows, so
 * T3 Code keeps no catalogue of OpenCode's providers. OpenCode stores the credentials.
 */
type ConnectMethod = Exclude<Integration.Method, { readonly type: "env" }>;
type Location = { readonly directory: string } | undefined;
type Field = Form.Fields[number];

const RPC_TIMEOUT = "30 seconds";
const POLL_INTERVAL = "1500 millis";
const FINISHED = new Set(["complete", "failed", "expired"]);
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

/** The integrations OpenCode has a saved or environment credential for. */
export const connectedIntegrationNames = (client: OpenCodeClient, location: Location) =>
  client.integration
    .list(location ? { location } : undefined)
    .pipe(
      Effect.map((listed) =>
        listed.data
          .filter((integration) =>
            integration.connections.some(
              (connection) =>
                connection.type === "credential" ||
                (connection.type === "env" && !connection.status),
            ),
          )
          .map((integration) => integration.name.trim() || integration.id),
      ),
    );

export const makeOpenCode2Auth = Effect.fn("OpenCode2Auth.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  /** Instances that open the same OpenCode data share one sign-in. */
  readonly credentialKey: string;
  readonly server: OpenCode2Server.OpenCode2Server["Service"];
  readonly locationOf: (connection: OpenCode2Server.OpenCode2Connection) => Location;
  /** Re-probes the provider after its sign-in changed. */
  readonly onChanged: Effect.Effect<void>;
}) {
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });
  const withClient = <A, E>(
    operation: string,
    detail: string,
    use: (client: OpenCodeClient, location: Location) => Effect.Effect<A, E>,
  ) =>
    options.server
      .withConnection((connection) => use(connection.client, options.locationOf(connection)))
      .pipe(Effect.mapError((cause) => failure(operation, detail, cause)));

  const listIntegrations = withClient(
    "methods",
    "Could not read OpenCode's sign-in methods. Check that OpenCode 2 is running.",
    (client, location) =>
      client.integration.list(location ? { location } : undefined).pipe(
        Effect.map((listed) => listed.data),
        // A server that just started lists no integrations until it has loaded them.
        Effect.repeat({
          schedule: Schedule.spaced("1 second"),
          until: (listed) => listed.length > 0,
          times: 10,
        }),
        Effect.timeout(RPC_TIMEOUT),
      ),
  );
  const connectMethods = (integration: Integration.Info) =>
    integration.methods.filter(
      (method): method is ConnectMethod => method.type !== "env" && isSupported(method),
    );

  const methods = listIntegrations.pipe(
    Effect.map((integrations) =>
      integrations
        .flatMap((integration) =>
          connectMethods(integration).map((method) => ({ integration, method })),
        )
        // The auth state carries at most 32 methods, so lead with OpenCode's own picks, and with
        // account sign-ins before API keys so the default method is a subscription.
        .toSorted(
          (a, b) =>
            popularRank(a.integration) - popularRank(b.integration) ||
            Number(a.method.type !== "oauth") - Number(b.method.type !== "oauth"),
        )
        .slice(0, 32)
        .map(({ integration, method }): ProviderAuthMethod => ({
          id: methodId(integration, method),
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
    const integrations = yield* listIntegrations;
    const found = integrations
      .flatMap((integration) =>
        connectMethods(integration).map((method) => ({ integration, method })),
      )
      .find(({ integration, method }) => methodId(integration, method) === selectedId);
    if (!found) return yield* failure("start", "OpenCode no longer offers this sign-in method.");
    const { integration, method } = found;
    const integrationID = integration.id;
    const name = integration.name.trim() || integration.id;
    let step = 0;

    // Shows the method's fields and waits for the client to submit them.
    const ask = Effect.fnUntraced(function* (
      fields: ReadonlyArray<{
        readonly name: string;
        readonly label: string;
        readonly secret: boolean;
      }>,
    ) {
      const submitted = yield* Deferred.make<Readonly<Record<string, string>>>();
      yield* context.setInteraction(
        { type: "credentials", id: `${context.flowId}:${(step += 1)}`, fields },
        (response) =>
          response.type === "credentials"
            ? Deferred.succeed(submitted, response.values).pipe(Effect.asVoid)
            : Effect.fail(failure("respond", "Enter the requested values to continue.")),
      );
      const values = yield* Deferred.await(submitted);
      yield* context.verifying;
      return values;
    });
    const formAnswer = Effect.fnUntraced(function* (values: Readonly<Record<string, string>>) {
      const answer: Record<string, string | number | boolean | ReadonlyArray<string>> = {};
      for (const field of method.type === "command" ? [] : (method.form ?? [])) {
        if (field.type === "external") continue;
        const raw = field.hidden === true ? "" : (values[field.key]?.trim() ?? "");
        if (!raw) {
          if (field.default !== undefined) answer[field.key] = field.default;
          else if (field.required === true)
            return yield* failure("respond", `Enter ${field.title ?? field.key} to continue.`);
          continue;
        }
        const value = field.type === "string" ? raw : Number(raw);
        if (typeof value === "number" && !Number.isFinite(value))
          return yield* failure("respond", `${field.title ?? field.key} must be a number.`);
        answer[field.key] = value;
      }
      return Object.keys(answer).length > 0 ? { answer } : {};
    });
    const fieldsOf = (extra: ReadonlyArray<{ name: string; label: string; secret: boolean }>) => [
      ...extra,
      ...visibleFields(method)
        .filter((field) => !extra.some((entry) => entry.name === field.key))
        .map((field) => ({
          name: field.key,
          label: field.title?.trim() || field.key,
          secret: /key|token|secret|password/i.test(field.key),
        })),
    ];
    const call = <A, E>(use: (client: OpenCodeClient, location: Location) => Effect.Effect<A, E>) =>
      withClient("start", `${name} sign-in failed. Try again.`, (client, location) =>
        use(client, location).pipe(Effect.timeout(RPC_TIMEOUT)),
      );
    const poll = (
      status: Effect.Effect<
        { readonly status: string; readonly message?: string | undefined },
        ProviderSetupError
      >,
    ) =>
      status.pipe(
        Effect.repeat({
          schedule: Schedule.spaced(POLL_INTERVAL),
          until: (result) => FINISHED.has(result.status),
        }),
        Effect.flatMap((result) =>
          result.status === "complete"
            ? Effect.void
            : Effect.fail(failure("start", result.message || `${name} sign-in ${result.status}.`)),
        ),
      );

    if (method.type === "key") {
      const values = yield* ask(
        fieldsOf([{ name: "key", label: method.label?.trim() || "API key", secret: true }]),
      );
      const key = values.key?.trim();
      if (!key) return yield* failure("respond", `Enter your ${name} API key.`);
      const extra = yield* formAnswer(values);
      yield* call((client, location) =>
        client.integration.connect.key({
          integrationID,
          key,
          ...extra,
          ...(location ? { location } : {}),
        }),
      );
    } else if (method.type === "external") {
      const fields = fieldsOf([]);
      const extra = yield* formAnswer(fields.length > 0 ? yield* ask(fields) : {});
      yield* call((client, location) =>
        client.integration.connect.external({
          integrationID,
          methodID: method.id,
          ...extra,
          ...(location ? { location } : {}),
        }),
      );
    } else if (method.type === "command") {
      const started = yield* call((client, location) =>
        client.integration.command.connect({
          integrationID,
          methodID: method.id,
          ...(location ? { location } : {}),
        }),
      );
      const attemptID = started.data.attemptID;
      yield* Effect.addFinalizer(() =>
        call((client, location) =>
          client.integration.command.cancel({
            integrationID,
            attemptID,
            ...(location ? { location } : {}),
          }),
        ).pipe(Effect.ignore),
      );
      yield* poll(
        call((client, location) =>
          client.integration.command.status({
            integrationID,
            attemptID,
            ...(location ? { location } : {}),
          }),
        ).pipe(Effect.map((result) => result.data)),
      );
    } else {
      const fields = fieldsOf([]);
      const extra = yield* formAnswer(fields.length > 0 ? yield* ask(fields) : {});
      const started = yield* call((client, location) =>
        client.integration.oauth.connect({
          integrationID,
          methodID: method.id,
          ...extra,
          ...(location ? { location } : {}),
        }),
      );
      const attempt = started.data;
      const attemptID = attempt.attemptID;
      let completed = false;
      yield* Effect.addFinalizer(() =>
        completed
          ? Effect.void
          : call((client, location) =>
              client.integration.oauth.cancel({
                integrationID,
                attemptID,
                ...(location ? { location } : {}),
              }),
            ).pipe(Effect.ignore),
      );
      const url = URL.parse(attempt.url?.trim() ?? "");
      if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) {
        return yield* failure("start", `${name} did not return a sign-in page. Try again.`);
      }
      if (attempt.mode === "code") {
        // The provider's page shows a code to paste back; a pasted redirect URL carries it too.
        const pasted = yield* Deferred.make<string>();
        yield* context.setInteraction(
          {
            type: "browser",
            id: attemptID,
            url: url.href,
            requiresConsent: false,
            acceptsCallback: true,
          },
          undefined,
          Effect.fnUntraced(function* (value: string) {
            const text = value.trim();
            const code = URL.parse(text)?.searchParams.get("code")?.trim() || text;
            if (!code) return yield* failure("complete", "Paste the code to continue.");
            yield* Deferred.succeed(pasted, code);
          }),
        );
        const code = yield* Deferred.await(pasted);
        yield* context.verifying;
        yield* call((client, location) =>
          client.integration.oauth.complete({
            integrationID,
            attemptID,
            code,
            ...(location ? { location } : {}),
          }),
        );
      } else {
        const userCode = /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/.exec(attempt.instructions ?? "")?.[0];
        yield* context.setInteraction(
          userCode
            ? { type: "deviceCode", id: attemptID, url: url.href, userCode }
            : { type: "browser", id: attemptID, url: url.href, requiresConsent: false },
        );
        yield* poll(
          call((client, location) =>
            client.integration.oauth.status({
              integrationID,
              attemptID,
              ...(location ? { location } : {}),
            }),
          ).pipe(Effect.map((result) => result.data)),
        );
      }
      completed = true;
    }
    yield* options.onChanged;
  });

  const logout = withClient(
    "logout",
    "Could not remove OpenCode's saved sign-in. Try again.",
    (client) =>
      client.credential.list().pipe(
        Effect.flatMap((credentials) =>
          Effect.forEach(
            credentials,
            (entry) => client.credential.remove({ credentialID: entry.id }),
            { discard: true },
          ),
        ),
        Effect.timeout(RPC_TIMEOUT),
      ),
  ).pipe(Effect.ensuring(options.onChanged));

  return yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: options.credentialKey },
    methods,
    refreshMethodsAfterAuth: true,
    refreshMethodsOnCreate: false,
    timeoutMs: 15 * 60_000,
    authenticate,
    logout: logout.pipe(Effect.as("Signed out of OpenCode.")),
  });
});
