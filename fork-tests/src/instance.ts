/** A cloud set up the way an operator does it, with its first superadmin. */
import { type CloudUser, startCloud } from "@cabricode/cloud/testkit/cloudServer";

export const PASSWORD = "correct horse battery";

type Reply = Awaited<ReturnType<CloudUser["api"]>>;
/** Runs a call that has to work, and gives its answer. */
export const done = async (reply: Promise<Reply>) => {
  const answered = await reply;
  if (answered.status >= 300) throw new Error(`${answered.status} ${answered.text}`);
  return answered;
};

export interface AuditEntry {
  readonly orgId: string | null;
  readonly actorUserId: string | null;
  readonly action: string;
  readonly targetId: string | null;
  readonly metadata: Record<string, unknown>;
}

export const startInstance = async (
  overrides: Parameters<typeof startCloud>[0] = {},
  database?: Parameters<typeof startCloud>[1],
) => {
  const cloud = await startCloud({ allowPublicSignup: true, ...overrides }, database);
  const trySignIn = (email: string, password = PASSWORD) =>
    cloud.client({ origin: "http://app.test" })("POST", "/api/auth/sign-in/email", {
      email,
      password,
    });
  /** Another session of the same person. */
  const signIn = async (email: string, password?: string) => {
    const { headers, json } = await done(trySignIn(email, password));
    return cloud.signedIn(headers["set-auth-token"] as string, json.user.id, email);
  };
  /** Signs the CLI in as someone who approves its code in their browser. */
  const cliTokensOf = async (
    who: CloudUser,
    scope = "openid offline_access",
  ): Promise<{ readonly access_token: string; readonly refresh_token: string }> => {
    const cli = cloud.client({ "content-type": "application/x-www-form-urlencoded" });
    const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
    const client_id = "cabricode-cli";
    const { device_code, user_code: userCode } = (
      await done(cli("POST", "/api/auth/device/code", form({ client_id, scope })))
    ).json;
    await done(who.auth("GET", `/api/auth/device?user_code=${userCode}`));
    await done(who.auth("POST", "/api/auth/device/approve", { userCode }));
    const grant_type = "urn:ietf:params:oauth:grant-type:device_code";
    const token = form({ grant_type, device_code, client_id });
    return (await done(cli("POST", "/api/auth/oauth2/token", token))).json;
  };
  const cliTokenOf = async (who: CloudUser) => (await cliTokensOf(who)).access_token;
  const email = "root@example.com";
  await done(
    cloud.client()("POST", "/v1/bootstrap/setup", {
      secret: "bootstrap-secret-1",
      name: "Root",
      email,
      password: PASSWORD,
      organizationName: "Acme",
    }),
  );
  const root = await signIn(email);
  return {
    cloud,
    root,
    signIn,
    trySignIn,
    cliTokenOf,
    cliTokensOf,
    rows: async (query: string) =>
      ((await cloud.db.execute(query)) as { rows: Array<Record<string, any>> }).rows,
    /** The newest entries of the whole instance, first. */
    audit: async (action: string): Promise<ReadonlyArray<AuditEntry>> =>
      (await done(root.api("GET", `/v1/admin/audit-logs?limit=200&action=${action}`))).json.items,
  };
};
export type Instance = Awaited<ReturnType<typeof startInstance>>;
