/**
 * Operations of an installed Linear agent app, signed with its OAuth token (one per workspace).
 * Hand-written over `HttpClient`: the surface is small and takes a token per call. Fork file.
 */
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

const DEFAULT_API_URL = "https://api.linear.app/graphql";
const LinearAgentApiConfig = Config.String("T3CODE_LINEAR_API_URL").pipe(
  Config.withDefault(DEFAULT_API_URL),
);

export class LinearAgentApiError extends Schema.TaggedError<LinearAgentApiError>()(
  "LinearAgentApiError",
  {
    operation: Schema.String,
    /** `permanent`: Linear refused the request itself (HTTP 400, invalid input), not the moment. */
    reason: Schema.Literals([
      "rate-limited",
      "unauthenticated",
      "permanent",
      "failed",
      "unreachable",
    ]),
    detail: Schema.String,
    /** Epoch ms before which Linear asks not to be called again. */
    retryAt: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    return `Linear ${this.operation}: ${this.detail}`;
  }
}

export type AgentActivityContent =
  | { readonly type: "thought"; readonly body: string }
  | {
      readonly type: "action";
      readonly action: string;
      readonly parameter: string;
      readonly result?: string | undefined;
    }
  | { readonly type: "elicitation"; readonly body: string }
  | { readonly type: "response"; readonly body: string }
  | { readonly type: "error"; readonly body: string };

export interface AgentActivityInput {
  readonly agentSessionId: string;
  readonly content: AgentActivityContent;
  readonly ephemeral?: boolean | undefined;
  readonly signal?: "select" | "auth" | "continue" | "stop" | undefined;
  readonly signalMetadata?: Readonly<Record<string, unknown>> | undefined;
  /** A UUID. Linear keeps the first activity with an id, so a retry is not a duplicate. */
  readonly id?: string | undefined;
}

export interface AgentPlanItem {
  readonly content: string;
  readonly status: "pending" | "inProgress" | "completed" | "canceled";
}

export interface ExternalUrl {
  readonly label: string;
  readonly url: string;
}

export interface AgentSessionUpdate {
  readonly plan?: ReadonlyArray<AgentPlanItem> | undefined;
  readonly externalUrls?: ReadonlyArray<ExternalUrl> | undefined;
  readonly addedExternalUrls?: ReadonlyArray<ExternalUrl> | undefined;
  readonly removedExternalUrls?: ReadonlyArray<string> | undefined;
}

export interface LinearAgentIssue {
  readonly id: string;
  readonly identifier: string;
  readonly url: string;
  readonly title: string;
  readonly branchName: string;
  readonly stateType: string | null;
  readonly delegateId: string | null;
  readonly team: { readonly id: string; readonly key: string; readonly name: string };
  readonly labels: ReadonlyArray<string>;
  /** The Linear project the issue belongs to; null when it has none. */
  readonly project: { readonly id: string; readonly name: string } | null;
  /** The team's started states with their positions. */
  readonly startedStates: ReadonlyArray<{ readonly id: string; readonly position: number }>;
}

export interface RepositorySuggestion {
  readonly hostname: string | null;
  readonly repositoryFullName: string;
  readonly confidence: number;
}

const Envelope = Schema.Struct({
  data: Schema.optional(Schema.NullOr(Schema.Unknown)),
  errors: Schema.optional(
    Schema.Array(
      Schema.Struct({
        message: Schema.String,
        extensions: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
      }),
    ),
  ),
});

const decodeEnvelope = Schema.decodeUnknownEffect(Envelope);

const IssueData = Schema.Struct({
  issue: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      identifier: Schema.String,
      url: Schema.String,
      title: Schema.String,
      branchName: Schema.String,
      state: Schema.NullOr(Schema.Struct({ type: Schema.String })),
      delegate: Schema.NullOr(Schema.Struct({ id: Schema.String })),
      team: Schema.Struct({
        id: Schema.String,
        key: Schema.String,
        name: Schema.String,
        states: Schema.Struct({
          nodes: Schema.Array(
            Schema.Struct({ id: Schema.String, type: Schema.String, position: Schema.Number }),
          ),
        }),
      }),
      labels: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ name: Schema.String })) }),
      project: Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String })),
    }),
  ),
});

const ViewerData = Schema.Struct({
  viewer: Schema.Struct({ id: Schema.String, name: Schema.String }),
  organization: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    urlKey: Schema.String,
  }),
});

const TeamsData = Schema.Struct({
  teams: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({ id: Schema.String, key: Schema.String, name: Schema.String }),
    ),
  }),
});

const ProjectsData = Schema.Struct({
  projects: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        teams: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ key: Schema.String })) }),
      }),
    ),
  }),
});

const ActivityData = Schema.Struct({
  agentActivityCreate: Schema.Struct({
    success: Schema.Boolean,
    agentActivity: Schema.NullOr(Schema.Struct({ id: Schema.String })),
  }),
});
const SuccessFlag = Schema.Struct({ success: Schema.Boolean });
const SessionUpdateData = Schema.Struct({ agentSessionUpdate: SuccessFlag });
const IssueUpdateData = Schema.Struct({ issueUpdate: SuccessFlag });
const CreateOnIssueData = Schema.Struct({
  agentSessionCreateOnIssue: Schema.Struct({
    success: Schema.Boolean,
    agentSession: Schema.NullOr(Schema.Struct({ id: Schema.String })),
  }),
});
const SuggestionsData = Schema.Struct({
  issueRepositorySuggestions: Schema.Struct({
    suggestions: Schema.Array(
      Schema.Struct({
        hostname: Schema.NullOr(Schema.String),
        repositoryFullName: Schema.String,
        confidence: Schema.Number,
      }),
    ),
  }),
});

const decodeViewer = Schema.decodeUnknownEffect(ViewerData);
const decodeTeams = Schema.decodeUnknownEffect(TeamsData);
const decodeProjects = Schema.decodeUnknownEffect(ProjectsData);
const decodeActivity = Schema.decodeUnknownEffect(ActivityData);
const decodeSessionUpdate = Schema.decodeUnknownEffect(SessionUpdateData);
const decodeIssueUpdate = Schema.decodeUnknownEffect(IssueUpdateData);
const decodeCreateOnIssue = Schema.decodeUnknownEffect(CreateOnIssueData);
const decodeSuggestions = Schema.decodeUnknownEffect(SuggestionsData);
const decodeIssue = Schema.decodeUnknownEffect(IssueData);

export class LinearAgentApi extends Context.Service<
  LinearAgentApi,
  {
    readonly viewer: (token: string) => Effect.Effect<
      {
        readonly appUser: { readonly id: string; readonly name: string };
        readonly organization: {
          readonly id: string;
          readonly name: string;
          readonly urlKey: string;
        };
      },
      LinearAgentApiError
    >;
    readonly teams: (
      token: string,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly id: string; readonly key: string; readonly name: string }>,
      LinearAgentApiError
    >;
    /** The workspace's Linear projects, most recently updated first; `search` filters by name. */
    readonly projects: (
      token: string,
      input: { readonly search?: string | undefined },
    ) => Effect.Effect<
      ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly teamKeys: ReadonlyArray<string>;
      }>,
      LinearAgentApiError
    >;
    /** The activity's id, which Linear may have kept from an earlier identical call. */
    readonly createActivity: (
      token: string,
      input: AgentActivityInput,
    ) => Effect.Effect<string | null, LinearAgentApiError>;
    readonly updateSession: (
      token: string,
      sessionId: string,
      update: AgentSessionUpdate,
    ) => Effect.Effect<void, LinearAgentApiError>;
    readonly createSessionOnIssue: (
      token: string,
      issue: string,
    ) => Effect.Effect<string, LinearAgentApiError>;
    readonly issue: (
      token: string,
      id: string,
    ) => Effect.Effect<LinearAgentIssue | null, LinearAgentApiError>;
    /** Moves the issue to a state and/or sets its delegate; either may be omitted. */
    readonly updateIssue: (
      token: string,
      id: string,
      input: { readonly stateId?: string | undefined; readonly delegateId?: string | undefined },
    ) => Effect.Effect<void, LinearAgentApiError>;
    readonly repositorySuggestions: (
      token: string,
      input: {
        readonly issueId: string;
        readonly agentSessionId: string;
        readonly candidates: ReadonlyArray<{
          readonly hostname: string;
          readonly repositoryFullName: string;
        }>;
      },
    ) => Effect.Effect<ReadonlyArray<RepositorySuggestion>, LinearAgentApiError>;
  }
>()("@t3tools/issue-tracker-linear/server/LinearAgentApi") {}

const VIEWER = `query { viewer { id name } organization { id name urlKey } }`;
const TEAMS = `query { teams(first: 100) { nodes { id key name } } }`;
const PROJECTS_LIMIT = 50;
const PROJECTS = `query($filter: ProjectFilter) {
  projects(first: ${PROJECTS_LIMIT}, filter: $filter, orderBy: updatedAt) {
    nodes { id name teams(first: 10) { nodes { key } } }
  }
}`;
const CREATE_ACTIVITY = `mutation($input: AgentActivityCreateInput!) {
  agentActivityCreate(input: $input) { success agentActivity { id } }
}`;
const UPDATE_SESSION = `mutation($id: String!, $input: AgentSessionUpdateInput!) {
  agentSessionUpdate(id: $id, input: $input) { success }
}`;
const CREATE_ON_ISSUE = `mutation($input: AgentSessionCreateOnIssue!) {
  agentSessionCreateOnIssue(input: $input) { success agentSession { id } }
}`;
const ISSUE = `query($id: String!) {
  issue(id: $id) {
    id identifier url title branchName
    state { type }
    delegate { id }
    team { id key name states(first: 50) { nodes { id type position } } }
    labels(first: 100) { nodes { name } }
    project { id name }
  }
}`;
const UPDATE_ISSUE = `mutation($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success }
}`;
const SUGGESTIONS = `query($issueId: String!, $agentSessionId: String, $candidates: [CandidateRepository!]!) {
  issueRepositorySuggestions(issueId: $issueId, agentSessionId: $agentSessionId, candidateRepositories: $candidates) {
    suggestions { hostname repositoryFullName confidence }
  }
}`;

const epochMsFromHeader = (value: string | undefined, now: number): number | undefined => {
  const text = value?.trim() ?? "";
  if (!/^\d+$/u.test(text)) return undefined;
  const n = Number(text);
  // A reset header is epoch ms; Retry-After is seconds from now.
  if (n > 1_000_000_000_000) return n > now ? n : undefined;
  return now + n * 1000;
};

const PERMANENT_CODES = new Set(["GRAPHQL_VALIDATION_FAILED", "BAD_USER_INPUT", "INVALID_INPUT"]);

/**
 * What a Linear response means for the caller, or null when its data can be used. Only an
 * authentication failure is `unauthenticated`: a 403 is a permission the token lacks, and
 * rotating the token would not grant it.
 */
export const classifyResponse = (input: {
  readonly status: number;
  readonly retryAfter?: string | undefined;
  readonly rateLimitReset?: string | undefined;
  readonly errorCodes: ReadonlyArray<string | undefined>;
  readonly hasData: boolean;
  readonly now: number;
}): { readonly reason: LinearAgentApiError["reason"]; readonly retryAt?: number } | null => {
  const codes = new Set(input.errorCodes);
  if (input.status === 429 || codes.has("RATELIMITED")) {
    const retryAt =
      epochMsFromHeader(input.retryAfter, input.now) ??
      epochMsFromHeader(input.rateLimitReset, input.now);
    return retryAt === undefined ? { reason: "rate-limited" } : { reason: "rate-limited", retryAt };
  }
  if (input.status === 401 || codes.has("AUTHENTICATION_ERROR"))
    return { reason: "unauthenticated" };
  if (input.status === 403 || codes.has("FORBIDDEN")) return { reason: "failed" };
  if (input.status === 400) return { reason: "permanent" };
  if (input.status < 200 || input.status >= 300) return { reason: "failed" };
  if (input.errorCodes.length > 0 && !input.hasData) {
    return [...codes].some((code) => code !== undefined && PERMANENT_CODES.has(code))
      ? { reason: "permanent" }
      : { reason: "failed" };
  }
  return null;
};

export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const apiUrl = yield* LinearAgentApiConfig.pipe(Effect.orDie);

  const call = Effect.fn("LinearAgentApi.call")(function* <A>(
    operation: string,
    token: string,
    query: string,
    variables: Record<string, unknown>,
    decode: (data: unknown) => Effect.Effect<A, Schema.SchemaError>,
  ) {
    yield* Effect.annotateCurrentSpan({ "linear.operation": operation });
    const now = yield* Clock.currentTimeMillis;
    const fail = (reason: LinearAgentApiError["reason"], detail: string, retryAt?: number) =>
      Effect.fail(
        new LinearAgentApiError({
          operation,
          reason,
          detail,
          ...(retryAt === undefined ? {} : { retryAt }),
        }),
      );
    const response = yield* HttpClientRequest.post(apiUrl).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
      HttpClientRequest.bodyJsonUnsafe({ query, variables }),
      httpClient.execute,
      Effect.timeout("20 seconds"),
      Effect.catch((cause) =>
        fail("unreachable", `Linear could not be reached (${String(cause)}).`),
      ),
    );
    // Linear sends GraphQL errors (rate limit, auth, validation) with a 400 or 200 status.
    const body = yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
    const envelope = yield* decodeEnvelope(body).pipe(Effect.option);
    const errors = Option.match(envelope, {
      onNone: () => [],
      onSome: (value) => value.errors ?? [],
    });
    const data = Option.match(envelope, { onNone: () => undefined, onSome: (value) => value.data });
    const failure = classifyResponse({
      status: response.status,
      retryAfter: response.headers["retry-after"],
      rateLimitReset: response.headers["x-ratelimit-requests-reset"],
      errorCodes: errors.map((error) => {
        const code = error.extensions?.["code"];
        return typeof code === "string" ? code : undefined;
      }),
      hasData: data !== undefined && data !== null,
      now,
    });
    if (failure !== null) {
      const detail =
        failure.reason === "rate-limited"
          ? "Rate limited."
          : failure.reason === "unauthenticated"
            ? "Linear rejected the access token."
            : (errors[0]?.message ?? `HTTP ${response.status}.`);
      return yield* fail(failure.reason, detail, failure.retryAt);
    }
    if (Option.isNone(envelope)) {
      return yield* fail("failed", `HTTP ${response.status} with an unexpected body.`);
    }
    return yield* decode(data).pipe(
      Effect.catch(() =>
        fail("failed", errors[0]?.message ?? "Linear returned an unexpected shape."),
      ),
    );
  });

  const ok = (operation: string, success: boolean) =>
    success
      ? Effect.void
      : Effect.fail(
          new LinearAgentApiError({
            operation,
            reason: "failed",
            detail: "Linear did not apply it.",
          }),
        );

  const viewer: LinearAgentApi["Service"]["viewer"] = Effect.fn("LinearAgentApi.viewer")(
    function* (token) {
      const data = yield* call("viewer", token, VIEWER, {}, decodeViewer);
      return { appUser: data.viewer, organization: data.organization };
    },
  );
  const teams: LinearAgentApi["Service"]["teams"] = Effect.fn("LinearAgentApi.teams")(
    function* (token) {
      return (yield* call("teams", token, TEAMS, {}, decodeTeams)).teams.nodes;
    },
  );
  const projects: LinearAgentApi["Service"]["projects"] = Effect.fn("LinearAgentApi.projects")(
    function* (token, input) {
      const search = input.search?.trim() ?? "";
      const data = yield* call(
        "projects",
        token,
        PROJECTS,
        { filter: search === "" ? null : { name: { containsIgnoreCase: search } } },
        decodeProjects,
      );
      return data.projects.nodes.map((project) => ({
        id: project.id,
        name: project.name,
        teamKeys: project.teams.nodes.map((team) => team.key),
      }));
    },
  );
  const createActivity: LinearAgentApi["Service"]["createActivity"] = Effect.fn(
    "LinearAgentApi.createActivity",
  )(function* (token, input) {
    const data = yield* call(
      "createActivity",
      token,
      CREATE_ACTIVITY,
      {
        input: {
          agentSessionId: input.agentSessionId,
          content: input.content,
          ...(input.ephemeral === undefined ? {} : { ephemeral: input.ephemeral }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
          ...(input.signalMetadata === undefined ? {} : { signalMetadata: input.signalMetadata }),
          ...(input.id === undefined ? {} : { id: input.id }),
        },
      },
      decodeActivity,
    );
    yield* ok("createActivity", data.agentActivityCreate.success);
    return data.agentActivityCreate.agentActivity?.id ?? null;
  });
  const updateSession: LinearAgentApi["Service"]["updateSession"] = Effect.fn(
    "LinearAgentApi.updateSession",
  )(function* (token, sessionId, update) {
    const data = yield* call(
      "updateSession",
      token,
      UPDATE_SESSION,
      { id: sessionId, input: update },
      decodeSessionUpdate,
    );
    yield* ok("updateSession", data.agentSessionUpdate.success);
  });
  const createSessionOnIssue: LinearAgentApi["Service"]["createSessionOnIssue"] = Effect.fn(
    "LinearAgentApi.createSessionOnIssue",
  )(function* (token, issue) {
    const data = yield* call(
      "createSessionOnIssue",
      token,
      CREATE_ON_ISSUE,
      { input: { issueId: issue } },
      decodeCreateOnIssue,
    );
    const id = data.agentSessionCreateOnIssue.agentSession?.id;
    if (id === undefined) {
      return yield* new LinearAgentApiError({
        operation: "createSessionOnIssue",
        reason: "failed",
        detail: "Linear created no session.",
      });
    }
    return id;
  });
  const issue: LinearAgentApi["Service"]["issue"] = Effect.fn("LinearAgentApi.issue")(
    function* (token, id) {
      const { issue: found } = yield* call("issue", token, ISSUE, { id }, decodeIssue);
      if (found === null) return null;
      return {
        id: found.id,
        identifier: found.identifier,
        url: found.url,
        title: found.title,
        branchName: found.branchName,
        stateType: found.state?.type ?? null,
        delegateId: found.delegate?.id ?? null,
        team: { id: found.team.id, key: found.team.key, name: found.team.name },
        labels: found.labels.nodes.map((label) => label.name),
        project: found.project,
        startedStates: found.team.states.nodes
          .filter((state) => state.type === "started")
          .map((state) => ({ id: state.id, position: state.position })),
      };
    },
  );
  const updateIssue: LinearAgentApi["Service"]["updateIssue"] = Effect.fn(
    "LinearAgentApi.updateIssue",
  )(function* (token, id, input) {
    const data = yield* call("updateIssue", token, UPDATE_ISSUE, { id, input }, decodeIssueUpdate);
    yield* ok("updateIssue", data.issueUpdate.success);
  });
  const repositorySuggestions: LinearAgentApi["Service"]["repositorySuggestions"] = Effect.fn(
    "LinearAgentApi.repositorySuggestions",
  )(function* (token, input) {
    const data = yield* call(
      "repositorySuggestions",
      token,
      SUGGESTIONS,
      {
        issueId: input.issueId,
        agentSessionId: input.agentSessionId,
        candidates: input.candidates,
      },
      decodeSuggestions,
    );
    return data.issueRepositorySuggestions.suggestions;
  });

  return LinearAgentApi.of({
    viewer,
    teams,
    projects,
    createActivity,
    updateSession,
    createSessionOnIssue,
    issue,
    updateIssue,
    repositorySuggestions,
  });
});

export const layer = Layer.effect(LinearAgentApi, make);
