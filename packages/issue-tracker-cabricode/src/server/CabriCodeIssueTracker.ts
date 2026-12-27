/**
 * The cloud's own issues as an issue tracker. A scope is an issue scope's key (`WEB`) and an issue
 * key is `WEB-12`. The cloud answers in the contract's own types, so little is translated here; a
 * person's login is their email.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { CabriCodeIssueListQuery } from "@t3tools/contracts/cabricodeCloud";
import type { IssueCapabilities, StandaloneIssueTrackerDescriptor } from "@t3tools/contracts/issue";
import type { StandaloneIssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";

import { CABRICODE_HOST, CABRICODE_KIND, parseCabriCodeIssueUrl } from "../shared/issueUrl.ts";
import * as CabriCodeApi from "./CabriCodeApi.ts";

const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: CABRICODE_KIND,
  displayName: "CabriCode",
  host: CABRICODE_HOST,
  scopeNoun: "scope",
  credential: {
    label: "API key",
    helpUrl: null,
    fields: [{ key: "server", label: "Server", placeholder: "https://cloud.example.com" }],
  },
};

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  events: true,
  search: true,
  templates: true,
  // The contract needs each change request's title and state; the cloud stores only its URL.
  linkedPullRequests: false,
};

const MAX_PAGE = 200;
const SUMMARY_CONCURRENCY = 4;

const decodeListQuery = Schema.decodeUnknownEffect(CabriCodeIssueListQuery);

export const make = Effect.gen(function* () {
  const { call } = yield* CabriCodeApi.CabriCodeApi;

  const readIssue = Effect.fn("CabriCodeIssueTracker.readIssue")(function* (
    operation: string,
    input: { readonly scope: string; readonly key: string },
  ) {
    const params = yield* CabriCodeApi.issueParams(operation, input);
    return yield* call(operation, (client) => client.issues.get({ params }));
  });

  const api = {
    kind: CABRICODE_KIND,
    capabilities: CAPABILITIES,
    standalone: DESCRIPTOR,
    parseIssueUrl: parseCabriCodeIssueUrl,

    probeCredential: Effect.fn("CabriCodeIssueTracker.probeCredential")(function* (credential) {
      const { viewer, scopes } = yield* call(
        "probeCredential",
        (client) => client.issueScopes.list(),
        credential,
      );
      return {
        account: viewer,
        workspace: URL.parse(CabriCodeApi.serverOrigin(credential.fields["server"] ?? "") ?? "")
          ?.host,
        scopes: scopes.map(({ key, name }) => ({ key, name })),
      };
    }),

    getViewer: () =>
      call("getViewer", (client) => client.issueScopes.list()).pipe(
        Effect.map(({ viewer }) => viewer),
      ),

    listIssues: Effect.fn("CabriCodeIssueTracker.listIssues")(function* (input) {
      const params = yield* CabriCodeApi.scopeParams("listIssues", input.scope);
      const { state, involvement, sort, query, labels, assignee, cursor } = input;
      return yield* call("listIssues", (client) =>
        decodeListQuery({
          state,
          involvement,
          sort,
          query,
          labels,
          assignee,
          cursor,
          limit: Math.min(input.limit, MAX_PAGE),
        }).pipe(Effect.flatMap((query) => client.issues.list({ params, query }))),
      );
    }),

    // shortcut: one read per key; add a batch endpoint if linked issues reach the dozens.
    getIssueSummaries: (input) =>
      Effect.forEach(
        input.keys,
        (key) =>
          readIssue("getIssueSummaries", { scope: input.scope, key }).pipe(
            Effect.map(
              ({
                body: _body,
                viewer: _viewer,
                viewerPermissions: _viewerPermissions,
                states: _states,
                reactions: _reactions,
                comments: _comments,
                commentsCursor: _commentsCursor,
                events: _events,
                linkedPullRequests: _linkedPullRequests,
                externalLinks: _externalLinks,
                ...summary
              }) => [summary],
            ),
            Effect.catchIf(
              (error) => error.reason === "not-found",
              () => Effect.succeed([]),
            ),
          ),
        { concurrency: SUMMARY_CONCURRENCY },
      ).pipe(Effect.map((found) => found.flat())),

    getIssue: (input) =>
      readIssue("getIssue", input).pipe(
        Effect.map(({ externalLinks: _externalLinks, reactions = [], ...issue }) => ({
          ...issue,
          reactions,
        })),
      ),

    getIssueLink: (input) =>
      readIssue("getIssueLink", input).pipe(
        Effect.map(({ title, url, displayKey }) => ({ title, url, displayKey })),
      ),

    getComments: Effect.fn("CabriCodeIssueTracker.getComments")(function* (input) {
      const params = yield* CabriCodeApi.issueParams("getComments", input);
      return yield* call("getComments", (client) =>
        client.issues.comments({ params, query: { cursor: input.cursor } }),
      );
    }),

    create: Effect.fn("CabriCodeIssueTracker.create")(function* (input) {
      const params = yield* CabriCodeApi.scopeParams("create", input.scope);
      const { title, body, labels, assignees } = input;
      return yield* call("create", (client) =>
        client.issues.create({ params, payload: { title, body, labels, assignees } }),
      );
    }),

    comment: Effect.fn("CabriCodeIssueTracker.comment")(function* (input) {
      const params = yield* CabriCodeApi.issueParams("comment", input);
      yield* call("comment", (client) =>
        client.issues.comment({ params, payload: { body: input.body } }),
      );
    }),

    update: Effect.fn("CabriCodeIssueTracker.update")(function* (input) {
      const params = yield* CabriCodeApi.issueParams("update", input);
      const { title, body, labels, assignees } = input;
      yield* call("update", (client) =>
        client.issues.update({ params, payload: { title, body, labels, assignees } }),
      );
    }),

    setState: Effect.fn("CabriCodeIssueTracker.setState")(function* (input) {
      const params = yield* CabriCodeApi.issueParams("setState", input);
      yield* call("setState", (client) =>
        client.issues.setState({ params, payload: { state: input.state } }),
      );
    }),

    setReaction: Effect.fn("CabriCodeIssueTracker.setReaction")(function* (input) {
      const params = yield* CabriCodeApi.issueParams("setReaction", input);
      const { subjectId, content, reacted } = input;
      yield* call("setReaction", (client) =>
        client.issues.setReaction({ params, payload: { subjectId, content, reacted } }),
      );
    }),

    listCandidates: Effect.fn("CabriCodeIssueTracker.listCandidates")(function* (input) {
      const params = yield* CabriCodeApi.scopeParams("listCandidates", input.scope);
      return yield* call("listCandidates", (client) =>
        client.issues.candidates({ params, query: { query: input.query } }),
      );
    }),

    listTemplates: Effect.fn("CabriCodeIssueTracker.listTemplates")(function* (input) {
      const params = yield* CabriCodeApi.scopeParams("listTemplates", input.scope);
      return yield* call("listTemplates", (client) => client.issues.templates({ params }));
    }),
  } satisfies StandaloneIssueTrackerApi;
  return api;
});
