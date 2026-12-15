// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-date, effecttsgo/crypto-random-uuid -- Worker sessions use the runtime clock, Web Crypto and fetch.
import { EncryptJWT, base64url, jwtDecrypt } from "jose";
import { FEEDBACK_ORIGIN } from "@t3tools/contracts/feedbackFix";
import { control, profile, refused, reviewAccess, runsResource } from "./control.ts";
import { day, smokeAccount, type Job } from "./state.ts";

const callback = FEEDBACK_ORIGIN + "/oauth/callback";
// sbx caches client metadata for an hour. Use a fresh ID for the renewable grant.
export const clientId = FEEDBACK_ORIGIN + "/oauth/review.json";
const cookieName = "__Host-s3-review";
const loginCookie = "__Host-s3-login";
const sessionSeconds = (30 * day) / 1000;
const loginSeconds = 600;
const approvalSeconds = 600;
const now = () => Math.floor(Date.now() / 1000);

export function clientMetadata(legacy = false) {
  return Response.json(
    {
      client_id: legacy ? FEEDBACK_ORIGIN + "/oauth/client.json" : clientId,
      client_name: "S3 Code feedback review",
      client_uri: FEEDBACK_ORIGIN + "/review",
      redirect_uris: [callback],
      application_type: "web",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    },
    { headers: { "cache-control": "public, max-age=3600" } },
  );
}

const cookie = (name: string, value: string, seconds: number) =>
  `${name}=${value}; Max-Age=${seconds}; Path=/; HttpOnly; SameSite=Lax; Secure`;

function readCookie(request: Request, name: string) {
  return request.headers
    .get("cookie")
    ?.split(/;\s*/)
    .find((s) => s.startsWith(name + "="))
    ?.slice(name.length + 1);
}

const digest = async (value: string) =>
  base64url.encode(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
  );
const sealed = (secret: string, data: Record<string, string | number>, expires: number) =>
  new EncryptJWT(data)
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setAudience(FEEDBACK_ORIGIN)
    .setIssuedAt()
    .setExpirationTime(expires)
    .encrypt(base64url.decode(secret));

async function decrypt(value: string, secret: string) {
  const decoded = await jwtDecrypt(value, base64url.decode(secret), {
    audience: FEEDBACK_ORIGIN,
    keyManagementAlgorithms: ["dir"],
    contentEncryptionAlgorithms: ["A256GCM"],
  }).catch(() => null);
  return decoded?.payload;
}

function redirect(location: string, ...cookies: string[]) {
  const headers = new Headers({
    location,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  for (const value of cookies) headers.append("set-cookie", value);
  return new Response(null, { status: 303, headers });
}

export function fromReview(request: Request) {
  if (request.method !== "POST" || request.headers.get("origin") !== FEEDBACK_ORIGIN) {
    throw refused(403, "Use the review page to confirm a decision.");
  }
}

export async function signIn(request: Request, run: string, secret: string) {
  if (request.method !== "GET" || request.headers.get("sec-fetch-site") !== "same-origin") {
    throw refused(403, "Start sign-in from the review page.");
  }
  const verifier = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const state = crypto.randomUUID();
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callback,
    response_type: "code",
    scope: "sbx:read",
    state,
    run_profile: profile,
    resource: runsResource,
    code_challenge: await digest(verifier),
    code_challenge_method: "S256",
  });
  const login = await sealed(secret, { verifier, run, state }, now() + loginSeconds);
  return redirect(
    control + "/oauth/authorize?" + params.toString(),
    cookie(loginCookie, login, loginSeconds),
  );
}

async function tokenRequest(grant: Record<string, string>) {
  const response = await fetch(control + "/oauth/token", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({ client_id: clientId, resource: runsResource, ...grant }),
  });
  const data = await response.json<Record<string, unknown>>().catch(() => null);
  if (response.status === 400 && data?.error === "invalid_grant") return null;
  if (!response.ok || !data) throw refused(503, "Could not reach sbx to renew access.");
  const { access_token, refresh_token, scope, expires_in } = data;
  if (
    scope !== "sbx:read" ||
    typeof access_token !== "string" ||
    !access_token ||
    typeof refresh_token !== "string" ||
    !refresh_token ||
    typeof expires_in !== "number" ||
    !Number.isFinite(expires_in) ||
    expires_in <= 0
  )
    throw refused(403, "Your account cannot review this change.");
  return { token: access_token, refresh: refresh_token, until: now() + expires_in };
}

type Session = { token: string; csrf: string; until: number; refresh: string };

export class ReviewSessions {
  private readonly refreshing = new Map<string, Promise<Session | null>>();

  private readonly sql: SqlStorage;
  private readonly secret: string;

  constructor(sql: SqlStorage, secret: string) {
    this.sql = sql;
    this.secret = secret;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS reviewers (id TEXT PRIMARY KEY, data TEXT NOT NULL, expires INTEGER NOT NULL)",
    );
  }

  prune() {
    this.sql.exec("DELETE FROM reviewers WHERE expires<=?", now());
  }

  async completeLogin(request: Request) {
    const login = readCookie(request, loginCookie);
    const session = login && (await decrypt(login, this.secret));
    const params = new URL(request.url).searchParams;
    const code = params.get("code");
    if (
      !code ||
      !session ||
      !session.state ||
      session.state !== params.get("state") ||
      typeof session.run !== "string" ||
      typeof session.verifier !== "string"
    ) {
      throw refused(403, "Sign-in expired or was cancelled. Open the review again.");
    }
    const grant = await tokenRequest({
      grant_type: "authorization_code",
      redirect_uri: callback,
      code,
      code_verifier: session.verifier,
    });
    if (!grant) throw refused(403, "Sign in again to review this change.");
    const key = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
    const id = await digest(key);
    const expires = now() + sessionSeconds;
    const data = await sealed(this.secret, { ...grant, csrf: crypto.randomUUID() }, expires);
    this.prune();
    this.sql.exec("INSERT INTO reviewers VALUES(?,?,?)", id, data, expires);
    return redirect(
      session.run ? "/review/" + session.run : "/review",
      cookie(cookieName, key, sessionSeconds),
      cookie(loginCookie, "", 0),
    );
  }

  private async read(id: string) {
    const row = this.sql
      .exec<{ data: string }>("SELECT data FROM reviewers WHERE id=? AND expires>?", id, now())
      .toArray()[0];
    if (!row) return null;
    const session = await decrypt(row.data, this.secret);
    if (
      !session ||
      typeof session.token !== "string" ||
      typeof session.refresh !== "string" ||
      typeof session.csrf !== "string" ||
      typeof session.until !== "number"
    )
      return null;
    const { token, refresh, csrf, until } = session;
    if (until > now() + 60) return { token, refresh, csrf, until };
    const grant = await tokenRequest({ grant_type: "refresh_token", refresh_token: refresh });
    if (!grant) {
      this.sql.exec("DELETE FROM reviewers WHERE id=? AND data=?", id, row.data);
      return null;
    }
    const expires = now() + sessionSeconds;
    const updated = { ...grant, csrf };
    const data = await sealed(this.secret, updated, expires);
    const saved = this.sql.exec(
      "UPDATE reviewers SET data=?,expires=? WHERE id=? AND data=?",
      data,
      expires,
      id,
      row.data,
    );
    return saved.rowsWritten ? updated : null;
  }

  // sbx rotates refresh tokens. Concurrent tabs and a publish check must share one exchange.
  private resolve(id: string) {
    const pending = this.refreshing.get(id);
    if (pending) return pending;
    const result = this.read(id).finally(() => this.refreshing.delete(id));
    this.refreshing.set(id, result);
    return result;
  }

  async reviewer(request: Request) {
    const key = readCookie(request, cookieName);
    if (!key || !/^[\w-]{43}$/.test(key)) return null;
    const id = await digest(key);
    const session = await this.resolve(id);
    if (!session) return null;
    return {
      id,
      csrf: session.csrf,
      token: session.token,
      cookie: cookie(cookieName, key, sessionSeconds),
    };
  }

  async leave(request: Request) {
    const key = readCookie(request, cookieName);
    if (key) {
      const id = await digest(key);
      const row = this.sql
        .exec<{ data: string }>("DELETE FROM reviewers WHERE id=? RETURNING data", id)
        .toArray()[0];
      const grant = row && (await decrypt(row.data, this.secret));
      if (typeof grant?.refresh === "string") {
        await fetch(control + "/oauth/revoke", {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
          body: new URLSearchParams({ client_id: clientId, token: grant.refresh }),
        }).catch(() => null);
      }
    }
    return redirect("/review", cookie(cookieName, "", 0), cookie(loginCookie, "", 0));
  }

  async approvalFor(job: Job, id: string) {
    if (!job.run || !job.commitId || !job.verifiedRun || !job.patch || job.account === smokeAccount)
      throw refused(409, "Review the verified change first.");
    const expires = now() + approvalSeconds;
    return {
      approval: await sealed(
        this.secret,
        { id, run: job.run, patch: await digest(job.patch) },
        expires,
      ),
      approvalExpires: expires * 1000,
    };
  }

  async currentApproval(job: Job) {
    if (
      !job.approval ||
      !job.run ||
      !job.commitId ||
      !job.verifiedRun ||
      !job.patch ||
      job.account === smokeAccount
    )
      return false;
    const proof = await decrypt(job.approval, this.secret);
    if (
      proof?.run !== job.run ||
      typeof proof.id !== "string" ||
      proof.patch !== (await digest(job.patch))
    )
      return false;
    const session = await this.resolve(proof.id);
    return !!session && (await reviewAccess(session.token));
  }
}
