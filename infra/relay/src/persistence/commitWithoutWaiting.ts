import { sql } from "drizzle-orm";

/**
 * Select this in a write's `returning` so its commit waits for neither the disk nor a replica. It
 * ends with the statement's transaction, so never use it inside a larger one. A database crash can
 * lose the last second of such writes, and a failover whatever the replica had not received.
 */
export const commitWithoutWaiting = sql<string>`set_config('synchronous_commit', 'off', true)`;
