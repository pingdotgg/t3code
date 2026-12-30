import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CABRICODE_DEFAULT_GUEST_POLICY,
  type CabriCodeGuestPolicy as Policy,
} from "@t3tools/contracts/cabricodeCloud";
import { GUEST_SHARE_TTL_MS } from "@t3tools/contracts/guestShare";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CabriCodeGuestPolicy from "./CabriCodeGuestPolicy.ts";
import { RELAY_ENVIRONMENT_CREDENTIAL_SECRET, RELAY_URL_SECRET } from "./config.ts";

/** What the cloud answers for the policy: a status alone, or the policy itself. */
let answer: number | Policy;
let requests = 0;

const layerCloud = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.sync(() => {
      requests += 1;
      const reply =
        typeof answer === "number" && answer !== 404
          ? new Response(null, { status: answer })
          : request.url.endsWith("/v1/orgs")
            ? Response.json({ orgs: [{ id: "org-1", name: "Acme" }] })
            : answer === 404
              ? new Response(null, { status: 404 })
              : Response.json(answer);
      return HttpClientResponse.fromWeb(request, reply);
    }),
  ),
);
const layer = Layer.mergeAll(
  ServerSecretStore.layer,
  SqlitePersistence.layerMemory,
  layerCloud,
).pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "cabricode-guest-policy-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

/** Each call is a new process, which only knows what was saved. */
const attempt = Effect.flatMap(CabriCodeGuestPolicy.CabriCodeGuestPolicy, (policy) =>
  Effect.all({
    link: policy
      .open(ThreadId.make("thread-1"), Effect.succeed)
      .pipe(Effect.catch((error) => Effect.succeed(error.message))),
    write: policy.guestsMayWrite,
  }),
).pipe(Effect.provide(Layer.fresh(CabriCodeGuestPolicy.layer)));
const link = Effect.fnUntraced(function* (credential: string) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const save = (name: string, value: string) => secrets.set(name, new TextEncoder().encode(value));
  yield* save(RELAY_URL_SECRET, "https://cloud.test");
  yield* save(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, credential);
});

it.effect("asks nobody while the machine is linked to no cloud", () =>
  Effect.gen(function* () {
    requests = 0;
    expect(yield* attempt).toEqual({ link: GUEST_SHARE_TTL_MS, write: true });
    expect(requests).toBe(0);
  }).pipe(Effect.provide(layer)),
);

it.effect("holds a linked machine to the last answer, and to none before the first", () =>
  Effect.gen(function* () {
    const closed = { link: expect.stringContaining("did not answer"), write: false };
    const strict = {
      ...CABRICODE_DEFAULT_GUEST_POLICY,
      maxGuestLinkHours: 1,
      maxGuestPermission: "read",
    } as const;
    yield* link("t3env_first");
    answer = 503;
    expect(yield* attempt).toEqual(closed);
    answer = strict;
    expect(yield* attempt).toEqual({ link: 3_600_000, write: false });
    answer = 503;
    expect(yield* attempt).toEqual({ link: 3_600_000, write: false });
    // Another link, perhaps in another org, whose policy nobody has heard yet.
    yield* link("t3env_second");
    expect(yield* attempt).toEqual(closed);
    answer = 401;
    expect(yield* attempt).toEqual(closed);
    // A longer limit than the machine's own changes nothing.
    answer = { ...CABRICODE_DEFAULT_GUEST_POLICY, maxGuestLinkHours: 720 };
    expect(yield* attempt).toEqual({ link: GUEST_SHARE_TTL_MS, write: true });
    // A cloud from before the policy has none to enforce.
    answer = 404;
    expect(yield* attempt).toEqual({ link: GUEST_SHARE_TTL_MS, write: true });
  }).pipe(Effect.provide(layer)),
);
