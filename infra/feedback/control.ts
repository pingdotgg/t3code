// oxlint-disable effecttsgo/global-fetch -- Worker subrequests use the native runtime's redirect and abort controls.
import * as Schema from "effect/Schema";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { FEEDBACK_ORIGIN, FEEDBACK_ISSUER } from "@t3tools/contracts/feedbackFix";

export const control = "https://sbx.spandrelresearch.com";
export const profile = "t3-feedback";
export const runsResource = `${control}/v1/profiles/${profile}/runs`;
export const repo = "colechristini/t3code";
const issuer = FEEDBACK_ISSUER;
const actions = "https://token.actions.githubusercontent.com";
const clerkKeys = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks.json"));
const actionsKeys = createRemoteJWKSet(new URL(actions + "/.well-known/jwks"));

class Refused extends Schema.TaggedError<Refused>()("Refused", {
  status: Schema.Number,
  message: Schema.String,
}) {}
export const refused = (status: number, message: string) => new Refused({ status, message });
export const isRefused = Schema.is(Refused);

function bearer(request: Request) {
  const auth = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!auth?.[1]) throw refused(401, "Sign in to continue.");
  return auth[1];
}

export async function account(request: Request) {
  const token = bearer(request);
  const claims = await jwtVerify(token, clerkKeys, {
    issuer,
    audience: "t3-code-relay",
    algorithms: ["RS256"],
    requiredClaims: ["sub", "iat", "exp"],
  }).catch(() => null);
  if (!claims?.payload.sub) throw refused(401, "Sign in to S3 Connect.");
  return claims.payload.sub;
}

export async function workflow(request: Request, report: boolean) {
  const token = bearer(request);
  const verified = await jwtVerify(token, actionsKeys, {
    issuer: actions,
    audience: FEEDBACK_ORIGIN,
    algorithms: ["RS256"],
    requiredClaims: ["iat", "exp", "repository", "workflow_ref", "ref", "run_id"],
    maxTokenAge: "5 minutes",
  }).catch(() => null);
  const job = verified?.payload;
  const path = report ? "feedback-status.yml" : "feedback.yml";
  if (
    !job ||
    job.repository !== repo ||
    job.repository_id !== "1484315729" ||
    job.ref !== "refs/heads/main" ||
    job.workflow_ref !== `${repo}/.github/workflows/${path}@refs/heads/main` ||
    job.event_name !== (report ? "workflow_run" : "workflow_dispatch") ||
    job.run_attempt !== "1" ||
    typeof job.run_id !== "string" ||
    !/^\d+$/.test(job.run_id) ||
    !isSha(job.sha)
  ) {
    throw refused(403, "A trusted feedback workflow on main is required.");
  }
  return { id: job.run_id, sha: job.sha };
}

export const isSha = (id: unknown): id is string =>
  typeof id === "string" && /^[a-f0-9]{40}$/.test(id);

export async function mainHead() {
  // Unauthenticated REST quotas are shared across Workers. Ask Git for this ref
  // directly with protocol v2, including the packet lengths and flush marker.
  const response = await fetch(`https://github.com/${repo}.git/git-upload-pack`, {
    method: "POST",
    headers: {
      "user-agent": "s3-feedback",
      "git-protocol": "version=2",
      "content-type": "application/x-git-upload-pack-request",
      accept: "application/x-git-upload-pack-result",
    },
    body: "0014command=ls-refs\n0001001fref-prefix refs/heads/main\n0000",
    redirect: "manual",
    signal: AbortSignal.timeout(12000),
  });
  const refs = response.ok ? await response.text() : "";
  const head = /^003d([0-9a-f]{40}) refs\/heads\/main\n/m.exec(refs)?.[1];
  if (!head) throw refused(503, "Main is unavailable.");
  return head;
}

export interface Run {
  id: string;
  status: "queued" | "starting" | "running" | "failed" | "cancelled" | "succeeded";
  outputs?: Record<string, string>;
}

async function profileRequest(token: string, path: string, body?: object, target = profile) {
  const response = await fetch(`${control}/v1/profiles/${target}/runs${path}`, {
    method: body ? "POST" : "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (response.status === 429) throw refused(429, "The sandbox queue is full.");
  if (!response.ok) throw refused(response.status, "Could not reach the feedback profile.");
  return response;
}

// Only the locked dispatcher has GitHub egress. Its fixed command takes no arguments.
export async function dispatchWorkflow(token: string, key: string) {
  const response = await profileRequest(token, "", { key, input: {} }, "t3-feedback-dispatch");
  await response.body?.cancel();
}

export async function lookupRun(token: string, key: string) {
  const response = await profileRequest(token, "?key=" + encodeURIComponent(key));
  const data = await response.json<{ key?: string; runs: ReadonlyArray<Run> }>();
  if (data.key !== key || data.runs.length > 1) throw refused(502, "Unexpected run lookup.");
  const id = data.runs[0]?.id;
  if (id && !/^[0-9a-f-]{36}$/.test(id)) throw refused(502, "Unexpected run ID.");
  return id ?? null;
}

export async function runRequest(token: string, path: string, body?: object) {
  const response = await profileRequest(token, path, body);
  const run = await response.json<Run>();
  if (!/^[0-9a-f-]{36}$/.test(run.id) || (path && path.split("/")[1] !== run.id)) {
    throw refused(502, "Unexpected run response.");
  }
  return run;
}

// The browser completes its own PKCE flow for a read-only run_profile REST token.
// Access is checked directly via GET /v1/profiles/{profile}/runs/access, independent of
// whether any specific retained run still exists on the control plane.
export async function reviewAccess(token: string) {
  let response: Response;
  try {
    response = await fetch(`${runsResource}/access`, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
      headers: {
        authorization: "Bearer " + token,
        accept: "application/json",
      },
    });
  } catch {
    throw refused(503, "Could not reach the control plane to check feedback access.");
  }
  if (response.status === 401 || response.status === 403) return false;
  if (!response.ok) throw refused(503, "Could not check feedback access.");
  const data = await response.json<{ profile?: unknown; admin?: unknown }>().catch(() => null);
  if (!data || data.profile !== profile || typeof data.admin !== "boolean") {
    throw refused(502, "Unexpected feedback access response.");
  }
  return data.admin;
}

// Best-effort display data for a single run's sandbox summary. Missing or expired runs
// never affect authorization.
export async function runSummary(token: string, run: string) {
  try {
    const response = await fetch(`${runsResource}/${encodeURIComponent(run)}`, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
      headers: {
        authorization: "Bearer " + token,
        accept: "application/json",
      },
    });
    if (!response.ok) return "";
    const item = await response.json<{
      id?: unknown;
      profile?: unknown;
      outputs?: Record<string, string>;
    }>();
    if (item?.id !== run || item.profile !== profile) return "";
    const report = item.outputs?.["report.json"];
    if (!report) return "";
    const parsed = JSON.parse(report) as { run?: unknown; summary?: unknown };
    if (parsed?.run === run && typeof parsed.summary === "string") {
      return parsed.summary.slice(0, 1500);
    }
  } catch {
    // A missing, expired, or malformed sandbox write-up never changes authorization.
  }
  return "";
}
