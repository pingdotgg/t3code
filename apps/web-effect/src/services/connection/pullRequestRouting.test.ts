import {
  PrimaryConnectionTarget,
  pullRequestRoutingConnectionKey,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { makeBrowserPullRequestRoutingPermissions } from "./pullRequestRouting.ts";

const makeStorage = (values: Map<string, string>): Storage => ({
  get length() {
    return values.size;
  },
  key: (index) => [...values.keys()][index] ?? null,
  getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => void values.set(key, value),
  removeItem: (key) => void values.delete(key),
  clear: () => values.clear(),
});

const entry = {
  target: new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("first"),
    label: "First",
    httpBaseUrl: "http://localhost:3000",
    wsBaseUrl: "ws://localhost:3000",
  }),
  profile: Option.none(),
  enabled: true,
};
const other = {
  ...entry,
  target: new PrimaryConnectionTarget({
    ...entry.target,
    environmentId: EnvironmentId.make("second"),
  }),
};

it.effect("a pull request grant saved in apps/web still applies after the switch", () =>
  Effect.gen(function* () {
    // As apps/web's connection/storage.ts writes it.
    const values = new Map([
      [
        "t3code:github-routing:first",
        JSON.stringify({
          environmentId: "first",
          connectionKey: pullRequestRoutingConnectionKey(entry),
          permission: "read-write",
        }),
      ],
      // A grant filed under another machine's key is not trusted.
      [
        "t3code:github-routing:second",
        JSON.stringify({
          environmentId: "first",
          connectionKey: pullRequestRoutingConnectionKey(entry),
          permission: "read",
        }),
      ],
    ]);
    const permissions = makeBrowserPullRequestRoutingPermissions(
      Object.assign(new EventTarget(), { localStorage: makeStorage(values) }),
    );
    assert.strictEqual(yield* permissions.get(entry), "read-write");
    assert.strictEqual(yield* permissions.get(other), "off");
  }),
);

it.effect("a grant revoked in one tab stays revoked in another, whatever it held", () =>
  Effect.gen(function* () {
    const localStorage = makeStorage(new Map());
    const firstTab = Object.assign(new EventTarget(), { localStorage });
    const secondTab = Object.assign(new EventTarget(), { localStorage });
    const first = makeBrowserPullRequestRoutingPermissions(firstTab);
    const second = makeBrowserPullRequestRoutingPermissions(secondTab);

    yield* first.set(entry, "read-write");
    assert.strictEqual(yield* second.get(entry), "read-write");
    const listening = yield* Deferred.make<void>();
    const revoked = yield* Deferred.make<void>();
    yield* second.changes.pipe(
      Stream.runForEach((granted) =>
        Deferred.succeed(granted.length > 0 ? listening : revoked, undefined),
      ),
      Effect.forkChild,
    );
    yield* Deferred.await(listening);

    yield* first.set(entry, "off");
    assert.strictEqual(yield* second.get(entry), "off");
    secondTab.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
    yield* Deferred.await(revoked);
    // The second tab's own change does not bring the first's revoked grant back.
    yield* second.set(other, "read");
    assert.strictEqual(yield* first.get(entry), "off");
    assert.strictEqual(yield* first.get(other), "read");

    yield* first.set(entry, "read-write");
    yield* second.forget(entry.target.environmentId);
    assert.strictEqual(yield* first.get(entry), "off");
  }),
);
