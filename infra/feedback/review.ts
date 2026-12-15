// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-date, effecttsgo/crypto-random-uuid -- Worker sessions use the runtime clock, Web Crypto and fetch.
import { EncryptJWT, base64url, jwtDecrypt } from "jose";
import { FEEDBACK_ORIGIN } from "@t3tools/contracts/feedbackFix";
import { control, profile, refused, reviewAccess } from "./control.ts";
import type { Job } from "./state.ts";

const callback = FEEDBACK_ORIGIN + "/oauth/callback";
const cookieName = "__Host-s3-review";
const sessionSeconds = 600;
const cookie = (value: string) =>
  `${cookieName}=${value}; Max-Age=${value ? sessionSeconds : 0}; Path=/; HttpOnly; SameSite=Lax; Secure`;
const expiry = () => Math.floor(Date.now() / 1000) + sessionSeconds;
const sealed = (secret: string, data: Record<string, string>, expires = expiry()) =>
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

async function unseal(request: Request, secret: string) {
  const value = request.headers
    .get("cookie")
    ?.split(/;\s*/)
    .find((s) => s.startsWith(cookieName + "="));
  if (!value) return null;
  return decrypt(value.slice(cookieName.length + 1), secret);
}

export async function currentApproval(job: Job, secret: string) {
  if (!job.approval || !job.run || !job.commitId || !job.verifiedRun) return false;
  const proof = await decrypt(job.approval, secret);
  return (
    proof?.run === job.run &&
    proof.commit === job.commitId &&
    typeof proof.token === "string" &&
    (await reviewAccess(proof.token, job.run, "run")) !== null
  );
}

function redirect(location: string, value: string) {
  return new Response(null, {
    status: 303,
    headers: {
      location,
      "set-cookie": cookie(value),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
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
  const registration = await fetch(control + "/oauth/register", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "S3 Code feedback review",
      redirect_uris: [callback],
      application_type: "web",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
    }),
  });
  if (!registration.ok) throw refused(502, "Could not start sign-in.");
  const { client_id } = await registration.json<{ client_id: string }>();
  const verifier = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const state = crypto.randomUUID();
  const params = new URLSearchParams({
    client_id,
    redirect_uri: callback,
    response_type: "code",
    scope: "sbx:read",
    state,
    run_profile: profile,
    resource: control + "/mcp",
    code_challenge: base64url.encode(new Uint8Array(challenge)),
    code_challenge_method: "S256",
  });
  return redirect(
    control + "/oauth/authorize?" + params.toString(),
    await sealed(secret, { client_id, verifier, run, state }),
  );
}

export async function completeLogin(request: Request, secret: string) {
  const session = await unseal(request, secret);
  const params = new URL(request.url).searchParams;
  const code = params.get("code");
  if (
    !code ||
    !session ||
    !session.state ||
    session.state !== params.get("state") ||
    typeof session.client_id !== "string" ||
    typeof session.run !== "string" ||
    typeof session.verifier !== "string"
  ) {
    throw refused(403, "Sign-in expired or was cancelled. Open the review again.");
  }
  const response = await fetch(control + "/oauth/token", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({
      client_id: session.client_id,
      grant_type: "authorization_code",
      redirect_uri: callback,
      resource: control + "/mcp",
      code,
      code_verifier: session.verifier,
    }),
  });
  if (!response.ok) throw refused(403, "Sign in again to review this change.");
  const { access_token, scope } = await response.json<{ access_token: string; scope: string }>();
  if (scope !== "sbx:read" || typeof access_token !== "string" || !access_token) {
    throw refused(403, "Your account cannot review this change.");
  }
  return redirect(
    session.run ? "/review/" + session.run : "/review",
    await sealed(secret, {
      token: access_token,
      csrf: crypto.randomUUID(),
    }),
  );
}

export async function reviewer(request: Request, secret: string) {
  const session = await unseal(request, secret);
  if (!session || typeof session.token !== "string" || typeof session.csrf !== "string")
    return null;
  const token = session.token;
  return {
    csrf: session.csrf,
    access: (run: string | null, view: "inbox" | "run") => reviewAccess(token, run, view),
    approvalFor: async (run: string, commit: string) => {
      const expires = expiry();
      return {
        proof: await sealed(secret, { run, commit, token }, expires),
        expiresAt: expires * 1000,
      };
    },
  };
}

export function leave() {
  return redirect("/review", "");
}
