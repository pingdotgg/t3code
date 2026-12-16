/**
 * `t3 jira setup | status | disconnect <account>`: the Jira agent wizard for a headless host.
 * Fork file; the prompt-free parts are exported and unit-tested, the rest talks to the running
 * server over its WebSocket RPCs, like the web wizard. Connection plumbing is shared with `linear.ts`.
 */
import {
  JiraAgentError,
  WS_METHODS,
  type IssueTrackerAccountId,
  type JiraAgentAccount,
  type JiraAgentPerson,
  type JiraAgentProjectRoute,
  type JiraAgentSessionLink,
  type JiraAgentStatus,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Runtime from "effect/Runtime";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, Prompt } from "effect/cli";

import { projectLocationFlags } from "./config.ts";
import {
  type CliHttpClient,
  type CliRpcClient,
  RUNTIME_MODE_CHOICES,
  formatPublicUrlCheck,
  noPublicUrlText,
  withCliServer,
} from "./linear.ts";
import { type CliPublicAccess, publicAccessRows, readCliPublicAccess } from "./publicAccess.ts";

export class JiraCliError extends Schema.TaggedError<JiraCliError>()("JiraCliError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

type Status = JiraAgentStatus;
type Account = JiraAgentAccount;

type BlockedFields = Pick<Status, "state" | "blockedBy" | "blockedReasonCode">;

const BLOCKED_LIMITS: Record<NonNullable<Status["blockedReasonCode"]>, string> = {
  "jira-agent": "turns off the Jira agent",
  "public-access": "turns off public access, which the Jira agent needs",
  "webhook-tasks": "turns off webhook tasks, which the Jira agent needs",
};

/** The policy and the limit that block the agent, worded like the web client; null when not blocked. */
function blockedReasonText(status: BlockedFields): string | null {
  if (status.state !== "blocked") return null;
  const policy =
    status.blockedBy === null ? "An administrator's policy" : `${status.blockedBy}'s policy`;
  const limit =
    status.blockedReasonCode === null
      ? "does not allow the Jira agent"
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

const RECONNECT_HINT =
  "Save a fresh token for this account under Settings → Issue trackers, then run `t3 jira setup` (or press Reconnect in Settings).";

const webhookLine = (account: Account) => {
  const hook = account.webhook;
  switch (hook.mode) {
    case "registered":
      return `webhook registered by J4${hook.registered ? "" : " (not found in Jira, register it again)"}`;
    case "manual":
      return "webhook set up by hand";
    case "none":
      return "no webhook, polling only (comment-only starts on new issues need the webhook)";
  }
};

/** Project and pipeline names by id, when the server could list them. */
export interface StatusNames {
  readonly projects?: ReadonlyMap<string, string>;
  readonly pipelines?: ReadonlyMap<string, string>;
}

const routeLine = (route: JiraAgentProjectRoute, names: StatusNames) => {
  const work =
    route.defaultPipelineId === null
      ? "starts a chat"
      : `pipeline ${names.pipelines?.get(route.defaultPipelineId) ?? route.defaultPipelineId}`;
  const project =
    route.projectId === null
      ? "from issue tracker binding"
      : (names.projects?.get(route.projectId) ?? route.projectId);
  const people =
    route.allowedPeople.length === 0
      ? "everyone"
      : route.allowedPeople.map((person) => person.displayName).join(", ");
  return `  ${route.projectKey} ${route.projectName}: ${route.enabled ? "allowed" : "not allowed"}; ${work}; project ${project}; permissions ${
    route.runtimeMode ?? "server default"
  }; allowed people ${people}`;
};

/** What `t3 jira status` prints. Secrets never appear: only whether a signing secret is set. */
export function formatStatus(
  status: Status,
  names: StatusNames = {},
  publicAccess: CliPublicAccess | null = null,
  sessions: ReadonlyArray<JiraAgentSessionLink> = [],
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
  lines.push("Accounts:");
  if (status.accounts.length === 0) lines.push("  none");
  for (const account of status.accounts) {
    lines.push(
      `  ${account.displayName} on ${account.site}: ${
        account.status === "connected" ? "Connected" : "Needs reconnect"
      }; ${account.botOnly ? "only used by J4" : "shared account"}; ${webhookLine(account)}`,
    );
    if (account.status === "needs-reconnect") {
      lines.push(
        `    Jira rejected the token and polling for this account is paused. ${RECONNECT_HINT}`,
      );
    }
    if (account.webhook.publicUrlChanged) {
      lines.push(
        `    The public URL changed. ${
          account.webhook.mode === "registered"
            ? "J4 updates the registered webhook when the server is running."
            : "Update the webhook URL in Jira (`t3 jira setup` shows the values)."
        }`,
      );
    }
    lines.push(`    Last webhook delivery: ${account.webhook.lastDeliveryAt ?? "none"}`);
  }
  lines.push("Routes:");
  if (status.routes.length === 0) lines.push("  none");
  for (const route of status.routes) lines.push(routeLine(route, names));
  const active = sessions.filter((s) => s.state === "working" || s.state === "awaiting-input");
  lines.push(`Active sessions: ${active.length === 0 ? "none" : active.length}`);
  for (const session of active) {
    lines.push(`  ${session.issueKey}: ${session.state}, ${session.kind}, ${session.url}`);
  }
  return lines;
}

export type SetupStepId = "account" | "webhook" | "routes" | "test";

/** The checklist `setup` prints first; a done step is offered as "keep" rather than skipped. */
function planSetup(status: Status): ReadonlyArray<{ step: SetupStepId; done: boolean }> {
  const connected = status.accounts.filter((a) => a.status === "connected");
  return [
    { step: "account", done: connected.length > 0 },
    // Polling alone is a valid choice, so any chosen mode (or an existing delivery) counts.
    { step: "webhook", done: connected.some((a) => a.webhook.mode !== "none") },
    { step: "routes", done: status.routes.some((route) => route.enabled) },
    { step: "test", done: status.test.workStarted },
  ];
}

/** An agent account by name, site or id (case-insensitive); null when none or several match. */
export function resolveAccount(status: Pick<Status, "accounts">, text: string): Account | null {
  const wanted = text.trim().toLowerCase();
  const matches = status.accounts.filter(
    (account) =>
      account.accountId?.toLowerCase() === wanted ||
      account.site.toLowerCase() === wanted ||
      account.displayName.toLowerCase() === wanted,
  );
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

/** Ticks that turned on since `previous`, plus the failure once, for the test step. */
export function newTestTicks(previous: Status["test"] | null, next: Status["test"]) {
  const lines: Array<string> = [];
  if (next.eventReceived && !previous?.eventReceived) {
    lines.push(`✓ Event received${next.via === null ? "" : ` (via ${next.via})`}`);
  }
  if (next.commentPosted && !previous?.commentPosted) lines.push("✓ Comment posted");
  if (next.workStarted && !previous?.workStarted) lines.push("✓ Work started");
  if (next.error !== null && next.error !== previous?.error) lines.push(`✗ ${next.error}`);
  return lines;
}

const testFinished = (test: Status["test"]) => test.workStarted || test.error !== null;

const isJiraAgentError = Schema.is(JiraAgentError);
const isJiraCliError = Schema.is(JiraCliError);

const toCliError = (cause: unknown): JiraCliError => {
  if (isJiraCliError(cause)) return cause;
  if (isJiraAgentError(cause)) return new JiraCliError({ detail: cause.message, cause });
  const detail =
    Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message)
      ? cause.message
      : "unknown error";
  return new JiraCliError({
    detail: `The server could not complete the request: ${detail}`,
    cause,
  });
};

const makeJiraApi = (client: CliRpcClient, http: CliHttpClient, baseDir: Option.Option<string>) => {
  const call = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError(toCliError));
  const firstOf = <A, E, R>(stream: Stream.Stream<A, E, R>, what: string) =>
    call(
      stream.pipe(
        Stream.take(1),
        Stream.runHead,
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(new JiraCliError({ detail: `The server sent no ${what}.` })),
            onSome: Effect.succeed,
          }),
        ),
      ),
    );
  return {
    status: firstOf(client[WS_METHODS.jiraAgentSubscribeStatus]({}), "status"),
    sessions: firstOf(client[WS_METHODS.jiraAgentSubscribeSessions]({}), "sessions"),
    checkPublicUrl: call(client[WS_METHODS.jiraAgentCheckPublicUrl]({})),
    /** Public access as `t3 status` reads it; null when it cannot be read. */
    publicAccess: readCliPublicAccess(baseDir).pipe(
      Effect.map((info): CliPublicAccess | null => info),
      Effect.orElseSucceed(() => null),
    ),
    listAccounts: call(client[WS_METHODS.jiraAgentListAccounts]({})),
    selectAccount: (accountId: IssueTrackerAccountId | null, botOnly: boolean) =>
      call(client[WS_METHODS.jiraAgentSelectAccount]({ accountId, botOnly })),
    reconnect: (accountId: IssueTrackerAccountId | null) =>
      call(client[WS_METHODS.jiraAgentReconnect]({ accountId })),
    removeAccount: (accountId: IssueTrackerAccountId | null) =>
      call(client[WS_METHODS.jiraAgentRemoveAccount]({ accountId })),
    setEnabled: (enabled: boolean) => call(client[WS_METHODS.jiraAgentSetEnabled]({ enabled })),
    registerWebhook: (accountId: IssueTrackerAccountId | null) =>
      call(client[WS_METHODS.jiraAgentRegisterWebhook]({ accountId })),
    showWebhook: (accountId: IssueTrackerAccountId | null) =>
      call(client[WS_METHODS.jiraAgentShowWebhook]({ accountId })),
    chooseWebhook: (accountId: IssueTrackerAccountId | null, choice: "manual" | "skip") =>
      call(client[WS_METHODS.jiraAgentChooseWebhook]({ accountId, choice })),
    listProjects: (accountId: IssueTrackerAccountId | null) =>
      call(client[WS_METHODS.jiraAgentListProjects]({ accountId })),
    saveRoute: (route: JiraAgentProjectRoute) =>
      call(client[WS_METHODS.jiraAgentSaveRoute]({ route })),
    findUsers: (accountId: IssueTrackerAccountId | null, query: string, projectKey: string) =>
      call(client[WS_METHODS.jiraAgentFindUsers]({ accountId, query, projectKey })),
    startTest: (accountId: IssueTrackerAccountId | null, issueKey: string | undefined) =>
      call(
        client[WS_METHODS.jiraAgentStartTest](
          issueKey === undefined ? { accountId } : { accountId, issueKey },
        ),
      ),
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
  };
};
type JiraApi = ReturnType<typeof makeJiraApi>;

const withJiraServer = <A, E, R>(
  flags: { readonly baseDir: Option.Option<string> },
  run: (api: JiraApi) => Effect.Effect<A, E, R>,
) =>
  withCliServer(
    flags,
    {
      label: "t3 jira cli",
      missingServer: (baseDir) =>
        new JiraCliError({
          detail: `No running T3 Code server uses ${baseDir}. Start it, then retry. The Jira agent runs inside the server.`,
        }),
      toError: toCliError,
      makeApi: makeJiraApi,
    },
    run,
  );

const cancelled = () =>
  new JiraCliError({ detail: "Cancelled. Re-run `t3 jira setup` to continue." });
const ask = <A>(prompt: Prompt.Prompt<A>) => Prompt.run(prompt).pipe(Effect.mapError(cancelled));
const askText = (message: string) => ask(Prompt.String({ message }));
const askYesNo = (message: string, initial: boolean) => ask(Prompt.Confirm({ message, initial }));
const askChoice = <A>(message: string, choices: ReadonlyArray<{ title: string; value: A }>) =>
  ask(Prompt.Select({ message, choices }));

const printLines = (lines: ReadonlyArray<string>) =>
  Effect.forEach(lines, (l) => Console.log(l), { discard: true });

const POLL_EVERY = Duration.seconds(2);
const TEST_POLLS = 90;
const WAITING = "waiting" as const;

const accountLabel = (account: Pick<Account, "displayName" | "site">) =>
  `${account.displayName} on ${account.site}`;

const accountStep = Effect.fn("cli.jira.accountStep")(function* (api: JiraApi, status: Status) {
  const { accounts } = yield* api.listAccounts;
  const usable = accounts.filter((account) => account.hasCredential);
  if (usable.length === 0) {
    return yield* new JiraCliError({
      detail:
        "No saved Jira account found. Add one under Settings → Issue trackers (Jira), then re-run `t3 jira setup`.",
    });
  }
  const chosen = yield* askChoice(
    "Which saved Jira account does J4 act as?",
    usable.map((account) => ({
      title: `${account.displayName} on ${account.site}${account.selected ? " (already set up)" : ""}`,
      value: account,
    })),
  );
  const existing = status.accounts.find((account) => account.accountId === chosen.accountId);
  const botOnly = yield* askYesNo(
    "Is this account only used by J4? (yes: assigning an issue or @mentioning it starts work; no: only the j4 label and /j4 comments do)",
    existing?.botOnly ?? false,
  );
  let next = yield* api.selectAccount(chosen.accountId, botOnly);
  const saved = next.accounts.find((account) => account.accountId === chosen.accountId);
  if (saved?.status === "needs-reconnect") {
    yield* Console.log(`Jira rejected this account's token. ${RECONNECT_HINT}`);
    if (yield* askYesNo("Saved a fresh token? Reconnect now.", true)) {
      next = yield* api.reconnect(chosen.accountId);
    }
  }
  const account = next.accounts.find((a) => a.accountId === chosen.accountId);
  if (account === undefined || account.status !== "connected") {
    return yield* new JiraCliError({
      detail: "The account is not connected. Fix its token, then re-run `t3 jira setup`.",
    });
  }
  yield* Console.log(`✓ Connected ${accountLabel(account)}.`);
  return { status: next, account };
});

const webhookStep = Effect.fn("cli.jira.webhookStep")(function* (
  api: JiraApi,
  status: Status,
  account: Account,
) {
  if (status.publicUrl === null) {
    yield* Console.log(
      `${noPublicUrlText(yield* api.publicAccess, "Jira")}\nThe agent still works by polling Jira. Comment-only starts on new issues need the webhook; set a public URL and re-run \`t3 jira setup\` to add it.`,
    );
    return status;
  }
  yield* Console.log(`Public URL: ${status.publicUrl}`);
  yield* Console.log("Checking that Jira could reach this host…");
  const check = yield* api.checkPublicUrl;
  yield* Console.log(formatPublicUrlCheck(check));
  const fresh = yield* api.status;
  const choice = yield* askChoice(
    "Webhook: Jira tells J4 about new work immediately; polling alone is slower and misses comment-only starts on new issues.",
    [
      { title: "Register it for me (needs Jira admin rights)", value: "register" as const },
      { title: "Show values to paste into Jira", value: "show" as const },
      { title: "Skip (polling only)", value: "skip" as const },
    ],
  );
  if (choice === "register") {
    const registered = yield* api.registerWebhook(account.accountId).pipe(
      Effect.tap(() => Console.log("✓ Webhook registered in Jira.")),
      Effect.catch((error: JiraCliError) =>
        Console.log(`Could not register it: ${error.message}`).pipe(Effect.as(null)),
      ),
    );
    if (registered !== null) return registered;
    return fresh;
  }
  if (choice === "show") {
    const { values, status: shown } = yield* api.showWebhook(account.accountId);
    yield* printLines([
      "",
      "In Jira, an administrator opens System → WebHooks → Create a WebHook and enters:",
      `  Name:    ${values.name}`,
      `  URL:     ${values.url}`,
      `  Secret:  ${values.secret}`,
      `  Events:  ${values.events.join(", ")}`,
      `  JQL:     ${values.jql}`,
      "",
    ]);
    if (yield* askYesNo("Is the webhook set up in Jira now?", true)) {
      return yield* api.chooseWebhook(account.accountId, "manual");
    }
    return shown;
  }
  return yield* api.chooseWebhook(account.accountId, "skip");
});

const peopleStep = Effect.fn("cli.jira.peopleStep")(function* (
  api: JiraApi,
  account: Account,
  projectKey: string,
  current: ReadonlyArray<JiraAgentPerson>,
) {
  let people = [...current];
  yield* Console.log(
    people.length === 0
      ? "Everyone with access to the issue may start work."
      : `Allowed people: ${people.map((p) => p.displayName).join(", ")}`,
  );
  if (!(yield* askYesNo("Limit who may start work?", people.length > 0))) return [];
  while (true) {
    const query = yield* askText("Search people by name (Enter when done, 'clear' to reset)");
    if (query.trim() === "") return people;
    if (query.trim() === "clear") {
      people = [];
      continue;
    }
    const { users } = yield* api.findUsers(account.accountId, query.trim(), projectKey);
    if (users.length === 0) {
      yield* Console.log("No one found.");
      continue;
    }
    const picked = yield* askChoice("Add", [
      ...users.map((user) => ({ title: user.displayName, value: user as JiraAgentPerson | null })),
      { title: "None of these", value: null },
    ]);
    if (picked !== null && !people.some((p) => p.accountId === picked.accountId)) {
      people.push(picked);
      yield* Console.log(`Allowed people: ${people.map((p) => p.displayName).join(", ")}`);
    }
  }
});

const routeStep = Effect.fn("cli.jira.routeStep")(function* (
  api: JiraApi,
  status: Status,
  account: Account,
) {
  const { projects: jiraProjects } = yield* api.listProjects(account.accountId);
  const projects = yield* api.projects;
  const pipelines = yield* api.pipelines;
  yield* Console.log(`\nProjects on ${account.site}:`);
  for (const project of jiraProjects) {
    const existing = status.routes.find(
      (route) => route.accountId === account.accountId && route.projectKey === project.key,
    );
    if (project.routedByOtherAccount && existing === undefined) {
      yield* Console.log(`  ${project.key} is routed by another agent account, skipping.`);
      continue;
    }
    const enabled = yield* askYesNo(
      `Let J4 work on ${project.key} (${project.name})?`,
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
    const allowedPeople = enabled
      ? yield* peopleStep(api, account, project.key, existing?.allowedPeople ?? [])
      : (existing?.allowedPeople ?? []);
    yield* api.saveRoute({
      accountId: account.accountId,
      projectKey: project.key,
      projectName: project.name,
      enabled,
      projectId,
      defaultPipelineId,
      runtimeMode,
      allowedPeople,
    });
    yield* Console.log(`Saved ${project.key}.`);
  }
});

const testStep = Effect.fn("cli.jira.testStep")(function* (api: JiraApi, account: Account) {
  if (!(yield* askYesNo("Run a test now?", true))) return;
  const key = (yield* askText(
    "Issue to test with (for example ENG-12, Enter to wait for you to comment /j4 hello or assign one)",
  )).trim();
  let previous: Status["test"] | null = null;
  yield* api.startTest(account.accountId, key === "" ? undefined : key);
  yield* Console.log(
    key === ""
      ? "Comment `/j4 hello` on an issue in a routed project, or assign one to the account. Waiting…"
      : "Waiting for the test session…",
  );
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
      "No result yet. Check `t3 jira status`: a rejected token pauses polling, and without a webhook new events arrive on the next poll.",
    );
  }
});

const setupFlow = Effect.fn("cli.jira.setup")(function* (api: JiraApi) {
  let status = yield* api.status;
  const blocked = blockedMessage(status);
  if (blocked !== null) return yield* new JiraCliError({ detail: blocked });
  yield* Console.log("Jira agent setup. Ctrl-C stops; run it again to resume.\n");
  yield* printLines(planSetup(status).map(({ step, done }) => `  [${done ? "x" : " "}] ${step}`));

  const picked = yield* accountStep(api, status);
  status = picked.status;
  const account = picked.account;

  status = yield* webhookStep(api, status, account);
  yield* routeStep(api, status, account);
  status = yield* api.status;
  const enabled = yield* askYesNo("Turn the Jira agent on?", true);
  yield* api.setEnabled(enabled);
  yield* Console.log(enabled ? "The Jira agent is on." : "The Jira agent stays off.");
  yield* testStep(api, account);
  yield* Console.log("\nDone. `t3 jira status` shows the result.");
});

const setupCommand = Command.make("setup", { ...projectLocationFlags }, (flags) =>
  withJiraServer(flags, setupFlow),
).pipe(
  Command.withDescription(
    "Set up the Jira agent interactively: saved Jira account, webhook, project routes and a test.",
  ),
);

const statusCommand = Command.make("status", { ...projectLocationFlags }, (flags) =>
  withJiraServer(
    flags,
    Effect.fn("cli.jira.status")(function* (api: JiraApi) {
      const status = yield* api.status;
      const publicAccess = yield* api.publicAccess;
      const sessions = yield* api.sessions;
      const [projects, pipelines] =
        status.routes.length === 0
          ? [[], []]
          : yield* Effect.all([api.projects, api.pipelines], { concurrency: 2 });
      yield* printLines(
        formatStatus(
          status,
          {
            projects: new Map(projects.map((project) => [project.id, project.title])),
            pipelines: new Map(pipelines.map((pipeline) => [pipeline.id, pipeline.name])),
          },
          publicAccess,
          sessions,
        ),
      );
    }),
  ),
).pipe(
  Command.withDescription("Show the Jira agent's state, accounts, webhook, routes and sessions."),
);

const disconnectCommand = Command.make(
  "disconnect",
  {
    ...projectLocationFlags,
    account: Argument.String("account").pipe(
      Argument.withDescription("Agent account name or site to remove."),
    ),
  },
  ({ account: text, ...flags }) =>
    withJiraServer(
      flags,
      Effect.fn("cli.jira.disconnect")(function* (api: JiraApi) {
        // A policy block still allows removing an account.
        const status = yield* api.status;
        const account = resolveAccount(status, text);
        if (account === null) {
          const known = status.accounts.map(accountLabel).join(", ") || "none";
          return yield* new JiraCliError({
            detail: `No single agent account matches '${text}'. Set up: ${known}.`,
          });
        }
        yield* api.removeAccount(account.accountId);
        yield* Console.log(
          `Removed ${accountLabel(account)}: ended its active Jira sessions, deleted its project routes and cursors${
            account.webhook.mode === "registered" ? " and unregistered its webhook" : ""
          }. The saved Jira credential under Issue trackers stays.`,
        );
      }),
    ),
).pipe(
  Command.withDescription("Remove a Jira agent account; the saved issue tracker credential stays."),
);

export const jiraCommand = Command.make("jira").pipe(
  Command.withDescription("Set up and inspect the Jira agent on the running server."),
  Command.withSubcommands([setupCommand, statusCommand, disconnectCommand]),
);
