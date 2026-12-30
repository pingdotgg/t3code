import { sql } from "drizzle-orm";

// `.offset(PLAN_SEPARATELY)` renders `OFFSET 0`, which keeps Postgres from merging a subquery into
// the outer query. Every statement is planned on every call, and for the hot joins, estimating the
// merged join costs more than running it. Their keys already dictate one index lookup per table.
/** Typed as a number because Drizzle's `offset` takes one, and it drops a literal 0. */
export const PLAN_SEPARATELY = sql`0` as unknown as number;
