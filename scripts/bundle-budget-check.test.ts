import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  formatBundleBudgetReport,
  inspectBundleDist,
  type BundleBudgetLimits,
} from "./bundle-budget-check.ts";

const TestLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const TIGHT_BUDGETS: BundleBudgetLimits = {
  maxInitialJsRawBytes: 20_000,
  maxInitialJsGzipBytes: 10_000,
  maxInitialCssRawBytes: 5_000,
  maxInitialCssGzipBytes: 2_500,
  maxInitialJsChunkCount: 3,
  nearDuplicateMinBytes: 5_000,
  nearDuplicateSizeRatio: 0.9,
};

const makeDistFixture = Effect.fn("test.makeDistFixture")(function* (input: {
  readonly html: string;
  readonly assets: Readonly<Record<string, string>>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bundle-budget-" });
  const assetsDir = path.join(dir, "assets");
  yield* fs.makeDirectory(assetsDir, { recursive: true });
  yield* fs.writeFileString(path.join(dir, "index.html"), input.html);
  for (const [name, content] of Object.entries(input.assets)) {
    yield* fs.writeFileString(path.join(assetsDir, name), content);
  }
  return dir;
});

it.layer(TestLayer)("bundle-budget-check", (it) => {
  it.effect("passes when initial bundle is within budget and clean", () =>
    Effect.gen(function* () {
      const distDir = yield* makeDistFixture({
        html: `<!doctype html><html><head><link rel="stylesheet" href="/assets/app-12345678.css"><link rel="modulepreload" href="/assets/vendor-12345678.js"><script type="module" src="/assets/index-12345678.js"></script></head></html>`,
        assets: {
          "index-12345678.js": "console.log(1);",
          "vendor-12345678.js": "export const react = 1;",
          "app-12345678.css": "body { color: black; }",
        },
      });

      const report = yield* inspectBundleDist({
        distDir,
        budgets: TIGHT_BUDGETS,
        baselineNearDuplicateStems: new Set(),
      });

      assert.strictEqual(report.violations.length, 0);
      assert.strictEqual(report.initialJsChunks.length, 2);
      assert.strictEqual(report.initialCssChunks.length, 1);
      assert.include(formatBundleBudgetReport(report), "PASS");
    }),
  );

  it.effect("fails when initial boot JS raw size or chunk count exceeds budget", () =>
    Effect.gen(function* () {
      const distDir = yield* makeDistFixture({
        html: `<link rel="modulepreload" href="/assets/a-11111111.js"><link rel="modulepreload" href="/assets/b-22222222.js"><link rel="modulepreload" href="/assets/c-33333333.js"><script type="module" src="/assets/index-44444444.js"></script>`,
        assets: {
          "index-44444444.js": "a".repeat(25_000),
          "a-11111111.js": "export const a = 1;",
          "b-22222222.js": "export const b = 2;",
          "c-33333333.js": "export const c = 3;",
        },
      });

      const report = yield* inspectBundleDist({
        distDir,
        budgets: TIGHT_BUDGETS,
        baselineNearDuplicateStems: new Set(),
      });

      assert.isTrue(report.violations.some((v) => v.kind === "initial-js-raw"));
      assert.isTrue(report.violations.some((v) => v.kind === "initial-js-chunks"));
      assert.include(formatBundleBudgetReport(report), "FAIL");
    }),
  );

  it.effect("fails on exact duplicate asset hashes and near-duplicate giant chunks", () =>
    Effect.gen(function* () {
      const bodyA = 'export const grammar = "' + "x".repeat(6_000) + '";';
      const bodyB = 'export const grammar = "' + "x".repeat(5_950) + 'y";';
      const distDir = yield* makeDistFixture({
        html: `<script type="module" src="/assets/index-12345678.js"></script>`,
        assets: {
          "index-12345678.js": "console.log(1);",
          "dup-aaaaaaaa.js": "export const same = 42;",
          "dup-bbbbbbbb.js": "export const same = 42;",
          "markdown-cccccccc.js": bodyA,
          "markdown-dddddddd.js": bodyB,
        },
      });

      const report = yield* inspectBundleDist({
        distDir,
        budgets: TIGHT_BUDGETS,
        baselineNearDuplicateStems: new Set(),
      });

      assert.isTrue(report.violations.some((v) => v.kind === "duplicate-asset-hash"));
      assert.isTrue(report.violations.some((v) => v.kind === "near-duplicate-giant-chunk"));
    }),
  );

  it.effect("fails when a banned eager library marker lands in initial boot JS", () =>
    Effect.gen(function* () {
      const distDir = yield* makeDistFixture({
        html: `<script type="module" src="/assets/index-12345678.js"></script>`,
        assets: {
          "index-12345678.js": "window.pdfjsLib = { version: 1 }; window.mermaidAPI = {};",
        },
      });

      const report = yield* inspectBundleDist({
        distDir,
        budgets: TIGHT_BUDGETS,
        baselineNearDuplicateStems: new Set(),
      });

      const markerViolations = report.violations.filter((v) => v.kind === "banned-eager-marker");
      assert.strictEqual(markerViolations.length, 2);
    }),
  );
});
