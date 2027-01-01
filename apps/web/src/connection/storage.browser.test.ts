import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { makeThreadProjectionFixture } from "../test-fixtures";
import * as ConnectionStorage from "./storage";

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("IndexedDB thread cache", () => {
  it.effect("a background save fills a missing copy and replaces only an older one", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-background-save");
      const projection = makeThreadProjectionFixture();
      const sequenceAfter = (snapshotSequence: number, wanted = true) =>
        cache
          .saveThreadIfNewer(environmentId, { snapshotSequence, projection }, () => wanted)
          .pipe(
            Effect.andThen(cache.loadThread(environmentId, projection.thread.id)),
            Effect.map(Option.map((snapshot) => snapshot.snapshotSequence)),
          );
      expect(yield* sequenceAfter(11, false)).toEqual(Option.none());
      expect(yield* sequenceAfter(11)).toEqual(Option.some(11));
      yield* cache.saveThread(environmentId, { snapshotSequence: 12, projection });
      expect(yield* sequenceAfter(11)).toEqual(Option.some(12));
      expect(yield* sequenceAfter(13)).toEqual(Option.some(13));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("a background save replaces a copy from before the server's backup was restored", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-restored-backup");
      const projection = makeThreadProjectionFixture();
      yield* cache.saveThread(environmentId, {
        snapshotSequence: 500,
        eventLogId: "log-before-restore",
        projection,
      });
      const restored = { snapshotSequence: 100, eventLogId: "log-restored", projection };
      yield* cache.saveThreadIfNewer(environmentId, restored, () => true);
      const saved = yield* cache.loadThread(environmentId, projection.thread.id);
      expect(Option.map(saved, (snapshot) => snapshot.snapshotSequence)).toEqual(Option.some(100));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("IndexedDB connection catalog", () => {
  it.effect("lets one tab win each race to replace a token, and loses no other change", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("token-race");
      const target = new RelayConnectionTarget({ environmentId, label: "Box" });
      const token = (accessToken: string) =>
        new TokenStore.RemoteDpopAccessToken({
          environmentId,
          label: "Box",
          endpoint: {
            httpBaseUrl: "https://box.example.test",
            wsBaseUrl: "wss://box.example.test",
            providerKind: "cloudflare_tunnel",
          },
          accessToken,
          expiresAtEpochMs: 1,
          dpopThumbprint: "thumbprint",
        });
      // Each has its own connection and its own cached copy, as tabs do.
      const openTab = Effect.map(Layer.build(Layer.fresh(ConnectionStorage.layer)), (context) => ({
        tokens: Context.get(context, TokenStore.RemoteDpopAccessTokenStore),
        registrations: Context.get(context, Persistence.ConnectionRegistrationStore),
      }));
      const tabs = yield* Effect.all([openTab, openTab, openTab]);
      const [first] = tabs;
      expect(yield* first.tokens.putIfUnchanged(token("unregistered"), undefined)).toBe(false);
      yield* first.registrations.register(new RelayConnectionRegistration({ target }), [target]);

      let current: string | undefined;
      for (let round = 0; round < 10; round += 1) {
        const pinned = round % 2 === 0;
        const [saved] = yield* Effect.all(
          [
            Effect.forEach(
              tabs,
              ({ tokens }, tab) => tokens.putIfUnchanged(token(`${round}-${tab}`), current),
              { concurrency: "unbounded" },
            ),
            tabs[round % 3]!.registrations.setPinned(environmentId, pinned),
          ],
          { concurrency: "unbounded" },
        );
        expect(saved.filter(Boolean)).toHaveLength(1);
        current = `${round}-${saved.indexOf(true)}`;
        const reader = yield* openTab;
        const stored = yield* reader.tokens.get(environmentId);
        expect(Option.getOrUndefined(stored)?.accessToken).toBe(current);
      }
      yield* first.registrations.remove(environmentId);
    }).pipe(Effect.scoped),
  );
});
