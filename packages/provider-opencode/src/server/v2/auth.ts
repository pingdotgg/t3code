import { Integration, type Form, type OpenCodeClient } from "@opencode/client/effect";
import {
  ProviderSetupError,
  type ProviderAuthInteraction,
  type ProviderAuthMethod,
  type ProviderAuthRespondInput,
  type ProviderAuthState,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type * as OpenCode2Server from "./OpenCode2Server.ts";

const MAX_AUTH_METHODS = 32;
const MAX_FORM_FIELDS = 16;
const MAX_INTERACTION_ID_LENGTH = 128;
const MAX_USER_CODE_LENGTH = 256;
const POLL_INTERVAL_MS = 1_500;
const DISCOVERY_TIMEOUT = "15 seconds";
const AUTH_RPC_TIMEOUT = "30 seconds";
const AUTH_DEFAULT_EXPIRES_MS = 10 * 60_000;

const isSetupError = Schema.is(ProviderSetupError);

const INTEGRATION_PRIORITY: ReadonlyArray<string> = [
  "opencode",
  "opencode-console",
  "opencode-go",
  "github-copilot",
  "copilot",
  "xai",
  "grok",
  "google",
  "google-vertex",
  "anthropic",
  "openai",
  "openrouter",
  "vercel",
  "ollama",
  "lmstudio",
];

function integrationRank(id: string): number {
  const normalized = id.toLowerCase();
  const exact = INTEGRATION_PRIORITY.indexOf(normalized);
  if (exact !== -1) return exact;
  if (normalized.startsWith("opencode")) return 0;
  return INTEGRATION_PRIORITY.length;
}

function isOpenCodeConsoleIntegration(id: string): boolean {
  const normalized = id.toLowerCase();
  return (
    normalized === "opencode" || normalized === "opencode-console" || normalized === "opencode-go"
  );
}

function validHttpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 16_384 || !/^https?:\/\//i.test(trimmed)) {
    return null;
  }
  const parsed = URL.parse(trimmed);
  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return null;
  }
  return trimmed;
}

function safeInteractionId(candidate: string, fallback: string): string {
  const trimmed = candidate.trim();
  if (trimmed.length > 0 && trimmed.length <= MAX_INTERACTION_ID_LENGTH) {
    return trimmed;
  }
  return fallback.slice(0, MAX_INTERACTION_ID_LENGTH);
}

function extractOAuthCode(raw: string): string {
  const trimmed = raw.trim();
  const parsed = URL.parse(trimmed);
  const fromQuery = parsed?.searchParams.get("code")?.trim();
  return fromQuery || trimmed;
}

function extractDeviceUserCode(
  url: string | null | undefined,
  instructions: string | null | undefined,
): string | null {
  if (url) {
    const parsed = URL.parse(url.trim());
    const fromQuery = parsed?.searchParams.get("user_code") ?? null;
    if (fromQuery && /^[A-Za-z0-9_-]{4,64}$/.test(fromQuery.trim())) {
      return fromQuery.trim();
    }
  }
  if (!instructions) return null;
  const labeled =
    /(?:enter(?:\s+the)?\s+code|verification\s+code|one-time\s+code|code)\s*[:#-]?\s*[`"']?([A-Z0-9]{3,}(?:-[A-Z0-9]{3,})+|[A-Z0-9]{6,16})[`"']?/i.exec(
      instructions,
    );
  if (labeled?.[1]) {
    const labeledCode = labeled[1].trim();
    return labeledCode.length <= MAX_USER_CODE_LENGTH ? labeledCode : null;
  }
  const dashed = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(instructions);
  if (dashed?.[1]) return dashed[1].trim();
  return null;
}

interface ResolvedIntegrationMethod {
  readonly methodId: string;
  readonly integration: Integration.Info;
  readonly method: Exclude<Integration.Method, { readonly type: "env" }>;
  readonly descriptor: ProviderAuthMethod;
}

function encodeMethodId(
  integrationId: string,
  method: Exclude<Integration.Method, { readonly type: "env" }>,
): string | null {
  const raw =
    method.type === "key" ? `key:${integrationId}` : `${method.type}:${integrationId}:${method.id}`;
  return raw === raw.trim() && raw.length > 0 && raw.length <= MAX_INTERACTION_ID_LENGTH
    ? raw
    : null;
}

function formatMethodLabel(
  integration: Integration.Info,
  method: Exclude<Integration.Method, { readonly type: "env" }>,
): { readonly name: string; readonly description: string | null } {
  const baseName = integration.name.trim() || integration.id;
  if (isOpenCodeConsoleIntegration(integration.id)) {
    if (method.type === "oauth") {
      return {
        name: "OpenCode Zen & Go",
        description: "Sign in with OpenCode Console (Zen & Go)",
      };
    }
    if (method.type === "key") {
      return {
        name: `${baseName} API key`,
        description: method.label?.trim() || "Connect with an OpenCode API key",
      };
    }
  }
  const detail = method.label?.trim() || null;
  if (method.type === "key") {
    return {
      name: `${baseName} API key`,
      description:
        detail && detail.toLowerCase() !== "api key" ? detail : `Use a ${baseName} API key`,
    };
  }
  if (detail && detail.toLowerCase() !== baseName.toLowerCase()) {
    return {
      name: `${baseName} (${detail})`,
      description: `Connect ${baseName} via ${detail}`,
    };
  }
  return {
    name: baseName,
    description: detail,
  };
}

/**
 * Exclude methods whose form fields cannot round-trip through T3's credentials interaction
 * (boolean, multiselect, external links, conditional fields, or required hidden fields without defaults).
 */
function isSupportedForm(fields: Form.Fields | undefined, includeApiKey: boolean): boolean {
  if (!fields || fields.length === 0) return true;
  let visibleCount = includeApiKey ? 1 : 0;
  for (const field of fields) {
    if (field.type === "external") return false;
    if ((field.when?.length ?? 0) > 0) return false;
    if (field.hidden === true) {
      if (field.required === true && field.default === undefined) return false;
      continue;
    }
    if (field.type !== "string" && field.type !== "number" && field.type !== "integer") {
      return false;
    }
    if (field.key === "key" && includeApiKey) continue;
    if (
      field.key !== field.key.trim() ||
      field.key.length === 0 ||
      field.key.length > MAX_INTERACTION_ID_LENGTH
    ) {
      return false;
    }
    visibleCount += 1;
    if (visibleCount > MAX_FORM_FIELDS) return false;
  }
  return true;
}

function isSupportedMethodForm(
  method: Exclude<Integration.Method, { readonly type: "env" }>,
): boolean {
  if (method.type === "command") return true;
  return isSupportedForm(method.form, method.type === "key");
}

function collectIntegrationMethods(
  integrations: ReadonlyArray<Integration.Info>,
): ReadonlyArray<ResolvedIntegrationMethod> {
  const sorted = integrations.toSorted((left, right) => {
    const rankDiff = integrationRank(left.id) - integrationRank(right.id);
    if (rankDiff !== 0) return rankDiff;
    return left.name.localeCompare(right.name);
  });

  const resolved: Array<ResolvedIntegrationMethod> = [];
  const seenIds = new Set<string>();

  for (const integration of sorted) {
    // Prefer OAuth methods before API key / external / command within each integration.
    const methods = integration.methods
      .filter(
        (method): method is Exclude<Integration.Method, { readonly type: "env" }> =>
          method.type !== "env" && isSupportedMethodForm(method),
      )
      .toSorted((left, right) => {
        const order = { oauth: 0, key: 1, external: 2, command: 3 } as const;
        return order[left.type] - order[right.type];
      });

    for (const method of methods) {
      if (resolved.length >= MAX_AUTH_METHODS) return resolved;
      const id = encodeMethodId(integration.id, method);
      if (id === null || seenIds.has(id)) continue;
      seenIds.add(id);
      const { name, description } = formatMethodLabel(integration, method);
      const connected = integration.connections.some(
        (connection) => connection.type === "credential",
      );
      resolved.push({
        methodId: id,
        integration,
        method,
        descriptor: {
          id,
          name,
          description: connected ? `${description ?? name} (connected)` : description,
          type: method.type === "key" ? "credentials" : "agent",
        },
      });
    }
  }

  return resolved;
}

function credentialFieldsFromForm(
  fields: Form.Fields | undefined,
  includeApiKey?: { readonly label: string },
): ReadonlyArray<{ readonly name: string; readonly label: string; readonly secret: boolean }> {
  const result: Array<{ readonly name: string; readonly label: string; readonly secret: boolean }> =
    [];
  if (includeApiKey) {
    result.push({ name: "key", label: includeApiKey.label, secret: true });
  }
  for (const field of fields ?? []) {
    if (result.length >= MAX_FORM_FIELDS) break;
    if (field.type === "external" || field.hidden === true) continue;
    if (field.type !== "string" && field.type !== "number" && field.type !== "integer") continue;
    if (field.key === "key" && includeApiKey) continue;
    if (
      field.key !== field.key.trim() ||
      field.key.length === 0 ||
      field.key.length > MAX_INTERACTION_ID_LENGTH
    ) {
      continue;
    }
    const label = (field.title ?? field.description ?? field.key).trim() || field.key;
    const secret =
      /key|token|secret|password/i.test(field.key) || /key|token|secret|password/i.test(label);
    result.push({ name: field.key, label, secret });
  }
  return result;
}

function buildFormAnswer(
  fields: Form.Fields | undefined,
  values: Readonly<Record<string, string>>,
):
  | { readonly _tag: "ok"; readonly answer: Form.Answer | undefined }
  | { readonly _tag: "error"; readonly detail: string } {
  if (!fields || fields.length === 0) return { _tag: "ok", answer: undefined };
  const answer: Record<string, string | number | boolean | ReadonlyArray<string>> = {};
  for (const field of fields) {
    if (field.type === "external") continue;
    if (field.hidden === true) {
      if (field.default !== undefined) {
        answer[field.key] = field.default;
      }
      continue;
    }
    const label = (field.title ?? field.description ?? field.key).trim() || field.key;
    const raw = values[field.key];
    const trimmed = raw?.trim() ?? "";
    if (trimmed.length === 0) {
      if (field.default !== undefined) {
        answer[field.key] = field.default;
      } else if (field.required === true) {
        return { _tag: "error", detail: `Enter ${label} to continue.` };
      }
      continue;
    }
    if (field.type === "number" || field.type === "integer") {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed) || (field.type === "integer" && !Number.isInteger(parsed))) {
        return {
          _tag: "error",
          detail:
            field.type === "integer"
              ? `${label} must be a whole number.`
              : `${label} must be a valid number.`,
        };
      }
      answer[field.key] = parsed;
    } else if (field.type === "string") {
      answer[field.key] = trimmed;
    }
  }
  return { _tag: "ok", answer: Object.keys(answer).length > 0 ? answer : undefined };
}

interface AuthSnapshot {
  readonly ownerSessionId: string | null;
  readonly state: ProviderAuthState;
}

function visibleSnapshot(snapshot: AuthSnapshot, ownerSessionId: string): ProviderAuthState {
  if (snapshot.ownerSessionId === null || snapshot.ownerSessionId === ownerSessionId) {
    return snapshot.state;
  }
  const busy =
    snapshot.state.phase === "starting" ||
    snapshot.state.phase === "waiting" ||
    snapshot.state.phase === "verifying";
  return {
    ...snapshot.state,
    flowId: null,
    authorizationUrl: null,
    interaction: null,
    expiresAt: null,
    message: busy ? "Sign-in is in progress in another client." : null,
  };
}

type PendingAwaiting =
  | { readonly kind: "code"; readonly deferred: Deferred.Deferred<string> }
  | {
      readonly kind: "credentials";
      readonly deferred: Deferred.Deferred<ProviderAuthRespondInput["response"]>;
    };

interface ActiveFlow {
  readonly id: string;
  readonly ownerSessionId: string;
  selectedMethodName: string | null;
  awaiting: PendingAwaiting | null;
  activeInteractionId: string | null;
  interactionExpiresAtMs: number | null;
  fiber: Fiber.Fiber<void> | undefined;
  cancelRemote: Effect.Effect<void> | undefined;
  completed: boolean;
}

export interface OpenCode2AuthSummary {
  readonly connectedCount: number;
  readonly labels: ReadonlyArray<string>;
  readonly canLogout: boolean;
}

export interface OpenCode2Auth {
  readonly controller: ProviderAuthController;
  readonly readAuthSummary: Effect.Effect<OpenCode2AuthSummary | null>;
}

export const makeOpenCode2Auth = Effect.fn("makeOpenCode2Auth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly credentialBinding: NonNullable<ProviderAuthController["credentialBinding"]>;
  readonly server: OpenCode2Server.OpenCode2Server["Service"];
  readonly directoryForConnection: (
    connection: OpenCode2Server.OpenCode2Connection,
  ) => string | undefined;
  readonly isEnabled: () => boolean;
  readonly isV2Ready: Effect.Effect<boolean>;
  readonly ensureV2Ready: (operation: string) => Effect.Effect<void, ProviderSetupError>;
  readonly onAuthChanged: Effect.Effect<void>;
}) {
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Scope.Scope;
  const gate = yield* Semaphore.make(1);

  let discoveredMethods: ReadonlyArray<ResolvedIntegrationMethod> = [];
  let hasDiscovered = false;
  let activeFlow: ActiveFlow | undefined;
  let operation: "idle" | "auth" | "stopping" | "closed" = "idle";
  const sessions = new Set<Scope.Closeable>();
  const stopOwnedSessions = Effect.suspend(() =>
    Effect.forEach(Array.from(sessions), (session) => Scope.close(session, Exit.void), {
      discard: true,
      concurrency: "unbounded",
    }),
  );

  const baseState = (patch: Partial<ProviderAuthState> = {}): ProviderAuthState => ({
    instanceId: options.instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    interaction: null,
    credentialOwner: options.credentialBinding.owner,
    ...(hasDiscovered ? { methods: discoveredMethods.map((entry) => entry.descriptor) } : {}),
    ...patch,
  });

  const snapshot = yield* SubscriptionRef.make<AuthSnapshot>({
    ownerSessionId: null,
    state: baseState(),
  });

  const setupError = (operationName: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation: operationName,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const locationOf = (connection: OpenCode2Server.OpenCode2Connection) => {
    const directory = options.directoryForConnection(connection);
    return directory === undefined ? undefined : { directory };
  };

  const publish = (ownerSessionId: string | null, next: ProviderAuthState) =>
    SubscriptionRef.set(snapshot, {
      ownerSessionId,
      state: {
        ...next,
        ...(hasDiscovered ? { methods: discoveredMethods.map((entry) => entry.descriptor) } : {}),
      },
    });

  const publishIfActive = (flow: ActiveFlow, patch: Partial<ProviderAuthState>) =>
    gate.withPermit(
      Effect.gen(function* () {
        if (activeFlow !== flow) return false;
        yield* publish(flow.ownerSessionId, baseState(patch));
        return true;
      }),
    );

  const publishActiveOrCancel = (flow: ActiveFlow, patch: Partial<ProviderAuthState>) =>
    publishIfActive(flow, patch).pipe(
      Effect.flatMap((published) =>
        published ? Effect.void : Effect.fail(setupError("start", "Sign-in was cancelled.")),
      ),
    );

  const withRpcTimeout = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    operationName: string,
    detail: string,
  ) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: AUTH_RPC_TIMEOUT,
        orElse: () => Effect.fail(setupError(operationName, detail)),
      }),
    );

  const recordDiscoveredIntegrations = Effect.fn("OpenCode2Auth.recordDiscoveredIntegrations")(
    function* (integrations: ReadonlyArray<Integration.Info>) {
      discoveredMethods = collectIntegrationMethods(integrations);
      hasDiscovered = true;
      yield* SubscriptionRef.update(snapshot, (current) => ({
        ...current,
        state: {
          ...current.state,
          methods: discoveredMethods.map((entry) => entry.descriptor),
        },
      }));
      return discoveredMethods;
    },
  );

  const discoverMethodsFromClient = Effect.fn("OpenCode2Auth.discoverMethodsFromClient")(function* (
    client: OpenCodeClient,
    location: { readonly directory: string } | undefined,
  ) {
    const listed = yield* client.integration.list(location ? { location } : undefined);
    return yield* recordDiscoveredIntegrations(listed.data);
  });

  const refreshMethods = Effect.gen(function* () {
    if (!(yield* options.isV2Ready)) return;
    yield* options.server
      .withConnection((connection) =>
        discoverMethodsFromClient(connection.client, locationOf(connection)),
      )
      .pipe(Effect.timeout(DISCOVERY_TIMEOUT), Effect.asVoid, Effect.ignore);
  });

  const readAuthSummary: Effect.Effect<OpenCode2AuthSummary | null> = Effect.gen(function* () {
    if (!(yield* options.isV2Ready)) return null;
    return yield* options.server
      .withConnection((connection) =>
        Effect.all(
          {
            credentials: connection.client.credential.list(),
            integrations: connection.client.integration
              .list(locationOf(connection) ? { location: locationOf(connection) } : undefined)
              .pipe(Effect.map((response) => response.data)),
          },
          { concurrency: "unbounded" },
        ).pipe(
          Effect.flatMap(({ credentials, integrations }) =>
            recordDiscoveredIntegrations(integrations).pipe(
              Effect.map(() => {
                const namesById = new Map(
                  integrations.map((entry) => [entry.id, entry.name.trim() || entry.id]),
                );
                const labels = new Set<string>();
                for (const entry of credentials) {
                  if (!entry.active) continue;
                  labels.add(namesById.get(entry.integrationID) ?? entry.integrationID);
                }
                for (const integration of integrations) {
                  if (
                    integration.connections.some(
                      (entry) =>
                        (entry.type === "credential" || entry.type === "env") && !entry.status,
                    )
                  ) {
                    labels.add(integration.name.trim() || integration.id);
                  }
                }
                return {
                  connectedCount: labels.size,
                  labels: [...labels],
                  canLogout: credentials.length > 0,
                } satisfies OpenCode2AuthSummary;
              }),
            ),
          ),
        ),
      )
      .pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed((): OpenCode2AuthSummary | null => null),
      );
  });

  const cancelRemoteAttempt = (flow: ActiveFlow) =>
    Effect.suspend(() => {
      const cancel = flow.cancelRemote;
      flow.cancelRemote = undefined;
      return cancel ? cancel.pipe(Effect.timeout("5 seconds"), Effect.ignore) : Effect.void;
    });

  const clearPendingInteraction = (flow: ActiveFlow) =>
    gate.withPermit(
      Effect.sync(() => {
        flow.awaiting = null;
        flow.activeInteractionId = null;
        flow.interactionExpiresAtMs = null;
      }),
    );

  const awaitCredentialsResponse = Effect.fn("OpenCode2Auth.awaitCredentialsResponse")(function* (
    flow: ActiveFlow,
    interactionId: string,
    expiresAtMs: number,
    integrationName: string,
    statePatch: Partial<ProviderAuthState>,
  ) {
    const deferred = yield* Deferred.make<ProviderAuthRespondInput["response"]>();
    const armed = yield* gate.withPermit(
      Effect.gen(function* () {
        if (activeFlow !== flow) return false;
        flow.awaiting = { kind: "credentials", deferred };
        flow.activeInteractionId = interactionId;
        flow.interactionExpiresAtMs = expiresAtMs;
        yield* publish(flow.ownerSessionId, baseState(statePatch));
        return true;
      }),
    );
    if (!armed) {
      return yield* setupError("start", "Sign-in was cancelled.");
    }
    const remainingMs = Math.max(0, expiresAtMs - (yield* Clock.currentTimeMillis));
    const responseOption = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(Duration.millis(remainingMs)),
      Effect.ensuring(clearPendingInteraction(flow)),
    );
    if (Option.isNone(responseOption)) {
      return yield* setupError("start", `${integrationName} sign-in expired. Try again.`);
    }
    return responseOption.value;
  });

  const awaitOAuthCodeResponse = Effect.fn("OpenCode2Auth.awaitOAuthCodeResponse")(function* (
    flow: ActiveFlow,
    interactionId: string,
    expiresAtMs: number,
    integrationName: string,
    statePatch: Partial<ProviderAuthState>,
  ) {
    const deferred = yield* Deferred.make<string>();
    const armed = yield* gate.withPermit(
      Effect.gen(function* () {
        if (activeFlow !== flow) return false;
        flow.awaiting = { kind: "code", deferred };
        flow.activeInteractionId = interactionId;
        flow.interactionExpiresAtMs = expiresAtMs;
        yield* publish(flow.ownerSessionId, baseState(statePatch));
        return true;
      }),
    );
    if (!armed) {
      return yield* setupError("start", "Sign-in was cancelled.");
    }
    const remainingMs = Math.max(0, expiresAtMs - (yield* Clock.currentTimeMillis));
    const codeOption = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(Duration.millis(remainingMs)),
      Effect.ensuring(clearPendingInteraction(flow)),
    );
    if (Option.isNone(codeOption)) {
      yield* cancelRemoteAttempt(flow);
      return yield* setupError("start", `${integrationName} sign-in expired. Try again.`);
    }
    return codeOption.value;
  });

  const runFlow = Effect.fn("OpenCode2Auth.runFlow")(function* (
    flow: ActiveFlow,
    selected: ResolvedIntegrationMethod,
  ) {
    const { integration, method } = selected;
    const integrationID = integration.id;
    const integrationName = integration.name.trim() || integration.id;

    const finishSuccess = Effect.fn("OpenCode2Auth.finishSuccess")(function* (
      client: OpenCodeClient,
      location: { readonly directory: string } | undefined,
    ) {
      yield* discoverMethodsFromClient(client, location).pipe(
        Effect.timeout(DISCOVERY_TIMEOUT),
        Effect.ignore,
      );
      // Release credential-change ownership before publishing succeeded so callers reacting to
      // success can immediately open sessions through `withAccess`.
      const published = yield* gate.withPermit(
        Effect.gen(function* () {
          if (activeFlow !== flow) return false;
          activeFlow = undefined;
          operation = "idle";
          flow.completed = true;
          yield* publish(
            flow.ownerSessionId,
            baseState({
              phase: "succeeded",
              flowId: flow.id,
              message: `Connected to ${integrationName}.`,
            }),
          );
          return true;
        }),
      );
      if (published) {
        yield* options.onAuthChanged.pipe(Effect.timeout(DISCOVERY_TIMEOUT), Effect.ignore);
      }
    });

    const parseFormOrFail = (
      fields: Form.Fields | undefined,
      values: Readonly<Record<string, string>>,
    ) => {
      const built = buildFormAnswer(fields, values);
      if (built._tag === "error") {
        return Effect.fail(setupError("respond", built.detail));
      }
      return Effect.succeed(built.answer);
    };

    yield* options.server.withConnection((connection) =>
      Effect.gen(function* () {
        const { client } = connection;
        const location = locationOf(connection);

        if (method.type === "key") {
          const fields = credentialFieldsFromForm(method.form, {
            label: method.label?.trim() || `${integrationName} API key`,
          });
          const interactionId = safeInteractionId(`key-${flow.id}`, flow.id);
          const expiresAtMs = (yield* Clock.currentTimeMillis) + AUTH_DEFAULT_EXPIRES_MS;
          const response = yield* awaitCredentialsResponse(
            flow,
            interactionId,
            expiresAtMs,
            integrationName,
            {
              phase: "waiting",
              flowId: flow.id,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)),
              message: `Enter your ${integrationName} credentials.`,
              interaction: {
                type: "credentials",
                id: interactionId,
                fields,
              },
            },
          );
          if (response.type !== "credentials") {
            return yield* setupError("respond", "Expected credentials input.");
          }
          const key = (response.values.key ?? "").trim();
          if (key.length === 0) {
            return yield* setupError("respond", `Enter your ${integrationName} API key.`);
          }
          const answer = yield* parseFormOrFail(method.form, response.values);
          yield* publishActiveOrCancel(flow, {
            phase: "verifying",
            flowId: flow.id,
            message: `Connecting to ${integrationName}…`,
          });
          yield* withRpcTimeout(
            client.integration.connect.key({
              integrationID,
              key,
              ...(answer ? { answer } : {}),
              ...(location ? { location } : {}),
            }),
            "start",
            `Timed out connecting to ${integrationName}. Try again.`,
          );
          yield* finishSuccess(client, location);
          return;
        }

        if (method.type === "external") {
          let answer: Form.Answer | undefined;
          const fields = credentialFieldsFromForm(method.form);
          if (fields.length > 0) {
            const interactionId = safeInteractionId(`external-${flow.id}`, flow.id);
            const expiresAtMs = (yield* Clock.currentTimeMillis) + AUTH_DEFAULT_EXPIRES_MS;
            const response = yield* awaitCredentialsResponse(
              flow,
              interactionId,
              expiresAtMs,
              integrationName,
              {
                phase: "waiting",
                flowId: flow.id,
                expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)),
                message: `Configure ${integrationName} connection.`,
                interaction: {
                  type: "credentials",
                  id: interactionId,
                  fields,
                },
              },
            );
            if (response.type !== "credentials") {
              return yield* setupError("respond", "Expected form values.");
            }
            answer = yield* parseFormOrFail(method.form, response.values);
          } else {
            answer = yield* parseFormOrFail(method.form, {});
          }
          yield* publishActiveOrCancel(flow, {
            phase: "verifying",
            flowId: flow.id,
            message: `Connecting to ${integrationName}…`,
          });
          yield* withRpcTimeout(
            client.integration.connect.external({
              integrationID,
              methodID: method.id,
              ...(answer ? { answer } : {}),
              ...(location ? { location } : {}),
            }),
            "start",
            `Timed out connecting to ${integrationName}. Try again.`,
          );
          yield* finishSuccess(client, location);
          return;
        }

        if (method.type === "command") {
          const started = yield* withRpcTimeout(
            client.integration.command.connect({
              integrationID,
              methodID: method.id,
              ...(location ? { location } : {}),
            }),
            "start",
            `Timed out starting ${integrationName} sign-in. Try again.`,
          );
          const attemptID = started.data.attemptID;
          flow.cancelRemote = client.integration.command
            .cancel({
              integrationID,
              attemptID,
              ...(location ? { location } : {}),
            })
            .pipe(Effect.ignore);
          const nowMs = yield* Clock.currentTimeMillis;
          const expiresAtMs =
            started.data.time.expires > nowMs
              ? started.data.time.expires
              : nowMs + AUTH_DEFAULT_EXPIRES_MS;
          const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs));
          yield* publishActiveOrCancel(flow, {
            phase: "waiting",
            flowId: flow.id,
            expiresAt,
            message: `Completing ${integrationName} sign-in…`,
          });
          while (true) {
            const remainingMs = Math.max(0, expiresAtMs - (yield* Clock.currentTimeMillis));
            const statusOption = yield* client.integration.command
              .status({
                integrationID,
                attemptID,
                ...(location ? { location } : {}),
              })
              .pipe(Effect.timeoutOption(Duration.millis(remainingMs)));
            if (Option.isNone(statusOption)) {
              yield* cancelRemoteAttempt(flow);
              return yield* setupError("start", `${integrationName} sign-in expired. Try again.`);
            }
            const status = statusOption.value;
            if (status.data.status === "complete") {
              flow.cancelRemote = undefined;
              yield* finishSuccess(client, location);
              return;
            }
            if (status.data.status === "failed") {
              flow.cancelRemote = undefined;
              return yield* setupError(
                "start",
                status.data.message || `${integrationName} sign-in failed.`,
              );
            }
            if (status.data.status === "expired") {
              flow.cancelRemote = undefined;
              return yield* setupError("start", `${integrationName} sign-in expired. Try again.`);
            }
            if (status.data.message?.trim()) {
              yield* publishActiveOrCancel(flow, {
                phase: "waiting",
                flowId: flow.id,
                expiresAt,
                message: status.data.message.trim(),
              });
            }
            const remainingAfterPollMs = expiresAtMs - (yield* Clock.currentTimeMillis);
            if (remainingAfterPollMs <= 0) {
              yield* cancelRemoteAttempt(flow);
              return yield* setupError("start", `${integrationName} sign-in expired. Try again.`);
            }
            yield* Effect.sleep(Duration.millis(Math.min(POLL_INTERVAL_MS, remainingAfterPollMs)));
          }
        }

        // OAuth method (auto/device-code polling or code-paste).
        let answer: Form.Answer | undefined;
        const fields = credentialFieldsFromForm(method.form);
        if (fields.length > 0) {
          const interactionId = safeInteractionId(`oauth-form-${flow.id}`, flow.id);
          const expiresAtMs = (yield* Clock.currentTimeMillis) + AUTH_DEFAULT_EXPIRES_MS;
          const response = yield* awaitCredentialsResponse(
            flow,
            interactionId,
            expiresAtMs,
            integrationName,
            {
              phase: "waiting",
              flowId: flow.id,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)),
              message: `Configure ${integrationName} sign-in.`,
              interaction: {
                type: "credentials",
                id: interactionId,
                fields,
              },
            },
          );
          if (response.type !== "credentials") {
            return yield* setupError("respond", "Expected form values.");
          }
          answer = yield* parseFormOrFail(method.form, response.values);
        } else {
          answer = yield* parseFormOrFail(method.form, {});
        }

        const started = yield* withRpcTimeout(
          client.integration.oauth.connect({
            integrationID,
            methodID: method.id,
            ...(answer ? { answer } : {}),
            ...(location ? { location } : {}),
          }),
          "start",
          `Timed out starting ${integrationName} sign-in. Try again.`,
        );
        const attempt = started.data;
        const attemptID = attempt.attemptID;
        flow.cancelRemote = client.integration.oauth
          .cancel({
            integrationID,
            attemptID,
            ...(location ? { location } : {}),
          })
          .pipe(Effect.ignore);

        const nowMs = yield* Clock.currentTimeMillis;
        const expiresAtMs =
          attempt.time.expires > nowMs ? attempt.time.expires : nowMs + AUTH_DEFAULT_EXPIRES_MS;
        const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs));
        const authUrl = validHttpUrl(attempt.url);
        const instructions =
          attempt.instructions.trim() || `Complete ${integrationName} sign-in in your browser.`;
        const interactionId = safeInteractionId(attemptID, `oauth-${flow.id}`);

        if (attempt.mode === "code") {
          const interaction: ProviderAuthInteraction = {
            type: "credentials",
            id: interactionId,
            fields: [{ name: "code", label: "Authorization code", secret: true }],
          };
          const code = yield* awaitOAuthCodeResponse(
            flow,
            interactionId,
            expiresAtMs,
            integrationName,
            {
              phase: "waiting",
              flowId: flow.id,
              authorizationUrl: authUrl,
              expiresAt,
              message: instructions,
              interaction,
            },
          );
          yield* publishActiveOrCancel(flow, {
            phase: "verifying",
            flowId: flow.id,
            message: `Verifying ${integrationName} sign-in…`,
          });
          yield* withRpcTimeout(
            client.integration.oauth.complete({
              integrationID,
              attemptID,
              code,
              ...(location ? { location } : {}),
            }),
            "start",
            `Timed out verifying ${integrationName} sign-in. Try again.`,
          );
          flow.cancelRemote = undefined;
          yield* finishSuccess(client, location);
          return;
        }

        // Auto / device code polling flow.
        if (authUrl === null) {
          yield* cancelRemoteAttempt(flow);
          return yield* setupError(
            "start",
            `${integrationName} did not return a valid sign-in URL. Try again.`,
          );
        }
        const userCode = extractDeviceUserCode(authUrl, instructions);
        const interaction: ProviderAuthInteraction = userCode
          ? {
              type: "deviceCode",
              id: interactionId,
              url: authUrl,
              userCode,
            }
          : {
              type: "browser",
              id: interactionId,
              url: authUrl,
              requiresConsent: false,
            };
        yield* publishActiveOrCancel(flow, {
          phase: "waiting",
          flowId: flow.id,
          authorizationUrl: authUrl,
          expiresAt,
          message: instructions,
          interaction,
        });

        while (true) {
          const remainingMs = Math.max(0, expiresAtMs - (yield* Clock.currentTimeMillis));
          const statusOption = yield* client.integration.oauth
            .status({
              integrationID,
              attemptID,
              ...(location ? { location } : {}),
            })
            .pipe(Effect.timeoutOption(Duration.millis(remainingMs)));
          if (Option.isNone(statusOption)) {
            yield* cancelRemoteAttempt(flow);
            return yield* setupError("start", `${integrationName} sign-in expired. Try again.`);
          }
          const status = statusOption.value;
          if (status.data.status === "complete") {
            flow.cancelRemote = undefined;
            yield* finishSuccess(client, location);
            return;
          }
          if (status.data.status === "failed") {
            flow.cancelRemote = undefined;
            return yield* setupError(
              "start",
              status.data.message || `${integrationName} sign-in failed.`,
            );
          }
          if (status.data.status === "expired") {
            flow.cancelRemote = undefined;
            return yield* setupError("start", `${integrationName} sign-in expired. Try again.`);
          }
          const remainingAfterPollMs = expiresAtMs - (yield* Clock.currentTimeMillis);
          if (remainingAfterPollMs <= 0) {
            yield* cancelRemoteAttempt(flow);
            return yield* setupError("start", `${integrationName} sign-in expired. Try again.`);
          }
          yield* Effect.sleep(Duration.millis(Math.min(POLL_INTERVAL_MS, remainingAfterPollMs)));
        }
      }),
    );
  });

  const stopFlow = Effect.fn("OpenCode2Auth.stopFlow")(function* (flow: ActiveFlow) {
    if (flow.fiber) {
      yield* Fiber.interrupt(flow.fiber).pipe(Effect.ignore);
    }
    yield* cancelRemoteAttempt(flow);
  }, Effect.uninterruptible);

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const flow = yield* gate.withPermit(
        Effect.sync(() => {
          operation = "closed";
          const current = activeFlow;
          activeFlow = undefined;
          return current;
        }),
      );
      if (flow) {
        yield* stopFlow(flow);
      }
    }),
  );

  const controller: ProviderAuthController = {
    credentialBinding: options.credentialBinding,
    isChangingCredentials: Effect.sync(() => operation === "auth" || operation === "stopping"),
    invalidate: gate.withPermit(
      Effect.gen(function* () {
        if (operation !== "idle") return;
        yield* stopOwnedSessions;
        yield* publish(
          null,
          baseState({
            phase: "idle",
            message: "This provider's shared sign-in changed.",
          }),
        );
      }),
    ),
    withAccess: (task) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const parent = yield* Scope.Scope;
          const child = yield* gate.withPermit(
            Effect.gen(function* () {
              if (operation !== "idle") {
                return yield* setupError(
                  "session",
                  "Provider sign-in is changing. Try again after it finishes.",
                );
              }
              const child = yield* Scope.make();
              sessions.add(child);
              yield* Scope.addFinalizer(
                child,
                Effect.sync(() => {
                  sessions.delete(child);
                }),
              );
              yield* Scope.addFinalizer(parent, Scope.close(child, Exit.void));
              return child;
            }),
          );
          const fiber = yield* restore(task).pipe(
            Effect.provideService(Scope.Scope, child),
            Effect.forkIn(child),
          );
          return yield* restore(Fiber.await(fiber)).pipe(
            Effect.flatten,
            Effect.onExit((result) =>
              Exit.isFailure(result) ? Scope.close(child, Exit.void) : Effect.void,
            ),
          );
        }),
      ),
    refreshMethods,
    start: Effect.fn("OpenCode2Auth.start")(function* (
      ownerSessionId,
      stopSessions = Effect.void,
      requestedMethodId,
    ) {
      return yield* gate.withPermit(
        Effect.gen(function* () {
          if (operation === "auth" && activeFlow?.ownerSessionId === ownerSessionId) {
            return visibleSnapshot(yield* SubscriptionRef.get(snapshot), ownerSessionId);
          }
          if (operation !== "idle") {
            return yield* setupError(
              "start",
              operation === "stopping"
                ? "Sign-out or cancellation is in progress. Try again after it finishes."
                : "Sign-in is already in progress in another client.",
            );
          }
          if (!options.isEnabled()) {
            return yield* setupError("start", "Enable OpenCode before signing in.");
          }

          const cachedSelected =
            hasDiscovered && discoveredMethods.length > 0
              ? ((requestedMethodId
                  ? discoveredMethods.find((entry) => entry.methodId === requestedMethodId)
                  : discoveredMethods[0]) ?? null)
              : null;

          const flowId = yield* random
            .uuidV4()
            .pipe(
              Effect.mapError(() => setupError("start", "Could not start sign-in. Try again.")),
            );
          const flow: ActiveFlow = {
            id: flowId,
            ownerSessionId,
            selectedMethodName: cachedSelected?.descriptor.name ?? null,
            awaiting: null,
            activeInteractionId: null,
            interactionExpiresAtMs: null,
            fiber: undefined,
            cancelRemote: undefined,
            completed: false,
          };
          activeFlow = flow;
          operation = "auth";

          const startingState = baseState({
            phase: "starting",
            flowId,
            message: cachedSelected
              ? `Starting ${cachedSelected.descriptor.name}…`
              : "Starting OpenCode sign-in…",
          });
          yield* publish(ownerSessionId, startingState);

          const work = Effect.gen(function* () {
            yield* options.ensureV2Ready("start");
            const methods =
              hasDiscovered && discoveredMethods.length > 0
                ? discoveredMethods
                : yield* options.server
                    .withConnection((connection) =>
                      discoverMethodsFromClient(connection.client, locationOf(connection)),
                    )
                    .pipe(
                      Effect.timeout(DISCOVERY_TIMEOUT),
                      Effect.mapError((cause) =>
                        setupError(
                          "start",
                          "Could not connect to OpenCode to load sign-in methods. Make sure OpenCode 2 is installed and running.",
                          cause,
                        ),
                      ),
                    );
            const selected =
              (requestedMethodId
                ? methods.find((entry) => entry.methodId === requestedMethodId)
                : methods[0]) ?? null;
            if (selected === null) {
              return yield* setupError(
                "start",
                requestedMethodId
                  ? "That OpenCode sign-in method is no longer available. Refresh and try again."
                  : "No OpenCode sign-in methods were reported by the server.",
              );
            }
            flow.selectedMethodName = selected.descriptor.name;
            yield* stopSessions.pipe(Effect.ensuring(stopOwnedSessions));
            yield* runFlow(flow, selected);
          }).pipe(
            Effect.onExit((exit) =>
              Exit.isFailure(exit)
                ? Effect.gen(function* () {
                    const shouldFinish = yield* gate.withPermit(
                      Effect.sync(() => {
                        if (activeFlow !== flow) return false;
                        operation = "stopping";
                        return true;
                      }),
                    );
                    if (!shouldFinish) return;
                    // Cancel any remote attempt before releasing credential ownership.
                    yield* cancelRemoteAttempt(flow);
                    const cancelled = Cause.hasInterruptsOnly(exit.cause);
                    const error = Cause.findErrorOption(exit.cause);
                    const detail = cancelled
                      ? "Sign-in cancelled."
                      : Option.isSome(error) && isSetupError(error.value)
                        ? error.value.detail
                        : flow.selectedMethodName
                          ? `Could not complete ${flow.selectedMethodName}. Try again.`
                          : "Could not complete OpenCode sign-in. Try again.";
                    yield* gate.withPermit(
                      Effect.gen(function* () {
                        if (activeFlow !== flow) return;
                        activeFlow = undefined;
                        operation = "idle";
                        yield* publish(
                          ownerSessionId,
                          baseState({
                            phase: cancelled ? "cancelled" : "failed",
                            flowId,
                            message: detail,
                          }),
                        );
                      }),
                    );
                  })
                : gate.withPermit(
                    Effect.sync(() => {
                      if (!flow.completed && activeFlow === flow) {
                        activeFlow = undefined;
                        operation = "idle";
                      }
                    }),
                  ),
            ),
            Effect.ignoreCause,
          );
          flow.fiber = yield* Effect.forkIn(Effect.interruptible(work), scope);
          return startingState;
        }).pipe(Effect.uninterruptible),
      );
    }),

    respond: Effect.fn("OpenCode2Auth.respond")(function* (ownerSessionId, input) {
      return yield* gate.withPermit(
        Effect.gen(function* () {
          const flow = activeFlow;
          if (!flow || flow.id !== input.flowId || flow.ownerSessionId !== ownerSessionId) {
            return yield* setupError("respond", "This sign-in flow is no longer active.");
          }
          if (
            flow.interactionExpiresAtMs !== null &&
            (yield* Clock.currentTimeMillis) >= flow.interactionExpiresAtMs
          ) {
            return yield* setupError("respond", "This sign-in step has expired. Try again.");
          }
          if (
            flow.activeInteractionId === null ||
            input.interactionId !== flow.activeInteractionId ||
            flow.awaiting === null
          ) {
            return yield* setupError("respond", "This sign-in step is no longer active.");
          }
          if (input.response.type !== "credentials") {
            return yield* setupError("respond", "Expected credentials input.");
          }
          if (flow.awaiting.kind === "code") {
            const code = extractOAuthCode(input.response.values.code ?? "");
            if (!code) {
              return yield* setupError("respond", "Enter the authorization code to continue.");
            }
            const accepted = yield* Deferred.succeed(flow.awaiting.deferred, code);
            if (!accepted) {
              return yield* setupError("respond", "This sign-in step was already submitted.");
            }
          } else {
            const accepted = yield* Deferred.succeed(flow.awaiting.deferred, input.response);
            if (!accepted) {
              return yield* setupError("respond", "This sign-in step was already submitted.");
            }
          }
          flow.awaiting = null;
          flow.activeInteractionId = null;
          flow.interactionExpiresAtMs = null;
          return visibleSnapshot(yield* SubscriptionRef.get(snapshot), ownerSessionId);
        }),
      );
    }),

    complete: Effect.fn("OpenCode2Auth.complete")(function* (ownerSessionId, input) {
      return yield* gate.withPermit(
        Effect.gen(function* () {
          const flow = activeFlow;
          if (!flow || flow.id !== input.flowId || flow.ownerSessionId !== ownerSessionId) {
            return yield* setupError("complete", "This sign-in flow is no longer active.");
          }
          if (
            flow.interactionExpiresAtMs !== null &&
            (yield* Clock.currentTimeMillis) >= flow.interactionExpiresAtMs
          ) {
            return yield* setupError("complete", "This sign-in step has expired. Try again.");
          }
          if (flow.awaiting?.kind !== "code") {
            return yield* setupError(
              "complete",
              "This sign-in completes automatically in your browser.",
            );
          }
          const code = extractOAuthCode(input.callbackUrl);
          if (!code) {
            return yield* setupError("complete", "Enter the authorization code to continue.");
          }
          const accepted = yield* Deferred.succeed(flow.awaiting.deferred, code);
          if (!accepted) {
            return yield* setupError("complete", "This sign-in step was already submitted.");
          }
          flow.awaiting = null;
          flow.activeInteractionId = null;
          flow.interactionExpiresAtMs = null;
          return visibleSnapshot(yield* SubscriptionRef.get(snapshot), ownerSessionId);
        }),
      );
    }),

    cancel: Effect.fn("OpenCode2Auth.cancel")(function* (ownerSessionId, flowId) {
      const flow = yield* gate.withPermit(
        Effect.sync(() => {
          const current = activeFlow;
          if (!current || current.id !== flowId || current.ownerSessionId !== ownerSessionId) {
            return null;
          }
          activeFlow = undefined;
          operation = "stopping";
          return current;
        }),
      );
      if (flow === null) {
        return visibleSnapshot(yield* SubscriptionRef.get(snapshot), ownerSessionId);
      }
      return yield* stopFlow(flow).pipe(
        Effect.ensuring(
          gate.withPermit(
            Effect.gen(function* () {
              if (operation !== "stopping") return;
              operation = "idle";
              yield* publish(
                ownerSessionId,
                baseState({
                  phase: "cancelled",
                  flowId,
                  message: "Sign-in cancelled.",
                }),
              );
            }),
          ),
        ),
        Effect.andThen(
          SubscriptionRef.get(snapshot).pipe(
            Effect.map((current) => visibleSnapshot(current, ownerSessionId)),
          ),
        ),
      );
    }, Effect.uninterruptible),

    logout: Effect.fn("OpenCode2Auth.logout")(function* (stopSessions) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const flow = yield* gate.withPermit(
            Effect.gen(function* () {
              if (operation === "stopping") {
                return yield* setupError("logout", "Sign-out is already in progress.");
              }
              if (operation === "closed") {
                return yield* setupError("logout", "This provider is no longer available.");
              }
              operation = "stopping";
              const current = activeFlow;
              activeFlow = undefined;
              return current;
            }),
          );

          if (flow) {
            yield* stopFlow(flow);
          }

          const result = yield* restore(
            Effect.gen(function* () {
              yield* options.ensureV2Ready("logout");
              yield* stopSessions.pipe(Effect.ensuring(stopOwnedSessions));
              const connected = yield* Deferred.make<void>();
              const runLogout = options.server.withConnection((connection) =>
                Deferred.succeed(connected, undefined).pipe(
                  Effect.andThen(
                    Effect.gen(function* () {
                      const credentials = yield* connection.client.credential
                        .list()
                        .pipe(Effect.timeout(DISCOVERY_TIMEOUT));
                      let removedCount = 0;
                      const failures: Array<unknown> = [];
                      for (const entry of credentials) {
                        const outcome = yield* Effect.exit(
                          connection.client.credential
                            .remove({ credentialID: entry.id })
                            .pipe(Effect.timeout(DISCOVERY_TIMEOUT)),
                        );
                        if (Exit.isSuccess(outcome)) {
                          removedCount += 1;
                        } else {
                          if (Cause.hasInterrupts(outcome.cause)) {
                            return yield* Effect.failCause(outcome.cause);
                          }
                          failures.push(Cause.squash(outcome.cause));
                        }
                      }
                      yield* discoverMethodsFromClient(
                        connection.client,
                        locationOf(connection),
                      ).pipe(Effect.timeout(DISCOVERY_TIMEOUT), Effect.ignore);
                      return { total: credentials.length, removedCount, failures };
                    }),
                  ),
                ),
              );
              return yield* Effect.raceFirst(
                runLogout,
                Deferred.await(connected).pipe(
                  Effect.timeoutOption(DISCOVERY_TIMEOUT),
                  Effect.flatMap((entered) =>
                    Option.isSome(entered)
                      ? Effect.never
                      : Effect.fail(
                          setupError(
                            "logout",
                            "Timed out connecting to OpenCode to remove credentials.",
                          ),
                        ),
                  ),
                ),
              ).pipe(
                Effect.mapError((cause) =>
                  isSetupError(cause)
                    ? cause
                    : setupError("logout", "Could not remove OpenCode credentials.", cause),
                ),
              );
            }),
          ).pipe(Effect.exit);

          if (Exit.isFailure(result)) {
            const cancelled = Cause.hasInterruptsOnly(result.cause);
            const error = Cause.findErrorOption(result.cause);
            const detail = cancelled
              ? "Sign-out cancelled."
              : Option.isSome(error) && isSetupError(error.value)
                ? error.value.detail
                : "Could not remove OpenCode credentials.";
            yield* gate.withPermit(
              Effect.gen(function* () {
                if (operation === "stopping") operation = "idle";
                yield* publish(
                  null,
                  baseState({
                    phase: cancelled ? "cancelled" : "failed",
                    message: detail,
                  }),
                );
              }),
            );
            yield* Effect.forkIn(options.onAuthChanged.pipe(Effect.ignore), scope);
            return yield* Effect.failCause(result.cause);
          }

          const { total, removedCount, failures } = result.value;
          if (failures.length > 0) {
            const detail =
              removedCount > 0
                ? `Removed ${removedCount} of ${total} OpenCode credentials, but ${failures.length} could not be removed. Try signing out again.`
                : "Could not remove OpenCode credentials. Try signing out again.";
            yield* gate.withPermit(
              Effect.gen(function* () {
                if (operation === "stopping") operation = "idle";
                yield* publish(
                  null,
                  baseState({
                    phase: "failed",
                    message: detail,
                  }),
                );
              }),
            );
            yield* Effect.forkIn(options.onAuthChanged.pipe(Effect.ignore), scope);
            return yield* setupError("logout", detail, failures[0]);
          }

          const next = baseState({
            phase: "idle",
            message: null,
          });
          yield* gate.withPermit(
            Effect.gen(function* () {
              if (operation === "stopping") operation = "idle";
              yield* publish(null, next);
            }),
          );
          yield* Effect.forkIn(options.onAuthChanged.pipe(Effect.ignore), scope);
          return next;
        }).pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
              ? gate.withPermit(
                  Effect.sync(() => {
                    if (operation === "stopping") operation = "idle";
                  }),
                )
              : Effect.void,
          ),
        ),
      );
    }),

    subscribe: (ownerSessionId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          if (!hasDiscovered && (yield* options.isV2Ready)) {
            yield* Effect.forkIn(refreshMethods, scope);
          }
          return SubscriptionRef.changes(snapshot).pipe(
            Stream.map((entry) => visibleSnapshot(entry, ownerSessionId)),
          );
        }),
      ),
  };

  return {
    controller,
    readAuthSummary,
  } satisfies OpenCode2Auth;
});
