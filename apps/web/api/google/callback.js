// @ts-check
import { forwardUrl, parseRelayState, relayPage } from "./_relay.js";

/**
 * @param {string} body
 * @param {number} status
 */
const html = (body, status) =>
  new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
    },
  });

/**
 * The redirect for Google and for services that refuse a T4 server's plain HTTP address: confirms the T4 server, then hands it the reply.
 * @param {Request} request
 * @returns {Response}
 */
export function GET(request) {
  const params = new URL(request.url).searchParams;
  const state = params.get("state");
  const target = parseRelayState(state);
  if (state === null || target === null) {
    return html(
      relayPage({
        title: "Sign-in failed",
        message: "This link did not come from T4. Start connecting again from T4.",
      }),
      400,
    );
  }
  const code = params.get("code");
  const href = forwardUrl(target, { state, code, error: params.get("error") });
  // A cancelled sign-in carries nothing worth stealing, so it goes straight back.
  if (code === null) return Response.redirect(href, 302);
  return html(
    relayPage({
      title: "Finish connecting",
      message: `Send this sign-in to your T4 at ${target.host}? If you did not start connecting a service from T4 just now, close this tab.`,
      action: { label: `Continue to ${target.host}`, href },
    }),
    200,
  );
}
