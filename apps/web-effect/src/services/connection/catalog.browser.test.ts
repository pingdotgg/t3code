import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  putRemoteDpopTokenInCatalog,
  registerConnectionInCatalog,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { browserCatalogBackend, catalogFromAppsWeb, makeCatalog } from "./catalog.ts";

const OWN_KEY = "t3code:web-effect:connection-catalog";
const APPS_WEB_DATABASE = "t3code:connection-runtime";
const encodeCatalog = Schema.encodeSync(Schema.fromJsonString(ConnectionCatalogDocument));
const decodeCatalog = Schema.decodeSync(Schema.fromJsonString(ConnectionCatalogDocument));

const STUDIO = EnvironmentId.make("studio");
const LAPTOP = EnvironmentId.make("laptop");
// Machines saved in apps/web: one paired by link with its bearer credential, one over T3 Connect
// with its relay token.
const pairedInAppsWeb = putRemoteDpopTokenInCatalog(
  registerConnectionInCatalog(
    registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new BearerConnectionRegistration({
        target: new BearerConnectionTarget({
          environmentId: STUDIO,
          label: "Studio",
          connectionId: "bearer-studio",
        }),
        profile: new BearerConnectionProfile({
          connectionId: "bearer-studio",
          environmentId: STUDIO,
          label: "Studio",
          httpBaseUrl: "https://studio.example.test",
          wsBaseUrl: "wss://studio.example.test",
        }),
        credential: new BearerConnectionCredential({ token: "synthetic-bearer" }),
      }),
    ),
    new RelayConnectionRegistration({
      target: new RelayConnectionTarget({ environmentId: LAPTOP, label: "Laptop" }),
    }),
  ),
  new TokenStore.RemoteDpopAccessToken({
    environmentId: LAPTOP,
    label: "Laptop",
    endpoint: {
      httpBaseUrl: "https://studio.example.test",
      wsBaseUrl: "wss://studio.example.test",
      providerKind: "cloudflare_tunnel",
    },
    accessToken: "synthetic-dpop",
    expiresAtEpochMs: 1_000_000,
    dpopThumbprint: "thumbprint",
  }),
);

const request = <A>(make: () => IDBRequest<A>) =>
  Effect.promise(
    () =>
      new Promise<A>((resolve, reject) => {
        const pending = make();
        pending.onsuccess = () => resolve(pending.result);
        pending.onerror = () => reject(pending.error);
      }),
  );

const deleteAppsWebDatabase = request(() => indexedDB.deleteDatabase(APPS_WEB_DATABASE));

/** apps/web's database as its connection/storage.ts opens it, holding `raw` as the catalog. */
const seedAppsWebCatalog = (raw: string) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(APPS_WEB_DATABASE, 5);
        open.onupgradeneeded = () => {
          for (const name of ["catalog", "shell", "thread", "server-config", "vcs-refs"]) {
            open.result.createObjectStore(name);
          }
          open.result
            .createObjectStore("query")
            .createIndex("environment-updated", ["environmentId", "updatedAt", "bytes"]);
        };
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const transaction = open.result.transaction("catalog", "readwrite");
          transaction.objectStore("catalog").put(raw, "document");
          transaction.oncomplete = () => {
            open.result.close();
            resolve();
          };
          transaction.onerror = () => reject(transaction.error);
        };
      }),
  );

const appsWebCatalog = Effect.promise(
  () =>
    new Promise<unknown>((resolve, reject) => {
      const open = indexedDB.open(APPS_WEB_DATABASE);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const get = open.result.transaction("catalog").objectStore("catalog").get("document");
        get.onsuccess = () => {
          open.result.close();
          resolve(get.result);
        };
      };
    }),
);

const fresh = Effect.acquireRelease(
  Effect.gen(function* () {
    window.localStorage.removeItem(OWN_KEY);
    yield* deleteAppsWebDatabase;
  }),
  () =>
    Effect.gen(function* () {
      window.localStorage.removeItem(OWN_KEY);
      yield* deleteAppsWebDatabase;
    }),
);

it("carries apps/web's catalog over as it decodes, and drops one that doesn't", () => {
  assert.deepStrictEqual(
    Option.map(catalogFromAppsWeb(encodeCatalog(pairedInAppsWeb)), (raw) => decodeCatalog(raw)),
    Option.some(pairedInAppsWeb),
  );
  assert.isTrue(Option.isNone(catalogFromAppsWeb("{not-json")));
  assert.isTrue(Option.isNone(catalogFromAppsWeb({ schemaVersion: 1 })));
  assert.isTrue(Option.isNone(catalogFromAppsWeb(undefined)));
});

it.live(
  "machines paired in apps/web are still saved, with their credentials, after the switch",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* fresh;
        const raw = encodeCatalog(pairedInAppsWeb);
        yield* seedAppsWebCatalog(raw);

        const catalog = yield* makeCatalog(browserCatalogBackend);
        const document = yield* catalog.read;
        assert.deepStrictEqual(document, pairedInAppsWeb);
        assert.lengthOf(document.targets, 2);
        assert.lengthOf(document.credentials, 1);
        assert.lengthOf(document.remoteDpopTokens, 1);
        // Carried over once, into this app's own key; apps/web keeps its copy for a rollback.
        assert.isNotNull(window.localStorage.getItem(OWN_KEY));
        assert.strictEqual(yield* appsWebCatalog, raw);

        // Later changes land in this app's key only.
        yield* catalog.update((current) => ({ ...current, targets: [] }));
        assert.strictEqual(yield* appsWebCatalog, raw);
        const reloaded = yield* (yield* makeCatalog(browserCatalogBackend)).read;
        assert.deepStrictEqual(reloaded.targets, []);
      }),
    ),
);

it.live("a corrupt apps/web catalog starts empty and is left alone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* fresh;
      yield* seedAppsWebCatalog("{not-json");
      const document = yield* (yield* makeCatalog(browserCatalogBackend)).read;
      assert.deepStrictEqual(document, EMPTY_CONNECTION_CATALOG_DOCUMENT);
      assert.isNull(window.localStorage.getItem(OWN_KEY));
      assert.strictEqual(yield* appsWebCatalog, "{not-json");
    }),
  ),
);

it.live("without apps/web's database, nothing is created in its name", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* fresh;
      const document = yield* (yield* makeCatalog(browserCatalogBackend)).read;
      assert.deepStrictEqual(document, EMPTY_CONNECTION_CATALOG_DOCUMENT);
      const names = (yield* Effect.promise(() => indexedDB.databases())).map(({ name }) => name);
      assert.notInclude(names, APPS_WEB_DATABASE);
    }),
  ),
);
