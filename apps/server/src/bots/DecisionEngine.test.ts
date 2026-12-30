import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { assert, it } from "@effect/vitest";
import { type ServerSettings } from "@t3tools/contracts/settings";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { TEAM_RELAY_KEY_SECRET } from "../teamRelay/nip98.ts";
import * as DecisionEngine from "./DecisionEngine.ts";
import * as Kev from "./Kev.ts";
import * as KevBinding from "./KevBinding.ts";

const START = Date.parse("2026-12-29T09:00:00.000Z");
const BIND_URL = "https://trusphere.test/api/v1/kev/bind";
const DECIDE_URL = "https://trusphere.test/api/v1/decision-engine/decide";
const RELAY_KEY = new Uint8Array(32).fill(9);
const SETTINGS: DeepPartial<ServerSettings> = {
  teamRelayTruSphereUrl: "https://trusphere.test/",
  kevModel: "kev-latest",
};

interface Sent {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly text: string;
}

/** TruSphere in process: binds, then answers each decision with `decide` after `delayMs`. */
const fakeTruSphere = (decide: (sent: Sent) => Response, delayMs = 0) =>
  Effect.gen(function* () {
    const sent = yield* Ref.make<Array<Sent>>([]);
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
        const recorded = {
          url: request.url,
          headers: request.headers,
          body,
          text: new TextDecoder().decode(body),
        };
        const response =
          request.url === BIND_URL
            ? Effect.succeed(
                Response.json({
                  success: true,
                  data: { bindingToken: "binding-1", expiresIn: 30 * 86_400 },
                }),
              )
            : TestClock.adjust(`${delayMs} millis`).pipe(Effect.as(decide(recorded)));
        return Ref.update(sent, (all) => [...all, recorded]).pipe(
          Effect.andThen(response),
          Effect.map((web) => HttpClientResponse.fromWeb(request, web)),
        );
      }),
    );
    return { sent, http };
  });

const engineLayer = (http: Layer.Layer<HttpClient.HttpClient>, settings = SETTINGS) =>
  DecisionEngine.layer.pipe(
    Layer.provideMerge(KevBinding.layer),
    Layer.provide(Kev.layer),
    Layer.provide(Layer.mergeAll(http, ServerSettingsService.layerTest(settings))),
    Layer.provideMerge(
      ServerSecretStore.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-decide-test-" })),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

const signIn = Effect.gen(function* () {
  yield* (yield* ServerSecretStore.ServerSecretStore).set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
  yield* (yield* KevBinding.KevBinding).bind("google-id-token");
});

const QUESTIONS: DecisionEngine.DecideInput["questions"] = [
  { key: "related", type: "noul", prompt: "Is the new utterance about bubble A?" },
  {
    key: "action",
    type: "choice",
    prompt: "What should Tandem do with the board?",
    choices: { leave: "Change nothing", merge: "Merge A and B", pop: "Pop B", start: "Start one" },
  },
  { key: "urgency", type: "score", prompt: "How urgent?", criteria: ["later", "now"] },
];

const decide = (state: DecisionEngine.DecideInput["state"] = { bubbles: ["A", "B"] }) =>
  Effect.gen(function* () {
    const engine = yield* DecisionEngine.DecisionEngine;
    return yield* engine.decide({ state, questions: QUESTIONS, label: "hub-tool" });
  });

const refusal = (status: number, code: string, headers?: Record<string, string>) =>
  Response.json(
    { success: false, error: "refused", code },
    { status, ...(headers === undefined ? {} : { headers }) },
  );

const OK = () =>
  Response.json({
    answers: {
      related: { type: "noul", noul: 0.82, confidence: 0.9 },
      action: { type: "choice", choice: "merge" },
      urgency: { type: "refusal" },
    },
    truncated: false,
    usage: { input_tokens: 120, cost: 0.00002 },
  });

it.effect("signs the exact request bytes with the binding and reports both timings", () =>
  Effect.gen(function* () {
    const truSphere = yield* fakeTruSphere(OK, 320);
    const result = yield* Effect.gen(function* () {
      yield* TestClock.setTime(START);
      yield* signIn;
      return yield* decide();
    }).pipe(Effect.provide(engineLayer(truSphere.http)));

    const call = (yield* Ref.get(truSphere.sent)).find((sent) => sent.url === DECIDE_URL);
    assert.isDefined(call);
    assert.deepStrictEqual(JSON.parse(call!.text), {
      state: JSON.stringify({ bubbles: ["A", "B"] }),
      model: "kev-latest",
      questions: {
        related: { type: "noul", instructions: "Is the new utterance about bubble A?" },
        action: {
          type: "choice",
          instructions: "What should Tandem do with the board?",
          criteria: {
            leave: "Change nothing",
            merge: "Merge A and B",
            pop: "Pop B",
            start: "Start one",
          },
        },
        urgency: { type: "score", instructions: "How urgent?", criteria: ["later", "now"] },
      },
    });
    assert.strictEqual(call!.headers["x-kev-binding"], "binding-1");
    assert.strictEqual(call!.headers["x-kev-bot"], "hub-tool");
    const event = JSON.parse(
      Buffer.from((call!.headers["authorization"] ?? "").slice(6), "base64").toString("utf8"),
    ) as { pubkey: string; tags: Array<Array<string>> };
    const tag = (name: string) => event.tags.find((entry) => entry[0] === name)?.[1];
    assert.strictEqual(tag("u"), DECIDE_URL);
    assert.strictEqual(tag("payload"), bytesToHex(sha256(call!.body)));
    assert.strictEqual(event.pubkey, bytesToHex(schnorr.getPublicKey(RELAY_KEY)));

    assert.deepStrictEqual(result.answers, {
      related: { type: "noul", noul: 0.82, confidence: 0.9 },
      action: { type: "choice", choice: "merge" },
      urgency: { type: "refusal" },
    });
    assert.strictEqual(result.requestMs, 320);
    assert.strictEqual(result.totalMs, 320);
    assert.deepStrictEqual(result.usage, { inputTokens: 120, cost: 0.00002 });
    assert.strictEqual(result.truncated, false);
  }),
);

it.effect("sends text state as it is", () =>
  Effect.gen(function* () {
    const truSphere = yield* fakeTruSphere(OK);
    yield* Effect.gen(function* () {
      yield* TestClock.setTime(START);
      yield* signIn;
      yield* decide("Board: A, B. New: also check the PR.");
    }).pipe(Effect.provide(engineLayer(truSphere.http)));
    const call = (yield* Ref.get(truSphere.sent)).find((sent) => sent.url === DECIDE_URL);
    assert.strictEqual(JSON.parse(call!.text).state, "Board: A, B. New: also check the PR.");
  }),
);

const failureOf = (
  respond: (sent: Sent) => Response,
  options: { readonly signedIn?: boolean; readonly settings?: DeepPartial<ServerSettings> } = {},
) =>
  Effect.gen(function* () {
    const truSphere = yield* fakeTruSphere(respond);
    const exit = yield* Effect.gen(function* () {
      yield* TestClock.setTime(START);
      if (options.signedIn !== false) yield* signIn;
      const failure = yield* decide().pipe(Effect.flip);
      const stored = yield* (yield* ServerSecretStore.ServerSecretStore).get(
        "kev-trusphere-binding",
      );
      return { failure, bindingKept: Option.isSome(stored) };
    }).pipe(Effect.provide(engineLayer(truSphere.http, options.settings ?? SETTINGS)));
    return { ...exit, sent: yield* Ref.get(truSphere.sent) };
  });

it.effect("maps TruSphere's KEV codes to the tool's error codes", () =>
  Effect.gen(function* () {
    for (const [status, code] of [
      [503, "KEV_DISABLED"],
      [503, "KEV_NOT_CONFIGURED"],
      [503, "KEV_UNAVAILABLE"],
      [504, "KEV_TIMEOUT"],
      [400, "KEV_INVALID_REQUEST"],
      [413, "KEV_BODY_TOO_LARGE"],
    ] as const) {
      const { failure, bindingKept } = yield* failureOf(() => refusal(status, code));
      assert.strictEqual(failure.code, code);
      assert.strictEqual(failure.status, status);
      assert.isTrue(bindingKept);
    }
    const limited = yield* failureOf(() =>
      refusal(429, "KEV_RATE_LIMITED", { "retry-after": "17" }),
    );
    assert.strictEqual(limited.failure.code, "KEV_RATE_LIMITED");
    assert.strictEqual(limited.failure.retryAfterSeconds, 17);
  }),
);

it.effect("drops a binding TruSphere revoked and says to sign in again", () =>
  Effect.gen(function* () {
    const { failure, bindingKept } = yield* failureOf(() => refusal(401, "KEV_BINDING_REVOKED"));
    assert.strictEqual(failure.code, "SIGNED_OUT");
    assert.include(failure.message, "KEV_BINDING_REVOKED");
    assert.isFalse(bindingKept);
  }),
);

it.effect("refuses without a sign-in or a TruSphere URL, before sending anything", () =>
  Effect.gen(function* () {
    const unsigned = yield* failureOf(OK, { signedIn: false });
    assert.strictEqual(unsigned.failure.code, "SIGNED_OUT");
    assert.lengthOf(unsigned.sent, 0);

    const noUrl = yield* failureOf(OK, {
      signedIn: false,
      settings: { ...SETTINGS, teamRelayTruSphereUrl: "" },
    });
    assert.strictEqual(noUrl.failure.code, "NO_TRUSPHERE");
    assert.lengthOf(noUrl.sent, 0);
  }),
);

it.effect("says when TruSphere could not be reached or answered something else", () =>
  Effect.gen(function* () {
    const garbled = yield* failureOf(() => new Response("<html>", { status: 200 }));
    assert.strictEqual(garbled.failure.code, "BAD_REPLY");
    const bare = yield* failureOf(() => new Response("oops", { status: 502 }));
    assert.strictEqual(bare.failure.code, "HTTP_ERROR");
    assert.strictEqual(bare.failure.status, 502);
  }),
);
