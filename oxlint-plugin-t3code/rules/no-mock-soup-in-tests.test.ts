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
});

const storyRule = createOxlintRuleHarness("t3code/no-mock-soup-in-tests", {
  filename: "apps/server/src/orchestration-v2/story/Helper.ts",
});

storyRule.invalid(
  "reports Layer.mock in story helper files",
  `
    import * as Layer from "effect/Layer";

    export const stub = Layer.mock(SomeService)({});
  `,
  (output) => {
    assert.match(output, /Do not use Layer\.mock in tests/);
  },
);

const productionRule = createOxlintRuleHarness("t3code/no-mock-soup-in-tests");

productionRule.valid(
  "ignores non-test files such as testkits",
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
