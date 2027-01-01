import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

/** Azure DevOps' application id, the resource its Entra tokens are issued for. */
export const AZURE_DEVOPS_RESOURCE_ID = "499b84ac-1321-427f-aa17-267ca6975798";

const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const REST_TIMEOUT_MS = 10_000;
const REST_CONCURRENCY = 10;
/** Renewed this long before it expires, while it still answers. */
const TOKEN_RENEW_MARGIN_MS = 5 * 60_000;
const LOGIN_RETRY_MS = 5 * 60_000;
const ORGANIZATION_RETRY_MS = 10 * 60_000;
const PROJECT_ID_CAPACITY = 1024;
/** The request by which az's extension decides whether an organization takes the login. */
const LOGIN_CHECK = "_apis/projects?stateFilter=all&$top=1&$skip=0&api-version=5.0";
const NO_REDIRECT: RequestInit = { redirect: "manual" };

/** Only these hosts may receive a credential. */
const CLOUD_ORGANIZATION =
  /^https:\/\/(?:dev\.azure\.com\/[a-z0-9][a-z0-9-]*|[a-z0-9][a-z0-9-]*\.visualstudio\.com)$/iu;
const DIGITS = /^\d+$/u;

const decodeAccessToken = Schema.decodeUnknownExit(
  Schema.fromJsonString(
    Schema.Struct({
      accessToken: Schema.NonEmptyString,
      expires_on: Schema.Union([Schema.Number, Schema.NumberFromString]),
    }),
  ),
);
const decodeJson = Schema.decodeUnknownExit(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isList = Schema.is(Schema.Struct({ value: Schema.Array(Schema.Unknown) }));
const isPullRequest = Schema.is(
  Schema.Struct({
    pullRequestId: Schema.Int,
    repository: Schema.Struct({ project: Schema.Struct({ id: Schema.String }) }),
  }),
);

interface RestRead {
  readonly organization: string;
  /** Below the organization, without `api-version`; null until the project's id is known. */
  readonly path: string | null;
  readonly query: ReadonlyArray<readonly [name: string, value: string]>;
  readonly apiVersion: string;
  /** `az` prints the rows of a list without Azure's `{ count, value }` around them. */
  readonly unwrap: boolean;
  /** Policies are filed under the id of the pull request's project, which the command lacks. */
  readonly policiesOf?: string;
  /** The pull request it reads. */
  readonly shows?: string;
}

const showRead = (organization: string, id: string) => ({
  organization,
  path: `_apis/git/pullrequests/${id}`,
  query: [],
  apiVersion: "7.1",
  unwrap: false,
  shows: id,
});

const INVOKE_PATHS: Readonly<Record<string, (iterationId: string | undefined) => string | null>> = {
  pullRequestThreads: () => "threads",
  pullRequestLabels: () => "labels",
  pullRequestIterations: () => "iterations",
  pullRequestIterationChanges: (iterationId) =>
    iterationId === undefined || !DIGITS.test(iterationId)
      ? null
      : `iterations/${iterationId}/changes`,
};

/** `--name value...` and `--name=value` options; null when one repeats or a word stands alone. */
function parseOptions(args: ReadonlyArray<string>) {
  const options = new Map<string, Array<string>>();
  let values: Array<string> | undefined;
  for (const arg of args) {
    if (!arg.startsWith("--")) {
      if (values === undefined) return null;
      values.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const name = equals === -1 ? arg : arg.slice(0, equals);
    if (options.has(name)) return null;
    values = equals === -1 ? [] : [arg.slice(equals + 1)];
    options.set(name, values);
  }
  return options;
}

const COMMON_OPTIONS = ["--detect", "--organization", "--only-show-errors", "--output"];

/**
 * The request that answers a scoped read `az` command, or null for a command `az` must run: a
 * write, an option with no known equivalent, or an organization outside Azure DevOps Services.
 */
export function azureDevOpsRestRead(args: ReadonlyArray<string>): RestRead | null {
  const commandLength = args.findIndex((arg) => arg.startsWith("--"));
  const options = parseOptions(args.slice(commandLength));
  if (commandLength === -1 || options === null) return null;
  const one = (name: string) => {
    const values = options.get(name);
    return values?.length === 1 ? values[0] : undefined;
  };
  const accepts = (...names: ReadonlyArray<string>) =>
    [...options.keys()].every((name) => COMMON_OPTIONS.includes(name) || names.includes(name));
  const organization = one("--organization");
  if (
    organization === undefined ||
    !CLOUD_ORGANIZATION.test(organization) ||
    one("--detect") !== "false" ||
    one("--output") !== "json"
  ) {
    return null;
  }
  const read = { organization, query: [], apiVersion: "7.1", unwrap: false };
  const paging = ["top", "skip"].flatMap((name) => {
    const value = one(`--${name}`);
    return value === undefined ? [] : [[`$${name}`, value] as const];
  });
  const id = one("--id");

  switch (args.slice(0, commandLength).join(" ")) {
    case "repos pr show":
      return accepts("--id") && id !== undefined && DIGITS.test(id)
        ? showRead(organization, id)
        : null;
    case "repos pr policy list":
      return accepts("--id", "--top", "--skip") && id !== undefined && DIGITS.test(id)
        ? {
            ...read,
            path: null,
            query: paging,
            apiVersion: "7.1-preview.1",
            unwrap: true,
            policiesOf: id,
          }
        : null;
    case "repos pr list": {
      const project = one("--project");
      const repository = one("--repository");
      const status = one("--status");
      const branch = one("--source-branch");
      if (
        !accepts("--project", "--repository", "--status", "--source-branch", "--top", "--skip") ||
        !project ||
        !repository ||
        // `az` reads these from a file or stdin.
        project.startsWith("@") ||
        repository.startsWith("@")
      ) {
        return null;
      }
      // Commands carry the branch percent-encoded, as `az` puts it in the URL unescaped.
      const ref = branch === undefined ? undefined : decodeURIComponent(branch);
      return {
        ...read,
        path: `${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repository)}/pullrequests`,
        query: [
          ...(status === undefined ? [] : [["searchCriteria.status", status] as const]),
          ...(ref === undefined
            ? []
            : [
                [
                  "searchCriteria.sourceRefName",
                  /^refs\/(?:heads|pull|tags)\//u.test(ref) ? ref : `refs/heads/${ref}`,
                ] as const,
              ]),
          ...paging,
        ],
        unwrap: true,
      };
    }
    case "devops invoke": {
      const pairs = (name: string) =>
        (options.get(name) ?? []).map((entry) => {
          const equals = entry.indexOf("=");
          return [entry.slice(0, equals), entry.slice(equals + 1)] as const;
        });
      const { project, repositoryId, pullRequestId, iterationId, ...otherRoute } =
        Object.fromEntries(pairs("--route-parameters"));
      const resource = INVOKE_PATHS[one("--resource") ?? ""]?.(iterationId) ?? null;
      if (
        !accepts(
          "--area",
          "--resource",
          "--api-version",
          "--route-parameters",
          "--query-parameters",
        ) ||
        one("--area") !== "git" ||
        resource === null ||
        !project ||
        !repositoryId ||
        pullRequestId === undefined ||
        !DIGITS.test(pullRequestId) ||
        Object.keys(otherRoute).length > 0
      ) {
        return null;
      }
      return {
        ...read,
        path: `${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}/pullRequests/${pullRequestId}/${resource}`,
        query: pairs("--query-parameters"),
        apiVersion: one("--api-version") ?? read.apiVersion,
      };
    }
    default:
      return null;
  }
}

/** What `az account get-access-token` said: its JSON, no login at all, or nothing usable. */
export type AzureLogin = { readonly tokenJson: string } | "signed-out" | "unavailable";

interface HeldToken {
  readonly header: string;
  readonly renewAt: number;
  readonly expiresAt: number;
}

/**
 * Reads as the account `az` would use: its extension tries the `az login` account before any PAT,
 * and another tenant or a stored PAT after one the organization refuses, which is left to `az`.
 * It also answers until REST has worked once in the background, so no read waits to find out.
 */
export const makeAzureDevOpsRest = Effect.fnUntraced(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly readLogin: Effect.Effect<AzureLogin>;
  /** Differs once `az` was signed in, out or over to another account. */
  readonly readAccount: Effect.Effect<string>;
  readonly environmentPat: string | undefined;
}) {
  const client = HttpClient.withScope(input.httpClient);
  const scope = yield* Effect.scope;
  const slots = yield* Semaphore.make(REST_CONCURRENCY);
  const loginLock = yield* Semaphore.make(1);
  const patHeader = input.environmentPat
    ? `Basic ${Buffer.from(`:${input.environmentPat}`).toString("base64")}`
    : null;

  let held: HeldToken | null = null;
  let signedOut = false;
  let loginRetryAt = 0;
  let account: string | undefined;
  const preparing = new Set<string>();
  const reachable = new Set<string>();
  const azOnlyUntil = new Map<string, number>();
  const projectIds = new Map<string, string>();
  const pendingShows = new Map<string, Deferred.Deferred<void>>();

  /** What another account held or was refused is void. */
  const followAccount = Effect.map(input.readAccount, (current) => {
    if (account === current) return;
    account = current;
    held = null;
    signedOut = false;
    loginRetryAt = 0;
    reachable.clear();
    azOnlyUntil.clear();
  });

  const renewLogin = Effect.gen(function* () {
    const startedFor = account;
    const login = yield* input.readLogin;
    yield* followAccount;
    // The account changed meanwhile, so this may be the previous one's token.
    if (startedFor !== account) return;
    const now = yield* Clock.currentTimeMillis;
    const token = typeof login === "string" ? null : decodeAccessToken(login.tokenJson);
    signedOut = login === "signed-out";
    if (token === null || Exit.isFailure(token)) {
      // Only a login ends being signed out, and that changes the account.
      loginRetryAt = signedOut ? Number.POSITIVE_INFINITY : now + LOGIN_RETRY_MS;
      if (signedOut) held = null;
      return;
    }
    const expiresAt = token.value.expires_on * 1000;
    // `az` may hand out its cached token again, so a late renewal is not repeated at once.
    loginRetryAt = now + LOGIN_RETRY_MS;
    const header = `Bearer ${token.value.accessToken}`;
    if (header !== held?.header) reachable.clear();
    held = {
      header,
      renewAt: expiresAt - TOKEN_RENEW_MARGIN_MS,
      expiresAt,
    };
  });

  const leaveToAz = (key: string, startedFor: string | undefined) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      if (startedFor !== account) return null;
      for (const [other, until] of azOnlyUntil) if (until <= now) azOnlyUntil.delete(other);
      azOnlyUntil.set(key, now + ORGANIZATION_RETRY_MS);
      reachable.delete(key);
      return null;
    });

  /** The answer, its body only for one `az` would print, or null from now on left to `az`. */
  const send = Effect.fnUntraced(function* (
    key: string,
    url: string,
    authorization: string,
    maxBytes: number,
  ) {
    const startedFor = account;
    return yield* client
      .execute(
        HttpClientRequest.get(url).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.setHeader("authorization", authorization),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.flatMap((response) => {
          const { status } = response;
          const isJson = (response.headers["content-type"] ?? "").includes("json");
          // Azure answers a credential it does not accept with its sign-in page or a way to it.
          if ([203, 302, 401].includes(status) || (status === 200 && !isJson)) {
            return leaveToAz(key, startedFor);
          }
          // `az` asks again and names the failure.
          if (status !== 200) return Effect.succeed({ status, body: null });
          let bytes = 0;
          return response.stream.pipe(
            Stream.takeWhile((chunk) => (bytes += chunk.byteLength) <= maxBytes),
            Stream.runCollect,
            Effect.map((chunks) => ({
              status,
              body: bytes > maxBytes ? null : Buffer.concat(chunks).toString("utf8"),
            })),
          );
        }),
        Effect.scoped,
        Effect.timeoutOption(REST_TIMEOUT_MS),
        Effect.flatMap((answer) =>
          Option.isNone(answer) ? leaveToAz(key, startedFor) : Effect.succeed(answer.value),
        ),
        // A proxy or certificate only `az` is set up for would fail every read the same way.
        Effect.catch(() => leaveToAz(key, startedFor)),
      );
  });

  const logIn = loginLock.withPermits(1)(
    Effect.gen(function* () {
      yield* followAccount;
      const now = yield* Clock.currentTimeMillis;
      if (now >= (held?.renewAt ?? 0) && now >= loginRetryAt) yield* renewLogin;
    }),
  );

  /** One at a time for an organization, and one login for all of them. */
  const prepare = (organization: string, url: string) => {
    const key = organization.toLowerCase();
    if (preparing.has(key)) return Effect.void;
    preparing.add(key);
    return Effect.gen(function* () {
      yield* logIn;
      if (reachable.has(key)) return;
      const startedFor = account;
      const token = held;
      const authorization = token?.header ?? (signedOut ? patHeader : null);
      if (authorization === null) return;
      // `az` takes another tenant or a PAT over a login that cannot list the projects.
      const answer = yield* send(
        key,
        token === null ? url : `${organization}/${LOGIN_CHECK}`,
        authorization,
        DEFAULT_MAX_OUTPUT_BYTES,
      );
      if (answer === null || startedFor !== account || token !== held) return;
      if (token !== null && answer.status !== 200) yield* leaveToAz(key, startedFor);
      else reachable.add(key);
    }).pipe(Effect.ensuring(Effect.sync(() => preparing.delete(key))), Effect.forkIn(scope));
  };

  const authorizationFor = (key: string, now: number) => {
    if (!reachable.has(key)) return null;
    if (held !== null) return now < held.expiresAt ? held.header : null;
    return signedOut ? patHeader : null;
  };

  const get = Effect.fnUntraced(function* (organization: string, url: string, maxBytes: number) {
    const key = organization.toLowerCase();
    const now = yield* Clock.currentTimeMillis;
    if ((azOnlyUntil.get(key) ?? 0) > now) return null;
    const usable = authorizationFor(key, now) !== null;
    if (!usable || (held !== null && now >= held.renewAt && now >= loginRetryAt)) {
      yield* prepare(organization, url);
    }
    if (!usable) return null;
    return yield* slots.withPermits(1)(
      Effect.gen(function* () {
        // Checked once a slot is free: the account or the organization's answer may have changed.
        yield* followAccount;
        const authorization = authorizationFor(key, yield* Clock.currentTimeMillis);
        if (authorization === null) return null;
        return (yield* send(key, url, authorization, maxBytes))?.body ?? null;
      }),
    );
  });

  /** What `az` would print for the read, or null. */
  const getOutput = Effect.fnUntraced(function* (
    read: RestRead & { readonly path: string },
    maxBytes: number,
  ) {
    const query = new URLSearchParams([
      ...read.query.map(([name, value]) => [name, value]),
      ["api-version", read.apiVersion],
    ]);
    const body = yield* get(
      read.organization,
      `${read.organization}/${read.path}?${query}`,
      maxBytes,
    );
    if (body === null || (!read.unwrap && read.shows === undefined)) return body;
    const json = decodeJson(body);
    if (Exit.isFailure(json)) return null;
    const rows = read.unwrap ? (isList(json.value) ? json.value.value : null) : [json.value];
    if (rows === null) return null;
    for (const row of rows) {
      if (!isPullRequest(row)) continue;
      const key = `${read.organization.toLowerCase()} ${row.pullRequestId}`;
      projectIds.delete(key);
      projectIds.set(key, row.repository.project.id);
      if (projectIds.size > PROJECT_ID_CAPACITY) {
        projectIds.delete(projectIds.keys().next().value!);
      }
    }
    return read.unwrap ? encodeJson(rows) : body;
  });

  /** Lets the policies read beside a pull request take its project from it. */
  const announceShow = <A>(key: string, show: Effect.Effect<A>) =>
    Effect.suspend(() => {
      const done = Deferred.makeUnsafe<void>();
      pendingShows.set(key, done);
      return show.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (pendingShows.get(key) === done) pendingShows.delete(key);
            Deferred.doneUnsafe(done, Exit.void);
          }),
        ),
      );
    });

  return {
    /** What `az` would print for a read, or null where `az` has to run it. */
    read: Effect.fn("AzureDevOpsRest.read")(function* (command: {
      readonly args: ReadonlyArray<string>;
      readonly maxOutputBytes?: number | undefined;
    }) {
      const read = azureDevOpsRestRead(command.args);
      if (read === null) return null;
      const maxBytes = command.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      let { path, query } = read;
      if (read.policiesOf !== undefined) {
        const number = read.policiesOf;
        const key = `${read.organization.toLowerCase()} ${number}`;
        // A wrong project would answer with no policies rather than an error, so never guess it.
        if (!projectIds.has(key)) {
          const pending = pendingShows.get(key);
          yield* pending === undefined
            ? getOutput(showRead(read.organization, number), maxBytes)
            : Deferred.await(pending);
        }
        const projectId = projectIds.get(key);
        if (projectId === undefined) return null;
        path = `${projectId}/_apis/policy/evaluations`;
        query = [
          ["artifactId", `vstfs:///CodeReview/CodeReviewId/${projectId}/${number}`],
          ...query,
        ];
      }
      if (path === null) return null;
      const output = getOutput({ ...read, path, query }, maxBytes);
      return yield* read.shows === undefined
        ? output
        : announceShow(`${read.organization.toLowerCase()} ${read.shows}`, output);
    }),
  };
});
