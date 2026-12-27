import { and, eq, ne } from "drizzle-orm";

import type { CloudDatabase } from "../db.ts";
import {
  apikey,
  deviceCode,
  oauthAccessToken,
  oauthRefreshToken,
  session,
} from "../persistence/auth-schema.ts";

/** How Better Auth names an account that signs in with a password. */
export const PASSWORD_PROVIDER = "credential";

/**
 * Ends the sessions, and with them the JWTs and relay tokens that name them, and what outlives a
 * session: the CLI's tokens, device codes approved but not used yet, and API keys.
 */
export const deleteCredentials = async (
  tx: CloudDatabase,
  userId: string,
  { exceptSessionId }: { readonly exceptSessionId?: string } = {},
) => {
  const sessions = await tx
    .delete(session)
    .where(
      and(
        eq(session.userId, userId),
        exceptSessionId === undefined ? undefined : ne(session.id, exceptSessionId),
      ),
    )
    .returning({ id: session.id });
  await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId));
  const cliSignIns = await tx
    .delete(oauthRefreshToken)
    .where(eq(oauthRefreshToken.userId, userId))
    .returning({ id: oauthRefreshToken.id });
  await tx.delete(deviceCode).where(eq(deviceCode.userId, userId));
  const apiKeys = await tx
    .delete(apikey)
    .where(eq(apikey.referenceId, userId))
    .returning({ id: apikey.id });
  return {
    revokedSessions: sessions.length,
    revokedCliTokens: cliSignIns.length,
    revokedApiKeys: apiKeys.length,
  };
};
