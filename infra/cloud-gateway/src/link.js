// "Move to cloud". Another T3 Code links to this one exactly as it links to any other machine, then hands a thread over with T3's own move.
// The gateway answers what it knows (projects) and passes the move itself to a slot, where an ordinary T3 receives it.
import { sign, verify } from "./auth.js";
const json = (o, status = 200, headers = {}) => Response.json(o, { status, headers }),
  DAY = 864e5,
  MAX_UPLOAD = 20_000_000;
const b64u = (b) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(
    /[+/=]/g,
    (c) => ({ "+": "-", "/": "_", "=": "" })[c],
  );
const b64 = (buf) => {
  const u = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768));
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const KEEP = [
  "accept",
  "content-type",
  "t3-mode-limit",
  "t3-sender-thread",
  "t3-link-label",
  "t3-question-cursor",
  "mcp-protocol-version",
];

export const Link = {
  async linkRequest(req, url) {
    const p = url.pathname,
      origin = this.env.HUB_URL;
    if (p === "/oauth/mcp/register") {
      const r = await req.json();
      return json(
        {
          client_id: "t3code-link",
          client_name: r.client_name ?? "T3 Code",
          redirect_uris: r.redirect_uris ?? [],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        },
        201,
      );
    }
    if (p === "/oauth/mcp/decision") {
      const { authorization: a, decision: d } = await req.json();
      if (!a?.code_challenge)
        /* the front door has checked the code */ return json(
          { _tag: "AuthMcpApprovalError", message: "That pairing code is not valid." },
          400,
        );
      const to = new URL(a.redirect_uri);
      to.searchParams.set(
        "code",
        await sign(this.env, "code", `${this.ctx.id.name}~${a.code_challenge}`, 120_000),
      );
      to.searchParams.set("state", a.state ?? "");
      return json({ redirectTo: to.href });
    }
    if (p === "/oauth/mcp/token") {
      const f = new URLSearchParams(await req.text()),
        who = await verify(this.env, "code", f.get("code")),
        [, challenge] = (who ?? "").split("~"),
        proof = b64u(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(f.get("code_verifier") ?? ""),
          ),
        );
      if (!who || proof !== challenge)
        return json(
          { error: "invalid_grant", error_description: "That sign-in has expired." },
          400,
        );
      this.log("environment linked");
      return json({
        access_token: await sign(this.env, "link", this.ctx.id.name, 90 * DAY),
        token_type: "Bearer",
        expires_in: 90 * 86400,
        scope: "orchestration:read orchestration:operate settings:write source-control:write",
      });
    }
    if (p === "/oauth/mcp/revoke") return new Response(null, { status: 200 });
    if (p.startsWith("/api/attachments/upload/")) {
      // the upload address is itself signed by the T3 inside the slot
      const [, slot, token] =
        /^\/api\/attachments\/upload\/[\w-]+\.([\w-]+)\.([\w.-]+)$/.exec(p) ?? [];
      if (!slot || !this.slot(slot)) return new Response("unknown upload", { status: 404 });
      const body = await req.arrayBuffer();
      if (body.byteLength > MAX_UPLOAD)
        return new Response(
          "This thread's unpushed work is over 20 MB. Push the branch first, then move it.",
          { status: 413 },
        );
      return this.viaSlot(slot, {
        method: "POST",
        path: `/api/attachments/upload/${token}`,
        headers: { "content-type": req.headers.get("content-type") ?? "application/octet-stream" },
        body: b64(body),
      });
    }
    if (p !== "/mcp") return json({}, 404);
    if (
      !(await verify(
        this.env,
        "link",
        /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1],
      ))
    )
      return json({}, 401);
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const m = await req.json(),
      reply = (result) => json({ jsonrpc: "2.0", id: m.id, result }),
      ok = (v) =>
        reply({ content: [{ type: "text", text: JSON.stringify(v) }], structuredContent: v }),
      no = (code, message) =>
        reply({
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ code, message }) }],
        });
    if (m.method === "initialize")
      return json(
        {
          jsonrpc: "2.0",
          id: m.id,
          result: {
            protocolVersion: m.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "t3-cloud", version: "1" },
          },
        },
        200,
        {
          "mcp-session-id": "cloud",
          "t3-link-expires-at": new Date(Date.now() + 90 * DAY).toISOString(),
        },
      );
    if (m.method?.startsWith("notifications/")) return new Response(null, { status: 202 });
    if (m.method !== "tools/call") return reply({});
    const { name, arguments: a = {} } = m.params;
    if (name === "t3_project_list") return ok({ projects: this.projects(), nextCursor: null });
    if (name === "t3_project_clone") {
      const repo = a.remoteUrl ?? `https://github.com/${a.repository}.git`,
        cwd = `/cloud/${a.destinationPath.replace(/^~?\/*/, "")}`;
      if (this.projects().some((x) => x.workspaceRoot === cwd))
        return no("invalid_request", `Destination path already exists: ${cwd}`);
      this.set(`clone:${cwd}`, repo);
      return ok({ cwd, remoteUrl: repo, repository: null });
    } // nothing is copied until a thread needs it
    if (name === "t3_project_create") {
      const base = Object.keys(
        this.q("select k from kv where k like 'clone:%'").reduce(
          (o, r) => ({ ...o, [r.k.slice(6)]: 1 }),
          {},
        ),
      )
        .filter((c) => a.workspaceRoot === c || a.workspaceRoot?.startsWith(`${c}/`))
        .sort((x, y) => y.length - x.length)[0];
      if (!base) return no("invalid_request", "Clone the repository first.");
      return ok(
        await this.addProject({
          id: crypto.randomUUID(),
          title: a.title,
          repo: this.get(`clone:${base}`),
          root: a.workspaceRoot,
        }),
      );
    }
    if (
      ![
        "t3_attachment_prepare_upload",
        "t3_attachment_discard",
        "t3_thread_import",
        "t3_thread_read",
      ].includes(name)
    )
      return no("capability_denied", `${name} is not available on T3 Cloud yet.`);
    const [env, thread] = (req.headers.get("t3-sender-thread") ?? "")
      .split("/")
      .map(decodeURIComponent);
    if (!thread)
      return no(
        "invalid_request",
        "Update T3 Code on the machine this thread is on, then move it again.",
      );
    const slot = `h-${b64u(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${env}/${thread}`)),
    )
      .replace(/[^A-Za-z0-9]/g, "")
      .slice(0, 14)
      .toLowerCase()}`; // one slot per moving thread, the same one on every retry
    if (!this.slot(slot)) {
      this.newSlot(slot, { project: a.projectId ?? null });
      this.log("receiving a thread", slot);
    }
    if (a.projectId) this.q("update slots set project=? where name=?", a.projectId, slot);
    const headers = Object.fromEntries(
        KEEP.map((k) => [k, req.headers.get(k)]).filter(([, v]) => v),
      ),
      project = a.projectId
        ? this.q("select id, title, repo from projects where id=?", a.projectId)[0]
        : null;
    const r = await this.viaSlot(slot, {
      method: "POST",
      path: "/mcp",
      headers,
      body: b64(new TextEncoder().encode(JSON.stringify(m))),
      project,
    }).catch((e) => no("orchestration_error", e.message));
    if (name !== "t3_attachment_prepare_upload" || !r.ok) return r;
    return new Response(
      (await r.text())
        .replace(/,?\\?"uploadUrl\\?":\\?"[^"\\]*\\?"/g, "")
        .replaceAll(
          "/api/attachments/upload/",
          `/api/attachments/upload/${this.ctx.id.name}.${slot}.`,
        ),
      {
        status: r.status,
        headers: { "content-type": r.headers.get("content-type") ?? "application/json" },
      },
    );
  },
  /** One HTTP request to the T3 inside a slot, starting it if needed. */
  async viaSlot(slot, r) {
    this.httpWait ??= new Map();
    this.q("update slots set quiet=null, hold=? where name=?", Date.now() + 200_000, slot);
    const until = Date.now() + 75_000;
    while (!this.slotSocket(slot)?.deserializeAttachment().ready) {
      if (Date.now() > until)
        throw new Error("The cloud could not start a machine in time. Try again.");
      await this.ensureSlot(slot);
      await new Promise((ok) => setTimeout(ok, 250));
    }
    const id = crypto.randomUUID(),
      got = new Promise((ok, no) => {
        const t = setTimeout(() => {
          this.httpWait.delete(id);
          no(new Error("The cloud machine did not answer in time."));
        }, 100_000);
        this.httpWait.set(id, (m) => {
          clearTimeout(t);
          this.httpWait.delete(id);
          ok(m);
        });
      });
    this.slotSocket(slot).send(JSON.stringify({ k: "http", id, ...r }));
    const m = await got;
    this.q("update slots set quiet=?, hold=? where name=?", Date.now(), Date.now() + 15_000, slot);
    this.soon(20_000); // long enough for the arriving thread to start its turn
    return new Response(m.status === 204 ? null : unb64(m.body), {
      status: m.status,
      headers: m.headers,
    });
  },
};
