// @ts-check
// Holds T4's Google client secret so it never ships inside T4. T4 servers send the code with the
// PKCE verifier only they know, or a refresh token they already hold.

/**
 * @param {unknown} body
 * @param {number} status
 */
const json = (body, status) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

/**
 * @param {Request} request
 * @returns {Promise<Response>}
 */
export async function POST(request) {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return json({ error: "server_error", error_description: "Google is not set up here." }, 500);
  }
  const body = /** @type {Record<string, unknown> | null} */ (
    await request.json().catch(() => null)
  );
  /** @param {string} key */
  const text = (key) => (typeof body?.[key] === "string" ? body[key] : null);
  const form = new URLSearchParams({ client_id: clientId, client_secret: clientSecret });
  const grantType = text("grant_type");
  const code = text("code");
  const codeVerifier = text("code_verifier");
  const refreshToken = text("refresh_token");
  if (grantType === "authorization_code" && code && codeVerifier) {
    form.set("grant_type", "authorization_code");
    form.set("code", code);
    form.set("code_verifier", codeVerifier);
    form.set("redirect_uri", new URL("/api/google/callback", request.url).href);
  } else if (grantType === "refresh_token" && refreshToken) {
    form.set("grant_type", "refresh_token");
    form.set("refresh_token", refreshToken);
  } else {
    return json({ error: "invalid_request", error_description: "Unsupported token request." }, 400);
  }
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
  });
  return json(await response.json().catch(() => ({ error: "bad_response" })), response.status);
}
