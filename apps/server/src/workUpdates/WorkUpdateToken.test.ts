import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";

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
            forget: Effect.void,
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

it.effect("refuses a feed URL that isn't an https directory", () =>
  Effect.gen(function* () {
    for (const feedUrl of [
      "http://trusphere.example.test/api/v1/trucode/updates/work/",
      `${TRUSPHERE}/api/v1/trucode/updates/work`,
      "https://user:pass@trusphere.example.test/work/",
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
