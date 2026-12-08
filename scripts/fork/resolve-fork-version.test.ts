import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";

import { NoUpstreamNightlyTagError, resolveForkVersion } from "./resolve-fork-version.ts";

const sha = "0123456789abcdef0123456789abcdef01234567";

const resolve = (upstreamTags: ReadonlyArray<string>, forkTags: ReadonlyArray<string>) =>
  resolveForkVersion({ upstreamTags, forkTags, sha }).pipe(
    Effect.map((result) => {
      assert.match(result.version, /-nightly\.\d{8}\.\d+$/);
      assert.equal(cliReleaseChannelOf(result.version), "nightly");
      return result;
    }),
  );

it.effect("multiplies the first upstream run number by 100 and keeps the v prefix", () =>
  Effect.gen(function* () {
    const result = yield* resolve(["v0.1.14-nightly.20261204.5719"], []);
    assert.equal(result.version, "0.1.14-nightly.20261204.571900");
    assert.equal(result.tag, "v0.1.14-nightly.20261204.571900");
  }),
);

it.effect("bumps the newest fork release instead of reusing or counting", () =>
  Effect.gen(function* () {
    const upstream = ["v0.1.14-nightly.20261204.5719"];
    const one = yield* resolve(upstream, ["v0.1.14-nightly.20261204.571900"]);
    assert.equal(one.version, "0.1.14-nightly.20261204.571901");
    const two = yield* resolve(upstream, [
      "v0.1.14-nightly.20261204.571900",
      "v0.1.14-nightly.20261204.571901",
    ]);
    assert.equal(two.version, "0.1.14-nightly.20261204.571902");
  }),
);

it.effect("moves to a newer upstream tag over an older fork release", () =>
  Effect.gen(function* () {
    const result = yield* resolve(
      ["v0.1.14-nightly.20261204.5719", "v0.1.14-nightly.20261205.5730"],
      ["v0.1.14-nightly.20261204.571903"],
    );
    assert.equal(result.version, "0.1.14-nightly.20261205.573000");
  }),
);

it.effect("rolls back to an older ref without reusing an older version", () =>
  Effect.gen(function* () {
    const result = yield* resolve(
      ["v0.1.14-nightly.20261204.5719"],
      ["v0.1.14-nightly.20261204.571900", "v0.1.14-nightly.20261205.573000"],
    );
    assert.equal(result.version, "0.1.14-nightly.20261205.573001");
  }),
);

it.effect("compares base versions, not only dates", () =>
  Effect.gen(function* () {
    const forward = yield* resolve(
      ["v0.1.15-nightly.20261206.5800"],
      ["v0.1.14-nightly.20261205.573003"],
    );
    assert.equal(forward.version, "0.1.15-nightly.20261206.580000");
    const rollback = yield* resolve(
      ["v0.1.14-nightly.20261204.5719"],
      ["v0.1.15-nightly.20261206.580000"],
    );
    assert.equal(rollback.version, "0.1.15-nightly.20261206.580001");
  }),
);

it.effect("orders run numbers numerically, not lexically", () =>
  Effect.gen(function* () {
    const upstream = yield* resolve(
      ["v0.1.14-nightly.20261204.999", "v0.1.14-nightly.20261204.1000"],
      [],
    );
    assert.equal(upstream.version, "0.1.14-nightly.20261204.100000");
    const forkTags = ["v0.1.14-nightly.20261204.571909", "v0.1.14-nightly.20261204.571910"];
    for (const tags of [forkTags, forkTags.toReversed()]) {
      const result = yield* resolve(["v0.1.14-nightly.20261204.5719"], tags);
      assert.equal(result.version, "0.1.14-nightly.20261204.571911");
    }
  }),
);

it.effect("ignores tags that are not fork-style nightlies", () =>
  Effect.gen(function* () {
    const noise = [
      "v0.1.13",
      "v0.1.14-preview.20261205.5731",
      "nightly-v0.1.14-nightly.20261205.9999",
      "update-feed",
      "desktop-preview",
      "",
    ];
    const upstream = ["v0.1.14-nightly.20261204.5719"];
    const fork = ["v0.1.14-nightly.20261204.571900"];
    const clean = yield* resolve(upstream, fork);
    const noisy = yield* resolve([...noise, ...upstream], [...noise, ...fork]);
    assert.equal(noisy.version, clean.version);
  }),
);

it.effect("fails when no upstream nightly tag is an ancestor", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      resolveForkVersion({ upstreamTags: ["v0.1.13", "desktop-preview"], forkTags: [], sha }),
    );
    assert.equal(error._tag, "NoUpstreamNightlyTagError");
    assert.instanceOf(error, NoUpstreamNightlyTagError);
  }),
);
