import { eq, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";

import * as CloudDb from "./db.ts";
import { rateLimits } from "./persistence/schema.ts";
import { consumeRateLimit, pruneRateLimits } from "./rateLimits.ts";
import { layerDb } from "./testkit/cloudDb.ts";

it("counts requests at the same time one by one, for each subject, until the window ends", () =>
  Effect.gen(function* () {
    const { handle: db } = yield* CloudDb.CloudDb;
    yield* Effect.promise(async () => {
      const consume = (subject: string) =>
        consumeRateLimit(db, { bucket: "test", subject, max: 3, windowSeconds: 60 });
      // oxlint-disable-next-line effecttsgo/promise-all-in-effect -- all at once is what it tests
      const outcomes = await Promise.all(Array.from({ length: 10 }, () => consume("a")));
      expect(outcomes.filter(({ allowed }) => allowed)).toHaveLength(3);
      for (const { retryAfterSeconds } of outcomes) {
        expect(retryAfterSeconds).toBeGreaterThan(50);
        expect(retryAfterSeconds).toBeLessThanOrEqual(60);
      }
      expect((await consume("b")).allowed).toBe(true);

      await db
        .update(rateLimits)
        .set({ resetsAt: sql`now()` })
        .where(eq(rateLimits.key, "test:a"));
      expect((await consume("a")).allowed).toBe(true);
      await db
        .update(rateLimits)
        .set({ resetsAt: sql`now()` })
        .where(eq(rateLimits.key, "test:a"));
      await pruneRateLimits(db);
      expect((await db.select().from(rateLimits)).map(({ key }) => key)).toEqual(["test:b"]);
    });
  }).pipe(Effect.provide(layerDb), Effect.runPromise));
