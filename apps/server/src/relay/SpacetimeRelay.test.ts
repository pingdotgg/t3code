import type {
  EnvironmentId,
  OrchestrationV2DomainEvent,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { AuthSessionId, ProviderInstanceId, RuntimeRequestId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the legacy claim test signs with a raw Ed25519 key.
import * as NodeCrypto from "node:crypto";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import {
  agentAwarenessPublishIdentity,
  completionHiddenBySettle,
  FINISHED_ACTIVITY_MAX_AGE_MILLIS,
  newestSubagentWait,
  publishHold,
  subagentWaitRequestId,
  jobsOnLoad,
  legacyClaim,
  mintConnectCredential,
  nextAgentActivity,
  normalizeTarget,
  readIdentityToken,
  resolveLiveAgentThreads,
  revokedLinkSessions,
  safeFailure,
  sanitizeRelayAgentActivityState,
  saveIdentityToken,
  shouldPublishAgentAwarenessEvent,
  call,
  cliConnectionTarget,
  connectRequestAnswerable,
  forgetLinkedAccount,
  isUnanswered,
  LINKED_SECRET,
  readWebhookBaseUrl,
} from "./SpacetimeRelay.ts";

const state: RelayAgentActivityState = {
  environmentId: "env" as RelayAgentActivityState["environmentId"],
  threadId: "thread" as RelayAgentActivityState["threadId"],
  projectTitle: "Project",
  threadTitle: "Thread",
  modelTitle: "gpt-5.4",
  phase: "running",
  headline: "Running",
  updatedAt: "2026-05-25T00:00:00.000Z",
  deepLink: "/threads/env/thread",
};

describe("agent activity publishing", () => {
  it("publishes run and thread changes, but not imports, messages, or unsettling", () => {
    const publishes = (event: { readonly type: string; readonly payload?: unknown }) =>
      shouldPublishAgentAwarenessEvent(
        event as Pick<OrchestrationV2DomainEvent, "type"> & { readonly payload?: unknown },
      );

    expect(publishes({ type: "run.updated" })).toBe(true);
    expect(publishes({ type: "runtime-request.updated" })).toBe(true);
    expect(publishes({ type: "thread.settled" })).toBe(true);
    expect(publishes({ type: "thread.created" })).toBe(true);
    expect(publishes({ type: "thread.created", payload: { historyOrigin: "v1_import" } })).toBe(
      false,
    );
    expect(publishes({ type: "message.updated" })).toBe(false);
    // Unsettling must not re-alert a dismissed result.
    expect(publishes({ type: "thread.unsettled" })).toBe(false);
    expect(publishes({ type: "turn-item.updated", payload: { note: "no item" } })).toBe(false);
    // A subagent's secret card starts or ends a wait only the user can answer.
    expect(
      publishes({
        type: "turn-item.updated",
        payload: { type: "secret_request", status: "running" },
      }),
    ).toBe(true);
    expect(publishes({ type: "turn-item.updated", payload: { type: "agent_message" } })).toBe(
      false,
    );
  });

  it("redacts failed activity details and caps other detail", () => {
    expect(
      sanitizeRelayAgentActivityState({
        ...state,
        phase: "failed",
        detail: "Provider process exited with secret token.",
      }),
    ).toMatchObject({ phase: "failed", detail: "The agent run failed." });
    expect(
      sanitizeRelayAgentActivityState({ ...state, detail: "x".repeat(200) })?.detail,
    ).toHaveLength(160);
  });
});

describe("nextAgentActivity", () => {
  const sent = agentAwarenessPublishIdentity(state);

  it("sends a listed thread's changed state, but not a timestamp-only change", () => {
    const completed = { ...state, phase: "completed", headline: "Agent finished" } as const;
    expect(nextAgentActivity({ listed: true, state: completed, published: sent })).toEqual(
      completed,
    );
    expect(
      nextAgentActivity({
        listed: true,
        state: { ...state, updatedAt: "2026-05-25T00:10:00.000Z" },
        published: sent,
      }),
    ).toBeUndefined();
  });

  it("drops a listed thread's row when its state ends (after a hold, see publishHold)", () => {
    expect(nextAgentActivity({ listed: true, state: null, published: sent })).toBe(null);
  });

  it("drops the row of a thread that was settled or deleted, once", () => {
    expect(nextAgentActivity({ listed: false, state, published: sent })).toBe(null);
    expect(nextAgentActivity({ listed: false, state: null, published: sent })).toBe(null);
    // The last sync published no row for it, so there is nothing to drop.
    expect(nextAgentActivity({ listed: false, state, published: undefined })).toBeUndefined();
  });
});

describe("publishHold", () => {
  const completed = { ...state, phase: "completed", headline: "Agent finished" } as const;

  it("sends a completion, or a listed thread's empty state, once held for 5 s", () => {
    // Every completion: a run can end moments before its continuation starts.
    for (const change of [
      { listed: true, next: completed },
      { listed: true, next: null },
    ]) {
      const hold = (heldSince: number | undefined, nowMs: number) =>
        publishHold({ ...change, heldSince, nowMs });
      expect(hold(undefined, 1_000)).toEqual({ send: false, heldSince: 1_000 });
      expect(hold(1_000, 5_999)).toEqual({ send: false, heldSince: 1_000 });
      expect(hold(1_000, 6_000)).toEqual({ send: true, heldSince: 1_000 });
    }
  });

  it("sends other changes at once, including an unlisted thread's removal", () => {
    const now = (listed: boolean, next: RelayAgentActivityState | null) =>
      publishHold({ listed, next, heldSince: undefined, nowMs: 0 }).send;
    expect(now(true, state)).toBe(true);
    expect(now(true, { ...state, phase: "failed" })).toBe(true);
    expect(now(false, null)).toBe(true);
  });
});

describe("sanitizeRelayAgentActivityState", () => {
  it("shortens text the module would refuse", () => {
    const long = sanitizeRelayAgentActivityState({ ...state, threadTitle: "x".repeat(600) });
    expect(long?.threadTitle).toHaveLength(500);
    expect(long?.threadTitle.endsWith("…")).toBe(true);
  });
});

describe("jobsOnLoad", () => {
  it("publishes threads that changed while disconnected before the sync, which never alerts", () => {
    const threadId = "thread-1" as ThreadId;
    expect(jobsOnLoad([threadId])).toEqual([
      { _tag: "thread", threadId },
      { _tag: "status" },
      { _tag: "revoke" },
      { _tag: "sync" },
    ]);
  });
});

describe("legacyClaim", () => {
  // A key as the Worker relay's server made and stored it.
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
  const identity = "c200" + "ab".repeat(30);

  it("signs the claim for this identity with the key whose raw public key it names", () => {
    const claim = legacyClaim(privateKey, identity);
    const raw = Buffer.from(claim.publicKey, "hex");
    const spki = NodeCrypto.createPublicKey(publicKey).export({ format: "der", type: "spki" });
    expect(raw.length).toBe(32);
    expect(spki.subarray(-32).equals(raw)).toBe(true);
    const verify = (message: string) =>
      NodeCrypto.verify(null, Buffer.from(message), publicKey, Buffer.from(claim.signature, "hex"));
    expect(verify(`t3-connect-migrate:v1:${identity}`)).toBe(true);
    expect(verify(`t3-connect-migrate:v1:c200${"cd".repeat(30)}`)).toBe(false);
  });
});

describe("revokedLinkSessions", () => {
  it("drops links of revoked sessions, except desktop sessions and ones without a link", () => {
    const revoked = [
      { sessionId: AuthSessionId.make("phone"), subject: "cloud-connect" },
      { sessionId: AuthSessionId.make("desktop"), subject: "desktop-bootstrap" },
      { sessionId: AuthSessionId.make("unlinked"), subject: "cloud-connect" },
    ];
    const tag = (id: string) => NodeCrypto.createHash("sha256").update(id).digest("hex");

    expect(revokedLinkSessions([tag("phone"), tag("desktop"), ""], revoked)).toEqual([
      tag("phone"),
    ]);
  });
});

describe("connectRequestAnswerable", () => {
  const request = { id: 1n, subject: "user_1", thumbprint: "t".repeat(43) };
  const accounts = new Set(["user_1"]);

  it("mints only for a listed account and a well-formed key thumbprint", () => {
    expect(connectRequestAnswerable(request, accounts)).toBe(true);
    expect(connectRequestAnswerable(request, new Set(["user_2"]))).toBe(false);
    expect(connectRequestAnswerable({ ...request, thumbprint: "short" }, accounts)).toBe(false);
  });
});

describe("mintConnectCredential", () => {
  it.effect("asks for a credential under the environment's device approval setting", () =>
    Effect.gen(function* () {
      for (const requireConnectDeviceApproval of [true, false]) {
        const issued: Array<{ proofKeyThumbprint: string; requireApproval: boolean }> = [];
        const credential = yield* mintConnectCredential("thumbprint").pipe(
          Effect.provide(
            Layer.merge(
              Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                issueConnectCredential: (input) =>
                  Effect.sync(() => {
                    issued.push(input);
                    return { credential: "credential", expiresAt: DateTime.makeUnsafe(0) };
                  }),
              }),
              ServerSettings.ServerSettingsService.layerTest({ requireConnectDeviceApproval }),
            ),
          ),
        );
        expect(credential.credential).toBe("credential");
        expect(issued).toEqual([
          { proofKeyThumbprint: "thumbprint", requireApproval: requireConnectDeviceApproval },
        ]);
      }
    }),
  );
});

describe("normalizeTarget", () => {
  it("spells one server one way, so its stored identity is found again", () => {
    const target = { url: "ws://127.0.0.1:3000", database: "t3-relay" };
    for (const url of ["ws://127.0.0.1:3000/", " WS://127.0.0.1:3000// ", "ws://127.0.0.1:3000"]) {
      expect(normalizeTarget({ url, database: " t3-relay" })).toEqual(target);
    }
    expect(normalizeTarget({ url: "wss://Spacetime.Example.test/base/", database: "db" }).url).toBe(
      "wss://spacetime.example.test/base",
    );
  });
});

describe("stored identity", () => {
  const targetA = { url: "wss://a.example.test", database: "t3-relay" };
  const targetB = { url: "wss://b.example.test", database: "t3-relay" };
  const values = new Map<string, Uint8Array>();
  const secrets: ServerSecretStore.ServerSecretStore["Service"] = {
    get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
    set: (name, value) => Effect.sync(() => void values.set(name, value)),
    create: () => Effect.die("unused"),
    getOrCreateRandom: () => Effect.die("unused"),
    remove: (name) => Effect.sync(() => void values.delete(name)),
  };

  it.effect("keeps each target's own identity, and the CLI falls back to the last one", () =>
    Effect.gen(function* () {
      expect(yield* readIdentityToken(targetA)).toBeUndefined();
      yield* saveIdentityToken(targetA, undefined, "token-a");
      yield* saveIdentityToken(targetB, undefined, "token-b");

      expect(yield* readIdentityToken(targetA)).toBe("token-a");
      expect(yield* readIdentityToken(targetB)).toBe("token-b");
      expect(yield* cliConnectionTarget).toEqual(targetB);
    }).pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
    ),
  );
});

describe("forgetLinkedAccount", () => {
  it.effect(
    "forgets the account and its choice to hold webhooks, so a relink starts without it",
    () => {
      const values = new Map<string, Uint8Array>();
      const secrets: ServerSecretStore.ServerSecretStore["Service"] = {
        get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
        set: (name, value) => Effect.sync(() => void values.set(name, value)),
        create: () => Effect.die("unused"),
        getOrCreateRandom: () => Effect.die("unused"),
        remove: (name) => Effect.sync(() => void values.delete(name)),
      };
      const key = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
      values.set("spacetime-linked-account", new TextEncoder().encode("user_1"));
      values.set("cloud-hold-webhooks-while-offline", new TextEncoder().encode("true"));
      values.set("spacetime-hook-endpoint", key);
      return Effect.gen(function* () {
        yield* forgetLinkedAccount;
        expect([...values.keys()]).toEqual(["spacetime-hook-endpoint"]);
      }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets));
    },
  );
});

describe("readWebhookBaseUrl", () => {
  it.effect("points at the module's route with the endpoint key while linked", () => {
    const values = new Map<string, Uint8Array>();
    const secrets: ServerSecretStore.ServerSecretStore["Service"] = {
      get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
      set: (name, value) => Effect.sync(() => void values.set(name, value)),
      create: () => Effect.die("unused"),
      getOrCreateRandom: () => Effect.die("unused"),
      remove: (name) => Effect.sync(() => void values.delete(name)),
    };
    const key = "0123456789abcdef0123456789abcdef";
    return Effect.gen(function* () {
      values.set("spacetime-hook-endpoint", new TextEncoder().encode(key));
      expect(yield* readWebhookBaseUrl).toBeNull();
      values.set(LINKED_SECRET, new Uint8Array([1]));
      expect(yield* readWebhookBaseUrl).toBe(
        `https://spacetime.example/v1/database/t3%20relay/route/hooks?t3=${key}`,
      );
    }).pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              T3CODE_SPACETIME_URL: "wss://spacetime.example/",
              T3CODE_SPACETIME_DATABASE: "t3 relay",
            },
          }),
        ),
      ),
    );
  });
});

describe("call", () => {
  it.effect("fails a call nobody answers after 15 s, which marks the connection dead", () =>
    Effect.gen(function* () {
      const pending = yield* call("report_status", () => new Promise(() => {})).pipe(
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust("15 seconds");
      expect(isUnanswered(yield* Fiber.join(pending))).toBe(true);

      const refused = yield* call("report_status", () => Promise.reject(new Error("no"))).pipe(
        Effect.flip,
      );
      expect(isUnanswered(refused)).toBe(false);
    }),
  );

  it.effect("logs a refusal's reason, but never a connect error, which can carry the token", () =>
    Effect.gen(function* () {
      const connectError = yield* call("connect", () =>
        Promise.reject(
          new Error("wss://spacetime.example.test/v1/database/x/subscribe?token=secret"),
        ),
      ).pipe(Effect.flip);
      expect(safeFailure(connectError)).toEqual({
        operation: "connect",
        reason: "could not connect",
      });

      const refused = yield* call("register_environment", () =>
        Promise.reject(new Error("environment label is too long")),
      ).pipe(Effect.flip);
      expect(safeFailure(refused)).toEqual({
        operation: "register_environment",
        reason: "environment label is too long",
      });
    }),
  );
});

describe("resolveLiveAgentThreads", () => {
  it("lists T3's active threads, but not runs that finished over 30 minutes ago", () => {
    const now = "2026-05-25T00:00:00.000Z";
    const lastWeek = DateTime.makeUnsafe("2026-05-18T00:00:00.000Z");
    const nowMs = Date.parse(now);
    const at = (millis: number) => DateTime.makeUnsafe(millis);
    const projectId = "project-1" as ProjectId;
    const thread = (id: string, overrides: Partial<AgentAwarenessThread> = {}) =>
      ({
        id: id as ThreadId,
        projectId,
        lineage: { rootThreadId: id as ThreadId, parentThreadId: null, relationshipToParent: null },
        title: "Run remote agent",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        status: "running",
        pendingRuntimeRequest: null,
        settledOverride: null,
        archivedAt: null,
        latestRunCompletedAt: null,
        updatedAt: DateTime.makeUnsafe(now),
        ...overrides,
      }) as AgentAwarenessThread;
    const finishedAgo = (millis: number) => ({
      status: "completed" as const,
      latestRunCompletedAt: at(nowMs - millis),
    });

    const listed = resolveLiveAgentThreads({
      environmentId: "env-1" as EnvironmentId,
      nowMs,
      projects: [{ id: projectId, title: "T3 Code" }],
      threads: [
        thread("running"),
        thread("waiting-since-last-week", {
          updatedAt: lastWeek,
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-1"),
            kind: "dynamic_tool_call",
            createdAt: lastWeek,
          },
        }),
        thread("finished-just-now", finishedAgo(FINISHED_ACTIVITY_MAX_AGE_MILLIS)),
        thread("failed-just-now", { ...finishedAgo(60_000), status: "failed" }),
        thread("finished-over-30-minutes-ago", finishedAgo(FINISHED_ACTIVITY_MAX_AGE_MILLIS + 1)),
        thread("finished-last-week", { status: "completed", latestRunCompletedAt: lastWeek }),
        thread("settled", { ...finishedAgo(0), settledOverride: "settled" }),
        thread("archived", { ...finishedAgo(0), archivedAt: DateTime.makeUnsafe(now) }),
        thread("never-started", { status: "idle" }),
        thread("orphaned", { ...finishedAgo(0), projectId: "project-gone" as ProjectId }),
      ],
    });

    expect(listed.map(({ threadId, state }) => [threadId, state.phase])).toEqual([
      ["running", "running"],
      ["waiting-since-last-week", "waiting_for_approval"],
      ["finished-just-now", "completed"],
      ["failed-just-now", "failed"],
    ]);
  });
});

const now = "2026-05-25T00:00:00.000Z";
const nowMs = Date.parse(now);
const projectId = "project-1" as ProjectId;
const environmentId = "env-1" as EnvironmentId;
const project = { id: projectId, title: "T3 Code" };
const awarenessThread = (id: string, overrides: Partial<AgentAwarenessThread> = {}) =>
  ({
    id: id as ThreadId,
    projectId,
    lineage: { rootThreadId: id as ThreadId, parentThreadId: null, relationshipToParent: null },
    title: "Run remote agent",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    status: "running",
    activityRunStatus: "running",
    pendingRuntimeRequest: null,
    settledOverride: null,
    archivedAt: null,
    latestRunCompletedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pendingGuestMessageCount: 0,
    updatedAt: DateTime.makeUnsafe(now),
    ...overrides,
  }) as AgentAwarenessThread;
const completedAt = (millis: number) => ({
  status: "completed" as const,
  activityRunStatus: null,
  latestRunCompletedAt: DateTime.makeUnsafe(millis),
});

describe("completionHiddenBySettle", () => {
  it("recovers only a completion that settling hid", () => {
    const hidden = (overrides: Partial<AgentAwarenessThread>) =>
      completionHiddenBySettle(environmentId, project, awarenessThread("t", overrides), nowMs)
        ?.phase ?? null;
    expect(hidden({ ...completedAt(nowMs), settledOverride: "settled" })).toBe("completed");
    expect(hidden({ ...completedAt(nowMs), settledOverride: "settled", status: "failed" })).toBe(
      null,
    );
    // Not settled: a queued continuation, not settling, hid it.
    expect(hidden({ ...completedAt(nowMs), status: "idle" })).toBe(null);
    expect(
      hidden({
        ...completedAt(nowMs),
        settledOverride: "settled",
        snoozedAt: DateTime.makeUnsafe(nowMs - 60_000),
        snoozedUntil: DateTime.makeUnsafe(nowMs + 60 * 60_000),
      }),
    ).toBe(null);
  });
});

describe("subagent waits", () => {
  const parentId = "parent" as ThreadId;
  const request = (id: string, overrides: object = {}) => ({
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(id),
      kind: "dynamic_tool_call",
      createdAt: DateTime.makeUnsafe(now),
      ...overrides,
    },
  });
  const child = (id: string, overrides: Partial<AgentAwarenessThread> = {}) =>
    awarenessThread(id, {
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
      ...overrides,
    } as Partial<AgentAwarenessThread>);

  it("counts a delegated agent waiting on the user, and nothing it can answer itself", () => {
    const waits = (overrides: Partial<AgentAwarenessThread>) =>
      subagentWaitRequestId(child("c", overrides));
    expect(waits(request("approval") as Partial<AgentAwarenessThread>)).toBe("approval");
    expect(
      waits(
        request("secret", { kind: "user_input", userOnly: true }) as Partial<AgentAwarenessThread>,
      ),
    ).toBe("secret");
    expect(
      waits(request("question", { kind: "user_input" }) as Partial<AgentAwarenessThread>),
    ).toBe(undefined);
    expect(waits(request("auth", { kind: "auth_refresh" }) as Partial<AgentAwarenessThread>)).toBe(
      undefined,
    );
    expect(
      waits({ ...request("native"), creationSource: "provider" } as Partial<AgentAwarenessThread>),
    ).toBe(undefined);
    expect(
      waits({ ...request("idle"), activityRunStatus: null } as Partial<AgentAwarenessThread>),
    ).toBe(undefined);
    expect(
      waits({
        ...request("archived"),
        archivedAt: DateTime.makeUnsafe(now),
      } as Partial<AgentAwarenessThread>),
    ).toBe(undefined);
    expect(subagentWaitRequestId(null)).toBe(undefined);
  });

  it("makes the top-level thread wait for the newest child request", () => {
    const older = child("older", {
      ...request("older"),
      updatedAt: DateTime.makeUnsafe(nowMs - 1_000),
    } as Partial<AgentAwarenessThread>);
    const secret = child(
      "secret",
      request("secret", { kind: "user_input", userOnly: true }) as Partial<AgentAwarenessThread>,
    );
    const newest = newestSubagentWait([older, secret, child("idle")]);
    expect(newest).toMatchObject({ requestId: "secret", waitsForInput: true });
    expect(newestSubagentWait([child("idle")])).toBe(null);

    const phases = (parent: AgentAwarenessThread, wait = newest) =>
      resolveLiveAgentThreads({
        environmentId,
        nowMs,
        projects: [project],
        threads: [parent],
        subagentWaits: wait ? new Map([[parentId, wait]]) : new Map(),
      }).map(({ state }) => state.phase);
    const approval = newestSubagentWait([older])!;
    expect(phases(awarenessThread(parentId, completedAt(nowMs)), approval)).toEqual([
      "waiting_for_approval",
    ]);
    expect(phases(awarenessThread(parentId, completedAt(nowMs)))).toEqual(["waiting_for_input"]);
    // A parent that finished long ago, or was settled, still waits on its child.
    expect(
      phases(awarenessThread(parentId, completedAt(nowMs - 2 * FINISHED_ACTIVITY_MAX_AGE_MILLIS))),
    ).toEqual(["waiting_for_input"]);
    expect(
      phases(awarenessThread(parentId, { ...completedAt(nowMs), settledOverride: "settled" })),
    ).toEqual(["waiting_for_input"]);
    expect(
      phases(
        awarenessThread(parentId, { ...completedAt(nowMs), archivedAt: DateTime.makeUnsafe(now) }),
      ),
    ).toEqual([]);
  });
});

describe("snoozed completions", () => {
  it("drops a completion that landed while the thread was snoozed, even after the wake", () => {
    const listed = (overrides: Partial<AgentAwarenessThread>) =>
      resolveLiveAgentThreads({
        environmentId,
        nowMs,
        projects: [project],
        threads: [awarenessThread("t", { ...completedAt(nowMs - 60_000), ...overrides })],
      }).length;
    const snoozed = (fromMs: number, untilMs: number) => ({
      snoozedAt: DateTime.makeUnsafe(fromMs),
      snoozedUntil: DateTime.makeUnsafe(untilMs),
    });
    // Completed during a snooze that has since ended.
    expect(listed(snoozed(nowMs - 120_000, nowMs - 30_000))).toBe(0);
    // Completed after the snooze ended, or before it began.
    expect(listed(snoozed(nowMs - 180_000, nowMs - 90_000))).toBe(1);
    expect(listed(snoozed(nowMs - 30_000, nowMs + 60_000))).toBe(1);
  });
});
