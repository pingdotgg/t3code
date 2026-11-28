import {
  EnvironmentId,
  IsoDateTime,
  RunId,
  TeamId,
  TeamMemberId,
  ThreadId,
  TeamGitHubRemoteLeaseIssueResponse,
  TeamGitHubRemoteLeaseRevokeRequest,
  TeamProviderLeaseResponse,
  TeamRunnerScheduledTurnPrepareRequest,
  TeamScheduledTaskMcpAccessLevel,
  TeamThreadSnoozeState,
  TeamViewId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Clock from "effect/Clock";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type * as PeerLinks from "../peer/PeerLinks.ts";
import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { RunnerProviderBundle } from "./RunnerProviderCatalog.ts";

export const RUNNER_BINDING_PATH = "/api/team/runner/binding";
const storageKey = "team-scheduled-runner-binding";
const locks = new WeakMap<ServerSecretStore.ServerSecretStore["Service"], Semaphore.Semaphore>();
function withBindingLock(store: ServerSecretStore.ServerSecretStore["Service"]) {
  let lock = locks.get(store);
  if (!lock) {
    lock = Semaphore.makeUnsafe(1);
    locks.set(store, lock);
  }
  return lock.withPermits(1);
}

const binding = Schema.Struct({
  teamId: TeamId,
  environmentId: EnvironmentId,
  teamServerUrl: Schema.String.check(
    Schema.makeFilter((text) => {
      const url = URL.parse(text);
      return (
        url !== null &&
        (url.protocol === "https:" || url.protocol === "http:") &&
        url.origin === text
      );
    }),
  ),
  runnerSecret: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/)),
});

export const clearRunnerBindingForSession = Effect.fn("RunnerBinding.clearForSession")(
  function* (store: ServerSecretStore.ServerSecretStore["Service"], sessionId: string) {
    const current = yield* readRunnerBinding(store);
    if (Option.isSome(current) && current.value.peerSessionId === sessionId) {
      yield* store.remove(storageKey);
    }
  },
  (effect, store) => withBindingLock(store)(effect),
);
export const clearRunnerBindingExceptSession = Effect.fn("RunnerBinding.clearExceptSession")(
  function* (store: ServerSecretStore.ServerSecretStore["Service"], sessionId: string) {
    const current = yield* readRunnerBinding(store);
    if (Option.isSome(current) && current.value.peerSessionId !== sessionId) {
      yield* store.remove(storageKey);
    }
  },
  (effect, store) => withBindingLock(store)(effect),
);
const storedBinding = Schema.Struct({ ...binding.fields, peerSessionId: Schema.String });
const storedBindingJson = Schema.fromJsonString(storedBinding);
export type RunnerBinding = typeof binding.Type;
const request = Schema.Struct({
  teamId: TeamId,
  environmentId: EnvironmentId,
  binding: Schema.NullOr(binding),
});
export const decodeBindingRequest = Schema.decodeUnknownOption(Schema.fromJsonString(request));
const requestJson = Schema.fromJsonString(request);
type BindingRequest = typeof request.Type;

export const readRunnerBinding = Effect.fn("RunnerBinding.read")(function* (
  store: ServerSecretStore.ServerSecretStore["Service"],
) {
  const bytes = yield* store.get(storageKey);
  if (Option.isNone(bytes)) return Option.none<typeof storedBinding.Type>();
  return Schema.decodeOption(storedBindingJson)(new TextDecoder().decode(bytes.value));
});

export const writeRunnerBinding = Effect.fn("RunnerBinding.write")(
  function* (
    store: ServerSecretStore.ServerSecretStore["Service"],
    input: BindingRequest,
    peerSessionId: string,
    previousSessionActive?: (sessionId: string) => Effect.Effect<boolean>,
  ) {
    const current = yield* readRunnerBinding(store);
    if (
      Option.isSome(current) &&
      (current.value.peerSessionId !== peerSessionId || current.value.teamId !== input.teamId) &&
      (input.binding === null ||
        previousSessionActive === undefined ||
        (yield* previousSessionActive(current.value.peerSessionId)))
    ) {
      return false;
    }
    if (input.binding === null) {
      yield* store.remove(storageKey);
    } else {
      if (
        input.binding.teamId !== input.teamId ||
        input.binding.environmentId !== input.environmentId
      )
        return false;
      yield* store.set(
        storageKey,
        new TextEncoder().encode(
          yield* Schema.encodeEffect(storedBindingJson)({ ...input.binding, peerSessionId }),
        ),
      );
    }
    return true;
  },
  (effect, store) => withBindingLock(store)(effect),
);

export const sendRunnerBinding = Effect.fn("RunnerBinding.send")(function* (
  links: PeerLinks.PeerLinks["Service"],
  client: HttpClient.HttpClient,
  input: BindingRequest,
) {
  const peer = yield* links.resolve(input.environmentId);
  if (peer.link.access !== "full-access") return false;
  const response = yield* client
    .execute(
      HttpClientRequest.post(`${peer.url.replace(/\/+$/, "")}${RUNNER_BINDING_PATH}`).pipe(
        HttpClientRequest.bearerToken(peer.token),
        HttpClientRequest.bodyText(
          yield* Schema.encodeEffect(requestJson)(input),
          "application/json",
        ),
      ),
    )
    .pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.timeout("10 seconds"),
    );
  return response.status === 204;
});

const prepareRequestJson = Schema.fromJsonString(TeamRunnerScheduledTurnPrepareRequest);
const prepareResponseJson = Schema.fromJsonString(
  Schema.Struct({
    authorKind: Schema.Literals(["member", "team_automation"]),
    authorMemberId: Schema.NullOr(TeamMemberId),
    mcpAccessLevel: TeamScheduledTaskMcpAccessLevel,
    githubLease: TeamGitHubRemoteLeaseIssueResponse,
    viewId: TeamViewId,
    leaseVersion: Schema.String,
    provider: RunnerProviderBundle,
    providerLease: Schema.NullOr(TeamProviderLeaseResponse),
    providerProxyToken: Schema.NullOr(Schema.String),
  }),
);
const prepareErrorJson = Schema.fromJsonString(
  Schema.Struct({
    message: Schema.String,
    code: Schema.optional(Schema.String),
  }),
);
const revokeRequestJson = Schema.fromJsonString(TeamGitHubRemoteLeaseRevokeRequest);
type PreparedTurn = Omit<typeof prepareResponseJson.Type, "provider" | "providerLease"> & {
  readonly teamServerUrl: string;
  readonly environmentId: EnvironmentId;
  readonly teamId: TeamId;
  readonly threadId: ThreadId;
  readonly turnId: string;
  readonly request: TeamRunnerScheduledTurnPrepareRequest;
  readonly preparedAtMs: number;
};

const preparedTurns = new WeakMap<
  ServerSecretStore.ServerSecretStore["Service"],
  Map<string, PreparedTurn>
>();
const activeTurns = new WeakMap<
  ServerSecretStore.ServerSecretStore["Service"],
  Map<ThreadId, PreparedTurn>
>();

export function activateRunnerTurn(
  store: ServerSecretStore.ServerSecretStore["Service"],
  plan: PreparedTurn,
) {
  let turns = activeTurns.get(store);
  if (turns === undefined) {
    turns = new Map();
    activeTurns.set(store, turns);
  }
  turns.set(plan.threadId, plan);
}

export function activeRunnerTurn(
  store: ServerSecretStore.ServerSecretStore["Service"],
  threadId: ThreadId,
) {
  return activeTurns.get(store)?.get(threadId);
}

export const abandonPreparedRunnerTurn = Effect.fn("RunnerBinding.abandonPreparedTurn")(
  function* (store: ServerSecretStore.ServerSecretStore["Service"], turnId: string) {
    const turns = preparedTurns.get(store);
    const plan = turns?.get(turnId);
    turns?.delete(turnId);
    if (plan === undefined) return;
    const active = activeTurns.get(store);
    if (active?.get(plan.threadId)?.turnId === turnId) active.delete(plan.threadId);
    const client = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
    if (plan.providerProxyToken !== null) {
      yield* client
        .execute(
          HttpClientRequest.post(
            `${plan.teamServerUrl}/api/team/runner/scheduled-turn/complete`,
          ).pipe(
            HttpClientRequest.bearerToken(plan.providerProxyToken),
            HttpClientRequest.bodyText(
              yield* Schema.encodeEffect(prepareRequestJson)(plan.request),
              "application/json",
            ),
          ),
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.timeout("5 seconds"),
          Effect.ignore,
        );
    }
    const { leaseId, leaseToken } = plan.githubLease;
    if (leaseId === null || leaseToken === null) return;
    const payload = yield* Schema.encodeEffect(revokeRequestJson)({
      leaseId,
      leaseToken,
      environmentId: plan.environmentId,
      threadId: plan.threadId,
      turnId,
    });
    yield* client
      .execute(
        HttpClientRequest.post(`${plan.teamServerUrl}/api/team/github-lease/revoke`).pipe(
          HttpClientRequest.bodyText(payload, "application/json"),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeout("5 seconds"),
      );
  },
  (effect) => Effect.ignore(effect),
);
export const lookupPreparedRunnerTurn = Effect.fn("RunnerBinding.lookupPreparedTurn")(function* (
  store: ServerSecretStore.ServerSecretStore["Service"],
  threadId: ThreadId,
  turnId: string,
) {
  const plan = preparedTurns.get(store)?.get(turnId);
  if (
    plan === undefined ||
    plan.threadId !== threadId ||
    (yield* Clock.currentTimeMillis) - plan.preparedAtMs > 60 * 60 * 1000
  )
    return null;
  return plan;
});

const mcpOperation = Schema.Union([
  Schema.TaggedStruct("readThread", { threadId: ThreadId }),
  Schema.TaggedStruct("postThread", { threadId: ThreadId }),
  Schema.TaggedStruct("environment", { environmentId: EnvironmentId }),
  Schema.TaggedStruct("readSnoozes", { threadIds: Schema.optional(Schema.Array(ThreadId)) }),
  Schema.TaggedStruct("setSnooze", {
    threadId: ThreadId,
    snoozedUntil: Schema.NullOr(IsoDateTime),
    expiredOnly: Schema.Boolean,
  }),
]);
export type RunnerMcpOperation = typeof mcpOperation.Type;
const validateRequest = Schema.fromJsonString(
  Schema.Struct({
    request: TeamRunnerScheduledTurnPrepareRequest,
    leaseVersion: Schema.String,
    mcpOperation: Schema.optional(mcpOperation),
    runId: Schema.optional(RunId),
  }),
);
export const decodeValidateRequest = Schema.decodeOption(validateRequest);

const requestRunnerTurnValidation = Effect.fn("RunnerBinding.requestTurnValidation")(function* (
  installed: RunnerBinding,
  plan: PreparedTurn,
  operation?: {
    readonly mcp?: RunnerMcpOperation;
    readonly runId?: RunId;
  },
) {
  const client = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
  return yield* client
    .execute(
      HttpClientRequest.post(
        `${installed.teamServerUrl}/api/team/runner/scheduled-turn/validate`,
      ).pipe(
        HttpClientRequest.bearerToken(installed.runnerSecret),
        HttpClientRequest.bodyText(
          yield* Schema.encodeEffect(validateRequest)({
            request: plan.request,
            leaseVersion: plan.leaseVersion,
            ...(operation?.mcp === undefined ? {} : { mcpOperation: operation.mcp }),
            ...(operation?.runId === undefined ? {} : { runId: operation.runId }),
          }),
          "application/json",
        ),
      ),
    )
    .pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.timeout("10 seconds"),
    );
});

export const validatePreparedRunnerTurn = (
  ...args: Parameters<typeof requestRunnerTurnValidation>
) =>
  requestRunnerTurnValidation(...args).pipe(
    Effect.map((response) => response.status === 204),
    Effect.orElseSucceed(() => false),
  );

const snoozesJson = Schema.fromJsonString(Schema.Array(TeamThreadSnoozeState));
export const readRunnerSnoozes = Effect.fn("RunnerBinding.readRunnerSnoozes")(function* (
  installed: RunnerBinding,
  plan: PreparedTurn,
  threadIds?: ReadonlyArray<ThreadId>,
) {
  const response = yield* requestRunnerTurnValidation(installed, plan, {
    mcp: { _tag: "readSnoozes", ...(threadIds === undefined ? {} : { threadIds }) },
  });
  if (response.status !== 200) {
    return yield* new RunnerPrepareError({
      message: "The hub denied the runner's snooze request.",
      inactiveOwner: false,
    });
  }
  return yield* Schema.decodeEffect(snoozesJson)(yield* response.text);
});

class RunnerPrepareError extends Schema.TaggedError<RunnerPrepareError>()("RunnerPrepareError", {
  message: Schema.String,
  inactiveOwner: Schema.Boolean,
}) {}

export const prepareRunnerTurn = Effect.fn("RunnerBinding.prepareTurn")(function* (
  store: ServerSecretStore.ServerSecretStore["Service"],
  client: HttpClient.HttpClient,
  installed: RunnerBinding,
  input: TeamRunnerScheduledTurnPrepareRequest,
) {
  const response = yield* client
    .execute(
      HttpClientRequest.post(
        `${installed.teamServerUrl}/api/team/runner/scheduled-turn/prepare`,
      ).pipe(
        HttpClientRequest.bearerToken(installed.runnerSecret),
        HttpClientRequest.bodyText(
          yield* Schema.encodeEffect(prepareRequestJson)(input),
          "application/json",
        ),
      ),
    )
    .pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.timeout("15 seconds"),
    );
  const body = yield* response.text;
  if (response.status !== 200) {
    const parsed = Schema.decodeOption(prepareErrorJson)(body);
    return yield* new RunnerPrepareError({
      message: Option.getOrUndefined(parsed)?.message ?? "The team hub refused the scheduled turn.",
      inactiveOwner: Option.getOrUndefined(parsed)?.code === "inactive_owner",
    });
  }
  const { provider, providerLease, ...prepared } =
    yield* Schema.decodeEffect(prepareResponseJson)(body);
  let turns = preparedTurns.get(store);
  if (turns === undefined) {
    turns = new Map();
    preparedTurns.set(store, turns);
  }
  turns.set(input.turnId, {
    ...prepared,
    teamServerUrl: installed.teamServerUrl,
    environmentId: installed.environmentId,
    teamId: installed.teamId,
    threadId: input.threadId,
    turnId: input.turnId,
    request: input,
    preparedAtMs: yield* Clock.currentTimeMillis,
  });
  if (turns.size > 1024) {
    const oldest = turns.keys().next().value;
    if (oldest !== undefined) turns.delete(oldest);
  }
  return { provider, providerLease };
});
