// @effect-diagnostics-next-line nodeBuiltinImport:off -- Registry lookups derive the credential namespace synchronously.
import * as NodeCrypto from "node:crypto";
import {
  ChangeRequest,
  IssueCommentsPage,
  IssueDetail,
  IssueSummary,
  IssueTrackerKind,
  IssueTrackerScope,
  SourceControlProviderError,
  SourceControlProviderKind,
  SourceControlRepositoryCloneUrls,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import type { PluginForge, PluginIssueTracker } from "@t3tools/contracts/pluginSourceControl";
import {
  IssueTrackerError,
  type IssueScopeTarget,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import type { IssueTrackerHost } from "@t3tools/source-control-core/server/IssueTrackerHost";
import {
  repositoryPathFromRemoteUrl,
  type SourceControlProvider,
  type SourceControlProviderContext,
} from "@t3tools/source-control-core/server/SourceControlProvider";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import type { SourceControlProviderDiscoverySpec } from "@t3tools/source-control-core/server/discovery";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const PluginProtocolFetch = Context.Reference<typeof fetch>(
  "t3/plugins/PluginProtocolFetch",
  { defaultValue: () => globalThis.fetch },
);

const MAX_REPLY_BYTES = 2 * 1024 * 1024;
const encodeRequest = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

function request<S extends Schema.Decoder<unknown>>(
  fetchProtocol: typeof fetch,
  endpoint: string,
  operation: string,
  input: object,
  schema: S,
  token?: string,
) {
  return Effect.tryPromise({
    try: async (signal) => {
      const response = await fetchProtocol(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
        headers: {
          "Content-Type": "application/json",
          ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
        },
        body: encodeRequest({ version: 1, operation, input }),
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return { status: response.status, data: undefined };
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let data = "";
      let bytes = 0;
      try {
        for (;;) {
          const item = await reader.read();
          if (item.done) break;
          bytes += item.value.byteLength;
          if (bytes > MAX_REPLY_BYTES) throw new Error("Response too large");
          data += decoder.decode(item.value, { stream: true });
        }
      } finally {
        await reader.cancel();
      }
      return { status: response.status, data: data + decoder.decode() };
    },
    catch: () => 0,
  }).pipe(
    Effect.flatMap(({ status, data }) =>
      status >= 200 && status < 300
        ? parseJson(data).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(schema)),
            Effect.mapError(() => 0),
          )
        : Effect.fail(status),
    ),
  );
}

function pluginKind(role: string, pluginId: string, endpoint: string) {
  const hash = NodeCrypto.createHash("sha256").update(
    encodeRequest([pluginId, new URL(endpoint).href]),
  );
  return `plugin-${role}-${hash.digest("hex").slice(0, 32)}`;
}

const SafeWebUrl = Schema.String.check(
  Schema.makeFilter((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password;
    } catch {
      return false;
    }
  }),
);

const ChangeRequestPayload = ChangeRequest.mapFields(({ provider: _provider, ...fields }) => ({
  ...fields,
  url: SafeWebUrl,
  updatedAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
}));
const ChangeRequestList = Schema.Array(ChangeRequestPayload).check(Schema.isMaxLength(200));
const ForgeProbe = Schema.Struct({ version: TrimmedNonEmptyString });

export function makePluginForge(
  fetchProtocol: typeof fetch,
  pluginId: string,
  config: PluginForge,
  enabled: () => boolean,
) {
  const kind = SourceControlProviderKind.make(pluginKind("forge", pluginId, config.endpoint));
  const info = {
    kind,
    name: config.displayName,
    baseUrl: `https://${config.remoteHost}`,
    readOnly: true as const,
  };

  const fail = (operation: string, cwd: string, detail: string) =>
    new SourceControlProviderError({ provider: kind, operation, cwd, detail });
  const unsupported = (operation: string, cwd: string) =>
    fail(operation, cwd, "This source control plugin only supports reads.");
  const call = <S extends Schema.Decoder<unknown>>(
    operation: string,
    cwd: string,
    input: object,
    schema: S,
  ) =>
    Effect.suspend(() =>
      enabled()
        ? request(fetchProtocol, config.endpoint, operation, input, schema).pipe(
            Effect.mapError(() => fail(operation, cwd, "The source control plugin read failed.")),
          )
        : Effect.fail(fail(operation, cwd, "The source control plugin is disabled.")),
    );
  const inRepository = <A, R>(
    operation: string,
    cwd: string,
    context: SourceControlProviderContext | undefined,
    read: (repository: string) => Effect.Effect<A, SourceControlProviderError, R>,
  ) => {
    const repository =
      context?.provider.kind === kind &&
      parseGitRemoteHost(context.remoteUrl)?.hostname === config.remoteHost
        ? repositoryPathFromRemoteUrl(context.remoteUrl)
        : null;
    return repository === null
      ? Effect.fail(fail(operation, cwd, "A matching repository remote is required."))
      : read(repository);
  };
  const provider: SourceControlProvider["Service"] = {
    kind,
    readOnly: true,
    listChangeRequests: ({ cwd, context, source, headSelector, state, limit }) =>
      inRepository("listChangeRequests", cwd, context, (repository) =>
        call(
          "listChangeRequests",
          cwd,
          { repository, source, headSelector, state, limit },
          ChangeRequestList,
        ).pipe(Effect.map((items) => items.map((item) => ({ ...item, provider: kind })))),
      ),
    getChangeRequest: ({ cwd, context, reference }) =>
      inRepository("getChangeRequest", cwd, context, (repository) =>
        call("getChangeRequest", cwd, { repository, reference }, ChangeRequestPayload).pipe(
          Effect.map((item) => ({ ...item, provider: kind })),
        ),
      ),
    getRepositoryCloneUrls: ({ cwd, repository }) =>
      call("getRepositoryCloneUrls", cwd, { repository }, SourceControlRepositoryCloneUrls).pipe(
        Effect.filterOrFail(
          ({ url, sshUrl }) => {
            try {
              const https = new URL(url);
              if (
                https.protocol !== "https:" ||
                https.host !== config.remoteHost ||
                https.username ||
                https.password
              )
                return false;
              if (sshUrl.startsWith("ssh://")) {
                const ssh = new URL(sshUrl);
                return ssh.hostname === config.remoteHost && !ssh.password;
              }
              return (
                /^(?:[a-zA-Z0-9_-]+@)?([^:\s]+):[^\s]+$/u.exec(sshUrl)?.[1] === config.remoteHost
              );
            } catch {
              return false;
            }
          },
          () => fail("getRepositoryCloneUrls", cwd, "The plugin returned an invalid clone URL."),
        ),
      ),
    getDefaultBranch: ({ cwd, context }) =>
      inRepository("getDefaultBranch", cwd, context, (repository) =>
        call("getDefaultBranch", cwd, { repository }, Schema.NullOr(TrimmedNonEmptyString)),
      ),
    createChangeRequest: ({ cwd }) => unsupported("createChangeRequest", cwd),
    createRepository: ({ cwd }) => unsupported("createRepository", cwd),
    checkoutChangeRequest: ({ cwd }) => unsupported("checkoutChangeRequest", cwd),
  };
  const discovery: SourceControlProviderDiscoverySpec = {
    type: "external-api",
    kind,
    label: config.displayName,
    installHint: "Check the plugin endpoint in the plugin manifest.",
    probe: (cwd) =>
      call("discover", cwd, {}, ForgeProbe).pipe(
        Effect.match({
          onSuccess: ({ version }) => ({
            status: "available" as const,
            version: Option.some(version),
          }),
          onFailure: () => ({ status: "missing" as const, version: Option.none<string>() }),
        }),
        Effect.map((result) => ({
          ...result,
          readOnly: true as const,
          kind,
          label: config.displayName,
          installHint: "Check the plugin endpoint in the plugin manifest.",
          detail: Option.none(),
          auth: {
            status: "unknown" as const,
            account: Option.none(),
            host: Option.some(config.remoteHost),
            detail: Option.none(),
          },
        })),
      ),
  };
  return { kind, provider, discovery, info, remoteHost: config.remoteHost };
}

const TrackerProbe = Schema.Struct({
  account: TrimmedNonEmptyString,
  workspace: Schema.optionalKey(TrimmedNonEmptyString),
  scopes: Schema.Array(IssueTrackerScope).check(Schema.isMaxLength(1000)),
});
const IssueRow = IssueSummary.mapFields(
  ({ tracker: _tracker, host: _host, scope: _scope, ...fields }) => ({
    ...fields,
    url: SafeWebUrl,
  }),
);
const IssuePage = Schema.Struct({
  items: Schema.Array(IssueRow).check(Schema.isMaxLength(200)),
  nextCursor: IssueCommentsPage.fields.nextCursor,
});
const IssuePayload = Schema.Struct({
  ...IssueRow.fields,
  body: IssueDetail.fields.body,
  viewer: IssueDetail.fields.viewer,
  comments: IssueDetail.fields.comments,
  commentsCursor: IssueDetail.fields.commentsCursor,
});

export function makePluginIssueTracker(
  fetchProtocol: typeof fetch,
  credentials: IssueTrackerHost["Service"]["credentials"],
  pluginId: string,
  config: PluginIssueTracker,
  enabled: () => boolean,
): StandaloneIssueTrackerApi {
  const endpoint = new URL(config.endpoint);
  const kind = IssueTrackerKind.make(pluginKind("issues", pluginId, endpoint.href));
  const failure = (operation: string, reason: IssueTrackerError["reason"]) =>
    new IssueTrackerError({
      tracker: kind,
      operation,
      reason,
      detail: "The issue plugin read failed.",
    });

  const call = <S extends Schema.Decoder<unknown>>(
    operation: string,
    input: object,
    schema: S,
    token: string,
  ) =>
    Effect.suspend(() =>
      enabled()
        ? request(fetchProtocol, endpoint.href, operation, input, schema, token).pipe(
            Effect.mapError((status) =>
              failure(
                operation,
                status === 401 || status === 403
                  ? "unauthenticated"
                  : status === 404
                    ? "not-found"
                    : status === 429
                      ? "rate-limited"
                      : "failed",
              ),
            ),
          )
        : Effect.fail(failure(operation, "failed")),
    );
  const read = <S extends Schema.Decoder<unknown>>(
    operation: string,
    target: Pick<IssueScopeTarget, "host">,
    input: object,
    schema: S,
  ) =>
    Effect.suspend(() =>
      target.host === endpoint.host && enabled()
        ? credentials
            .get(kind)
            .pipe(
              Effect.flatMap((credential) =>
                Option.isSome(credential)
                  ? call(operation, input, schema, credential.value.token)
                  : Effect.fail(failure(operation, "unauthenticated")),
              ),
            )
        : Effect.fail(failure(operation, "not-found")),
    );

  return {
    kind,
    standalone: {
      tracker: kind,
      displayName: config.displayName,
      host: endpoint.host,
      scopeNoun: config.scopeNoun,
      credential: { label: config.credentialLabel, helpUrl: null },
    },
    capabilities: {
      create: false,
      edit: false,
      comment: false,
      labels: false,
      assignees: false,
      reactions: false,
      templates: false,
      linkedPullRequests: false,
      events: false,
      search: true,
    },
    parseIssueUrl: (url) => {
      if (url.origin !== endpoint.origin || url.username || url.password) return null;
      const match = /^\/issues\/([^/]+)\/([^/]+)\/([^/]+)\/?$/u.exec(url.pathname);
      if (!match) return null;
      try {
        const [, workspace, scope, key] = match.map(decodeURIComponent);
        return workspace && scope && key ? { host: endpoint.host, workspace, scope, key } : null;
      } catch {
        return null;
      }
    },
    probeCredential: ({ token }) => call("probeCredential", {}, TrackerProbe, token),
    getViewer: (target) => read("getViewer", target, {}, TrimmedNonEmptyString),
    listIssues: ({ cwd: _cwd, host, ...input }) => read("listIssues", { host }, input, IssuePage),
    getIssue: (target) =>
      read("getIssue", target, { scope: target.scope, key: target.key }, IssuePayload).pipe(
        Effect.map((issue) => ({
          ...issue,
          viewerPermissions: {
            setState: false,
            comment: false,
            edit: false,
            labels: false,
            assignees: false,
          },
          states: [],
          events: [],
          linkedPullRequests: [],
        })),
      ),
    getComments: (target) =>
      read(
        "getComments",
        target,
        { scope: target.scope, key: target.key, cursor: target.cursor },
        IssueCommentsPage,
      ),
  };
}
