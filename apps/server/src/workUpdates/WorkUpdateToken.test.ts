import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthEnvironmentMaintainScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  WORK_UPDATE_TOKEN_ROUTE,
  type WorkUpdateFeedProblem,
} from "@t3tools/contracts/workUpdates";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import * as WorkUpdateToken from "./WorkUpdateToken.ts";

const TRUSPHERE = "https://trusphere.example.test";
const FEED = `${TRUSPHERE}/api/v1/trucode/updates/work/`;
const REQUEST = { platform: "mac", arch: "arm64", currentVersion: "0.3.2" } as const;

interface Sent {
  readonly url: string;
  readonly body: unknown;
}

// TruSphere's side, mocked: the binding signs, and `reply` answers the token route.
const issue = (reply: () => Response, options: { readonly bound?: boolean } = {}) => {
  const sent: Sent[] = [];
  const layer = WorkUpdateToken.layer.pipe(
    Layer.provide(SignedHttpClient.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          SignedHttpClient.SignedHttpCredential,
          SignedHttpClient.SignedHttpCredential.of({
            baseUrl: Effect.succeedSome(TRUSPHERE),
            authorize: () =>
              Effect.succeed(
                options.bound === false ? Option.none() : Option.some({ "x-kev-binding": "b" }),
              ),
            isDeadCredentialCode: (code) => code === "KEV_BINDING_REVOKED",
            forget: () => Effect.void,
          }),
        ),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              sent.push({
                url: request.url,
                body:
                  request.body._tag === "Uint8Array"
                    ? JSON.parse(new TextDecoder().decode(request.body.body))
                    : undefined,
              });
              return HttpClientResponse.fromWeb(request, reply());
            }),
          ),
        ),
      ),
    ),
  );
  return Effect.flatMap(WorkUpdateToken.WorkUpdateToken, (tokens) => tokens.issue(REQUEST)).pipe(
    Effect.provide(layer),
    Effect.map((result) => ({ result, sent })),
  );
};

it.effect("asks TruSphere for a Work channel token and returns the grant", () =>
  Effect.gen(function* () {
    const { result, sent } = yield* issue(() =>
      Response.json({ success: true, data: { feedUrl: FEED, token: "t", expiresIn: 900 } }),
    );
    assert.deepStrictEqual(result, { _tag: "Granted", feedUrl: FEED, token: "t", expiresIn: 900 });
    assert.deepStrictEqual(sent, [
      {
        url: `${TRUSPHERE}/api/v1/trucode/updates/token`,
        body: { channel: "work", ...REQUEST },
      },
    ]);
  }),
);

it.effect("maps TruSphere's refusals to what the app shows", () =>
  Effect.gen(function* () {
    const cases: ReadonlyArray<[() => Response, string, { readonly bound?: boolean }?]> = [
      [() => Response.json({ code: "WORK_UPDATES_DISABLED" }, { status: 403 }), "disabled"],
      [() => Response.json({ code: "KEV_BINDING_REVOKED" }, { status: 401 }), "not-connected"],
      // Work auth refusals name their code only in the problem's title.
      [
        () => Response.json({ title: "NIP98_REFUSED", status: 401 }, { status: 401 }),
        "not-connected",
      ],
      [() => Response.json({ code: "WORK_UPDATES_NOT_CONFIGURED" }, { status: 503 }), "error"],
      [() => Response.json({ title: "Too Many Requests" }, { status: 429 }), "error"],
      [() => Response.json({}), "not-connected", { bound: false }],
      [() => Response.json({ code: "INTERNAL" }, { status: 500 }), "error"],
      [() => Response.json({ success: true, data: {} }), "error"],
    ];
    for (const [reply, problem, options] of cases) {
      const { result } = yield* issue(reply, options);
      assert.strictEqual(result._tag, "Refused");
      assert.strictEqual(result._tag === "Refused" ? result.problem : undefined, problem);
    }
  }),
);

it.effect("keeps TruSphere's status, so any 403 is a refusal and a 401 a stale credential", () =>
  Effect.gen(function* () {
    const cases: ReadonlyArray<[() => Response, WorkUpdateFeedProblem, number]> = [
      [() => Response.json({ code: "WORK_UPDATES_DISABLED" }, { status: 403 }), "disabled", 403],
      [() => Response.json({ code: "NOT_IN_GROUP" }, { status: 403 }), "disabled", 403],
      [() => Response.json({}, { status: 403 }), "disabled", 403],
      [() => Response.json({ title: "NIP98_REFUSED" }, { status: 401 }), "not-connected", 401],
      [() => Response.json({}, { status: 502 }), "error", 502],
    ];
    for (const [reply, problem, status] of cases) {
      const { result } = yield* issue(reply);
      assert.deepInclude(result, { _tag: "Refused", problem, status });
    }
    const unbound = (yield* issue(() => Response.json({}), { bound: false })).result;
    assert.isFalse("status" in unbound);
  }),
);

it.effect("refuses a feed URL that isn't an https directory", () =>
  Effect.gen(function* () {
    for (const feedUrl of [
      "http://trusphere.example.test/api/v1/trucode/updates/work/",
      `${TRUSPHERE}/api/v1/trucode/updates/work`,
      "https://user:pass@trusphere.example.test/work/",
      // Another host, even TruSphere-looking: the token would leave TruSphere.
      "https://storage.example.test/api/v1/trucode/updates/work/",
      "https://trusphere.example.test:8443/api/v1/trucode/updates/work/",
      "not a url",
    ]) {
      const { result } = yield* issue(() =>
        Response.json({ success: true, data: { feedUrl, token: "t", expiresIn: 900 } }),
      );
      assert.deepStrictEqual(result, {
        _tag: "Refused",
        problem: "error",
        detail: "TruSphere returned an unusable feed URL.",
      });
    }
  }),
);

it.effect("gives a token only to an owner session, never one narrowed to maintenance", () =>
  Effect.gen(function* () {
    const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3code-work-token-test-" });
    const auth = yield* Layer.build(
      EnvironmentAuth.layer.pipe(
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ServerEnvironment.layerIdentity),
        Layer.provide(config),
        Layer.provide(services),
      ),
    ).pipe(Effect.map((context) => Context.get(context, EnvironmentAuth.EnvironmentAuth)));
    const asked: Array<unknown> = [];
    const server = yield* Layer.build(
      HttpRouter.serve(WorkUpdateToken.routeLayer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth),
            Layer.succeed(
              WorkUpdateToken.WorkUpdateToken,
              WorkUpdateToken.WorkUpdateToken.of({
                issue: (request) =>
                  Effect.sync(() => asked.push(request)).pipe(
                    Effect.as({ _tag: "Granted", feedUrl: FEED, token: "t", expiresIn: 900 }),
                  ),
              }),
            ),
          ),
        ),
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    );
    const client = Context.get(server, HttpClient.HttpClient);
    const post = (token: string) =>
      client
        .execute(
          HttpClientRequest.post(WORK_UPDATE_TOKEN_ROUTE).pipe(
            HttpClientRequest.bearerToken(token),
            HttpClientRequest.bodyJsonUnsafe(REQUEST),
          ),
        )
        .pipe(Effect.map((response) => response.status));

    const maintainOnly = yield* auth.issueSession({ scopes: [AuthEnvironmentMaintainScope] });
    assert.strictEqual(yield* post(maintainOnly.token), 403);
    assert.deepStrictEqual(asked, []);
    const owner = yield* auth.issueSession({
      scopes: [AuthEnvironmentMaintainScope, AuthSettingsWriteScope],
    });
    assert.strictEqual(yield* post(owner.token), 200);
    assert.strictEqual(asked.length, 1);
  }).pipe(Effect.scoped),
);
