// Receives "Move to cloud": passes one request to the T3 in this slot, as a linked environment with the access the user gave.
import { createHash, randomBytes } from "node:crypto";
const b64u = (b) => b.toString("base64url");
let access, session;
/** The same sign-in any other T3 Code does when it links to this one. */
async function signIn(url, code) {
  const post = async (p, body, form) => {
    const r = await fetch(url + p, {
      method: "POST",
      headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" },
      body: form ? new URLSearchParams(body) : JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${p} ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.json();
  };
  const redirect_uri = "http://127.0.0.1/t3code-peer-link",
    verifier = b64u(randomBytes(32)),
    state = b64u(randomBytes(12)),
    resource = `${url}/mcp`;
  const c = await post("/oauth/mcp/register", {
    client_name: "T3 Code: Cloud",
    redirect_uris: [redirect_uri],
    software_id: "t3code-peer-link",
  });
  const d = await post("/oauth/mcp/decision", {
    authorization: {
      response_type: "code",
      client_id: c.client_id,
      redirect_uri,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state,
      resource,
    },
    decision: { _tag: "pairing-code", access: "full-access", code },
  });
  return (
    await post(
      "/oauth/mcp/token",
      {
        grant_type: "authorization_code",
        code: new URL(d.redirectTo).searchParams.get("code"),
        redirect_uri,
        client_id: c.client_id,
        code_verifier: verifier,
        resource,
      },
      true,
    )
  ).access_token;
}
async function open(url) {
  const h = {
    authorization: `Bearer ${access}`,
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  const r = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: h,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t3code-peer", version: "1" },
      },
    }),
  });
  if (!r.ok) throw new Error(`mcp ${r.status}`);
  const id = r.headers.get("mcp-session-id");
  await r.text();
  await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { ...h, "mcp-session-id": id, "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  return id;
}
export async function proxy(m, { url, pairCode, project }) {
  try {
    if (m.project) await project(m.project);
    const headers = { ...m.headers };
    if (m.path === "/mcp") {
      access ??= await signIn(url, await pairCode());
      session ??= await open(url);
      Object.assign(headers, { authorization: `Bearer ${access}`, "mcp-session-id": session });
    }
    const r = await fetch(url + m.path, {
      method: m.method,
      headers,
      ...(m.body ? { body: Buffer.from(m.body, "base64") } : {}),
    });
    return {
      status: r.status,
      headers: { "content-type": r.headers.get("content-type") ?? "application/json" },
      body: Buffer.from(await r.arrayBuffer()).toString("base64"),
    };
  } catch (e) {
    return {
      status: 502,
      headers: { "content-type": "text/plain" },
      body: Buffer.from(String(e.message)).toString("base64"),
    };
  }
}
