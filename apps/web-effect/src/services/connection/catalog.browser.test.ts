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
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { browserCatalogBackend, makeCatalog } from "./catalog.ts";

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

const fresh = Effect.acquireRelease(deleteAppsWebDatabase, () => deleteAppsWebDatabase);

it.live(
  "machines paired in apps/web are saved here with their credentials, and changes here are what apps/web reads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* fresh;
        yield* seedAppsWebCatalog(encodeCatalog(pairedInAppsWeb));

        const catalog = yield* makeCatalog(browserCatalogBackend);
        const document = yield* catalog.read;
        assert.deepStrictEqual(document, pairedInAppsWeb);
        assert.lengthOf(document.credentials, 1);
        assert.lengthOf(document.remoteDpopTokens, 1);

        yield* catalog.update((current) => ({ ...current, targets: [] }));
        const saved = yield* appsWebCatalog;
        assert.deepStrictEqual(typeof saved === "string" ? decodeCatalog(saved).targets : null, []);
      }),
    ),
);
