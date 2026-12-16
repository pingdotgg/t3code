// oxlint-disable effecttsgo/node-builtin-import -- verifies the fork allowlist entries against repo paths on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import forkLegacyMockSoupAllowlist from "../fork-legacy-mock-soup-allowlist.json" with { type: "json" };
import legacyMockSoupAllowlist from "../legacy-mock-soup-allowlist.json" with { type: "json" };
import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-mock-soup-in-tests", {
  filename: "fixture.test.ts",
});

describe("t3code/no-mock-soup-in-tests", () => {
  rule.valid(
    "allows zero-mock pure unit tests and Story tests",
    `
      import { assert, it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      it.effect("checks behavior without mocks", () => Effect.sync(() => assert.equal(1 + 1, 2)));
    `,
  );

  rule.invalid(
    "reports vi.mock in tests",
    `
      import { vi } from "vite-plus/test";

      vi.mock("./entities", { spy: true });
    `,
    (output) => {
      assert.match(output, /Do not use vi\.mock in tests/);
    },
  );

  rule.invalid(
    "reports vi.doMock in tests",
    `
      import { vi } from "vite-plus/test";

      vi.doMock("./entities", () => ({}));
    `,
    (output) => {
      assert.match(output, /Do not use vi\.doMock in tests/);
    },
  );

  rule.valid(
    "ignores computed identifier lookups like vi[mock]()",
    `
      import { vi } from "vite-plus/test";

      const mock = "fn" as const;
      vi[mock]();
    `,
  );

  rule.invalid(
    "reports Layer.mock in tests",
    `
      import * as Layer from "effect/Layer";

      const stub = Layer.mock(SomeService)({});
    `,
    (output) => {
      assert.match(output, /Do not use Layer\.mock in tests/);
    },
  );

  rule.invalid(
    "reports Proxy service doubles passed to Layer.succeed",
    `
      import * as Layer from "effect/Layer";

      const stub = Layer.succeed(SomeService, new Proxy({}, {}));
    `,
    (output) => {
      assert.match(output, /Do not use a Proxy service double in tests/);
    },
  );

  rule.invalid(
    "reports Proxy helpers whose get trap dies on unimplemented methods",
    `
      import * as Effect from "effect/Effect";

      const stub = new Proxy({}, {
        get: () => () => Effect.die("unexpected call"),
      });
    `,
    (output) => {
      assert.match(output, /Do not use a Proxy service double in tests/);
    },
  );

  rule.valid(
    "allows delegating Proxy wrappers that inspect a real object",
    `
      const wrapped = new Proxy(sql, {
        get(target, prop, receiver) {
          return Reflect.get(target, prop, receiver);
        },
      });
    `,
  );

  rule.valid(
    "allows delegating Proxy wrappers passed to Layer.succeed",
    `
      import * as Layer from "effect/Layer";

      const inspected = Layer.succeed(
        SomeService,
        new Proxy(realService, {
          get(target, prop, receiver) {
            return Reflect.get(target, prop, receiver);
          },
        }),
      );
    `,
  );

  rule.valid(
    "ignores computed identifier keys in Proxy traps and Effect lookups",
    `
      import * as Effect from "effect/Effect";

      const get = "set" as const;
      const fail = "succeed" as const;
      const wrapped = new Proxy(realService, {
        [get]: () => Effect[fail](undefined),
      });
    `,
  );

  rule.invalid(
    "reports hand-rolled Effect.die stub bags passed to Service.of",
    `
      import * as Effect from "effect/Effect";

      const stub = SomeService.of({
        read: () => Effect.succeed("ok"),
        write: () => Effect.die("unused"),
        remove: () => Effect.die("unused"),
      });
    `,
    (output) => {
      assert.match(output, /Do not hand-roll a service stub bag/);
    },
  );

  rule.invalid(
    "reports hand-rolled unused-helper stub bags passed to Layer.succeed",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";

      const unused = () => Effect.die("unused");
      const layer = Layer.succeed(SomeService, {
        read: () => Effect.succeed("ok"),
        write: unused,
        remove: unused,
      });
    `,
    (output) => {
      assert.match(output, /Do not hand-roll a service stub bag/);
    },
  );

  rule.invalid(
    "reports 2-method die+noop service doubles",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";

      const layer = Layer.succeed(
        SomeService,
        SomeService.of({
          check: Effect.die("unused"),
          latest: () => Effect.succeedNone,
        }),
      );
    `,
    (output) => {
      assert.match(output, /Do not hand-roll a service stub bag/);
    },
  );

  rule.invalid(
    "reports empty no-op service layer doubles that work around Layer.mock",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";
      import * as Stream from "effect/Stream";

      const layer = Layer.succeed(
        PortDiscovery,
        PortDiscovery.of({
          scan: Effect.fn("PortDiscovery.test.scan")(function () {
            return Effect.succeed([]);
          }),
          subscribe: Effect.fn("PortDiscovery.test.subscribe")(function () {
            return Effect.void;
          }),
          retain: Effect.void,
          changes: Stream.empty,
        }),
      );
    `,
    (output) => {
      assert.match(output, /Do not hand-roll an empty no-op service layer double/);
    },
  );

  rule.valid(
    "allows spreading a real service instance to override specific methods",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";

      const layer = Layer.succeed(
        ThreadManagement,
        ThreadManagement.of({
          ...realThreads,
          getThreadSnapshot: () => Effect.die("must not load full snapshot"),
          listActiveShellIndex: () => Effect.die("must not list all shells"),
        }),
      );
    `,
  );

  rule.invalid(
    "reports Effect.fn generator methods that only yield* Effect.die",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";

      const layer = Layer.succeed(
        MyService,
        MyService.of({
          read: Effect.fn("read")(function* () {
            return yield* Effect.die("unused");
          }),
          write: Effect.fnUntraced(function* () {
            yield* Effect.die("unused");
          }),
        }),
      );
    `,
    (output) => {
      assert.match(output, /Do not hand-roll a service stub bag/);
    },
  );

  rule.invalid(
    "reports service stub bags returned from Layer.effect(Service, Effect.gen(...))",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";

      const layer = Layer.effect(
        MyService,
        Effect.gen(function* () {
          return {
            read: () => Effect.die("unused"),
            write: () => Effect.die("unused"),
          };
        }),
      );
    `,
    (output) => {
      assert.match(output, /Do not hand-roll a service stub bag/);
    },
  );

  rule.valid(
    "ignores non-service .of constructors such as Array.of, even inside Layer.succeed",
    `
      import * as Layer from "effect/Layer";

      const items = Array.of({
        one: () => 1,
        two: () => 2,
        three: () => 3,
      });
      const layer = Layer.succeed(
        CallbackGroups,
        Array.of({
          one: () => 1,
          two: () => 2,
          three: () => 3,
        }),
      );
    `,
  );

  rule.valid(
    "does not reject Map-backed fakes whose helper references start with stub",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";

      const items = new Map<string, string>();
      const stubRead = (id: string) => Effect.sync(() => items.get(id));
      const stubWrite = (id: string, value: string) => Effect.sync(() => void items.set(id, value));
      const layer = Layer.succeed(Store, { read: stubRead, write: stubWrite });
    `,
  );

  rule.valid(
    "allows stateful in-memory fake implementations without die/unused placeholders",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";

      const items = new Map<string, string>();
      const layer = Layer.succeed(
        Store,
        Store.of({
          get: (id) => Effect.sync(() => items.get(id)),
          set: (id, value) => Effect.sync(() => void items.set(id, value)),
          remove: (id) => Effect.sync(() => void items.delete(id)),
        }),
      );
    `,
  );
});

const storyRule = createOxlintRuleHarness("t3code/no-mock-soup-in-tests", {
  filename: "apps/server/testkit/story/Helper.ts",
});

storyRule.invalid(
  "reports Layer.mock in testkit helper files",
  `
    import * as Layer from "effect/Layer";

    export const stub = Layer.mock(SomeService)({});
  `,
  (output) => {
    assert.match(output, /Do not use Layer\.mock in tests/);
  },
);

const productionRule = createOxlintRuleHarness("t3code/no-mock-soup-in-tests", {
  filename: "apps/server/src/example.ts",
});

productionRule.valid(
  "ignores non-test production source files",
  `
    import * as Layer from "effect/Layer";

    export const stub = Layer.mock(SomeService)({});
  `,
);

const legacyRule = createOxlintRuleHarness("t3code/no-mock-soup-in-tests", {
  filename: "legacy.test.ts",
  ruleOptions: [{ maxOccurrences: 1 }],
});

describe("t3code/no-mock-soup-in-tests with maxOccurrences", () => {
  legacyRule.valid(
    "allows occurrences up to the ceiling",
    `
      import * as Layer from "effect/Layer";

      const stub = Layer.mock(SomeService)({});
    `,
  );

  legacyRule.invalid(
    "reports occurrences beyond the ceiling",
    `
      import * as Layer from "effect/Layer";

      const first = Layer.mock(ServiceA)({});
      const second = Layer.mock(ServiceB)({});
    `,
    (output) => {
      assert.equal(output.match(/no-mock-soup-in-tests/g)?.length, 1);
    },
  );
});

describe("fork-legacy-mock-soup-allowlist ratchet", () => {
  it("contains only existing, sorted, non-overlapping files with positive ceilings", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const upstreamSet = new Set(legacyMockSoupAllowlist);
    const entries = Object.entries(forkLegacyMockSoupAllowlist);
    const keys = entries.map(([file]) => file);
    assert.deepEqual(keys, [...keys].toSorted());

    for (const [file, ceiling] of entries) {
      assert.isFalse(upstreamSet.has(file), `duplicate upstream allowlist entry: ${file}`);
      assert.isTrue(
        Number.isInteger(ceiling) && ceiling > 0,
        `ceiling must be a positive integer for ${file}`,
      );
      assert.isTrue(
        NodeFS.existsSync(NodePath.join(repoRoot, file)),
        `stale fork allowlist entry: ${file}`,
      );
    }
  });
});
