// The front door. Checks who is calling, answers what needs no memory, and passes the rest to that user's Hub.
import { boatWebhook, client, same, sign, verify } from "./auth.js";
import { overSocket } from "./github-tcp.js";
export { Hub } from "./hub.js";
const SCOPES = [
  "orchestration:read",
  "orchestration:operate",
  "terminal:operate",
  "relay:read",
  "access:read",
  "access:write",
  "relay:write",
];
const YEAR = 3e10,
  json = (o, status = 200, headers = {}) => Response.json(o, { status, headers });
const AUTH = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie", "bearer-access-token"],
  sessionCookieName: "cloud",
};
/** Which user a pairing code belongs to, or null. One-time codes are used up here. */
async function userOf(env, code, hub) {
  if (!code) return null;
  for (const [t, u] of [
    [env.OWNER_TOKEN, env.HUB_NAME],
    [env.TEST_TOKEN, "test-1"],
    [env.WALK_TOKEN, "test-2"],
  ])
    if (t && same(code, t)) return u;
  const [user, nonce] = ((await verify(env, "pair", code)) ?? "").split("~");
  return nonce && (await hub(user).useOnce(nonce)) ? user : null;
}
const inner = (s) => {
  try {
    return atob(s.replace(/[-_]/g, (c) => ({ "-": "+", _: "/" })[c]));
  } catch {
    return "";
  }
};
const session = () => ({
  authenticated: true,
  scopes: SCOPES,
  sessionMethod: "browser-session-cookie",
  expiresAt: new Date(Date.now() + YEAR).toISOString(),
});

let refusedUntil = 0;
async function route(req, env) {
  const url = new URL(req.url),
    p = url.pathname,
    hub = (user) => env.HUB.get(env.HUB.idFromName(user), { locationHint: env.HUB_REGION }),
    pass = (user, who) => {
      const r = new Request(`https://hub${p}${url.search}`, req);
      r.headers.set("x-who", who);
      r.headers.delete("cookie");
      return hub(user).fetch(r);
    };
  for (const kind of ["box", "slot", "relay"])
    if (p === `/${kind}`) {
      const [user, ...rest] = (
        (await verify(env, kind, req.headers.get("sec-websocket-protocol")?.split(/, ?/)[1])) ?? ""
      ).split("~");
      return user ? pass(user, rest.join("~")) : json({}, 401);
    } // machines dial in; nothing ever dials a machine
  if (p.startsWith("/model/")) {
    const t =
        /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ??
        req.headers.get("x-api-key") ??
        req.headers.get("x-goog-api-key") ??
        url.searchParams.get("key"),
      [user, ...rest] = ((await verify(env, "slot", t)) ?? "").split("~");
    return user
      ? pass(user, rest.join("~"))
      : json(
          { type: "error", error: { type: "authentication_error", message: "Unknown machine" } },
          401,
        );
  }
  const g =
    /^\/api\/git\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(
      p,
    ); // git inside a machine: checked here, then streamed straight to GitHub with the user's login added
  if (g) {
    const [user, slot, epoch] = (
      (await verify(
        env,
        "slot",
        /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1],
      )) ?? ""
    ).split("~");
    if (!user) return new Response("Unknown machine\n", { status: 403 });
    const write =
        g[2] === "git-receive-pack" || url.searchParams.get("service") === "git-receive-pack",
      a = await hub(user).gitLogin(slot, Number(epoch), g[1], write);
    if (!a.login)
      return new Response(`${a.why}\n`, {
        status: a.status,
        headers: { "content-type": "text/plain" },
      });
    const h = new Headers({
      authorization: a.login,
      "user-agent": req.headers.get("user-agent") ?? "git/2",
    });
    for (const k of ["accept", "content-type", "content-encoding", "git-protocol"])
      if (req.headers.get(k)) h.set(k, req.headers.get(k));
    // GitHub limits git traffic per address, and Cloudflare's are shared: once one is refused it stays refused for five minutes. A socket of our own leaves from other addresses.
    const small =
        req.method !== "POST" || Number(req.headers.get("content-length") ?? 1e9) < 2_000_000,
      body = req.method === "POST" ? (small ? await req.arrayBuffer() : req.body) : undefined,
      path = `/${g[1]}.git/${g[2]}${url.search}`;
    let r,
      via = "fetch";
    if (small && Date.now() > refusedUntil && req.headers.get("x-via") !== "socket") {
      r = await fetch(`https://github.com${path}`, { method: req.method, headers: h, body });
      if (r.status === 429) {
        refusedUntil = Date.now() + 300_000;
        await r.body?.cancel();
        r = null;
      }
    }
    if (!r) via = "socket";
    r ??= await overSocket({ method: req.method, path, headers: h, body }).catch((e) => {
      if (!small) throw e;
      return fetch(`https://github.com${path}`, { method: req.method, headers: h, body });
    });
    return new Response(r.body, {
      status: r.status === 401 ? 403 : r.status,
      headers: {
        "content-type": r.headers.get("content-type") ?? "text/plain",
        "cache-control": "no-cache",
        "x-via": via,
      },
    });
  }
  if (p.startsWith("/api/github/")) {
    const [user, slot, epoch] = (
      (await verify(
        env,
        "slot",
        /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1],
      )) ?? ""
    ).split("~");
    if (!user) return json({ message: "Unknown machine" }, 403);
    const r = await hub(user).githubApi(slot, Number(epoch), {
      method: req.method,
      path: p.slice("/api/github".length) + url.search,
      headers: Object.fromEntries(req.headers),
      body: ["GET", "HEAD"].includes(req.method) ? null : await req.text(),
    });
    return new Response([204, 304].includes(r.status) ? null : r.body, {
      status: r.status,
      headers: r.headers,
    });
  }
  const file =
    /^\/api\/(?:assets|attachments\/upload)\/(?:cloud\.([\w-]+)|([\w-]+)\.[\w-]+\..+)/.exec(p); // the address itself is signed, and names its user
  if (file) {
    const user = file[2] ?? inner(file[1]).split(".")[1]?.split("~")[0];
    return user ? pass(user, "") : json({}, 404);
  }
  if (p.startsWith("/api/changes/")) {
    const [user, id] = ((await verify(env, "changes", p.slice(13))) ?? "").split("~"),
      patch = user && (await hub(user).file(`changes-${id}`))?.bytes;
    return patch
      ? new Response(patch, {
          headers: { "content-type": "text/x-diff", "cache-control": "no-store" },
        })
      : new Response("These changes are no longer kept.\n", { status: 404 });
  }
  if (p === "/hooks/boat") {
    const raw = await req.text();
    if (!(await boatWebhook(env, req, raw))) return json({}, 401);
    await hub(env.HUB_NAME).webhook(JSON.parse(raw));
    return json({ ok: true });
  }
  if (p === "/.well-known/t3/environment") return json(await hub(env.HUB_NAME).descriptor());
  if (p === "/mcp") {
    const link = await verify(
      env,
      "link",
      /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1],
    );
    return link ? pass(link.split("~")[0], link) : json({}, 401);
  }
  if (p === "/oauth/mcp/decision" || p === "/oauth/mcp/token") {
    const body = await req.text();
    let user = null;
    if (p.endsWith("token"))
      user = ((await verify(env, "code", new URLSearchParams(body).get("code"))) ?? "").split(
        "~",
      )[0];
    else {
      const d = JSON.parse(body || "{}").decision;
      user = d?._tag === "pairing-code" ? await userOf(env, d.code, hub) : null;
    }
    if (!user)
      return json(
        p.endsWith("token")
          ? { error: "invalid_grant", error_description: "That sign-in has expired." }
          : { _tag: "AuthMcpApprovalError", message: "That pairing code is not valid." },
        400,
      );
    return hub(user).fetch(
      new Request(`https://hub${p}`, {
        method: "POST",
        headers: { "content-type": req.headers.get("content-type") ?? "application/json" },
        body,
      }),
    );
  }
  if (p.startsWith("/oauth/mcp") || p.startsWith("/.well-known/oauth"))
    return pass(env.HUB_NAME, "");
  if (p === "/api/auth/browser-session") {
    const { credential } = await req.json().catch(() => ({})),
      user = await userOf(env, credential, hub);
    return user
      ? json(session(), 200, {
          "set-cookie": `cloud=${await sign(env, "client", user, YEAR)}; HttpOnly; Secure; Path=/; SameSite=Lax`,
        })
      : json({ _tag: "EnvironmentAuthInvalidError" }, 401);
  }
  if (p === "/oauth/token") {
    const t = new URLSearchParams(await req.text()).get("subject_token") ?? "",
      user = (await userOf(env, t, hub)) ?? (await verify(env, "client", t));
    if (!user) return json({ error: "invalid_grant" }, 400);
    return json({
      access_token: await sign(env, "client", user, YEAR),
      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
      token_type: req.headers.has("dpop") ? "DPoP" : "Bearer",
      expires_in: YEAR / 1000,
      scope: SCOPES.join(" "),
    });
  }
  if (p === "/api/peer-link/client-pairing" && req.method === "POST") {
    // an app whose laptop is linked, but which has not met this cloud itself, gets a one-time code through that link
    const user = req.headers.get("origin")
      ? null
      : (
          await verify(
            env,
            "link",
            /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1],
          )
        )?.split("~")[0];
    return user
      ? json(
          {
            credential: await sign(env, "pair", `${user}~${crypto.randomUUID()}`, 600_000),
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          },
          200,
          { "cache-control": "no-store" },
        )
      : json({ _tag: "EnvironmentAuthInvalidError" }, 401);
  }
  const who =
    (await client(env, req)) ??
    (p === "/ws" || p === "/ssh"
      ? await verify(env, "ticket", url.searchParams.get("wsTicket"))
      : null);
  if (p === "/api/auth/session")
    return json(who ? { ...session(), auth: AUTH } : { authenticated: false, auth: AUTH });
  if (!who) return json({ _tag: "EnvironmentAuthInvalidError" }, 401);
  if (p === "/api/auth/websocket-ticket/rpc")
    return json({
      ticket: await sign(env, "ticket", who, 60000),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    });
  if (p === "/api/auth/pairing-token" && req.method === "POST") {
    const b = await req.json().catch(() => ({})),
      id = crypto.randomUUID();
    return json({
      id,
      credential: await sign(env, "pair", `${who}~${id}`, 600_000),
      ...(b.label ? { label: b.label } : {}),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      ...(b.purpose ? { purpose: b.purpose } : {}),
      ...(b.access ? { access: b.access } : {}),
    });
  }
  if (p === "/ws" || p === "/ssh") return pass(who, "");
  if (p.startsWith("/fleet/")) {
    if (
      req.method === "POST" &&
      req.headers.get("origin") &&
      req.headers.get("origin") !== url.origin
    )
      return json({}, 403);
    return json(
      await hub(who).admin(
        p.slice(7),
        Object.fromEntries(url.searchParams),
        req.method === "POST" ? await req.json().catch(() => ({})) : null,
      ),
    );
  }
  if (p.startsWith("/api/observability")) return json({});
  return json({}, 404);
}
export default {
  async fetch(req, env) {
    const origin = req.headers.get("origin"),
      cors =
        origin && origin !== new URL(req.url).origin
          ? {
              "access-control-allow-origin": origin,
              "access-control-allow-headers":
                "authorization,b3,traceparent,content-type,content-encoding,dpop,if-none-match,if-modified-since,range,x-t3-orchestration-protocol,t3-orchestration-protocol",
              "access-control-allow-methods": "GET,POST,OPTIONS",
              "access-control-max-age": "7200",
            }
          : {};
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const r = await route(req, env).catch((e) => json({ error: String(e?.message ?? e) }, 500));
    if (r.status === 101 || !origin) return r;
    const out = new Response(r.body, r);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  },
};
