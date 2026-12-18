/**
 * `t3 linear setup | status | disconnect <org>`: the Linear agent wizard for a headless host.
 * Fork file; the prompt-free parts are exported and unit-tested, the rest talks to the running
 * server over its WebSocket RPCs, like the web wizard in `components/linearAgent/`.
 */
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  AuthStandardClientScopes,
  LinearAgentError,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  RuntimeMode,
  WS_METHODS,
  WsRpcGroup,
  type LinearAgentPublicUrlCheckResult,
  type LinearAgentStatus,
  type LinearAgentTeamRoute,
} from "@t3tools/contracts";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, GlobalFlag, Prompt } from "effect/cli";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { type CliPublicAccess, publicAccessRows, readCliPublicAccess } from "./publicAccess.ts";
import { serverClient } from "./runningServer.ts";

export class LinearCliError extends Schema.TaggedError<LinearCliError>()("LinearCliError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

type Status = LinearAgentStatus;
type Install = Status["installs"][number];

type BlockedFields = Pick<Status, "state" | "blockedBy" | "blockedReasonCode">;

const BLOCKED_LIMITS: Record<NonNullable<Status["blockedReasonCode"]>, string> = {
  "linear-agent": "turns off the Linear agent",
  "public-access": "turns off public access, which the Linear agent needs",
  "webhook-tasks": "turns off webhook tasks, which the Linear agent needs",
};

/** The policy and the limit that block the agent, worded like the web client; null when not blocked. */
function blockedReasonText(status: BlockedFields): string | null {
  if (status.state !== "blocked") return null;
  const policy =
    status.blockedBy === null ? "An administrator's policy" : `${status.blockedBy}'s policy`;
  const limit =
    status.blockedReasonCode === null
      ? "does not allow the Linear agent"
      : BLOCKED_LIMITS[status.blockedReasonCode];
  return `${policy} ${limit}.`;
}

/** Why the agent cannot be set up or changed here, or null when it can. */
export function blockedMessage(status: BlockedFields) {
  const reason = blockedReasonText(status);
  return reason === null ? null : `${reason} Nothing was changed.`;
}

/** The same words the web and mobile clients use. */
function stateLabel(status: Pick<Status, "state" | "blockedBy">): string {
  switch (status.state) {
    case "off":
      return "Off";
    case "setup-needed":
      return "Set up needed";
    case "ready":
      return "Ready";
    case "needs-reconnect":
      return "Needs reconnect";
    case "blocked":
      return status.blockedBy === null
        ? "Blocked by policy"
        : `Blocked by ${status.blockedBy} policy`;
  }
}

const INSTALL_LABELS: Record<Install["status"], string> = {
  connected: "Connected",
  "needs-reconnect": "Needs reconnect",
  revoked: "Revoked: reconnect",
};

export function formatPublicUrlCheck(check: LinearAgentPublicUrlCheckResult): string {
  if (check.ok) {
    const latency = check.latencyMs === null ? "" : ` (${check.latencyMs} ms)`;
    return `✓ ${check.url} reaches this host${latency}.${check.warning ? ` Warning: ${check.warning}` : ""}`;
  }
  const why = check.message ?? check.failure ?? "unreachable";
  return `✗ ${check.url} did not reach this host: ${why}`;
}

/** The values to paste into Linear's "new application" form. */
export function formatLinearAppInstructions(
  status: Pick<
    Status,
    | "appName"
    | "callbackUrls"
    | "webhookUrl"
    | "appEvents"
    | "authorizationEvents"
    | "scopes"
    | "newAppUrl"
  >,
): ReadonlyArray<string> {
  return [
    `Create a Linear OAuth application at ${status.newAppUrl} and enter:`,
    `  Application name:  ${status.appName}`,
    "  Developer name, Developer URL and Description can be anything.",
    "  Redirect URIs (one per line):",
    ...status.callbackUrls.map((url) => `    ${url}`),
    "  Turn on Webhooks, with:",
    `    Webhook URL:     ${status.webhookUrl ?? "(check the public URL first)"}`,
    `    App events:      ${status.appEvents.join(", ")}`,
    `    Authorization events: ${status.authorizationEvents.join(", ")}`,
    "  Leave Public and Client credentials off.",
    `  Scopes (requested when you install, nothing to enter): ${status.scopes.join(" ")}`,
    "",
    "Then copy the webhook signing secret from the form, and the client ID and client secret from the application page after you create it.",
  ];
}

/** Project, pipeline and linked environment names by id, when the server could list them. */
export interface StatusNames {
  readonly projects?: ReadonlyMap<string, string>;
  readonly pipelines?: ReadonlyMap<string, string>;
  readonly environments?: ReadonlyMap<string, string>;
}

const routeLine = (route: LinearAgentTeamRoute, names: StatusNames) => {
  const access = route.accessRemoved
    ? "Linear removed access"
    : route.enabled
      ? "allowed"
      : "not allowed";
  const work =
    route.defaultPipelineId === null
      ? "starts a chat"
      : `pipeline ${names.pipelines?.get(route.defaultPipelineId) ?? route.defaultPipelineId}`;
  const project =
    route.projectId === null
      ? "from issue tracker binding"
      : (names.projects?.get(route.projectId) ?? route.projectId);
  return `  ${route.teamKey} ${route.teamName}: ${access}; ${work}; project ${project}; permissions ${
    route.runtimeMode ?? "server default"
  }`;
};

const TUNNEL_COMMANDS =
  "`t3 environment public-url <url>` sets a URL you already have, `t3 environment tunnel <provider>` starts a tunnel with the server.";

/**
 * Why this host has no public URL, from Public access's tunnel state: a configured tunnel that is
 * starting, failed or not installed is named, so nobody is told to start one that exists.
 */
export function noPublicUrlText(publicAccess: CliPublicAccess | null, product = "Linear"): string {
  if (publicAccess?.refusedBy !== undefined) {
    return `${publicAccess.refusedBy}'s policy does not allow public access, so ${product} cannot reach this host.`;
  }
  const tunnel = publicAccess?.setting?.tunnel;
  if (tunnel === undefined) {
    return `This host has no public URL, so ${product} cannot reach it. ${TUNNEL_COMMANDS}`;
  }
  const state = publicAccess?.runtime?.tunnel;
  switch (state?.state) {
    case "starting":
      return `The ${tunnel.provider} tunnel is starting. ${product} reaches this host once it is up.`;
    case "failed":
      return `The ${tunnel.provider} tunnel failed: ${state.error}. ${product} cannot reach this host until it runs; \`t3 environment tunnel\` shows its state.`;
    case "cli-missing":
      return `The ${tunnel.provider} command is not installed or not on PATH, so the tunnel cannot start and ${product} cannot reach this host.`;
    case "running":
    case "off":
    case undefined:
      return `A ${tunnel.provider} tunnel is set but gives no public URL yet. \`t3 environment tunnel\` shows its state.`;
  }
}

/** What `t3 linear status` prints. Secrets never appear: only the hints the server sends. */
export function formatStatus(
  status: Status,
  names: StatusNames = {},
  publicAccess: CliPublicAccess | null = null,
): ReadonlyArray<string> {
  const lines = [
    `State: ${stateLabel(status)}${status.enabled ? " (enabled)" : " (master switch off)"}`,
  ];
  const blocked = blockedReasonText(status);
  if (blocked !== null) lines.push(blocked);
  lines.push(
    `Public URL: ${status.publicUrl ?? "not set"}${
      status.publicUrlCheck ? `: ${formatPublicUrlCheck(status.publicUrlCheck)}` : ""
    }`,
  );
  if (publicAccess !== null) {
    const tunnel = publicAccessRows(publicAccess).find(([label]) => label === "Tunnel");
    lines.push(`Tunnel: ${tunnel?.[1] ?? "none"}`);
  }
  lines.push(
    `App: ${status.appName}, client ID ${status.clientId ?? "not set"}, client secret ${
      status.clientSecretHint ?? "not set"
    }, webhook secret ${status.webhookSecretHint ?? "not set"}`,
  );
  if (status.appUrl !== null) lines.push(`Linear app set up for: ${status.appUrl}`);
  if (status.appUrl !== null && status.publicUrl === null) {
    lines.push(noPublicUrlText(publicAccess));
  } else if (status.publicUrlChanged) {
    lines.push(
      `The public URL changed (the Linear app uses ${status.appUrl}). Update its webhook URL and redirect URIs, then run \`t3 linear setup\` to confirm.`,
    );
  }
  if (status.webhookMaybeDisabled) {
    lines.push("No webhook delivery arrived after the last test. Linear may have disabled it.");
  }
  lines.push(
    status.lastDeliveryAt === null
      ? "Last webhook delivery: none"
      : `Last webhook delivery: ${status.lastDeliveryAt}`,
  );
  lines.push("Workspaces:");
  if (status.installs.length === 0) lines.push("  none");
  for (const install of status.installs) {
    lines.push(
      `  ${install.organizationName} (${install.organizationId}): ${INSTALL_LABELS[install.status]}`,
    );
  }
  lines.push("Routes:");
  if (status.routes.length === 0) lines.push("  none");
  for (const route of status.routes) lines.push(routeLine(route, names));
  if (status.workerEnvironmentIds.length > 0) {
    const machines = status.workerEnvironmentIds.map((id) => names.environments?.get(id) ?? id);
    lines.push(`Machines that take Linear work: this machine, ${machines.join(", ")}`);
  }
  return lines;
}

export type SetupStepId = "public-url" | "create-app" | "install" | "route" | "test";

/** The checklist `setup` prints first; a done step is offered as "keep" rather than skipped. */
const hasAppCredentials = (status: Status) =>
  status.clientId !== null && status.clientSecretHint !== null && status.webhookSecretHint !== null;

function planSetup(status: Status): ReadonlyArray<{ step: SetupStepId; done: boolean }> {
  return [
    { step: "public-url", done: status.publicUrl !== null && status.publicUrlCheck?.ok === true },
    { step: "create-app", done: hasAppCredentials(status) && !status.publicUrlChanged },
    { step: "install", done: status.installs.some((i) => i.status === "connected") },
    // Same rules as the web wizard's `linearAgentWizardStepDone` (client-runtime, which the
    // server does not depend on): any allowed team counts, and the test counts once work starts.
    { step: "route", done: status.routes.some((route) => route.enabled) },
    { step: "test", done: status.test.workLaunched },
  ];
}

/** A workspace by id, URL key or name (case-insensitive); null when none or several match. */
export function resolveInstall(status: Pick<Status, "installs">, text: string): Install | null {
  const wanted = text.trim().toLowerCase();
  const matches = status.installs.filter(
    (install) =>
      install.organizationId.toLowerCase() === wanted ||
      install.urlKey?.toLowerCase() === wanted ||
      install.organizationName.toLowerCase() === wanted,
  );
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

/** An install that is new, or whose tokens were refreshed, since `before`. */
export function findNewInstall(before: Status, after: Status): Install | null {
  const seen = new Map(before.installs.map((i) => [i.organizationId, i.updatedAt]));
  return (
    after.installs.find(
      (install) =>
        install.status === "connected" && seen.get(install.organizationId) !== install.updatedAt,
    ) ?? null
  );
}

const TEST_TICKS = [
  ["webhookReceived", "Webhook received"],
  ["signatureOk", "Signature verified"],
  ["thoughtPosted", "First activity posted to Linear"],
  ["workLaunched", "Chat or pipeline started"],
] as const;

/** Ticks that turned on since `previous`, plus the failure once, for the test step. */
function newTestTicks(previous: Status["test"] | null, next: Status["test"]) {
  const lines = TEST_TICKS.filter(([key]) => next[key] && !previous?.[key]).map(
    ([, label]) => `✓ ${label}`,
  );
  if (next.error !== null && next.error !== previous?.error) lines.push(`✗ ${next.error}`);
  return lines;
}

const testFinished = (test: Status["test"]) => test.workLaunched || test.error !== null;

export const RUNTIME_MODE_CHOICES = [
  { title: "Server default", value: null },
  ...RuntimeMode.literals.map((mode) => ({ title: mode, value: mode })),
] as const;

const makeRpcClient = RpcClient.make(WsRpcGroup);
type RpcClientOf = Effect.Success<typeof makeRpcClient>;

const isLinearAgentError = Schema.is(LinearAgentError);
const isLinearCliError = Schema.is(LinearCliError);

const toCliError = (cause: unknown): LinearCliError => {
  if (isLinearCliError(cause)) return cause;
  if (isLinearAgentError(cause)) return new LinearCliError({ detail: cause.message, cause });
  const detail =
    Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message)
      ? cause.message
      : "unknown error";
  return new LinearCliError({
    detail: `The server could not complete the request: ${detail}`,
    cause,
  });
};

const SESSION_TTL = Duration.hours(2);

/** The WebSocket RPC client type the CLI agent wizards (Linear, Jira) talk through. */
export type CliRpcClient = RpcClientOf;
export type CliHttpClient = Effect.Success<ReturnType<typeof serverClient>>;

/**
 * Connects a CLI session to the running server (short-lived scoped session, WebSocket RPC client,
 * HTTP client) and runs `run` against the agent API `makeApi` builds. Shared by `t3 linear` and
 * `t3 jira`; `toError` turns anything that fails into the caller's CLI error.
 */
export const withCliServer = Effect.fn("cli.withCliServer")(function* <
  Api,
  A,
  E,
  R,
  CliError extends { readonly message: string },
>(
  flags: { readonly baseDir: Option.Option<string> },
  options: {
    readonly label: string;
    readonly missingServer: (baseDir: string) => CliError;
    readonly toError: (cause: unknown) => CliError;
    readonly makeApi: (
      client: RpcClientOf,
      http: CliHttpClient,
      baseDir: Option.Option<string>,
    ) => Api;
  },
  run: (api: Api) => Effect.Effect<A, E, R>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel);
  return yield* Effect.gen(function* () {
    const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (Option.isNone(runtimeState)) {
      return yield* Effect.fail(options.missingServer(config.baseDir));
    }
    const origin = runtimeState.value.origin;
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* Effect.acquireRelease(
      environmentAuth.issueSession({
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthSettingsWriteScope],
        subject: "cli",
        label: options.label,
        ttl: SESSION_TTL,
      }),
      ({ sessionId }) =>
        environmentAuth.revokeSession(sessionId).pipe(Effect.ignore({ log: true })),
    );
    const url = new URL("/ws", origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, ORCHESTRATION_PROTOCOL_VERSION_TEXT);
    const protocol = Layer.effect(
      RpcClient.Protocol,
      RpcClient.makeProtocolSocket({
        retryTransientErrors: false,
        retryPolicy: Schedule.recurs(0),
      }),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          Socket.layerWebSocket(url.href, {
            openTimeout: "15 seconds",
            headers: { authorization: `Bearer ${session.token}` },
          }).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor)),
          RpcSerialization.layerJson,
        ),
      ),
    );
    const client = yield* makeRpcClient.pipe(Effect.provide(yield* Layer.build(protocol)));
    const http = yield* serverClient(origin, AuthStandardClientScopes);
    return yield* run(options.makeApi(client, http, flags.baseDir));
  }).pipe(
    Effect.scoped,
    Effect.mapError(options.toError),
    // Expected outcomes for a script: one line on stderr instead of a logged stack trace.
    Effect.tapError((error) => Console.error(error.message)),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
      ),
    ),
  );
});

const withLinearServer = <A, E, R>(
  flags: { readonly baseDir: Option.Option<string> },
  run: (api: LinearApi) => Effect.Effect<A, E, R>,
) =>
  withCliServer(
    flags,
    {
      label: "t3 linear cli",
      missingServer: (baseDir) =>
        new LinearCliError({
          detail: `No running T3 Code server uses ${baseDir}. Start it, then retry. The Linear agent runs inside the server.`,
        }),
      toError: toCliError,
      makeApi: makeLinearApi,
    },
    run,
  );

type HttpClient = CliHttpClient;

const makeLinearApi = (client: RpcClientOf, http: HttpClient, baseDir: Option.Option<string>) => {
  const call = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError(toCliError));
  return {
    status: call(
      client[WS_METHODS.linearAgentSubscribeStatus]({}).pipe(
        Stream.take(1),
        Stream.runHead,
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(new LinearCliError({ detail: "The server sent no status." })),
            onSome: Effect.succeed,
          }),
        ),
      ),
    ),
    saveApp: (
      input: (typeof client)[typeof WS_METHODS.linearAgentSaveApp] extends (i: infer I) => unknown
        ? I
        : never,
    ) => call(client[WS_METHODS.linearAgentSaveApp](input)),
    checkPublicUrl: call(client[WS_METHODS.linearAgentCheckPublicUrl]({})),
    /** Public access as `t3 status` reads it; null when it cannot be read. */
    publicAccess: readCliPublicAccess(baseDir).pipe(
      Effect.map((info): CliPublicAccess | null => info),
      Effect.orElseSucceed(() => null),
    ),
    startInstall: (callback: "public" | "loopback") =>
      call(client[WS_METHODS.linearAgentStartInstall]({ callback })),
    disconnectWorkspace: (organizationId: Install["organizationId"]) =>
      call(client[WS_METHODS.linearAgentDisconnectWorkspace]({ organizationId })),
    setEnabled: (enabled: boolean) => call(client[WS_METHODS.linearAgentSetEnabled]({ enabled })),
    listTeams: (organizationId: Install["organizationId"]) =>
      call(client[WS_METHODS.linearAgentListTeams]({ organizationId })),
    saveRoute: (
      route: Parameters<(typeof client)[typeof WS_METHODS.linearAgentSaveRoute]>[0]["route"],
    ) => call(client[WS_METHODS.linearAgentSaveRoute]({ route })),
    startTest: (organizationId: Install["organizationId"], issueIdentifier: string) =>
      call(client[WS_METHODS.linearAgentStartTest]({ organizationId, issueIdentifier })),
    /** Best effort: the route questions fall back to "none" when these are unavailable. */
    projects: call(http.projects.snapshot({ headers: {} })).pipe(
      Effect.map((snapshot) => snapshot.projects),
      Effect.orElseSucceed(() => []),
    ),
    pipelines: call(
      client[WS_METHODS.pipelinesSubscribe]({}).pipe(
        Stream.take(1),
        Stream.runHead,
        Effect.map((head) => (Option.isSome(head) ? head.value.pipelines : [])),
      ),
    ).pipe(Effect.orElseSucceed(() => [])),
    /** Linked environments by label, to name the machines that take Linear work. */
    environments: call(client[WS_METHODS.peerLinksNames]({})).pipe(
      Effect.map((listed) => listed.links),
      Effect.orElseSucceed(() => []),
    ),
  };
};
type LinearApi = ReturnType<typeof makeLinearApi>;

const cancelled = () =>
  new LinearCliError({ detail: "Cancelled. Re-run `t3 linear setup` to continue." });
const ask = <A>(prompt: Prompt.Prompt<A>) => Prompt.run(prompt).pipe(Effect.mapError(cancelled));
const askText = (
  message: string,
  options?: { default?: string; validate?: (value: string) => Effect.Effect<string, string> },
) => ask(Prompt.String({ message, ...options }));
const askSecret = (message: string) =>
  ask(Prompt.Hidden({ message })).pipe(Effect.map((secret) => Redacted.value(secret).trim()));
const askYesNo = (message: string, initial: boolean) => ask(Prompt.Confirm({ message, initial }));
const askChoice = <A>(message: string, choices: ReadonlyArray<{ title: string; value: A }>) =>
  ask(Prompt.Select({ message, choices }));

const printLines = (lines: ReadonlyArray<string>) =>
  Effect.forEach(lines, (l) => Console.log(l), { discard: true });

const POLL_EVERY = Duration.seconds(2);
const INSTALL_POLLS = 300;
const TEST_POLLS = 60;
const WAITING = "waiting" as const;

/** Runs the reachability check, then re-reads the status: the check creates the webhook URL. */
export const checkPublicUrl = Effect.fn("cli.linear.checkPublicUrl")(function* (
  api: Pick<LinearApi, "status" | "checkPublicUrl">,
) {
  const check = yield* api.checkPublicUrl;
  return { check, status: yield* api.status };
});

const publicUrlStep = Effect.fn("cli.linear.publicUrlStep")(function* (
  api: LinearApi,
  status: Status,
) {
  let current = status;
  while (true) {
    if (current.publicUrl === null) {
      yield* Console.log(
        `${noPublicUrlText(yield* api.publicAccess)}\n` +
          "You can also set it in Settings → Sharing & access → Public access.",
      );
      if (!(yield* askYesNo("Check again?", true))) {
        return yield* new LinearCliError({
          detail: "Set a public URL, then re-run `t3 linear setup`.",
        });
      }
      current = yield* api.status;
      continue;
    }
    yield* Console.log(`Public URL: ${current.publicUrl}`);
    yield* Console.log("Checking that Linear could reach this host…");
    const checked = yield* checkPublicUrl(api);
    yield* Console.log(formatPublicUrlCheck(checked.check));
    current = checked.status;
    if (
      checked.check.ok ||
      (yield* askYesNo("The check failed. Continue with this URL anyway?", false))
    ) {
      return current;
    }
  }
});

/** The public URL changed but the app is set up: print the new URLs and confirm, no credentials. */
const appUrlStep = Effect.fn("cli.linear.appUrlStep")(function* (api: LinearApi, status: Status) {
  yield* printLines([
    "",
    `The public URL changed. The Linear app still uses ${status.appUrl}.`,
    "In the Linear app's settings, replace:",
    "  Redirect URIs (one per line):",
    ...status.callbackUrls.map((url) => `    ${url}`),
    `  Webhook URL:       ${status.webhookUrl ?? "(check the public URL first)"}`,
    "",
  ]);
  if (!(yield* askYesNo("Is the Linear app set to these URLs now?", true))) {
    yield* Console.log(
      "Linear keeps posting to the old URL until you update the app. Run `t3 linear setup` again to confirm.",
    );
    return status;
  }
  const saved = yield* api.saveApp({ appUrlUpdated: true });
  yield* Console.log("Saved.");
  return saved;
});

const appStep = Effect.fn("cli.linear.appStep")(function* (api: LinearApi, status: Status) {
  yield* printLines(["", ...formatLinearAppInstructions(status), ""]);
  const clientId = yield* askText(
    "Client ID",
    status.clientId === null ? {} : { default: status.clientId },
  );
  const clientSecret = yield* askSecret(
    status.clientSecretHint === null
      ? "Client secret (hidden)"
      : `Client secret (hidden, Enter keeps ${status.clientSecretHint})`,
  );
  const webhookSecret = yield* askSecret(
    status.webhookSecretHint === null
      ? "Webhook signing secret (hidden)"
      : `Webhook signing secret (hidden, Enter keeps ${status.webhookSecretHint})`,
  );
  const appUpdated =
    status.publicUrlChanged && (yield* askYesNo("Is the Linear app set to these URLs now?", true));
  const saved = yield* api.saveApp({
    clientId,
    ...(clientSecret === "" ? {} : { clientSecret }),
    ...(webhookSecret === "" ? {} : { webhookSecret }),
    ...(appUpdated ? { appUrlUpdated: true } : {}),
  });
  yield* Console.log(
    `Saved. Client secret ${saved.clientSecretHint ?? "not set"}, webhook secret ${saved.webhookSecretHint ?? "not set"}.`,
  );
  return saved;
});

const installStep = Effect.fn("cli.linear.installStep")(function* (api: LinearApi, before: Status) {
  const onHost = yield* askYesNo(
    "Will you open the authorize link in a browser on this host?",
    false,
  );
  const { authorizeUrl } = yield* api.startInstall(onHost ? "loopback" : "public");
  yield* printLines([
    "",
    "A Linear workspace admin opens this link and approves the app:",
    `  ${authorizeUrl}`,
    "",
    "Waiting for the approval (Ctrl-C to stop)…",
  ]);
  return yield* api.status.pipe(
    Effect.flatMap((now) => {
      const install = findNewInstall(before, now);
      return install === null ? Effect.fail(WAITING) : Effect.succeed({ now, install });
    }),
    Effect.retry({
      schedule: Schedule.spaced(POLL_EVERY),
      while: (error) => error === WAITING,
      times: INSTALL_POLLS,
    }),
    Effect.mapError((error) =>
      error === WAITING
        ? new LinearCliError({
            detail: "Timed out waiting for the install. Re-run `t3 linear setup` to try again.",
          })
        : error,
    ),
  );
});

const routeStep = Effect.fn("cli.linear.routeStep")(function* (
  api: LinearApi,
  status: Status,
  install: Install,
) {
  const { teams } = yield* api.listTeams(install.organizationId);
  const projects = yield* api.projects;
  const pipelines = yield* api.pipelines;
  yield* Console.log(`\nTeams in ${install.organizationName}:`);
  for (const team of teams) {
    const existing = status.routes.find(
      (route) => route.organizationId === install.organizationId && route.teamId === team.id,
    );
    const enabled = yield* askYesNo(
      `Let J4 work on ${team.key} (${team.name})?`,
      existing?.enabled ?? false,
    );
    if (!enabled && existing === undefined) continue;
    const projectId = enabled
      ? yield* askChoice("J4 project", [
          { title: "From issue tracker binding", value: null },
          ...projects.map((p) => ({ title: p.title, value: p.id })),
        ])
      : (existing?.projectId ?? null);
    const defaultPipelineId = enabled
      ? yield* askChoice("Default for new sessions", [
          { title: "Chat", value: null },
          ...pipelines.map((p) => ({ title: `Pipeline: ${p.name}`, value: p.id })),
        ])
      : (existing?.defaultPipelineId ?? null);
    const runtimeMode = enabled
      ? yield* askChoice("Permissions (managed policy may lower it)", RUNTIME_MODE_CHOICES)
      : (existing?.runtimeMode ?? null);
    yield* api.saveRoute({
      organizationId: install.organizationId,
      teamId: team.id,
      teamKey: team.key,
      teamName: team.name,
      enabled,
      projectId,
      defaultPipelineId,
      runtimeMode,
      allowedUserIds: existing?.allowedUserIds ?? null,
    });
    yield* Console.log(`Saved ${team.key}.`);
  }
});

const testStep = Effect.fn("cli.linear.testStep")(function* (api: LinearApi, install: Install) {
  if (!(yield* askYesNo("Run a test now?", true))) return;
  const identifier = yield* askText("Issue to test with (for example ENG-12, Enter to skip)", {});
  if (identifier.trim() === "") return;
  let previous: Status["test"] | null = null;
  yield* api.startTest(install.organizationId, identifier.trim());
  yield* Console.log("Waiting for the test session…");
  const finished = yield* api.status.pipe(
    Effect.tap((now) => printLines(newTestTicks(previous, now.test))),
    Effect.tap((now) => Effect.sync(() => void (previous = now.test))),
    Effect.filterOrFail(
      (now) => testFinished(now.test),
      () => WAITING,
    ),
    Effect.retry({
      schedule: Schedule.spaced(POLL_EVERY),
      while: (error) => error === WAITING,
      times: TEST_POLLS,
    }),
    Effect.option,
  );
  if (Option.isNone(finished)) {
    yield* Console.log(
      "No result yet. Linear may have disabled the webhook after repeated failures; check the webhook in Linear.",
    );
  }
});

const setupFlow = Effect.fn("cli.linear.setup")(function* (api: LinearApi) {
  let status = yield* api.status;
  const blocked = blockedMessage(status);
  if (blocked !== null) return yield* new LinearCliError({ detail: blocked });
  yield* Console.log("Linear agent setup. Ctrl-C stops; run it again to resume.\n");
  yield* printLines(planSetup(status).map(({ step, done }) => `  [${done ? "x" : " "}] ${step}`));

  status = yield* publicUrlStep(api, status);
  if (status.publicUrlChanged && hasAppCredentials(status)) {
    status = yield* appUrlStep(api, status);
    if (planSetup(status).every(({ done }) => done)) {
      yield* Console.log("\nDone. `t3 linear status` shows the result.");
      return;
    }
  } else {
    status = yield* appStep(api, status);
  }

  const connected = status.installs.some((i) => i.status === "connected");
  let install: Install | null = null;
  if (!connected || (yield* askYesNo("Install into another workspace, or reconnect one?", false))) {
    const result = yield* installStep(api, status);
    status = result.now;
    install = result.install;
    yield* Console.log(`✓ Connected ${install.organizationName}.`);
  } else {
    install = status.installs.find((i) => i.status === "connected") ?? null;
  }
  if (install === null) return;

  yield* routeStep(api, status, install);
  const enabled = yield* askYesNo("Turn the Linear agent on?", true);
  status = yield* api.setEnabled(enabled);
  yield* Console.log(enabled ? "The Linear agent is on." : "The Linear agent stays off.");
  yield* testStep(api, install);
  yield* Console.log("\nDone. `t3 linear status` shows the result.");
});

const setupCommand = Command.make("setup", { ...projectLocationFlags }, (flags) =>
  withLinearServer(flags, setupFlow),
).pipe(
  Command.withDescription(
    "Set up the Linear agent interactively: public URL, Linear OAuth app, install, team routes and a test.",
  ),
);

const statusCommand = Command.make("status", { ...projectLocationFlags }, (flags) =>
  withLinearServer(
    flags,
    Effect.fn("cli.linear.status")(function* (api: LinearApi) {
      const status = yield* api.status;
      const publicAccess = yield* api.publicAccess;
      const [projects, pipelines] =
        status.routes.length === 0
          ? [[], []]
          : yield* Effect.all([api.projects, api.pipelines], { concurrency: 2 });
      const environments = status.workerEnvironmentIds.length === 0 ? [] : yield* api.environments;
      yield* printLines(
        formatStatus(
          status,
          {
            projects: new Map(projects.map((project) => [project.id, project.title])),
            pipelines: new Map(pipelines.map((pipeline) => [pipeline.id, pipeline.name])),
            environments: new Map(environments.map((link) => [link.environmentId, link.label])),
          },
          publicAccess,
        ),
      );
    }),
  ),
).pipe(Command.withDescription("Show the Linear agent's state, workspaces and routes."));

const disconnectCommand = Command.make(
  "disconnect",
  {
    ...projectLocationFlags,
    organization: Argument.String("org").pipe(
      Argument.withDescription("Workspace id, URL key or name to disconnect."),
    ),
  },
  ({ organization, ...flags }) =>
    withLinearServer(
      flags,
      Effect.fn("cli.linear.disconnect")(function* (api: LinearApi) {
        // A policy block still allows disconnecting, so access can be revoked.
        const status = yield* api.status;
        const install = resolveInstall(status, organization);
        if (install === null) {
          const known = status.installs.map((i) => i.organizationName).join(", ") || "none";
          return yield* new LinearCliError({
            detail: `No single workspace matches '${organization}'. Connected: ${known}.`,
          });
        }
        yield* api.disconnectWorkspace(install.organizationId);
        yield* Console.log(
          `Disconnected ${install.organizationName}: revoked its tokens, ended its active Linear sessions and deleted its team routes.`,
        );
      }),
    ),
).pipe(Command.withDescription("Disconnect a Linear workspace and revoke its tokens."));

export const linearCommand = Command.make("linear").pipe(
  Command.withDescription("Set up and inspect the Linear agent on the running server."),
  Command.withSubcommands([setupCommand, statusCommand, disconnectCommand]),
);
