// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Better Auth hooks run outside the Effect runtime.
/**
 * How the person behind the CLI's tokens signed in, which the orgs' sign-in policies ask for. Better
 * Auth notes nothing about the session that approved a device code, and only the time for others.
 */
import * as NodeCrypto from "node:crypto";

import type { CabriCodeSignInFacts } from "@t3tools/contracts/cabricodeCloud";
import type { GenericEndpointContext } from "better-auth";
import { eq } from "drizzle-orm";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { CloudDatabase } from "../db.ts";
import { deviceCode, oauthRefreshToken, session } from "../persistence/auth-schema.ts";
import { signInOf } from "./orgAccessPolicy.ts";

const Approval = Schema.fromJsonString(
  Schema.Struct({ at: Schema.Number, method: Schema.NullOr(Schema.String) }),
);
const encodeApproval = Schema.encodeSync(Approval);
const decodeApproval = Schema.decodeUnknownOption(Approval);

/** Names the person, so that nobody can speak for the one who approves. */
const approvalId = (userId: string, userCode: string) =>
  `device-sign-in:${userId}:${userCode.replace(/[^a-zA-Z0-9]/g, "").toUpperCase()}`;

/** Before the approval itself, or the CLI could fetch its tokens in between. */
export const rememberApproval = async (
  { context }: GenericEndpointContext,
  userId: string,
  userCode: string,
  { at, method }: CabriCodeSignInFacts,
) => {
  if (at === null) return;
  await context.internalAdapter.createVerificationValue({
    identifier: approvalId(userId, userCode),
    value: encodeApproval({ at: at.getTime(), method }),
    // Longer than any device code lives.
    expiresAt: new Date(Date.now() + 60 * 60 * 1_000),
  });
};

/** Asked before the exchange, which deletes the device code. It is not used up: the CLI polls. */
export const findApproval = async (
  db: CloudDatabase,
  { context }: GenericEndpointContext,
  code: string,
): Promise<CabriCodeSignInFacts | undefined> => {
  const [approved] = await db
    .select({ userId: deviceCode.userId, userCode: deviceCode.userCode })
    .from(deviceCode)
    .where(eq(deviceCode.deviceCode, code));
  if (!approved?.userId) return undefined;
  const stored = await context.internalAdapter.findVerificationValue(
    approvalId(approved.userId, approved.userCode),
  );
  const approval = Option.getOrUndefined(decodeApproval(stored?.value));
  return approval && signInOf({ createdAt: new Date(approval.at), authMethod: approval.method });
};

/**
 * Notes it on a new refresh token. Better Auth copies both columns to the tokens that follow it.
 * `reference_id` is free for this: it is for an org that the person picks while consenting, which
 * our provider never asks for.
 */
export const recordSignIn = async (
  db: CloudDatabase,
  refreshToken: string,
  approval: CabriCodeSignInFacts | undefined,
) => {
  // As Better Auth stores them.
  const hash = NodeCrypto.createHash("sha256").update(refreshToken).digest("base64url");
  const isIssued = eq(oauthRefreshToken.token, hash);
  const [opened] = await db
    .select({ createdAt: session.createdAt, authMethod: session.authMethod })
    .from(oauthRefreshToken)
    .innerJoin(session, eq(session.id, oauthRefreshToken.sessionId))
    .where(isIssued);
  const signIn = approval ?? (opened && signInOf(opened));
  if (!signIn) return;
  await db
    .update(oauthRefreshToken)
    .set({ authTime: signIn.at, referenceId: signIn.method })
    .where(isIssued);
};
