// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

export const transportRank = {
  loopback: 0,
  lan: 1,
  tailnet: 2,
  vpn: 2,
  public: 3,
  ssh: 4,
  relay: 5,
};

export function makeProbeBudgets() {
  const expires = new Map<string, number>();
  return {
    budget(url: string, now: number, normal: number) {
      return (expires.get(url) ?? 0) > now ? Math.min(normal, 300) : normal;
    },
    timeout(url: string, now: number) {
      for (const [key, until] of expires) if (until <= now) expires.delete(key);
      // Short retries must not keep a slow host stuck on the short budget.
      if (!expires.has(url)) expires.set(url, now + 60_000);
    },
    answered(url: string) {
      expires.delete(url);
    },
  };
}

// Start all probes before waiting. Joining in stable priority order also keeps fallback
// candidates alive if a reachable host subsequently refuses the credential.
export const raceTransports = Effect.fnUntraced(function* <A, B>(
  candidates: readonly A[],
  kind: (candidate: A) => keyof typeof transportRank,
  probe: (candidate: A) => Effect.Effect<B>,
) {
  const ordered = [...candidates].sort((a, b) => transportRank[kind(a)] - transportRank[kind(b)]);
  return yield* Effect.forEach(ordered, (candidate) =>
    Effect.forkChild(probe(candidate)).pipe(
      Effect.map((fiber) => ({ candidate, result: Fiber.join(fiber) })),
    ),
  );
});
