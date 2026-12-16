/* oxlint-disable effecttsgo/effect-fn-opportunity -- One-line test fakes need no span. */
/** Fakes shared by the Linear agent tests: secrets in memory, a Linear OAuth/API over HttpClient. */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test secrets need random bytes.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";

import { LinearAgentApi } from "@t3tools/issue-tracker-linear/server/LinearAgentApi";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as PublicAccess from "../publicAccess/PublicAccess.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as LinearAgentOAuth from "./LinearAgentOAuth.ts";
import * as LinearAgentStore from "./LinearAgentStore.ts";

export const memorySecrets = Layer.sync(ServerSecretStore.ServerSecretStore, () => {
  const values = new Map<string, Uint8Array>();
  return ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromUndefinedOr(values.get(name))),
    set: (name, value) =>
      Effect.sync(() => {
        values.set(name, value);
      }),
    create: (name, value) =>
      Effect.sync(() => {
        values.set(name, value);
      }),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = values.get(name);
        if (existing !== undefined) return existing;
        const created = new Uint8Array(NodeCrypto.randomBytes(bytes));
        values.set(name, created);
        return created;
      }),
    remove: (name) =>
      Effect.sync(() => {
        values.delete(name);
      }),
  });
});

export const memoryStore = LinearAgentStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

export interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly form: URLSearchParams;
}

/** An HttpClient that answers by `METHOD /path` and records what it saw. */
export function fakeHttp(answer: (seen: SeenRequest, index: number) => Response) {
  const seen: Array<SeenRequest> = [];
  const read = (request: HttpClientRequest.HttpClientRequest): SeenRequest => {
    const url = new URL(request.url);
    const body = request.body;
    const form = new URLSearchParams(
      body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : url.search,
    );
    for (const [key, value] of request.urlParams.params) {
      if (typeof value === "string") form.append(key, value);
    }
    return { method: request.method, path: url.pathname, form };
  };
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const item = read(request);
        seen.push(item);
        return HttpClientResponse.fromWeb(request, answer(item, seen.length - 1));
      }),
    ),
  );
  return { layer, seen };
}

const unused = (name: string) => () => Effect.die(`${name} is not part of this test`);

/** A Linear API where only what the test names works. */
export const fakeApi = (overrides: Partial<LinearAgentApi["Service"]> = {}) =>
  Layer.succeed(
    LinearAgentApi,
    LinearAgentApi.of({
      viewer: unused("viewer"),
      teams: unused("teams"),
      createActivity: unused("createActivity"),
      updateSession: unused("updateSession"),
      createSessionOnIssue: unused("createSessionOnIssue"),
      issue: unused("issue"),
      updateIssue: unused("updateIssue"),
      repositorySuggestions: unused("repositorySuggestions"),
      ...overrides,
    }),
  );

/** OAuth where only what the test names works. */
export const fakeOAuth = (overrides: Partial<LinearAgentOAuth.LinearAgentOAuth["Service"]> = {}) =>
  Layer.succeed(
    LinearAgentOAuth.LinearAgentOAuth,
    LinearAgentOAuth.LinearAgentOAuth.of({
      callbackUrl: unused("callbackUrl"),
      callbackUrls: Effect.succeed([]),
      authorizeUrl: unused("authorizeUrl"),
      completeInstall: unused("completeInstall"),
      withAccessToken: (_organizationId, use) => use("token"),
      revoke: unused("revoke"),
      hasTokens: unused("hasTokens"),
      secretHint: () => Effect.succeed(null),
      writeSecret: unused("writeSecret"),
      readSecret: () => Effect.succeed(null),
      removeSecret: unused("removeSecret"),
      pathToken: () => Effect.succeed("token"),
      ...overrides,
    }),
  );

/** A `PublicAccess` whose URL a test sets; `null` is a stopped tunnel. */
export function fakePublicAccess(initial: string | null = "https://j4.example.com") {
  const url = Ref.makeUnsafe<string | null>(initial);
  const status = Effect.map(Ref.get(url), (value) => ({
    ...(value === null ? {} : { effectiveUrl: value }),
    tunnel: { state: "off" as const },
  }));
  const layer = Layer.succeed(
    PublicAccess.PublicAccess,
    PublicAccess.PublicAccess.of({
      resolveUrl: Effect.map(Ref.get(url), Option.fromNullishOr),
      status,
      changes: Stream.fromEffect(status),
      set: () => Effect.die("not used"),
      supervise: () => Effect.void,
    }),
  );
  return { layer, set: (value: string | null) => Ref.set(url, value) };
}
