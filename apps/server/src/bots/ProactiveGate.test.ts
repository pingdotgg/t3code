import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeOS from "node:os";
import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { assert, it } from "@effect/vitest";
import { BotId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_BOT_BEHAVIOURS, type BotBehaviours } from "@t3tools/contracts/botSkills";
import { type ServerSettings } from "@t3tools/contracts/settings";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Logger from "effect/Logger";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { TEAM_RELAY_KEY_SECRET } from "../teamRelay/nip98.ts";
import * as BotBehaviourRunner from "./BotBehaviourRunner.ts";
import type { BotWakeInput } from "./BotService.ts";
import * as Kev from "./Kev.ts";
import * as KevBinding from "./KevBinding.ts";
import * as ProactiveGate from "./ProactiveGate.ts";

const botId = BotId.make("bot:gated");
const START = Date.parse("2026-12-01T09:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const isoAt = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const KevRequest = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.String,
    model: Schema.String,
    questions: Schema.Record(Schema.String, Schema.Unknown),
  }),
);
const decodeKevRequest = Schema.decodeUnknownOption(KevRequest);
const jsonText = (value: unknown) =>
  JSON.stringify(value, (_key, inner: unknown) =>
    typeof inner === "bigint" ? String(inner) : inner,
  );

interface SentToKev {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly authorization: string | undefined;
  readonly body: Uint8Array;
  readonly bodyText: string;
  /** Set for a System One request. */
  readonly state: string | undefined;
  readonly model: string | undefined;
  readonly questions: ReadonlyArray<string>;
}

/** Kev, or TruSphere in front of it, in process: records each request and answers it. */
const fakeKev = (respond: (request: SentToKev) => Effect.Effect<Response>) =>
  Effect.gen(function* () {
    const sent = yield* Ref.make<Array<SentToKev>>([]);
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
        const bodyText = new TextDecoder().decode(body);
        const decoded = decodeKevRequest(bodyText);
        const recorded: SentToKev = {
          url: request.url,
          headers: request.headers,
          authorization: request.headers["authorization"],
          body,
          bodyText,
          state: Option.isSome(decoded) ? decoded.value.state : undefined,
          model: Option.isSome(decoded) ? decoded.value.model : undefined,
          questions: Option.isSome(decoded) ? Object.keys(decoded.value.questions) : [],
        };
        return Ref.update(sent, (all) => [...all, recorded]).pipe(
          Effect.andThen(respond(recorded)),
          Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
        );
      }),
    );
    return { sent, http };
  });

const answers = (engage: number) =>
  Effect.succeed(
    Response.json({
      model: "kev-latest",
      answers: {
        engage: { type: "noul", noul: engage },
        urgency: { type: "score", score: 1.5, confidence: 0.4, legend: { "0": "can wait" } },
        driver: { type: "choice", choice: "messages", confidence: 0.6 },
      },
      usage: { input_tokens: 400, output_tokens: 3 },
    }),
  );

const KEV_ON: DeepPartial<ServerSettings> = {
  botsProactiveGate: "kev",
  kevUrl: "http://kev.test:8009/",
  kevApiKey: "kev-key",
  kevEngageThreshold: 0.5,
};

const gatedRunner = (http: Layer.Layer<HttpClient.HttpClient>, settings = KEV_ON) => {
  const settingsLayer = ServerSettingsService.layerTest(settings);
  const secretStore = ServerSecretStore.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-kev-gate-test-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return BotBehaviourRunner.layer.pipe(
    Layer.provideMerge(
      ProactiveGate.layer.pipe(
        Layer.provideMerge(KevBinding.layer),
        Layer.provide(Kev.layer),
        Layer.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
        Layer.provide(Layer.mergeAll(http, settingsLayer)),
        Layer.provideMerge(secretStore),
      ),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
};

const seed = (behaviours: Partial<BotBehaviours>, lastProactiveAt: string | null = null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
        runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
        created_at, updated_at)
      VALUES (${botId}, 'Helper', 'team', 'owner', '', 1, '{}', 'approval-required', 'p',
        '{"type":"root"}', '{"mcpServers":[],"allow":[],"deny":[]}',
        '{"mentions":true,"directMessages":true,"routines":true}', 1,
        '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO bot_behaviour (bot_id, behaviours_json, last_proactive_at)
      VALUES (${botId}, ${JSON.stringify({ ...DEFAULT_BOT_BEHAVIOURS, ...behaviours })},
        ${lastProactiveAt})
    `;
  });

const PROACTIVE = { proactive: { enabled: true, intervalMinutes: 60, instruction: "Look." } };

/** Seeds a gated bot, sweeps once and returns its wakes and gate audit rows. */
const sweepOnce = Effect.gen(function* () {
  yield* TestClock.setTime(START);
  yield* seed(PROACTIVE);
  const wakes = yield* Ref.make<Array<BotWakeInput>>([]);
  const runner = yield* BotBehaviourRunner.BotBehaviourRunner;
  yield* runner.sweep((input) => Ref.update(wakes, (all) => [...all, input]));
  return { wakes: yield* Ref.get(wakes), audit: yield* gateAudit };
});

const gateAudit = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly subject: string; readonly outcome: string; readonly ref: string }>`
    SELECT subject, outcome, ref FROM bot_audit WHERE bot_id = ${botId} AND kind = 'gate'
    ORDER BY audit_id
  `;
});

it.effect("skips the wake below the threshold and still counts the check", () =>
  Effect.gen(function* () {
    const kev = yield* fakeKev(() => answers(0.12));
    yield* Effect.gen(function* () {
      const { wakes, audit } = yield* sweepOnce;
      assert.lengthOf(wakes, 0);
      assert.lengthOf(audit, 1);
      assert.strictEqual(audit[0]?.subject, "gate:proactive");
      assert.strictEqual(
        audit[0]?.outcome,
        "skip reason=engage-below-threshold engage=0.12 threshold=0.50 urgency=1.50 driver=messages",
      );
      assert.strictEqual(audit[0]?.ref, `behaviour:proactive:${Math.floor(START / HOUR)}`);
      // Asked once per slot: the skipped check moved the interval on.
      const runner = yield* BotBehaviourRunner.BotBehaviourRunner;
      yield* TestClock.setTime(START + 10 * 60 * 1000);
      yield* runner.sweep(() => Effect.void);
      assert.lengthOf(yield* Ref.get(kev.sent), 1);
    }).pipe(Effect.provide(gatedRunner(kev.http)));

    const [request] = yield* Ref.get(kev.sent);
    assert.strictEqual(request?.url, "http://kev.test:8009/v1/systemone");
    assert.strictEqual(request?.authorization, "Bearer kev-key");
    assert.strictEqual(request?.model, "kev-latest");
    assert.deepStrictEqual(request?.questions, ["engage", "urgency", "driver"]);
  }),
);

it.effect("wakes at the threshold with a note of what Kev flagged", () =>
  Effect.gen(function* () {
    const kev = yield* fakeKev(() => answers(0.5));
    const { wakes, audit } = yield* sweepOnce.pipe(Effect.provide(gatedRunner(kev.http)));
    assert.lengthOf(wakes, 1);
    const text = wakes[0]?.text ?? "";
    const [note, rest] = [text.split("\n\n")[0], text.split("\n\n").slice(1).join("\n\n")];
    assert.strictEqual(
      note,
      "[Kev flagged this check: engage 0.50 (threshold 0.50), urgency 1.5 of 2; most likely: new messages from people that may need an answer or follow-up.]",
    );
    assert.isTrue(rest.startsWith("Look.\n\n[Built-in proactive check"));
    assert.strictEqual(wakes[0]?.wakeId, `behaviour:proactive:${Math.floor(START / HOUR)}`);
    assert.isTrue(audit[0]?.outcome.startsWith("wake reason=engage-at-or-above-threshold"));
  }),
);

it.effect("tells Kev what changed since the last check, not the bot's own runs", () =>
  Effect.gen(function* () {
    const kev = yield* fakeKev(() => answers(0.9));
    yield* Effect.gen(function* () {
      yield* TestClock.setTime(START);
      yield* seed(PROACTIVE, isoAt(START - 2 * HOUR));
      const sql = yield* SqlClient.SqlClient;
      const wakeRow = (at: number, asker: string, ref: string) => sql`
        INSERT INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
        VALUES (${isoAt(at)}, ${botId}, ${asker}, ${asker.split(":")[0]!},
          'wake', 'thread:t1', 'ok', ${ref})
      `;
      yield* wakeRow(START - HOUR, "team-relay:alice", `bot-wake:${botId}:relay-1`);
      yield* wakeRow(START - HOUR, "t3:owner", `bot-wake:${botId}:behaviour:proactive:1`);
      yield* wakeRow(START - 30 * 60 * 1000, "t3:owner", `bot-wake:${botId}:owner-msg:x`);
      yield* wakeRow(START - 3 * HOUR, "t3:owner", `bot-wake:${botId}:from-owner`);
      const runner = yield* BotBehaviourRunner.BotBehaviourRunner;
      yield* runner.sweep(() => Effect.void);
    }).pipe(Effect.provide(gatedRunner(kev.http)));
    const state = (yield* Ref.get(kev.sent))[0]?.state ?? "";
    assert.include(state, "New messages since the last check (1, newest first):");
    assert.include(state, "from team-relay:alice");
    assert.include(
      state,
      "The owner last wrote to the bot: 2026-12-01T06:00:00.000Z (3 hours ago)",
    );
    assert.notInclude(state, "owner-msg");
  }),
);

it.effect("fails open, and audits why, when Kev answers garbage or is down", () =>
  Effect.gen(function* () {
    const logs: Array<string> = [];
    const captureLogs = Logger.layer(
      [Logger.make((entry) => void logs.push(jsonText(entry.message)))],
      {
        mergeWithExisting: false,
      },
    );
    const down = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: "ECONNREFUSED" }),
          }),
        ),
      ),
    );
    for (const [respond, reason] of [
      [() => new Response("<html>bad gateway</html>"), "kev-decode"],
      [() => Response.json({ answers: { engage: { type: "noul", noul: 1.7 } } }), "kev-decode"],
      [() => new Response("busy", { status: 503 }), "kev-status"],
      [undefined, "kev-unreachable"],
    ] as const) {
      const kev = yield* fakeKev(() => Effect.sync(() => respond!()));
      const { wakes, audit } = yield* sweepOnce.pipe(
        Effect.provide(
          Layer.merge(gatedRunner(respond === undefined ? down : kev.http), captureLogs),
        ),
      );
      assert.lengthOf(wakes, 1, reason);
      assert.notInclude(wakes[0]?.text ?? "", "Kev flagged");
      assert.strictEqual(audit[0]?.outcome, `wake reason=${reason} threshold=0.50`);
    }
    // The request carried the key and the bot's state; neither reaches the logs.
    assert.include(logs.join("\n"), "kev-unreachable");
    assert.notInclude(logs.join("\n"), "kev-key");
    assert.notInclude(logs.join("\n"), "Its proactive job");
  }),
);

it.effect("keeps one audit row per slot while a gated wake keeps failing", () =>
  Effect.gen(function* () {
    const kev = yield* fakeKev(() => answers(0.9));
    yield* Effect.gen(function* () {
      yield* TestClock.setTime(START);
      yield* seed(PROACTIVE);
      const runner = yield* BotBehaviourRunner.BotBehaviourRunner;
      yield* runner.sweep(() => Effect.fail("down"));
      yield* TestClock.setTime(START + 5 * 60 * 1000);
      yield* runner.sweep(() => Effect.fail("down"));
      const audit = yield* gateAudit;
      assert.lengthOf(audit, 1);
      assert.strictEqual(audit[0]?.ref, `behaviour:proactive:${Math.floor(START / HOUR)}`);
    }).pipe(Effect.provide(gatedRunner(kev.http)));
    assert.lengthOf(yield* Ref.get(kev.sent), 2);
  }),
);

it.effect("fails open when Kev is too slow", () =>
  Effect.gen(function* () {
    const asked = yield* Deferred.make<void>();
    const kev = yield* fakeKev(() =>
      Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)),
    );
    const { wakes, audit } = yield* Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(sweepOnce);
      yield* Deferred.await(asked);
      yield* TestClock.adjust("11 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(gatedRunner(kev.http)));
    assert.lengthOf(wakes, 1);
    assert.strictEqual(audit[0]?.outcome, "wake reason=kev-timeout threshold=0.50");
  }),
);

it.effect("asks nothing and audits nothing while the gate is off", () =>
  Effect.gen(function* () {
    const kev = yield* fakeKev(() => answers(0));
    const { wakes, audit } = yield* sweepOnce.pipe(
      Effect.provide(gatedRunner(kev.http, { ...KEV_ON, botsProactiveGate: "off" })),
    );
    assert.lengthOf(wakes, 1);
    assert.isTrue(wakes[0]?.text.startsWith("Look."));
    assert.lengthOf(audit, 0);
    assert.lengthOf(yield* Ref.get(kev.sent), 0);
  }),
);

it.effect("wakes without asking while no Kev can be reached, as on a fresh install", () =>
  Effect.gen(function* () {
    for (const [settings, reason] of [
      [{}, "kev-unset"],
      [TRUSPHERE, "kev-not-bound"],
    ] as const) {
      const kev = yield* fakeKev(() => answers(0));
      const { wakes, audit } = yield* sweepOnce.pipe(
        Effect.provide(gatedRunner(kev.http, settings)),
      );
      assert.lengthOf(wakes, 1, reason);
      assert.strictEqual(audit[0]?.outcome, `wake reason=${reason} threshold=0.50`);
      assert.lengthOf(yield* Ref.get(kev.sent), 0);
    }
  }),
);

// Kev through TruSphere: signed with the relay key and the binding it bought.
const TRUSPHERE: DeepPartial<ServerSettings> = {
  ...KEV_ON,
  kevUrl: "",
  teamRelayTruSphereUrl: "https://trusphere.test/",
};
const BIND_URL = "https://trusphere.test/api/v1/kev/bind";
const SYSTEM_ONE_URL = "https://trusphere.test/api/v1/decision-engine/decide";
const RELAY_KEY = new Uint8Array(32).fill(7);
const DAY_SECONDS = 24 * 60 * 60;

/** TruSphere answering binds itself and passing System One calls to `systemOne`. */
const truSphere = (
  systemOne: (request: SentToKev) => Effect.Effect<Response>,
  expiresInSeconds = 30 * DAY_SECONDS,
) =>
  fakeKev((request) =>
    request.url === BIND_URL
      ? Effect.succeed(
          Response.json({
            success: true,
            data: {
              bindingToken: request.bodyText === "{}" ? "binding-renewed" : "binding-1",
              expiresIn: expiresInSeconds,
              userId: "user-1",
            },
          }),
        )
      : systemOne(request),
  );

const refusal = (status: number, code: string, reason?: string, headers?: Record<string, string>) =>
  Effect.succeed(
    Response.json(
      { success: false, error: "refused", code, ...(reason === undefined ? {} : { reason }) },
      { status, ...(headers === undefined ? {} : { headers }) },
    ),
  );

/** The relay sign-in: this server's key exists and TruSphere bound it. */
const signIn = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
  yield* (yield* KevBinding.KevBinding).bind("google-id-token");
});

const NostrEvent = Schema.Struct({
  id: Schema.String,
  pubkey: Schema.String,
  created_at: Schema.Number,
  kind: Schema.Number,
  tags: Schema.Array(Schema.Array(Schema.String)),
  content: Schema.String,
  sig: Schema.String,
});
const decodeNostrEvent = Schema.decodeUnknownSync(Schema.fromJsonString(NostrEvent));

/** Checks a request's NIP-98 header: signed by the relay key, now, over its exact bytes. */
const assertSigned = (request: SentToKev | undefined, url: string) => {
  const header = request?.authorization ?? "";
  assert.isTrue(header.startsWith("Nostr "), header.slice(0, 12));
  const event = decodeNostrEvent(Buffer.from(header.slice(6), "base64").toString("utf8"));
  const tag = (name: string) => event.tags.find((entry) => entry[0] === name)?.[1];
  assert.strictEqual(event.kind, 27235);
  assert.strictEqual(event.content, "");
  assert.strictEqual(event.created_at, START / 1000);
  assert.strictEqual(tag("u"), url);
  assert.strictEqual(tag("method"), "POST");
  assert.strictEqual(tag("payload"), bytesToHex(sha256(request?.body ?? new Uint8Array())));
  assert.match(tag("nonce") ?? "", /^[0-9a-f]{32}$/u);
  assert.strictEqual(event.pubkey, bytesToHex(schnorr.getPublicKey(RELAY_KEY)));
  const id = bytesToHex(
    sha256(
      new TextEncoder().encode(
        JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]),
      ),
    ),
  );
  assert.strictEqual(event.id, id);
  assert.isTrue(schnorr.verify(event.sig, event.id, event.pubkey));
};

it.effect("binds at sign-in, then signs every TruSphere call over its exact bytes", () =>
  Effect.gen(function* () {
    const logs: Array<string> = [];
    const captureLogs = Logger.layer(
      [Logger.make((entry) => void logs.push(jsonText(entry.message)))],
      { mergeWithExisting: false },
    );
    const kev = yield* truSphere(() => answers(0.9));
    yield* Effect.gen(function* () {
      yield* TestClock.setTime(START);
      yield* signIn;
      const { wakes, audit } = yield* sweepOnce;
      assert.lengthOf(wakes, 1);
      assert.include(wakes[0]?.text ?? "", "Kev flagged this check: engage 0.90");
      assert.isTrue(audit[0]?.outcome.startsWith("wake reason=engage-at-or-above-threshold"));
      // The token is a secret: in the secret store, never in settings or logs.
      const stored = yield* (yield* ServerSecretStore.ServerSecretStore).get(
        "kev-trusphere-binding",
      );
      assert.include(new TextDecoder().decode(Option.getOrThrow(stored)), "binding-1");
    }).pipe(Effect.provide(Layer.merge(gatedRunner(kev.http, TRUSPHERE), captureLogs)));

    const [bind, systemOne] = yield* Ref.get(kev.sent);
    assert.strictEqual(bind?.url, BIND_URL);
    assert.deepStrictEqual(JSON.parse(bind?.bodyText ?? ""), {
      idToken: "google-id-token",
      deviceLabel: NodeOS.hostname().trim().slice(0, 64),
    });
    assertSigned(bind, BIND_URL);
    assert.strictEqual(systemOne?.url, SYSTEM_ONE_URL);
    assert.strictEqual(systemOne?.headers["x-kev-binding"], "binding-1");
    assert.strictEqual(systemOne?.headers["x-kev-bot"], "bot:gated");
    assert.strictEqual(systemOne?.headers["content-type"], "application/json");
    assert.strictEqual(systemOne?.model, "kev-latest");
    assertSigned(systemOne, SYSTEM_ONE_URL);
    for (const secret of ["binding-1", "google-id-token", "Its proactive job"]) {
      assert.notInclude(logs.join("\n"), secret);
    }
  }),
);

it.effect("renews a binding close to expiry before using it", () =>
  Effect.gen(function* () {
    const kev = yield* truSphere(() => answers(0.9), 2 * DAY_SECONDS);
    yield* Effect.gen(function* () {
      yield* TestClock.setTime(START);
      yield* signIn;
      yield* sweepOnce;
    }).pipe(Effect.provide(gatedRunner(kev.http, TRUSPHERE)));
    const [, renew, systemOne] = yield* Ref.get(kev.sent);
    assert.strictEqual(renew?.url, BIND_URL);
    assert.strictEqual(renew?.bodyText, "{}");
    assert.strictEqual(renew?.headers["x-kev-binding"], "binding-1");
    assertSigned(renew, BIND_URL);
    assert.strictEqual(systemOne?.headers["x-kev-binding"], "binding-renewed");
  }),
);

it.effect("fails open, and audits why, for every TruSphere refusal", () =>
  Effect.gen(function* () {
    for (const [answer, reason] of [
      [refusal(503, "KEV_DISABLED"), "kev-disabled"],
      [refusal(503, "KEV_NOT_CONFIGURED"), "kev-not-configured"],
      [refusal(503, "KEV_UNAVAILABLE"), "kev-unavailable"],
      [refusal(504, "KEV_TIMEOUT"), "kev-timeout"],
      [refusal(502, "KEV_UPSTREAM_ERROR"), "kev-upstream-error"],
      [refusal(401, "KEV_AUTH_REQUIRED"), "kev-auth-required"],
      [refusal(401, "KEV_AUTH_INVALID", "bad_signature"), "kev-auth-invalid:bad_signature"],
      [refusal(401, "KEV_BIND_INVALID", "nonce_mismatch"), "kev-bind-invalid:nonce_mismatch"],
      [refusal(403, "KEV_USER_INACTIVE"), "kev-user-inactive"],
      [refusal(413, "KEV_BODY_TOO_LARGE"), "kev-body-too-large"],
      [refusal(400, "KEV_INVALID_REQUEST"), "kev-invalid-request"],
      // Kev's own 422, passed through unchanged, and a WAF page: not the envelope.
      [Effect.succeed(Response.json({ detail: "state too long" }, { status: 422 })), "kev-status"],
      [Effect.succeed(new Response("<html>blocked</html>", { status: 403 })), "kev-status"],
      [Effect.succeed(new Response("<html>ok</html>")), "kev-decode"],
    ] as const) {
      const kev = yield* truSphere(() => answer.pipe(Effect.map((response) => response.clone())));
      const { wakes, audit } = yield* Effect.gen(function* () {
        yield* TestClock.setTime(START);
        yield* signIn;
        return yield* sweepOnce;
      }).pipe(Effect.provide(gatedRunner(kev.http, TRUSPHERE)));
      assert.lengthOf(wakes, 1, reason);
      assert.strictEqual(audit[0]?.outcome, `wake reason=${reason} threshold=0.50`);
    }
  }),
);

it.effect("drops a binding TruSphere no longer accepts until the next sign-in", () =>
  Effect.gen(function* () {
    for (const [code, reason] of [
      ["KEV_NOT_BOUND", "kev-not-bound"],
      ["KEV_BINDING_REVOKED", "kev-binding-revoked"],
    ] as const) {
      const kev = yield* truSphere(() => refusal(401, code));
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(START);
        yield* signIn;
        const { audit } = yield* sweepOnce;
        assert.strictEqual(audit[0]?.outcome, `wake reason=${reason} threshold=0.50`);
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        assert.isTrue(Option.isNone(yield* secrets.get("kev-trusphere-binding")));
        yield* TestClock.setTime(START + 61 * 60 * 1000);
        yield* (yield* BotBehaviourRunner.BotBehaviourRunner).sweep(() => Effect.void);
        assert.strictEqual(
          (yield* gateAudit).at(-1)?.outcome,
          "wake reason=kev-not-bound threshold=0.50",
        );
      }).pipe(Effect.provide(gatedRunner(kev.http, TRUSPHERE)));
      // One bind and one refused call: no retry until someone signs in again.
      assert.lengthOf(yield* Ref.get(kev.sent), 2, code);
    }
  }),
);

it.effect("backs off from asking, never from waking, while rate limited", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const kev = yield* truSphere(() =>
      Ref.getAndUpdate(calls, (count) => count + 1).pipe(
        Effect.flatMap((count) =>
          count === 0
            ? refusal(429, "KEV_RATE_LIMITED", undefined, { "retry-after": "1800" })
            : answers(0.9),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      yield* TestClock.setTime(START);
      yield* signIn;
      yield* seed({ proactive: { enabled: true, intervalMinutes: 15, instruction: "Look." } });
      const wakes = yield* Ref.make(0);
      const runner = yield* BotBehaviourRunner.BotBehaviourRunner;
      const sweepAt = (minutes: number) =>
        TestClock.setTime(START + minutes * 60 * 1000).pipe(
          Effect.andThen(runner.sweep(() => Ref.update(wakes, (count) => count + 1))),
          Effect.andThen(gateAudit),
          Effect.map((audit) => audit.at(-1)?.outcome ?? ""),
        );
      assert.strictEqual(yield* sweepAt(0), "wake reason=kev-rate-limited threshold=0.50");
      assert.strictEqual(yield* sweepAt(16), "wake reason=kev-backoff threshold=0.50");
      assert.isTrue((yield* sweepAt(32)).startsWith("wake reason=engage-at-or-above-threshold"));
      assert.strictEqual(yield* Ref.get(wakes), 3);
    }).pipe(Effect.provide(gatedRunner(kev.http, TRUSPHERE)));
    assert.strictEqual(yield* Ref.get(calls), 2);
  }),
);

it.effect(
  "binds without the device label where TruSphere refuses it, and never fails sign-in",
  () =>
    Effect.gen(function* () {
      const strict = yield* fakeKev((request) =>
        request.bodyText.includes("deviceLabel")
          ? refusal(400, "KEV_INVALID_REQUEST")
          : Effect.succeed(
              Response.json({ success: true, data: { bindingToken: "plain", expiresIn: 60 } }),
            ),
      );
      const down = yield* fakeKev(() => Effect.succeed(new Response("down", { status: 500 })));
      for (const [kev, stored] of [
        [strict, true],
        [down, false],
      ] as const) {
        yield* Effect.gen(function* () {
          yield* TestClock.setTime(START);
          yield* signIn;
          const secrets = yield* ServerSecretStore.ServerSecretStore;
          assert.strictEqual(Option.isSome(yield* secrets.get("kev-trusphere-binding")), stored);
        }).pipe(Effect.provide(gatedRunner(kev.http, TRUSPHERE)));
      }
      assert.deepStrictEqual(
        (yield* Ref.get(strict.sent)).map((request) => request.bodyText.includes("deviceLabel")),
        [true, false],
      );
    }),
);
