// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import { probeWatchGate } from "./watchGateProbes.ts";

const unused = () => Effect.die("unexpected probe");
const probes = {
  git: unused,
  pullRequest: unused,
  fetchUrl: async () => {
    throw new Error("unexpected fetch");
  },
};
it.effect("reads a verified local branch or only an existing remote with the exact ref", () =>
  Effect.gen(function* () {
    const sha = "a".repeat(40);
    const probe = (target: string) =>
      probeWatchGate(
        { kind: "branch-head", target, dailyWakeCap: 1 },
        {
          ...probes,
          git: (args) =>
            Effect.succeed(
              args[0] === "remote"
                ? "origin\n"
                : args[0] === "rev-parse"
                  ? sha
                  : "b".repeat(40) + "\trefs/heads/sub/main\n" + sha + "\trefs/heads/main",
            ),
        },
      );
    expect(yield* probe("main")).toEqual({ ok: true, value: sha });
    expect(yield* probe("origin:main")).toEqual({ ok: true, value: sha });
    expect((yield* probe("unknown:main")).ok).toBe(false);
    expect((yield* probe("https://host/repo:main")).ok).toBe(false);
  }).pipe(Effect.provide(Digest.layerWebCrypto)),
);
it.effect("compares HTTP status and body hash without returning content", () =>
  Effect.gen(function* () {
    const read = (body: string, status = 200) =>
      probeWatchGate(
        { kind: "url", target: "https://example.com", dailyWakeCap: 4 },
        { ...probes, fetchUrl: async () => ({ status, body: new TextEncoder().encode(body) }) },
      );
    const first = yield* read("secret");
    expect(first.ok).toBe(true);
    expect(first).toEqual(yield* read("secret"));
    expect(first).not.toEqual(yield* read("changed"));
    expect(first).not.toEqual(yield* read("secret", 503));
    if (first.ok) expect(first.value).toMatch(/^200 [0-9a-f]{64}$/);
  }).pipe(Effect.provide(Digest.layerWebCrypto)),
);
it.effect("ignores PR check ordering but observes a changed outcome", () =>
  Effect.gen(function* () {
    const read = (names: string[], failed: boolean) =>
      probeWatchGate(
        { kind: "pr-checks", target: "owner/repo#12", dailyWakeCap: 1 },
        {
          ...probes,
          pullRequest: (repository, number) => {
            expect([repository, number]).toEqual(["owner/repo", 12]);
            return Effect.succeed({
              state: "open" as const,
              isDraft: false,
              mergeability: "unknown" as const,
              checks: names.map((name) => ({
                name,
                status: failed ? ("failure" as const) : ("success" as const),
                url: null,
                description: null,
              })),
            });
          },
        },
      );
    const first = yield* read(["a", "b"], false);
    expect(first.ok).toBe(true);
    expect(first).toEqual(yield* read(["b", "a"], false));
    expect(first).not.toEqual(yield* read(["a", "b"], true));
  }).pipe(Effect.provide(Digest.layerWebCrypto)),
);
