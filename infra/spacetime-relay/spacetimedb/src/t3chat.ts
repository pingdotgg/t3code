// T3 Chat owns the link between a T3 Chat account and a Clerk user. The module
// signs the link request the user opens on T3 Chat, and asks T3 Chat for the
// linked plan, which raises the account's tunnel cap.
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";
import { TimeDuration } from "spacetimedb";

import type { Http } from "./http.ts";
import { base64Url } from "./jwt.ts";

export const PLANS = ["free", "pro", "premier"] as const;
export type Plan = (typeof PLANS)[number];
// Matches T3CHAT_PLAN_TUNNEL_LIMITS in @t3tools/contracts/relay.
export const PLAN_TUNNEL_LIMITS: Readonly<Record<Plan, number>> = {
  free: 0,
  pro: 10,
  premier: 100,
};

const LINK_TOKEN_TTL_SECONDS = 10 * 60;
const TIMEOUT = TimeDuration.fromMillis(5_000);

export type T3ChatConfig = { readonly base_url: string; readonly link_secret: string };
export type T3ChatLink = { readonly email: string; readonly plan: Plan };

/** The cap for an account: an override is exact, otherwise a paid plan raises the default. */
export function tunnelCap(base: number, override: number | undefined, plan: string | undefined) {
  if (override !== undefined) return override;
  const raised = PLANS.includes(plan as Plan) ? PLAN_TUNNEL_LIMITS[plan as Plan] : 0;
  return Math.max(base, raised);
}

/** Why `request_tunnel` refused; clients read the cap back with `tunnelCapFromRefusal`. */
export const tunnelCapRefusal = (limit: number) =>
  `This account already has its maximum of ${limit} T3 Connect tunnels. Turn remote access off on, or unlink, an environment you don't need.`;

/** Token format shared with T3 Chat: `<base64url JSON payload>.<base64url HMAC-SHA256>`. */
export function signLinkToken(
  secret: string,
  payload: { readonly sub: string; readonly email: string; readonly exp: number },
) {
  const encoded = base64Url(JSON.stringify({ v: 1, ...payload }));
  const encoder = new TextEncoder();
  return `${encoded}.${base64Url(hmac(sha256, encoder.encode(secret), encoder.encode(encoded)))}`;
}

export function linkUrl(config: T3ChatConfig, subject: string, email: string, nowSeconds: number) {
  const token = signLinkToken(config.link_secret, {
    sub: subject,
    email,
    exp: nowSeconds + LINK_TOKEN_TTL_SECONDS,
  });
  return `${config.base_url}/link/t3code?token=${encodeURIComponent(token)}`;
}

function post(http: Http, config: T3ChatConfig, path: string, subject: string) {
  const response = http.fetch(`${config.base_url}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.link_secret}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ clerkUserId: subject }),
    timeout: TIMEOUT,
  });
  const text = response.text();
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`T3 Chat returned ${response.status}`);
  }
  return text;
}

/** The account's linked T3 Chat account, or null. Throws when T3 Chat doesn't answer. */
export function getLink(http: Http, config: T3ChatConfig, subject: string): T3ChatLink | null {
  const body = JSON.parse(post(http, config, "/api/t3code/link", subject)) as {
    link?: { email?: unknown; plan?: unknown } | null;
  };
  const link = body.link;
  if (link === null) return null;
  if (typeof link?.email !== "string" || !PLANS.includes(link.plan as Plan)) {
    throw new Error("T3 Chat returned an unexpected link");
  }
  return { email: link.email, plan: link.plan as Plan };
}

export function unlink(http: Http, config: T3ChatConfig, subject: string) {
  post(http, config, "/api/t3code/unlink", subject);
}

/** The Clerk user's primary email, which the link token names for T3 Chat. */
export function clerkPrimaryEmail(http: Http, apiUrl: string, secretKey: string, subject: string) {
  const response = http.fetch(`${apiUrl}/v1/users/${encodeURIComponent(subject)}`, {
    method: "GET",
    headers: { authorization: `Bearer ${secretKey}` },
    body: "",
    timeout: TIMEOUT,
  });
  const text = response.text();
  if (response.status !== 200) throw new Error(`Clerk returned ${response.status}`);
  const user = JSON.parse(text) as {
    primary_email_address_id?: string | null;
    email_addresses?: { id?: string; email_address?: string }[];
  };
  const email = user.email_addresses?.find(
    (address) => address.id === user.primary_email_address_id,
  )?.email_address;
  if (!email) throw new Error("Clerk user has no primary email address");
  return email;
}
