/**
 * Starts agents on the issues that the linked CabriCode cloud queued for this machine. The machine
 * asks for its work, so the cloud never runs anything here by itself. Off unless whoever runs the
 * server sets `CABRICODE_ACCEPT_ISSUE_DISPATCH=true`.
 *
 * @module cloud/CabriCodeDispatchClient
 */
import * as CabriCodeApi from "@cabricode/issue-tracker-cabricode/server/CabriCodeApi";
import { CABRICODE_HOST, CABRICODE_KIND } from "@cabricode/issue-tracker-cabricode/shared/issueUrl";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CabriCodeClaimedDispatch } from "@t3tools/contracts/cabricodeCloud";
import { DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CabriCodeIssueSync from "../issue/CabriCodeIssueSync.ts";
import { readLinkedCloud } from "../issue/IssueTrackerHostLive.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

/** For a change the event stream missed. Otherwise work starts within a second or two. */
const POLL_INTERVAL = "60 seconds";
const REQUEST_TIMEOUT = "30 seconds";
/** For about five minutes: the thread runs already, and the cloud has to hear of it. */
const REPORT_RETRIES = Schedule.exponential("1 second").pipe(Schedule.upTo({ times: 8 }));

/** The cloud shows `reason` to the org, so it never holds a path or another program's message. */
class DispatchStartError extends Schema.TaggedError<DispatchStartError>()("DispatchStartError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

/** Claims what is queued, one after the other, starts each, and tells the cloud how that went. */
const acceptQueued = Effect.fn("CabriCodeDispatchClient.acceptQueued")(function* (
  client: CabriCodeApi.CloudClient,
  environmentId: EnvironmentId,
  start: (dispatch: CabriCodeClaimedDispatch) => Effect.Effect<ThreadId, DispatchStartError>,
) {
  const { dispatches } = yield* client.issueDispatchClient
    .listQueued({ params: { environmentId } })
    .pipe(Effect.timeout(REQUEST_TIMEOUT));
  yield* Effect.forEach(
    dispatches,
    Effect.fnUntraced(function* ({ id: dispatchId }) {
      const params = { environmentId, dispatchId };
      const claimed = yield* client.issueDispatchClient.claim({ params }).pipe(
        Effect.timeout(REQUEST_TIMEOUT),
        // Cancelled since it was listed.
        Effect.catchTags({ CabriCodeConflictError: () => Effect.succeed(null) }),
      );
      if (claimed === null) return;
      const payload = yield* start(claimed).pipe(
        Effect.map((threadId) => ({ status: "completed", threadId }) as const),
        Effect.catch((error) =>
          Effect.logWarning("Could not start an agent on a dispatched issue", {
            issue: claimed.issueKey,
            cause: error,
          }).pipe(Effect.as({ status: "failed", errorMessage: error.reason } as const)),
        ),
      );
      yield* client.issueDispatchClient
        .complete({ params, payload })
        .pipe(Effect.timeout(REQUEST_TIMEOUT), Effect.retry(REPORT_RETRIES));
    }),
    { discard: true },
  );
});

const makeStart = Effect.gen(function* () {
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;

  const failed = (reason: string) => (cause: unknown) => new DispatchStartError({ reason, cause });
  const unreadable = failed("The machine could not read its projects.");

  const pickModel = Effect.fnUntraced(function* (
    { defaultProvider, defaultModel }: CabriCodeClaimedDispatch,
    projectDefault: ReturnType<typeof resolveProjectSettings>["settings"]["defaultModelSelection"],
  ) {
    if (defaultProvider === null) {
      if (projectDefault === null) {
        return yield* new DispatchStartError({
          reason: "The project has no default model on this machine.",
        });
      }
      return defaultModel === null
        ? projectDefault
        : { instanceId: projectDefault.instanceId, model: defaultModel };
    }
    const provider = (yield* providers.getProviders).find(
      ({ instanceId, enabled }) => instanceId === defaultProvider && enabled,
    );
    const model = defaultModel ?? (provider && DEFAULT_MODEL_BY_PROVIDER[provider.driver]);
    if (provider === undefined || model === undefined) {
      return yield* new DispatchStartError({
        reason: `The machine cannot use the provider "${defaultProvider}".`,
      });
    }
    return { instanceId: provider.instanceId, model };
  });

  return Effect.fn("CabriCodeDispatchClient.start")(function* (dispatch: CabriCodeClaimedDispatch) {
    const { scopeKey, issueKey } = dispatch;
    const bound = yield* bindings.list().pipe(Effect.mapError(unreadable));
    // shortcut: the first of several projects bound to one scope; let a rule name the repository
    // if that turns out to matter.
    const project = (yield* projects.listShells().pipe(Effect.mapError(unreadable))).find(
      ({ id }) => {
        const binding = bound.get(id);
        return (
          binding?.tracker === CABRICODE_KIND &&
          binding.accountId === undefined &&
          binding.scope === scopeKey
        );
      },
    );
    if (project === undefined) {
      return yield* new DispatchStartError({
        reason: `No project on this machine uses the issues of ${scopeKey}.`,
      });
    }
    const current = yield* settings.getSettings.pipe(Effect.mapError(unreadable));
    const defaults = resolveProjectSettings(current, project.id, project).settings;
    const { threadId } = yield* launches
      .launch({
        commandId: CommandId.make(`cabricode-dispatch:${dispatch.id}`),
        projectId: project.id,
        title: `${issueKey}: ${dispatch.issueTitle}`.slice(0, 200).trim(),
        titleRenamed: true,
        modelSelection: yield* pickModel(dispatch, defaults.defaultModelSelection),
        runtimeMode: defaults.defaultRuntimeMode,
        interactionMode: "default",
        // Several can run at once, and none of them in the folder someone is working in.
        workspaceStrategy: (yield* launches.isNonGitProject(project.id))
          ? { type: "root" }
          : { type: "worktree", baseRef: "HEAD" },
        initialMessage: { text: dispatch.prompt, attachments: [] },
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(Effect.mapError(failed("The machine could not start a thread.")));
    // Before the cloud hears of the thread: it drops links this machine does not hold itself.
    yield* threadIssues
      .link({
        threadId,
        ref: {
          projectId: project.id,
          tracker: CABRICODE_KIND,
          host: CABRICODE_HOST,
          scope: scopeKey,
          key: issueKey,
        },
        url: dispatch.issueUrl,
        displayKey: issueKey,
        title: dispatch.issueTitle,
        source: "agent",
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not link a dispatched thread to its issue", { cause }),
        ),
      );
    return threadId;
  });
});

const run = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const httpClient = yield* HttpClient.HttpClient;
  const { refreshes } = yield* CabriCodeIssueSync.CabriCodeIssueSync;
  const start = yield* makeStart;

  let failing = false;
  const accept = Effect.gen(function* () {
    // Read again each time: a relink replaces the credential.
    const cloud = yield* readLinkedCloud(secrets);
    if (cloud === null) return;
    const client = yield* CabriCodeApi.makeCloudClient(cloud).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    yield* acceptQueued(client, environmentId, start);
    failing = false;
  }).pipe(
    Effect.catch((cause) => {
      // An offline machine fails all day; only the first time is news.
      const log = failing ? Effect.logDebug : Effect.logWarning;
      failing = true;
      return log("Could not take dispatched issues from CabriCode Cloud", { cause });
    }),
  );
  yield* Stream.merge(refreshes, Stream.tick(POLL_INTERVAL)).pipe(
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.runForEach(() => accept),
    Effect.forkScoped,
  );
});

export const layer = Layer.unwrap(
  Effect.map(HostProcess.Environment, (env) =>
    env["CABRICODE_ACCEPT_ISSUE_DISPATCH"] === "true" ? Layer.effectDiscard(run) : Layer.empty,
  ),
);
