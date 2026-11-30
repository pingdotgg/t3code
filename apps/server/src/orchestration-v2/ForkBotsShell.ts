import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts";
import type * as SqlClient from "effect/sql/SqlClient";

/** Another thread's agent sent this message, here or over a link; not the user, not a schedule. */
export const isForkAgentSentMessage = (
  message: Pick<OrchestrationV2ConversationMessage, "senderThreadId" | "linkedSender">,
) => message.senderThreadId !== undefined || message.linkedSender !== undefined;

/** Mirrors `isForkAgentSentMessage` for the shell query's run alias. */
export const isForkAgentSentShellRun = (sql: SqlClient.SqlClient, alias: string) => {
  const run = sql.literal(alias);
  return sql`EXISTS (
    SELECT 1 FROM orchestration_v2_projection_messages sent
    WHERE sent.message_id = json_extract(${run}.payload_json, '$.userMessageId')
      AND (
        json_extract(sent.payload_json, '$.senderThreadId') IS NOT NULL
        OR json_extract(sent.payload_json, '$.linkedSender') IS NOT NULL
      )
  )`;
};
