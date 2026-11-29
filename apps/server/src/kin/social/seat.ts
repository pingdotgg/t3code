import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { MIXED_WAKE_THREAD_PREFIX, OWNER_CHAT_THREAD_PREFIX } from "../lead/sessionAudience.ts";

/** A remit that includes social media: the agents that get Social's tools and section. */
export const isSocialDomain = (domain: string) => /^(social|marketing|content|brand)/.test(domain);

/**
 * Whether a lead thread belongs to an agent whose remit is social media: only its turns carry
 * Social's tools, so every other agent's prompt stays short.
 */
export const socialSeatThread = Effect.fn("KinSocial.seatThread")(
  function* (threadId: ThreadId) {
    const sql = yield* SqlClient.SqlClient;
    // The owner's own threads only (one per chat he alone reads, a mixed wake's, or the old one
    // with no chat); a shared or co-owner chat's turn never carries them.
    const owners =
      threadId.startsWith(OWNER_CHAT_THREAD_PREFIX) ||
      threadId.startsWith(MIXED_WAKE_THREAD_PREFIX);
    const rows = yield* sql<{ domain: string }>`SELECT l.domain FROM kin_agent_threads t
      JOIN kin_leads l ON l.org_id = t.org_id AND l.agent_id = t.agent_id
      WHERE t.thread_id = ${threadId} AND t.ended_at IS NULL AND (${owners} OR t.chat_id IS NULL)
      ORDER BY t.thread_id LIMIT 1`;
    return rows[0] !== undefined && isSocialDomain(rows[0].domain);
  },
  Effect.orElseSucceed(() => false),
);
