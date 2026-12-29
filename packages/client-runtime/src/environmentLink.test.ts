import { EnvironmentId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeActivityLeases, registerEnvironmentLink } from "./environmentLink.ts";

const environmentId = EnvironmentId.make("environment-link-test");
const report = (focused: boolean) => ({
  clientId: "client",
  clientKind: "web" as const,
  visible: true,
  focused,
  recentlyInteracted: false,
  scopes: [],
});

describe("makeActivityLeases", () => {
  it.effect("renews every report on a fast link", () =>
    Effect.gen(function* () {
      yield* registerEnvironmentLink(environmentId, { isConstrained: () => false });
      const leaseFor = makeActivityLeases();
      assert.deepStrictEqual(leaseFor(environmentId, report(true), 0), { ttlMs: 45_000 });
      assert.deepStrictEqual(leaseFor(environmentId, report(true), 25_000), { ttlMs: 45_000 });
    }),
  );

  it.effect("sends changes, new sessions and expiring leases on a slow one", () =>
    Effect.gen(function* () {
      const lease = { ttlMs: 120_000 };
      const slow = () => ({ isConstrained: () => true });
      yield* registerEnvironmentLink(environmentId, slow());
      const leaseFor = makeActivityLeases();
      assert.deepStrictEqual(leaseFor(environmentId, report(true), 0), lease);
      assert.isNull(leaseFor(environmentId, report(true), 25_000));
      assert.deepStrictEqual(leaseFor(environmentId, report(false), 50_000), lease);
      assert.isNull(leaseFor(environmentId, report(false), 125_000));
      assert.deepStrictEqual(leaseFor(environmentId, report(false), 150_000), lease);
      yield* registerEnvironmentLink(environmentId, slow());
      assert.deepStrictEqual(leaseFor(environmentId, report(false), 151_000), lease);
    }),
  );
});
