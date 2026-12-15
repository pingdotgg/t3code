// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-date, effecttsgo/crypto-random-uuid -- Worker sessions use the runtime clock, Web Crypto and fetch.
import { EncryptJWT, base64url, jwtDecrypt } from "jose";
import { FEEDBACK_ORIGIN } from "@t3tools/contracts/feedbackFix";
import { canReview, control, profile, refused, repo } from "./control.ts";
import { smokeAccount, type Job } from "./state.ts";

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
    (await canReview(proof.token, job.run))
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
  if (scope !== "sbx:read" || !(await canReview(access_token, session.run))) {
    throw refused(403, "Your account cannot review this change.");
  }
  return redirect(
    "/review/" + session.run,
    await sealed(secret, {
      token: access_token,
      run: session.run,
      csrf: crypto.randomUUID(),
    }),
  );
}

export async function reviewer(request: Request, run: string, secret: string) {
  const session = await unseal(request, secret);
  if (session?.run !== run || typeof session.token !== "string" || typeof session.csrf !== "string")
    return null;
  if (!(await canReview(session.token, run))) return null;
  const token = session.token;
  return {
    csrf: session.csrf,
    approvalFor: async (commit: string) => {
      const expires = expiry();
      return {
        proof: await sealed(secret, { run, commit, token }, expires),
        expiresAt: expires * 1000,
      };
    },
  };
}

const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const status = {
  queued: "Queued",
  working: "Preparing a change",
  verifying: "Waiting for independent checks",
  review: "Checks passed",
  publishing: "Approved for publication",
  declined: "Declined",
  cancelled: "Cancelled",
  published: "On main",
  failed: "Failed",
  stale: "Main has changed",
} as const;

export function reviewPage(run: string, job?: Job, csrf?: string) {
  const commit = job?.commitId;
  const smoke = job?.account === smokeAccount;
  const ready = job?.status === "review" && commit && csrf;
  const dispatch =
    job?.status === "verifying" || job?.status === "publishing"
      ? job.lease
        ? `<p><a href="https://github.com/${repo}/actions/runs/${job.lease}">View the running workflow</a></p>`
        : `<p>If the dispatcher is offline, <a href="https://github.com/${repo}/actions/workflows/feedback.yml">run S3 feedback on GitHub</a> on <b>main</b> with the deployment check off. Refresh this page to see the result.</p>`
      : "";
  const diff = ready
    ? job.patch
        .split("\n")
        .map(
          (line) =>
            `<span class="${line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : ""}">${escape(line)}</span>`,
        )
        .join("\n")
    : "";
  const body = job
    ? `<p class="pill">${status[job.status]}</p><h1>${escape(job.text)}</h1>
      <p>${escape(job.note)}</p>${dispatch}
      <dl><dt>Submitted from</dt><dd>${escape(job.platform)}</dd><dt>Base revision</dt><dd><code>${job.base}</code></dd>
      ${commit ? `<dt>Candidate</dt><dd><code>${commit}</code></dd>` : ""}
      ${job.verifiedRun ? `<dt>Verification</dt><dd><a href="https://github.com/${repo}/actions/runs/${job.verifiedRun}">View independent checks</a></dd>` : ""}</dl>
      ${
        ready
          ? `<h2>Proposed changes</h2><pre>${diff}</pre>
      ${smoke ? "<p>Deployment check. This change cannot be published.</p>" : `<p>Approval lets the workflow publish this exact commit to <b>${repo}</b> if main still matches the base revision. If publication hasn’t started within ten minutes, you’ll need to approve again.</p>`}
      <form method="post"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="commit" value="${commit}">
      <button name="decision" value="decline">Decline</button>${smoke ? "" : '<button class="primary" name="decision" value="publish">Approve for main</button>'}</form>`
          : ""
      }
      <form method="post" action="/review/${run}/logout"><button class="link">Sign out</button></form>`
    : `<h1>Review a feedback fix</h1><p>Sign in as a maintainer to see the request, checks and proposed changes.</p>
      <a class="primary sign-in" href="/review/${run}/login">Sign in with sbx</a>`;
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>Feedback review · S3 Code</title>
    <style>
      :root{color-scheme:light dark;--line:light-dark(#dedee3,#343439);--dim:light-dark(#5c5c64,#ababba)}
      *{box-sizing:border-box}body{margin:0;background:light-dark(#fafafa,#141416);font:15px/1.55 -apple-system,BlinkMacSystemFont,system-ui,sans-serif}
      main{max-width:880px;margin:0 auto;padding:clamp(18px,5vw,52px) 20px 54px}header{font-weight:600;border-bottom:1px solid var(--line);padding-bottom:18px;margin-bottom:30px}
      header span,dt,p{color:var(--dim)}h1{font-size:clamp(21px,3vw,28px);line-height:1.3;letter-spacing:-.03em;white-space:pre-wrap;overflow-wrap:anywhere}
      h2{font-size:17px;margin-top:30px}.pill{border:1px solid var(--line);padding:3px 10px;border-radius:20px;display:inline-block;font-size:13px;margin:0}
      dl{border-block:1px solid var(--line);display:grid;grid-template-columns:auto 1fr;gap:10px 18px;padding-block:18px;font-size:14px}dd{margin:0;overflow-wrap:anywhere}
      pre{padding:16px;border:1px solid var(--line);border-radius:10px;overflow:auto;font-size:13px;tab-size:2;background:light-dark(#fff,#1c1c20)}
      .add{background:light-dark(#dafbe1,#1a4228)}.remove{background:light-dark(#ffebe9,#582526)}
      form{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap}button{cursor:pointer;border-radius:9px;padding:9px 15px;background:transparent;color:inherit;font:inherit;border:1px solid var(--line)}
      .primary{background:light-dark(#18181b,#fafafa);color:light-dark(#fff,#18181b);font-weight:550}a,.link{color:inherit;text-decoration:underline}.link{font-size:13px;color:var(--dim);border:none;padding:18px 0}
      .sign-in{display:inline-block;padding:9px 15px;border-radius:9px;text-decoration:none}
    </style></head><body><main><header>S3 Code <span> / Feedback review</span></header>${body}</main></body></html>`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-store",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
        // Chromium sends Origin: null on same-origin form POSTs under no-referrer.
        "referrer-policy": "same-origin",
        "x-content-type-options": "nosniff",
        "x-robots-tag": "noindex",
      },
    },
  );
}

export function leave(run: string) {
  return redirect("/review/" + run, "");
}
