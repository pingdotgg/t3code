/**
 * The facade over the Jira agent that RPC, CLI, HTTP and MCP use: the status the wizard and Settings
 * render, and every setup mutation. Mutations refuse while a managed policy forbids the agent.
 * Every Jira call runs as the agent account it is about.
 */
import * as NodeOS from "node:os";
import {
  JIRA_AGENT_HOOK_PREFIX,
  JIRA_AGENT_PING_PATH,
  JIRA_AGENT_WEBHOOK_EVENTS,
  JiraAgentError,
  JiraAgentPublicUrlCheckResult,
  JiraAgentStatus,
  type IssueTrackerAccountId,
  type JiraAgentAccount,
  type JiraAgentAccountInput,
  type JiraAgentCheckPublicUrlInput,
  type JiraAgentFindUsersInput,
  type JiraAgentFindUsersResult,
  type JiraAgentListAccountsResult,
  type JiraAgentListProjectsResult,
  type JiraAgentOverallState,
  type JiraAgentSaveRouteInput,
  type JiraAgentSelectAccountInput,
  type JiraAgentSessionLink,
  type JiraAgentShowWebhookResult,
  type JiraAgentStartTestInput,
  type JiraAgentWebhookChoiceInput,
  type JiraAgentWizardStep,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { JiraApi, userId } from "@t3tools/issue-tracker-jira/server/JiraApi";
import type { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import { IssueTrackerAccount } from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";

import * as IssueTrackerConnections from "../issue/IssueTrackerConnections.ts";
import * as PublicUrlCheck from "../issueAgent/publicUrlCheck.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PublicAccess from "../publicAccess/PublicAccess.ts";
import * as JiraAgentOutbox from "./JiraAgentOutbox.ts";
import * as JiraAgentPoller from "./JiraAgentPoller.ts";
import { blockedMessage, policyBlock, type PolicyBlock } from "./JiraAgentPolicy.ts";
import * as JiraAgentSessions from "./JiraAgentSessions.ts";
import { JiraAgentSiteLimiter, siteKey } from "./JiraAgentSiteLimiter.ts";
import {
  accountKey,
  JiraAgentStore,
  type AgentAccountRow,
  type SessionRow,
} from "./JiraAgentStore.ts";
import { armTestProgress, patchTestProgress, readTestProgress } from "./testProgress.ts";

const SESSION_LIMIT = 200;

const CONFIG = {
  enabled: "enabled",
  publicUrlCheck: "public_url_check",
  testStartedAt: "test_started_at",
  webhookSkipped: (key: string) => `webhook_skipped:${key}`,
  canRegister: (key: string) => `can_register:${key}`,
} as const;

const encodeCheck = Schema.encodeSync(Schema.fromJsonString(JiraAgentPublicUrlCheckResult));
const decodeCheck = Schema.decodeUnknownOption(
  Schema.fromJsonString(JiraAgentPublicUrlCheckResult),
);
const statusEquivalence = Schema.toEquivalence(JiraAgentStatus);

export const pingProof = PublicUrlCheck.pingProof;

const fail = (code: JiraAgentError["code"], message: string) =>
  new JiraAgentError({ code, message });

const isoNow = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** What a Jira failure means to the person at the wizard. */
const jiraFailure = (error: IssueTrackerError | JiraAgentError) =>
  error._tag === "JiraAgentError"
    ? error
    : fail(
        error.reason === "unauthenticated"
          ? "needs-reconnect"
          : error.reason === "not-found"
            ? "not-found"
            : "jira-failed",
        error.detail,
      );

// Before the first route exists `project in ()` is invalid JQL; the ingress checks routes after it
// fetches the issue anyway, so an unrestricted filter is safe until routes are saved.
const webhookJql = (projectKeys: ReadonlyArray<string>) =>
  projectKeys.length === 0
    ? "project is not EMPTY"
    : `project in (${projectKeys.map((key) => `"${key.replace(/"/gu, "")}"`).join(", ")})`;

const toLink = (row: SessionRow, accountSiteUrl: string | null): JiraAgentSessionLink => ({
  sessionId: row.sessionId,
  accountId: row.accountId,
  issueKey: row.issueKey,
  url:
    typeof row.meta["issueUrl"] === "string"
      ? row.meta["issueUrl"]
      : `${accountSiteUrl ?? ""}/browse/${row.issueKey}`,
  kind: row.kind,
  threadId: row.threadId as JiraAgentSessionLink["threadId"],
  pipelineRunId: row.pipelineRunId as JiraAgentSessionLink["pipelineRunId"],
  state: row.state,
  startedBy: row.startedBy,
  updatedAt: row.updatedAt as JiraAgentSessionLink["updatedAt"],
});

export class JiraAgentService extends Context.Service<
  JiraAgentService,
  {
    readonly blocked: Effect.Effect<PolicyBlock | null>;
    readonly status: Effect.Effect<JiraAgentStatus>;
    readonly watchStatus: Stream.Stream<JiraAgentStatus>;
    readonly watchSessions: Stream.Stream<ReadonlyArray<JiraAgentSessionLink>>;
    readonly sessions: Effect.Effect<ReadonlyArray<JiraAgentSessionLink>>;
    readonly checkPublicUrl: (
      input: JiraAgentCheckPublicUrlInput,
    ) => Effect.Effect<JiraAgentPublicUrlCheckResult, JiraAgentError>;
    readonly listAccounts: Effect.Effect<JiraAgentListAccountsResult, JiraAgentError>;
    readonly selectAccount: (
      input: JiraAgentSelectAccountInput,
    ) => Effect.Effect<JiraAgentStatus, JiraAgentError>;
    readonly reconnect: (
      input: JiraAgentAccountInput,
    ) => Effect.Effect<JiraAgentStatus, JiraAgentError>;
    readonly removeAccount: (
      input: JiraAgentAccountInput,
    ) => Effect.Effect<JiraAgentStatus, JiraAgentError>;
    readonly setEnabled: (enabled: boolean) => Effect.Effect<JiraAgentStatus, JiraAgentError>;
    readonly registerWebhook: (
      input: JiraAgentAccountInput,
    ) => Effect.Effect<JiraAgentStatus, JiraAgentError>;
    readonly showWebhook: (
      input: JiraAgentAccountInput,
    ) => Effect.Effect<JiraAgentShowWebhookResult, JiraAgentError>;
    readonly chooseWebhook: (
      input: JiraAgentWebhookChoiceInput,
    ) => Effect.Effect<JiraAgentStatus, JiraAgentError>;
    readonly removeWebhook: (
      input: JiraAgentAccountInput,
    ) => Effect.Effect<JiraAgentStatus, JiraAgentError>;
    readonly listProjects: (
      input: JiraAgentAccountInput,
    ) => Effect.Effect<JiraAgentListProjectsResult, JiraAgentError>;
    readonly saveRoute: (
      input: JiraAgentSaveRouteInput,
    ) => Effect.Effect<JiraAgentStatus, JiraAgentError>;
    readonly deleteRoute: (input: {
      readonly accountId: IssueTrackerAccountId | null;
      readonly projectKey: string;
    }) => Effect.Effect<JiraAgentStatus, JiraAgentError>;
    readonly findUsers: (
      input: JiraAgentFindUsersInput,
    ) => Effect.Effect<JiraAgentFindUsersResult, JiraAgentError>;
    readonly startTest: (
      input: JiraAgentStartTestInput,
    ) => Effect.Effect<JiraAgentStatus, JiraAgentError>;
    /** Brings the registered webhooks in line with the routes and the public address. */
    readonly syncWebhooks: Effect.Effect<void>;
    /** Sessions for agents (MCP), newest first. */
    readonly listSessionRows: (input: {
      readonly activeOnly?: boolean | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<SessionRow>, JiraAgentError>;
    /** The session `sessionId` names, else the one bound to `threadId`, with its unsent count. */
    readonly inspectSession: (input: {
      readonly sessionId?: string | undefined;
      readonly threadId?: string | undefined;
    }) => Effect.Effect<{ readonly session: SessionRow; readonly unsent: number }, JiraAgentError>;
    /** Wakes status subscribers after a change made outside this service. */
    readonly notifyChanged: Effect.Effect<void>;
  }
>()("t3/jiraAgent/JiraAgentService") {}

const make = Effect.gen(function* () {
  const store = yield* JiraAgentStore;
  const api = yield* JiraApi;
  const limiter = yield* JiraAgentSiteLimiter;
  const outbox = yield* JiraAgentOutbox.JiraAgentOutbox;
  const sessionsService = yield* JiraAgentSessions.JiraAgentSessions;
  const poller = yield* JiraAgentPoller.JiraAgentPoller;
  const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
  const httpClient = yield* HttpClient.HttpClient;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const publicAccess = yield* PublicAccess.PublicAccess;
  const resolveBase = publicAccess.resolveUrl;

  const notifyChanged = store.notifyChanged;
  const blocked = Effect.sync(() => policyBlock(policy));

  const allowed = Effect.fn("JiraAgentService.allowed")(function* () {
    const block = policyBlock(policy);
    if (block !== null) return yield* fail("blocked-by-policy", blockedMessage(block));
  });

  /** A Jira call as the agent account, under its site's request budget. */
  const jira = <A, R>(
    account: Pick<AgentAccountRow, "accountId" | "site">,
    operation: Effect.Effect<A, IssueTrackerError, R>,
  ) =>
    limiter
      .call(siteKey(account.site), operation)
      .pipe(
        Effect.provideService(IssueTrackerAccount, account.accountId),
        Effect.mapError(jiraFailure),
      );

  const requireAccount = Effect.fn("JiraAgentService.requireAccount")(function* (
    accountId: IssueTrackerAccountId | null,
  ) {
    const account = yield* store.getAccount(accountId);
    if (account === null)
      return yield* fail("not-found", "That Jira account is not set up as an agent.");
    return account;
  });

  const publicUrlOf = Effect.map(resolveBase, Option.getOrNull);

  const hookPathOf = (token: string | null) =>
    token === null ? null : `/api/hooks/${JIRA_AGENT_HOOK_PREFIX}/${token}`;

  const toAccount = Effect.fn("JiraAgentService.toAccount")(function* (
    row: AgentAccountRow,
    publicUrl: string | null,
  ) {
    const hookPath = hookPathOf(row.hookToken);
    const canRegister = yield* store.getConfig(CONFIG.canRegister(accountKey(row.accountId)));
    return {
      accountId: row.accountId,
      displayName: row.displayName,
      jiraUserId: row.jiraUserId ?? row.jiraUserName,
      site: row.site,
      siteUrl: row.siteUrl,
      botOnly: row.botOnly,
      status: row.status,
      webhook: {
        mode: row.webhookMode,
        hookPath,
        hookUrl: hookPath === null || publicUrl === null ? null : `${publicUrl}${hookPath}`,
        secretSet: row.webhookSecret !== null && row.webhookSecret !== "",
        registered: row.webhookRegistered,
        publicUrlChanged:
          row.webhookMode !== "none" &&
          row.lastPublicUrl !== null &&
          publicUrl !== null &&
          row.lastPublicUrl !== publicUrl,
        canRegister: canRegister === null ? null : canRegister === "1",
        lastDeliveryAt:
          row.lastDeliveryAt === null
            ? null
            : (isoNow(row.lastDeliveryAt) as JiraAgentAccount["webhook"]["lastDeliveryAt"]),
      },
      addedAt: row.addedAt as JiraAgentAccount["addedAt"],
      updatedAt: row.updatedAt as JiraAgentAccount["updatedAt"],
    } satisfies JiraAgentAccount;
  });

  const sessions: JiraAgentService["Service"]["sessions"] = Effect.gen(function* () {
    const accounts = new Map(
      (yield* store.listAccounts).map((row) => [accountKey(row.accountId), row.siteUrl] as const),
    );
    const rows = yield* store.listSessions({ limit: SESSION_LIMIT });
    return rows.map((row) => toLink(row, accounts.get(accountKey(row.accountId)) ?? null));
  });

  const readStatus = Effect.gen(function* () {
    const block = policyBlock(policy);
    const enabled = yield* store.isEnabled;
    const publicUrl = yield* publicUrlOf;
    const check = decodeCheck(yield* store.getConfig(CONFIG.publicUrlCheck));
    const publicUrlCheck =
      Option.isSome(check) && check.value.url === publicUrl ? check.value : null;
    const rows = yield* store.listAccounts;
    const accounts = yield* Effect.forEach(rows, (row) => toAccount(row, publicUrl));
    const routes = yield* store.listRoutes();
    const test = yield* readTestProgress(store);
    const skipped = yield* Effect.forEach(rows, (row) =>
      store.getConfig(CONFIG.webhookSkipped(accountKey(row.accountId))),
    );

    const steps: ReadonlyArray<[JiraAgentWizardStep, boolean]> = [
      ["account", accounts.length > 0],
      [
        "webhook",
        accounts.length > 0 &&
          accounts.every(
            (account, index) => account.webhook.mode !== "none" || skipped[index] !== null,
          ),
      ],
      ["routes", routes.some((route) => route.enabled)],
      ["test", test.workStarted],
    ];
    const resumeStep = steps.find(([, finished]) => !finished)?.[0] ?? "test";

    const state: JiraAgentOverallState =
      block !== null
        ? "blocked"
        : !enabled
          ? "off"
          : accounts.length === 0 || !routes.some((route) => route.enabled)
            ? "setup-needed"
            : accounts.some((account) => account.status === "needs-reconnect")
              ? "needs-reconnect"
              : "ready";

    const status: JiraAgentStatus = {
      state,
      blockedBy: block?.organization ?? null,
      blockedReason: block === null ? null : blockedMessage(block),
      blockedReasonCode: block?.code ?? null,
      enabled,
      publicUrl,
      publicUrlCheck,
      accounts,
      routes,
      resumeStep,
      webhookEvents: JIRA_AGENT_WEBHOOK_EVENTS,
      test,
    };
    return status;
  });
  const status: JiraAgentService["Service"]["status"] = readStatus;

  // Driven by store writes and address changes.
  const watchStatus: JiraAgentService["Service"]["watchStatus"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* store.subscribeChanges;
      // This subscriber's own wake-up: an address change is not a store write, and publishing it
      // to the store would wake every other subscriber too.
      const wake = yield* Queue.sliding<void>(1);
      yield* Effect.forever(
        PubSub.take(subscription).pipe(Effect.andThen(Queue.offer(wake, undefined))),
      ).pipe(Effect.forkScoped);
      // `changes` emits the current value first; only later ones are changes. The first read
      // waits for that value, so a change between the read and the subscription is not lost.
      const subscribed = yield* Deferred.make<void>();
      yield* publicAccess.changes.pipe(
        Stream.runForEach(() =>
          Deferred.isDone(subscribed).pipe(
            Effect.flatMap((done) =>
              done ? Queue.offer(wake, undefined) : Deferred.succeed(subscribed, undefined),
            ),
          ),
        ),
        Effect.ensuring(Deferred.succeed(subscribed, undefined)),
        Effect.forkScoped,
      );
      let first = true;
      const next = Effect.gen(function* () {
        if (first) yield* Deferred.await(subscribed);
        else yield* Queue.take(wake);
        first = false;
        return yield* readStatus;
      });
      return Stream.fromEffectRepeat(next).pipe(Stream.changesWith(statusEquivalence));
    }),
  );

  const watchSessions: JiraAgentService["Service"]["watchSessions"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* store.subscribeSessionChanges;
      return Stream.concat(
        Stream.fromEffect(sessions),
        Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => sessions)),
      ).pipe(
        // Only what clients show: an activity stamp alone is not a change for them.
        Stream.changesWith(
          (a, b) =>
            a.length === b.length &&
            a.every(
              (link, index) =>
                link.sessionId === b[index]?.sessionId &&
                link.state === b[index]?.state &&
                link.kind === b[index]?.kind &&
                link.threadId === b[index]?.threadId &&
                link.pipelineRunId === b[index]?.pipelineRunId &&
                link.url === b[index]?.url &&
                link.issueKey === b[index]?.issueKey,
            ),
        ),
      );
    }),
  );

  /** Runs a mutation: policy first, then the change, then wakes subscribers. */
  const mutate = <A, E>(effect: Effect.Effect<A, E>) =>
    allowed().pipe(Effect.andThen(effect), Effect.tap(notifyChanged));
  const mutateStatus = <E>(effect: Effect.Effect<void, E>) =>
    mutate(effect).pipe(Effect.andThen(status));
  /** Undoing setup (deleting data, unregistering) stays possible while a policy blocks the agent. */
  const teardownStatus = <E>(effect: Effect.Effect<void, E>) =>
    effect.pipe(Effect.tap(notifyChanged), Effect.andThen(status));

  const checkPublicUrl: JiraAgentService["Service"]["checkPublicUrl"] = Effect.fn(
    "JiraAgentService.checkPublicUrl",
  )(function* (_input) {
    yield* allowed();
    // Only the effective address: a client never makes this server fetch an origin it names.
    const target = Option.getOrElse(yield* resolveBase, () => "");
    const probe = yield* PublicUrlCheck.probePublicUrl({
      httpClient,
      target,
      pingPath: JIRA_AGENT_PING_PATH,
      insecureWarning: "http is not encrypted. Jira may refuse to send webhooks to it.",
    });
    const { startedAtMs, ...fields } = probe;
    const checked: JiraAgentPublicUrlCheckResult = {
      ...fields,
      checkedAt: isoNow(startedAtMs) as JiraAgentPublicUrlCheckResult["checkedAt"],
    };
    if (probe.failure === "invalid") return checked;
    // The address may have changed while the check ran; a check of the old one is not kept.
    if (Option.getOrNull(yield* resolveBase) === probe.url) {
      yield* store.setConfig(CONFIG.publicUrlCheck, encodeCheck(checked));
    }
    return checked;
  });

  const listAccountsEffect = Effect.fn("JiraAgentService.listAccounts")(function* () {
    yield* allowed();
    const saved = yield* connections.list.pipe(
      Effect.mapError(() =>
        fail("jira-failed", "The saved issue tracker accounts could not be read."),
      ),
    );
    const selected = new Set((yield* store.listAccounts).map((row) => accountKey(row.accountId)));
    const jiraAccounts = [...saved.trackers, ...(saved.accounts ?? [])].filter(
      (connection) => String(connection.tracker) === "jira",
    );
    return {
      accounts: jiraAccounts.map((connection) => ({
        accountId: connection.accountId ?? null,
        displayName: connection.account ?? connection.workspace ?? connection.displayName,
        site: connection.workspace ?? connection.fields?.["site"] ?? "",
        hasCredential: connection.connected,
        selected: selected.has(accountKey(connection.accountId ?? null)),
      })),
    };
  });

  /** Who the saved credential signs in as, and what it may do, read from Jira. */
  const identify = Effect.fn("JiraAgentService.identify")(function* (
    accountId: IssueTrackerAccountId | null,
  ) {
    const as = <A, R>(effect: Effect.Effect<A, IssueTrackerError, R>) =>
      effect.pipe(
        Effect.provideService(IssueTrackerAccount, accountId),
        Effect.mapError(jiraFailure),
      );
    const me = yield* as(api.myself());
    const origin = yield* as(api.origin);
    const admin = yield* as(api.hasGlobalAdmin).pipe(Effect.orElseSucceed(() => false));
    return {
      jiraUserId: me.accountId ?? null,
      jiraUserName: me.name ?? null,
      displayName: me.displayName?.trim() || me.emailAddress?.trim() || userId(me),
      site: new URL(origin).host,
      siteUrl: origin,
      admin,
    };
  });

  const selectAccount: JiraAgentService["Service"]["selectAccount"] = Effect.fn(
    "JiraAgentService.selectAccount",
  )(function* (input) {
    return yield* mutateStatus(
      Effect.gen(function* () {
        const identity = yield* identify(input.accountId);
        const stamp = isoNow(yield* Clock.currentTimeMillis);
        yield* store.upsertAccount(
          {
            accountId: input.accountId,
            displayName: identity.displayName,
            jiraUserId: identity.jiraUserId,
            jiraUserName: identity.jiraUserName,
            site: identity.site,
            siteUrl: identity.siteUrl,
            botOnly: input.botOnly,
            status: "connected",
          },
          stamp,
        );
        yield* store.setConfig(
          CONFIG.canRegister(accountKey(input.accountId)),
          identity.admin ? "1" : "0",
        );
        if ((yield* store.getConfig(CONFIG.enabled)) === null) yield* store.setEnabled(true);
      }).pipe(Effect.mapError(jiraFailure)),
    );
  });

  const reconnect: JiraAgentService["Service"]["reconnect"] = Effect.fn(
    "JiraAgentService.reconnect",
  )(function* (input) {
    return yield* mutateStatus(
      Effect.gen(function* () {
        const row = yield* requireAccount(input.accountId);
        const identity = yield* identify(input.accountId);
        const stamp = isoNow(yield* Clock.currentTimeMillis);
        yield* store.upsertAccount(
          {
            accountId: row.accountId,
            displayName: identity.displayName,
            jiraUserId: identity.jiraUserId,
            jiraUserName: identity.jiraUserName,
            site: identity.site,
            siteUrl: identity.siteUrl,
            botOnly: row.botOnly,
            status: "connected",
          },
          stamp,
        );
        yield* store.patchAccount(input.accountId, { status: "connected" }, stamp);
        yield* store.setConfig(
          CONFIG.canRegister(accountKey(input.accountId)),
          identity.admin ? "1" : "0",
        );
        // The poller reads the account again at once instead of at its next turn.
        yield* poller.pollOnce(input.accountId).pipe(Effect.forkDetach);
      }).pipe(Effect.mapError(jiraFailure)),
    );
  });

  const unregister = Effect.fn("JiraAgentService.unregister")(function* (row: AgentAccountRow) {
    if (!row.webhookRegistered || row.webhookId === null) return;
    const webhookId = row.webhookId;
    // A webhook an admin already deleted by hand is gone either way.
    yield* jira(row, api.deleteWebhook(webhookId)).pipe(
      Effect.catch((error) =>
        error.code === "not-found"
          ? Effect.void
          : Effect.logWarning("Could not delete the Jira webhook", { code: error.code }),
      ),
    );
  });

  const removeAccount: JiraAgentService["Service"]["removeAccount"] = Effect.fn(
    "JiraAgentService.removeAccount",
  )(function* (input) {
    return yield* teardownStatus(
      Effect.gen(function* () {
        const row = yield* requireAccount(input.accountId);
        const active = yield* store.listSessions({ activeOnly: true, accountId: input.accountId });
        for (const session of active) yield* sessionsService.stopSession(session.sessionId);
        // Delivered while the account is still there to post with.
        yield* outbox.drain;
        yield* unregister(row);
        for (const session of yield* store.listSessions({
          accountId: input.accountId,
          limit: 1_000,
        })) {
          yield* store.dropOutbox(session.sessionId);
        }
        yield* store.deleteRoutes(input.accountId);
        yield* store.deleteAccount(input.accountId);
        yield* store.setConfig(CONFIG.webhookSkipped(accountKey(input.accountId)), null);
        yield* store.setConfig(CONFIG.canRegister(accountKey(input.accountId)), null);
      }),
    );
  });

  const setEnabled: JiraAgentService["Service"]["setEnabled"] = Effect.fn(
    "JiraAgentService.setEnabled",
  )(function* (enabled) {
    return yield* mutateStatus(store.setEnabled(enabled));
  });

  const hostName = () => NodeOS.hostname();

  const randomHex = Effect.gen(function* () {
    const parts = [yield* randomUuidV4, yield* randomUuidV4];
    return parts.map((part) => part.replaceAll("-", "")).join("");
  });

  /** The token and secret of the account's webhook, made once and kept. */
  const ensureCredentials = Effect.fn("JiraAgentService.ensureCredentials")(function* (
    row: AgentAccountRow,
  ) {
    const token = row.hookToken ?? (yield* randomHex);
    const secret = row.webhookSecret ?? (yield* randomHex);
    if (row.hookToken === null || row.webhookSecret === null) {
      yield* store.patchAccount(
        row.accountId,
        { hookToken: token, webhookSecret: secret },
        isoNow(yield* Clock.currentTimeMillis),
      );
    }
    return { token, secret };
  });

  const webhookInput = Effect.fn("JiraAgentService.webhookInput")(function* (row: AgentAccountRow) {
    const publicUrl = yield* publicUrlOf;
    if (publicUrl === null) {
      return yield* fail(
        "not-configured",
        "This host has no public address for Jira to send webhooks to. Set one in Public access first.",
      );
    }
    const { token, secret } = yield* ensureCredentials(row);
    const routes = (yield* store.listRoutes(row.accountId)).filter((route) => route.enabled);
    return {
      publicUrl,
      input: {
        name: `J4 Code agent (${hostName()})`,
        url: `${publicUrl}${hookPathOf(token)}`,
        events: [...JIRA_AGENT_WEBHOOK_EVENTS],
        jql: webhookJql(routes.map((route) => route.projectKey)),
        secret,
      },
    };
  });

  const registerWebhook: JiraAgentService["Service"]["registerWebhook"] = Effect.fn(
    "JiraAgentService.registerWebhook",
  )(function* (input) {
    return yield* mutateStatus(
      Effect.gen(function* () {
        const row = yield* requireAccount(input.accountId);
        const admin = yield* jira(row, api.hasGlobalAdmin);
        yield* store.setConfig(CONFIG.canRegister(accountKey(row.accountId)), admin ? "1" : "0");
        if (!admin) {
          return yield* fail(
            "forbidden",
            "This Jira account is not a Jira administrator, so it cannot register a webhook. Copy the values to an admin instead.",
          );
        }
        const built = yield* webhookInput(row);
        const fresh = (yield* store.getAccount(row.accountId)) ?? row;
        const stamp = isoNow(yield* Clock.currentTimeMillis);
        if (fresh.webhookRegistered && fresh.webhookId !== null) {
          yield* jira(fresh, api.updateWebhook(fresh.webhookId, built.input));
          yield* store.patchAccount(row.accountId, { lastPublicUrl: built.publicUrl }, stamp);
          return;
        }
        const created = yield* jira(fresh, api.registerWebhook(built.input));
        yield* store.patchAccount(
          row.accountId,
          {
            webhookMode: "registered",
            webhookId: created.id,
            webhookRegistered: true,
            lastPublicUrl: built.publicUrl,
          },
          stamp,
        );
        yield* store.setConfig(CONFIG.webhookSkipped(accountKey(row.accountId)), null);
      }),
    );
  });

  const showWebhook: JiraAgentService["Service"]["showWebhook"] = Effect.fn(
    "JiraAgentService.showWebhook",
  )(function* (input) {
    yield* allowed();
    const row = yield* requireAccount(input.accountId);
    const built = yield* webhookInput(row);
    yield* notifyChanged;
    return {
      values: {
        name: built.input.name,
        url: built.input.url,
        secret: built.input.secret,
        events: built.input.events,
        jql: built.input.jql,
      },
      status: yield* status,
    };
  });

  const chooseWebhook: JiraAgentService["Service"]["chooseWebhook"] = Effect.fn(
    "JiraAgentService.chooseWebhook",
  )(function* (input) {
    return yield* mutateStatus(
      Effect.gen(function* () {
        const row = yield* requireAccount(input.accountId);
        const stamp = isoNow(yield* Clock.currentTimeMillis);
        if (input.choice === "manual") {
          const publicUrl = yield* publicUrlOf;
          if (row.hookToken === null || row.webhookSecret === null) {
            return yield* fail("invalid-input", "Show the webhook values first.");
          }
          yield* store.patchAccount(
            row.accountId,
            { webhookMode: "manual", lastPublicUrl: publicUrl },
            stamp,
          );
          yield* store.setConfig(CONFIG.webhookSkipped(accountKey(row.accountId)), null);
          return;
        }
        yield* unregister(row);
        yield* store.patchAccount(
          row.accountId,
          {
            webhookMode: "none",
            webhookId: null,
            webhookRegistered: false,
            hookToken: null,
            webhookSecret: null,
          },
          stamp,
        );
        yield* store.setConfig(CONFIG.webhookSkipped(accountKey(row.accountId)), "1");
      }),
    );
  });

  const removeWebhook: JiraAgentService["Service"]["removeWebhook"] = Effect.fn(
    "JiraAgentService.removeWebhook",
  )(function* (input) {
    return yield* teardownStatus(
      Effect.gen(function* () {
        const row = yield* requireAccount(input.accountId);
        yield* unregister(row);
        yield* store.patchAccount(
          row.accountId,
          {
            webhookMode: "none",
            webhookId: null,
            webhookRegistered: false,
            hookToken: null,
            webhookSecret: null,
          },
          isoNow(yield* Clock.currentTimeMillis),
        );
      }),
    );
  });

  /** Brings one registered webhook in line with the routes and the public address. */
  const syncWebhook = Effect.fn("JiraAgentService.syncWebhook")(function* (row: AgentAccountRow) {
    if (row.webhookMode !== "registered" || row.webhookId === null) return;
    const built = yield* webhookInput(row);
    if (
      built.input.jql === webhookJql([]) &&
      (yield* store.listRoutes(row.accountId)).length === 0
    ) {
      return;
    }
    yield* jira(row, api.updateWebhook(row.webhookId, built.input));
    yield* store.patchAccount(
      row.accountId,
      { lastPublicUrl: built.publicUrl },
      isoNow(yield* Clock.currentTimeMillis),
    );
  });

  const syncWebhooks: JiraAgentService["Service"]["syncWebhooks"] = Effect.gen(function* () {
    if (policyBlock(policy) !== null) return;
    const publicUrl = yield* publicUrlOf;
    for (const row of yield* store.listAccounts) {
      // Only a changed address needs the webhook updated here; route changes sync as they are saved.
      if (row.lastPublicUrl === publicUrl) continue;
      yield* syncWebhook(row).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not update the Jira webhook", { code: error.code }),
        ),
      );
    }
  });

  const listProjects: JiraAgentService["Service"]["listProjects"] = Effect.fn(
    "JiraAgentService.listProjects",
  )(function* (input) {
    yield* allowed();
    const row = yield* requireAccount(input.accountId);
    const projects = yield* jira(row, api.projects());
    const found = yield* Effect.forEach(projects, (project) =>
      store.routeConflict({ accountId: row.accountId, projectKey: project.key }).pipe(
        Effect.map((conflict) => ({
          key: project.key,
          name: project.name,
          routedByOtherAccount: conflict !== null,
        })),
      ),
    );
    return { projects: found };
  });

  const saveRoute: JiraAgentService["Service"]["saveRoute"] = Effect.fn(
    "JiraAgentService.saveRoute",
  )(function* ({ route }) {
    return yield* mutateStatus(
      Effect.gen(function* () {
        const row = yield* requireAccount(route.accountId);
        const conflict = yield* store.routeConflict({
          accountId: route.accountId,
          projectKey: route.projectKey,
        });
        if (conflict !== null) {
          return yield* fail(
            "route-conflict",
            `Another agent account on ${row.site} already routes ${route.projectKey}. A project is routed by one account.`,
          );
        }
        yield* store.upsertRoute(route);
        yield* syncWebhook((yield* store.getAccount(row.accountId)) ?? row).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not update the Jira webhook", { code: error.code }),
          ),
        );
      }),
    );
  });

  const deleteRoute: JiraAgentService["Service"]["deleteRoute"] = Effect.fn(
    "JiraAgentService.deleteRoute",
  )(function* (input) {
    return yield* teardownStatus(
      Effect.gen(function* () {
        const row = yield* requireAccount(input.accountId);
        yield* store.deleteRoute(input.accountId, input.projectKey);
        yield* syncWebhook(row).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not update the Jira webhook", { code: error.code }),
          ),
        );
      }),
    );
  });

  const findUsers: JiraAgentService["Service"]["findUsers"] = Effect.fn(
    "JiraAgentService.findUsers",
  )(function* (input) {
    yield* allowed();
    const row = yield* requireAccount(input.accountId);
    const query = input.query.trim();
    if (query === "") return { users: [] };
    const users =
      input.projectKey === undefined || input.projectKey === ""
        ? yield* jira(row, api.findUsers(query))
        : (yield* jira(row, api.assignable(input.projectKey, { query }))).users;
    return {
      users: users.flatMap((user) =>
        userId(user) === ""
          ? []
          : [{ accountId: userId(user), displayName: user.displayName ?? userId(user) }],
      ),
    };
  });

  const startTest: JiraAgentService["Service"]["startTest"] = Effect.fn(
    "JiraAgentService.startTest",
  )(function* (input) {
    return yield* mutateStatus(
      Effect.gen(function* () {
        const row = yield* requireAccount(input.accountId);
        const now = yield* Clock.currentTimeMillis;
        yield* armTestProgress(store, null);
        yield* store.setConfig(CONFIG.testStartedAt, String(now));
        const key = input.issueKey?.trim();
        if (key === undefined || key === "") return;
        const issue = yield* jira(row, api.getAgentIssue(key)).pipe(Effect.result);
        if (issue._tag === "Failure") {
          yield* patchTestProgress(store, null, { error: issue.failure.message });
          return;
        }
        const projectKey = issue.success.projectKey ?? key.split("-")[0] ?? key;
        const route = yield* store.getRoute(row.accountId, projectKey);
        if (route === null || !route.enabled) {
          yield* patchTestProgress(store, null, {
            error: `Project ${projectKey} is not enabled for the agent.`,
          });
          return;
        }
        // Reads the issue now, so a comment or assignment made just before is seen at once.
        yield* poller.processIssue(row.accountId, issue.success.key, {
          via: "poll",
          seedFrom: now - JiraAgentPoller.POLL_MARGIN_MS,
        });
      }),
    );
  });

  const listSessionRows: JiraAgentService["Service"]["listSessionRows"] = Effect.fn(
    "JiraAgentService.listSessionRows",
  )(function* (input) {
    yield* allowed();
    return yield* store.listSessions({
      ...(input.activeOnly === true ? { activeOnly: true } : {}),
      limit: input.limit ?? 50,
    });
  });

  const inspectSession: JiraAgentService["Service"]["inspectSession"] = Effect.fn(
    "JiraAgentService.inspectSession",
  )(function* (input) {
    yield* allowed();
    const session =
      input.sessionId !== undefined
        ? yield* store.getSession(input.sessionId)
        : input.threadId !== undefined
          ? yield* store.findByThread(input.threadId)
          : null;
    if (session === null) return yield* fail("not-found", "No such Jira agent session.");
    return { session, unsent: yield* store.pendingOutboxCount(session.sessionId) };
  });

  return JiraAgentService.of({
    blocked,
    status,
    watchStatus,
    watchSessions,
    sessions,
    checkPublicUrl,
    listAccounts: listAccountsEffect(),
    selectAccount,
    reconnect,
    removeAccount,
    setEnabled,
    registerWebhook,
    showWebhook,
    chooseWebhook,
    removeWebhook,
    listProjects,
    saveRoute,
    deleteRoute,
    findUsers,
    startTest,
    syncWebhooks,
    listSessionRows,
    inspectSession,
    notifyChanged,
  });
});

/**
 * Needs JiraAgentStore, JiraApi, JiraAgentSiteLimiter, JiraAgentOutbox, JiraAgentSessions,
 * JiraAgentPoller, IssueTrackerConnections, HttpClient, ManagedPolicy and PublicAccess.
 */
export const layer = Layer.effect(JiraAgentService, make);

const refuse = Effect.fn("JiraAgentService.disabled")(function* () {
  return yield* fail("unavailable", "The Jira agent is not running here.");
});

/** For hosts and tests that serve the RPC surface without the agent. */
export const layerDisabled = Layer.succeed(
  JiraAgentService,
  JiraAgentService.of({
    blocked: Effect.succeed(null),
    status: Effect.die("The Jira agent is not running here."),
    watchStatus: Stream.empty,
    watchSessions: Stream.empty,
    sessions: Effect.succeed([]),
    checkPublicUrl: refuse,
    listAccounts: refuse(),
    selectAccount: refuse,
    reconnect: refuse,
    removeAccount: refuse,
    setEnabled: refuse,
    registerWebhook: refuse,
    showWebhook: refuse,
    chooseWebhook: refuse,
    removeWebhook: refuse,
    listProjects: refuse,
    saveRoute: refuse,
    deleteRoute: refuse,
    findUsers: refuse,
    startTest: refuse,
    syncWebhooks: Effect.void,
    listSessionRows: refuse,
    inspectSession: refuse,
    notifyChanged: Effect.void,
  }),
);
