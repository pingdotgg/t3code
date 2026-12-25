import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as PGliteRelayDb from "../../testkit/PGliteRelayDb.ts";
import * as RelaySchema from "../persistence/schema.ts";
import * as LoginSyncStore from "./LoginSyncStore.ts";

const NOW = "2026-12-24T12:00:00.000Z";

const laptop = { environmentId: "env-laptop", environmentPublicKey: "key-laptop" };
const desktop = { environmentId: "env-desktop", environmentPublicKey: "key-desktop" };
const stranger = { environmentId: "env-stranger", environmentPublicKey: "key-stranger" };
/** Claims the laptop's public environment id without holding its key. */
const impostor = { environmentId: "env-laptop", environmentPublicKey: "key-impostor" };

const link = (userId: string, environment: typeof laptop, revokedAt: string | null = null) => ({
  userId,
  environmentId: environment.environmentId,
  environmentPublicKey: environment.environmentPublicKey,
  endpointHttpBaseUrl: "https://env.example.test/",
  endpointWsBaseUrl: "wss://env.example.test/",
  endpointProviderKind: "manual",
  revokedAt,
  createdAt: NOW,
  updatedAt: NOW,
});

const withStore = <A, E>(
  effect: (
    store: LoginSyncStore.LoginSyncStore["Service"],
    db: Effect.Success<typeof PGliteRelayDb.makePgliteRelayDb>["db"],
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const pglite = yield* PGliteRelayDb.makePgliteRelayDb;
    yield* Effect.promise(() =>
      pglite.db
        .insert(RelaySchema.relayEnvironmentLinks)
        .values([
          link("user_owner", laptop),
          link("user_owner", desktop),
          link("user_other", stranger),
        ]),
    );
    const store = yield* LoginSyncStore.LoginSyncStore.pipe(
      Effect.provide(LoginSyncStore.layer.pipe(Layer.provide(pglite.layer))),
    );
    return yield* effect(store, pglite.db);
  });

const grant = (version: number, ciphertext: string, revoked = false) => ({
  serverKey: "server-1",
  version,
  ciphertext,
  revoked,
});

describe("LoginSyncStore", () => {
  it.effect("keeps only the newest version of a grant, and revokes only at a higher one", () =>
    withStore((store) =>
      Effect.gen(function* () {
        expect(yield* store.putGrant(laptop, grant(2, "c2Vjb25k"))).toBe(true);
        expect(yield* store.putGrant(desktop, grant(1, "Zmlyc3Q="))).toBe(false);
        expect(yield* store.putGrant(desktop, grant(2, "c2FtZQ=="))).toBe(false);
        expect(yield* store.putGrant(desktop, grant(2, "", true))).toBe(false);

        const stored = yield* store.getGrant(desktop, "server-1");
        expect(stored).toEqual({
          serverKey: "server-1",
          version: 2,
          environmentId: "env-laptop",
          ciphertext: "c2Vjb25k",
          revoked: false,
          updatedAt: expect.any(String),
        });

        expect(yield* store.putGrant(desktop, grant(3, "cmV2b2tl", true))).toBe(true);
        expect(yield* store.getGrant(laptop, "server-1")).toMatchObject({
          version: 3,
          environmentId: "env-desktop",
          revoked: true,
        });
        expect(yield* store.putGrant(laptop, grant(2, "c2Vjb25k"))).toBe(false);
      }),
    ),
  );

  it.effect(
    "keeps each account's grants to the environments that proved they are linked to it",
    () =>
      withStore((store, db) =>
        Effect.gen(function* () {
          yield* store.putGrant(laptop, grant(5, "b3duZXI="));
          expect(yield* store.getGrant(stranger, "server-1")).toBeNull();
          expect(yield* store.putGrant(stranger, grant(1, "b3RoZXI="))).toBe(true);
          expect(yield* store.getGrant(laptop, "server-1")).toMatchObject({ version: 5 });

          const refused = yield* Effect.flip(store.getGrant(impostor, "server-1"));
          expect(refused._tag).toBe("LoginSyncNotLinked");
          expect((yield* Effect.flip(store.putGrant(impostor, grant(9, "eA=="))))._tag).toBe(
            "LoginSyncNotLinked",
          );

          yield* Effect.promise(() =>
            db.update(RelaySchema.relayEnvironmentLinks).set({ revokedAt: NOW }),
          );
          expect((yield* Effect.flip(store.putGrant(laptop, grant(9, "eA=="))))._tag).toBe(
            "LoginSyncNotLinked",
          );
        }),
      ),
  );

  it.effect(
    "hands each environment its own wrapped key, and drops it when the key pair changes",
    () =>
      withStore((store) =>
        Effect.gen(function* () {
          yield* store.putWrapKey(desktop, "cHViMQ==");
          expect(yield* store.getWrappedKey(desktop)).toBeNull();

          // A wrap for an environment that never published a wrap key is not stored.
          expect(
            yield* store.putWrappedKeys(laptop, [
              { environmentId: EnvironmentId.make("env-desktop"), wrappedKey: "d3JhcDE=" },
              { environmentId: EnvironmentId.make("env-stranger"), wrappedKey: "d3JhcDI=" },
            ]),
          ).toEqual(["env-desktop"]);
          expect(yield* store.getWrappedKey(desktop)).toBe("d3JhcDE=");
          expect(yield* store.getWrappedKey(laptop)).toBeNull();

          yield* store.putWrapKey(desktop, "cHViMQ==");
          expect(yield* store.getWrappedKey(desktop)).toBe("d3JhcDE=");
          yield* store.putWrapKey(desktop, "cHViMg==");
          expect(yield* store.getWrappedKey(desktop)).toBeNull();
        }),
      ),
  );

  it.effect("keeps one account from writing or reading another's wrapped sync key", () =>
    withStore((store, db) =>
      Effect.gen(function* () {
        /** Another account's environment under the desktop's public id. */
        const twin = { environmentId: "env-desktop", environmentPublicKey: "key-twin" };
        yield* Effect.promise(() =>
          db.insert(RelaySchema.relayEnvironmentLinks).values(link("user_other", twin)),
        );
        yield* store.putWrapKey(desktop, "cHViMQ==");
        yield* store.putWrapKey(stranger, "cHViMg==");

        expect(
          yield* store.putWrappedKeys(laptop, [
            { environmentId: EnvironmentId.make("env-desktop"), wrappedKey: "d3JhcDE=" },
            { environmentId: EnvironmentId.make("env-stranger"), wrappedKey: "d3JhcDI=" },
          ]),
        ).toEqual(["env-desktop"]);
        expect(yield* store.getWrappedKey(stranger)).toBeNull();

        expect(
          yield* store.putWrappedKeys(stranger, [
            { environmentId: EnvironmentId.make("env-desktop"), wrappedKey: "Zm9yZ2Vk" },
          ]),
        ).toEqual([]);
        expect(yield* store.getWrappedKey(desktop)).toBe("d3JhcDE=");
        expect(yield* store.getWrappedKey(twin)).toBeNull();
      }),
    ),
  );
});
