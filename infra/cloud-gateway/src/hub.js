// The gateway: one per user. Talks like a T3 environment, but only remembers and decides. Sleeps whenever nothing is happening.
//   apps  <--T3's protocol-->  Hub  <--connections the machines dial in-->  box (VM)  >  slots (one private T3 per thread)
import { DurableObject } from "cloudflare:workers";
import { sign } from "./auth.js";
import { Boat } from "./boat.js";
import { Fleet } from "./fleet.js";
import { Steps } from "./steps.js";
import { Models } from "./models.js";
import { Admin } from "./admin.js";
import { Link } from "./link.js";
import { Account } from "./account.js";
import { GitHub } from "./github.js";
import { Progress } from "./progress.js";
import { Light } from "./light.js";
import { Repo } from "./repo.js";
import { Pulls } from "./pulls.js";
import { Tools } from "./tools.js";
import { Options } from "./options.js";
import { Net } from "./net.js";
import { Google } from "./google.js";
const PING = '{"_tag":"Ping"}',
  PONG = '{"_tag":"Pong"}',
  PIECE = 1_000_000,
  WATCH_MS = 5_000;
/** What an app asks by itself, just by being open. Never worth starting a machine for. */
const QUIET = {
  "peerLinks.names": () => ({ links: [] }),
  "peerLinks.list": () => ({ links: [] }),
  "server.getProviderRuntimeModeLimits": () => ({ limits: [] }),
  "preview.list": () => ({ sessions: [], serverEpoch: "asleep", revision: 0 }),
  "projects.readFile": (p) =>
    p.allowMissing
      ? {
          relativePath: p.relativePath,
          contents: "",
          byteLength: 0,
          truncated: false,
          exists: false,
        }
      : undefined,
};
const NOT_YET =
  /^(server|provider|cloud|mcpGateway|issueTrackers|issues|scheduledTasks|guestShare|homeWidgets|device|threadHandoff|peerLinks|pullRequests|agentSessions|agentFeedback)\./; // belongs to no thread, so no machine to ask
const FOLLOW = /^subscribe|\.subscribe|^terminal\.(attach|observe)$/; // may be asked again of a new machine
const ONCE = new Set([
  "git.runStackedAction",
  "server.getStorageCleanupReport",
  "server.getDatabaseStorage",
  "orchestration.searchThreadStream",
]); // long answers that must never be asked twice
const APP_LOCAL = new Set([
  "server.reportClientActivity",
  "preview.reportProfiles",
  "server.refreshProviders",
]);

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.secrets = new Map();
    this.boat = new Boat(() => this.secret("boat"));
    this.seq = 0;
    this.sizes = new Map();
    this.calls = new Map();
    for (const m of ["setups", "assetAsks", "used", "httpWait", "facts"]) this[m] = new Map();
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG)); // heartbeats are answered by the platform, so an idle connection does not wake (or bill) this object
    ctx.storage.sql.exec(`
      create table if not exists kv(k text primary key, v text);
      create table if not exists projects(id text primary key, title text, repo text, row text);
      create table if not exists threads(id text primary key, slot text not null, project text, place text not null default 'active', row text);
      create table if not exists history(thread text, n integer, data text, primary key(thread, n));
      create table if not exists tail(thread text, seq integer, data text, bytes integer, primary key(thread, seq));
      create table if not exists inbox(id text primary key, at integer, thread text, slot text, tag text, payload text, message text, ws text, req text, state text);
      create table if not exists slots(name text primary key, epoch integer, box text, state text, at integer, quiet integer, project text, spare integer default 0, role text, story text, seen integer, calls integer, sent integer, brief text, tries integer default 0, why text, busy integer default 0, hold integer, closed integer, big integer default 0, version text);
      create table if not exists boxes(name text primary key, boat text, type text, state text, at integer, key text, load text, boot text, seen integer, ttl integer, role text, born integer, closed integer, version text);
      create table if not exists steps(id text primary key, thread text, slot text, epoch integer, agent text, tool text, kind text, input text, sig text, cwd text, state text, at integer, ended integer, exit integer, out text, bytes integer, late integer, held integer);
      create index if not exists steps_slot on steps(slot, at); create index if not exists steps_thread on steps(thread, at); create index if not exists inbox_open on inbox(slot, state);
      create table if not exists uptime(box text, type text, up integer, down integer, how text, paid real);
      create table if not exists subs(ws text, req text, frame text, thread text, once integer default 0, primary key(ws, req));
      create table if not exists files(id text, n integer, mime text, name text, at integer, data blob, primary key(id, n));
      create table if not exists held(ws text, req text, frame text, slot text, root text, at integer, primary key(ws, req));
      create table if not exists copy(slot text, n integer, seq integer, at integer, data text, primary key(slot, n));
      create table if not exists log(at integer, kind text, info text);`);
    if (!this.q("select 1 from pragma_table_info('uptime') where name='paid'").length)
      this.q("alter table uptime add column paid real");
    if (!this.q("select 1 from pragma_table_info('slots') where name='busy'").length)
      this.q("alter table slots add column busy integer default 0");
    if (!this.q("select 1 from pragma_table_info('slots') where name='hold'").length) {
      this.q("alter table slots add column hold integer");
      this.q("update slots set busy=0 where busy=2");
    }
    if (!this.q("select 1 from pragma_table_info('boxes') where name='born'").length)
      this.q("alter table boxes add column born integer");
    if (!this.q("select 1 from pragma_table_info('slots') where name='tries'").length) {
      this.q("alter table slots add column tries integer default 0");
      this.q("alter table slots add column why text");
    }
    for (const t of ["boxes", "slots"])
      if (!this.q(`select 1 from pragma_table_info('${t}') where name='closed'`).length)
        this.q(`alter table ${t} add column closed integer`);
    if (!this.q("select 1 from pragma_table_info('subs') where name='once'").length)
      this.q("alter table subs add column once integer default 0");
    if (!this.q("select 1 from pragma_table_info('slots') where name='big'").length)
      this.q("alter table slots add column big integer default 0");
    for (const t of ["slots", "boxes"])
      if (!this.q(`select 1 from pragma_table_info('${t}') where name='version'`).length)
        this.q(`alter table ${t} add column version text`);
    // A connection that is gone without ever having been closed means we were gone, not they. Their silence starts counting now.
    for (const [t, tag] of [
      ["boxes", "box"],
      ["slots", "slot"],
    ])
      for (const { name } of this.q(
        `select name from ${t} where state in('up','draining') and coalesce(closed,0)=0`,
      ))
        if (!this.ctx.getWebSockets(`${tag}:${name}`).length)
          this.q(`update ${t} set seen=?, closed=1 where name=?`, Date.now(), name);
  }
  q(s, ...a) {
    return this.ctx.storage.sql.exec(s, ...a).toArray();
  }
  get(k) {
    const r = this.q("select v from kv where k=?", k)[0];
    return r && JSON.parse(r.v);
  }
  set(k, v) {
    this.q("insert or replace into kv values(?,?)", k, JSON.stringify(v));
  }
  log(kind, info = "") {
    this.q(
      "insert into log values(?,?,?)",
      Date.now(),
      kind,
      typeof info === "string" ? info : JSON.stringify(info),
    );
  }
  next() {
    return (this.seq = Math.max(this.seq + 1, Date.now()));
  }
  soon(ms) {
    return this.ctx.storage.getAlarm().then((t) => {
      const at = Date.now() + ms;
      if (t === null || t > at) return this.ctx.storage.setAlarm(at);
    });
  }

  // ---------- connections ----------
  async fetch(req) {
    const url = new URL(req.url),
      p = url.pathname,
      who = req.headers.get("x-who") ?? "";
    if (p.startsWith("/model/")) {
      const [slot, epoch] = who.split("~");
      return this.model(req, slot, Number(epoch));
    }
    if (p.startsWith("/api/assets/") || p.startsWith("/api/attachments/upload/cloud."))
      return this.fileRequest(req, url);
    if (p.startsWith("/mcp") || p.startsWith("/oauth/mcp") || p.startsWith("/api/"))
      return this.linkRequest(req, url);
    const [a, b] = Object.values(new WebSocketPair()),
      id = crypto.randomUUID(),
      at = Date.now(),
      done = (h = { "sec-websocket-protocol": "t3cloud" }) =>
        new Response(null, { status: 101, webSocket: a, headers: h });
    if (p === "/slot") {
      const [name, e] = who.split("~"),
        epoch = Number(e),
        s = this.slot(name);
      if (
        !s ||
        s.epoch !== epoch ||
        !s.box ||
        !["starting", "up", "dozing", "stopping"].includes(s.state)
      ) {
        // also when its machine was written off a moment ago: work may already be moving elsewhere
        this.ctx.acceptWebSocket(b, [`old:${name}`]);
        b.serializeAttachment({ slot: name, epoch, at, old: true });
        b.send(JSON.stringify({ k: "replaced", epoch: s?.epoch ?? null, box: s?.box ?? null }));
        this.log("told a slot it was replaced", { slot: name, had: epoch, now: s?.epoch ?? null });
        return done();
      }
      if (this.box(s.box)?.state === "asleep") return new Response(null, { status: 503 }); // being switched off; it may come back once woken
      for (const old of this.ctx.getWebSockets(`slot:${name}`))
        if (old.deserializeAttachment().epoch === epoch) old.close(4000, "newer connection");
      this.ctx.acceptWebSocket(b, [`slot:${name}`]);
      b.serializeAttachment({ slot: name, epoch, at });
      this.q("update slots set closed=0 where name=?", name);
      b.send('{"k":"welcome"}');
      return done();
    }
    if (p === "/box") {
      const bx = this.box(who);
      if (bx?.state === "asleep") return new Response(null, { status: 503 });
      this.ctx.acceptWebSocket(b, [`box:${who}`]);
      b.serializeAttachment({ box: who, at });
      this.q("update boxes set closed=0 where name=?", who);
      if (!bx || ["retired", "gone"].includes(bx.state)) {
        b.send('{"k":"replaced"}');
        this.log("told a box it was replaced", who);
        return done();
      }
      for (const old of this.ctx.getWebSockets(`box:${who}`))
        if (old !== b) old.close(4000, "newer connection");
      return done();
    }
    if (p === "/relay") {
      for (const old of this.ctx.getWebSockets("relay")) old.close(4000, "newer connection");
      this.ctx.acceptWebSocket(b, ["relay"]);
      b.serializeAttachment({ relay: true, at });
      this.set("relay", { on: true });
      this.log("model relay connected");
      return done();
    }
    if (p === "/ssh") {
      // the caller's end of an SSH connection; the machine's end goes through its own dialled-in socket
      const box = url.searchParams.get("box"),
        w = this.boxSocket(box);
      if (!w) return new Response("that machine is not running", { status: 409 });
      const c = id.slice(0, 8);
      this.ctx.acceptWebSocket(b, [`ssh:${c}`]);
      b.serializeAttachment({ ssh: c, box });
      w.send(frame(c, new Uint8Array([0])));
      this.log("ssh opened", box);
      return done({});
    }
    this.ctx.acceptWebSocket(b, ["client", `ws:${id}`]);
    b.serializeAttachment({ ws: id });
    return done({});
  }
  async webSocketMessage(ws, m) {
    const who = ws.deserializeAttachment();
    try {
      if (typeof m !== "string") {
        if (who.ssh) this.boxSocket(who.box)?.send(frame(who.ssh, new Uint8Array(m)));
        else if (who.box) {
          const b = new Uint8Array(m),
            id = new TextDecoder().decode(b.subarray(0, 8)),
            c = this.ctx.getWebSockets(`ssh:${id}`)[0];
          if (b.length === 8) c?.close(1000, "closed");
          else c?.send(b.slice(8));
        }
        return;
      }
      for (const f of [JSON.parse(m)].flat()) {
        if (who.slot) await this.fromSlot(who, f, ws);
        else if (who.box) await this.fromBox(who.box, f, ws);
        else if (who.relay) this.fromRelay(f);
        else if (who.ws)
          try {
            await this.fromClient(ws, who.ws, f);
          } catch (e) {
            if (f._tag === "Request")
              this.fail(
                who.ws,
                JSON.stringify(f.id),
                "Something went wrong in T3 Cloud. Please try again.",
              );
            throw e;
          }
      }
    } catch (e) {
      this.log("error", String(e?.stack ?? e).slice(0, 600));
    }
  }
  webSocketClose(ws, code) {
    const who = ws.deserializeAttachment();
    if (who.slot) {
      if (who.old) return;
      this.q(
        "update slots set seen=?, closed=1 where name=? and epoch=?",
        this.heard(ws),
        who.slot,
        who.epoch,
      );
      this.lostHttp(who.slot);
      if (code !== 4000) {
        this.log("slot socket closed", `${who.slot} ${code}`);
        if (this.unfinished(who.slot)) this.soon(400);
      }
      return;
    }
    if (who.box && !who.ssh) {
      this.q("update boxes set seen=?, closed=1 where name=?", this.heard(ws), who.box);
      if (code !== 4000) {
        this.log("box socket closed", `${who.box} ${code}`);
        this.soon(400);
      }
      return;
    }
    if (who.ssh) return void this.boxSocket(who.box)?.send(frame(who.ssh, new Uint8Array()));
    if (who.relay) {
      if (code !== 4000) this.set("relay", { on: false, lost: Date.now() });
      return this.log("model relay closed", String(code));
    }
    for (const { slot } of this.q(
      "select distinct t.slot from subs s join threads t on t.id=s.thread where s.ws=?",
      who.ws,
    ))
      this.slotSocket(slot)?.send(JSON.stringify({ k: "bye", c: who.ws }));
    this.q("delete from subs where ws=?", who.ws);
    this.q("delete from held where ws=?", who.ws);
  }
  webSocketError(ws) {
    this.webSocketClose(ws, 1006);
  }

  // ---------- apps ----------
  sendTo(wsId, o) {
    const w = this.ctx.getWebSockets(`ws:${wsId}`)[0];
    if (w?.readyState === 1) w.send(JSON.stringify(o));
    return !!w;
  }
  chunk(ws, req, values) {
    return this.sendTo(ws, { _tag: "Chunk", requestId: JSON.parse(req), values });
  }
  exit(ws, req, value = null) {
    return this.sendTo(ws, {
      _tag: "Exit",
      requestId: JSON.parse(req),
      exit: { _tag: "Success", value },
    });
  }
  fail(ws, req, why) {
    return this.sendTo(ws, {
      _tag: "Exit",
      requestId: JSON.parse(req),
      exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: why }] },
    });
  }
  shell(value) {
    for (const s of this.q("select ws, req from subs where thread='shell'"))
      this.chunk(s.ws, s.req, [value]);
  }
  descriptor() {
    const base = this.get("config")?.environment ?? {
        serverVersion: "0.1.18",
        orchestrationProtocolVersion: 2,
        capabilities: {},
      },
      { wsAckWindow, ...capabilities } = base.capabilities;
    return {
      ...base,
      environmentId: this.env.ENVIRONMENT_ID,
      label: "Cloud",
      platform: { os: "linux", arch: "x64", machine: "cloud" },
      capabilities: {
        ...capabilities,
        cloudThreads: true,
        repositoryList: true,
        mcpModeLimitHeader: true,
        linkFence: true,
        linkThreadStream: false,
      },
    };
  }
  /** Apps see only agents and models this gateway can really run. */
  config() {
    const c0 = this.get("config") ?? {},
      own = this.get("provider:antigravity"),
      c = {
        ...c0,
        providers: (c0.providers ?? []).map((p) =>
          p.instanceId === "antigravity" && own ? own : p,
        ),
      },
      may =
        this.get("models") ??
        (this.option("models") === "keys" ? null : ["claude-haiku-5-5", "gpt-6-luna", "showcase"]),
      able = (c.providers ?? []).filter((p) => this.canThink(p.instanceId)),
      shown = able.some((p) => p.instanceId !== "replay") ? able : (c.providers ?? []);
    return {
      ...c,
      serverTime: new Date().toISOString(),
      settings: {
        ...this.settings(),
        defaultModelSelection: this.settings().defaultModelSelection ?? this.firstModel(),
      },
      newProjectsRoot: "/cloud",
      scratchWorkspaceRoot: "/cloud/.no-project",
      availableEditors: [],
      remoteOpenTargets: [],
      hostname: "Cloud",
      environment: this.descriptor(),
      providers: shown
        .map((p) => ({
          ...p,
          models: (p.models ?? []).filter(
            (m) => !may || p.instanceId === "antigravity" || may.includes(m.slug),
          ),
        }))
        .filter((p) => p.models.length || p.instanceId === "antigravity")
        .sort((a, b) => (b.instanceId === "claudeAgent") - (a.instanceId === "claudeAgent")),
    };
  }
  /** What a new thread uses until the user picks something: said everywhere, so no screen shows a model it is not going to use. */
  firstModel() {
    return this.get("model") ?? { instanceId: "claudeAgent", model: "claude-haiku-5-5" };
  }
  projects() {
    return this.q("select row from projects").map((r) => {
      const row = JSON.parse(r.row);
      return {
        deletedAt: null,
        ...row,
        defaultModelSelection: row.defaultModelSelection ?? this.firstModel(),
      };
    });
  }
  async addProject({ id, title, repo, root }) {
    const now = new Date().toISOString(),
      m = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?$/.exec(repo ?? ""),
      host = /(?:@|\/\/)([^/:]+)/.exec(repo ?? "")?.[1];
    const row = {
      id,
      title,
      hasCustomTitle: false,
      workspaceRoot: root ?? `/cloud/${title.replace(/[^\w.-]+/g, "-")}`,
      repositoryIdentity: m
        ? {
            canonicalKey: `${host}/${m[1]}/${m[2]}`.toLowerCase(),
            locator: { source: "git-remote", remoteName: "origin", remoteUrl: repo },
            displayName: `${m[1]}/${m[2]}`,
            ...(host === "github.com" ? { provider: "github" } : {}),
            owner: m[1],
            name: m[2],
          }
        : null,
      defaultModelSelection: null,
      defaultThreadEnvMode: null,
      autoPull: false,
      faviconPath: null,
      projectIcon: null,
      scripts: [],
      trackedFolders: [],
      pinnedAt: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    this.q("insert or replace into projects values(?,?,?,?)", id, title, repo, JSON.stringify(row));
    this.shell({ kind: "project.updated", sequence: this.next(), project: row });
    return row;
  }
  rows(place) {
    return this.q("select row from threads where place=? and row is not null", place).map((r) =>
      JSON.parse(r.row),
    );
  }
  size(thread) {
    let z = this.sizes.get(thread);
    if (!z) {
      z = {
        tail: this.q("select sum(bytes) b from tail where thread=?", thread)[0].b ?? 0,
        history: this.q("select sum(length(data)) b from history where thread=?", thread)[0].b ?? 0,
      };
      this.sizes.set(thread, z);
    }
    return z;
  }
  copy(slot) {
    const p = this.q("select * from copy where slot=? order by n", slot);
    return p.length ? { seq: p[0].seq, at: p[0].at, data: p.map((x) => x.data).join("") } : null;
  }
  history(thread) {
    const parts = this.q("select data from history where thread=? order by n", thread);
    if (!parts.length) return null;
    return [
      JSON.parse(parts.map((p) => p.data).join("")),
      { kind: "synchronized" },
      ...this.q("select data from tail where thread=? order by seq", thread).flatMap((r) =>
        JSON.parse(r.data),
      ),
    ];
  }
  async fromClient(socket, ws, f) {
    if (f._tag === "Ping") return socket.send(PONG);
    if (f._tag !== "Request") {
      const sub = this.q(
        "select thread, frame from subs where ws=? and req=?",
        ws,
        JSON.stringify(f.requestId),
      )[0];
      if (!sub)
        return void (
          f._tag === "Interrupt" &&
          this.q("delete from held where ws=? and req=?", ws, JSON.stringify(f.requestId))
        );
      if (f._tag === "Interrupt")
        this.q("delete from subs where ws=? and req=?", ws, JSON.stringify(f.requestId));
      if (sub.frame) this.toSlot(sub.thread, ws, f);
      return;
    }
    const { tag, payload: p } = f,
      id = JSON.stringify(f.id),
      at = p?.threadId && this.q("select slot from threads where id=?", p.threadId)[0]?.slot;
    if (tag === "server.probe") return this.exit(ws, id, {});
    if (tag === "server.refreshProviders")
      return this.exit(ws, id, { providers: this.config().providers });
    if (APP_LOCAL.has(tag)) return this.exit(ws, id);
    if (tag === "subscribeWorktreeSetup") return this.watchSetup(ws, id, p);
    if (tag === "server.getConfig") return this.exit(ws, id, this.config());
    if (tag === "server.getSettings") return this.exit(ws, id, this.settings());
    if (tag === "server.updateSettings") return this.exit(ws, id, await this.saveSettings(p));
    if (tag === "worktreeSetup.cancel")
      return this.exit(ws, id, { cancelled: this.cancelStart(p.threadId) });
    if (
      /^sourceControl\.|^server\.discoverSourceControl$|^projects\.(createNew|mutate|ensureScratch)$|^attachments\./.test(
        tag,
      )
    ) {
      try {
        if (tag === "attachments.createUploadUrl")
          return this.exit(ws, id, await this.fileUpload(p));
        if (tag === "attachments.delete") {
          this.q("delete from files where id=?", p.attachmentId);
          return this.exit(ws, id);
        }
        const v = (await this.sourceControl(tag, p)) ?? (await this.projectEdit(tag, p));
        if (v !== undefined) return this.exit(ws, id, v);
      } catch (e) {
        this.log("not done", { tag, why: String(e.message).slice(0, 200) });
        return e.typed
          ? this.sendTo(ws, {
              _tag: "Exit",
              requestId: f.id,
              exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: e.typed }] },
            })
          : this.fail(ws, id, e.message);
      }
    }
    if (/^provider\.auth\./.test(tag) && p?.instanceId === "antigravity" && this.googleMode())
      return this.googleAuth(socket, ws, id, f);
    if (tag === "assets.createUrl") {
      const u = await this.assetUrl(p);
      if (u) return this.exit(ws, id, u);
      if (p.resource?._tag === "attachment")
        (this.assetAsks ??= new Map()).set(`${ws} ${id}`, p.resource.attachmentId);
    }
    if (p?.type === "thread.delete" && !at) return this.exit(ws, id, { sequence: this.next() }); // already gone
    if (tag === "orchestration.dispatchCommand" && at && this.lightEdit(ws, id, p, at)) return;
    if (tag === "subscribeServerConfig")
      this.q("insert or replace into subs(ws,req,thread) values(?,?,'config')", ws, id);
    if (tag === "subscribeServerConfig")
      return this.chunk(ws, id, [{ version: 1, type: "snapshot", config: this.config() }]);
    if (tag === "subscribeServerLifecycle") {
      const environment = this.descriptor();
      return this.chunk(ws, id, [
        {
          version: 1,
          sequence: 1,
          type: "welcome",
          payload: { environment, cwd: "/", projectName: "Cloud" },
        },
        {
          version: 1,
          sequence: 2,
          type: "ready",
          payload: { at: new Date().toISOString(), environment },
        },
      ]);
    }
    if (tag === "subscribeProjectClones") return this.chunk(ws, id, [[]]);
    if (tag === "projectClone.start") {
      const repo = p.remoteUrl ?? `https://github.com/${p.repository}.git`,
        row = await this.addProject({
          id: p.projectId,
          title: p.title,
          repo,
          root: this.freeRoot(p.title),
        });
      this.ctx.waitUntil(this.headStart(p.projectId));
      return this.exit(ws, id, {
        projectId: p.projectId,
        cwd: row.workspaceRoot,
        remoteUrl: repo,
        repository: null,
      });
    } // nothing is cloned until a thread needs it
    if (tag === "scheduledTasks.subscribe")
      return this.chunk(ws, id, [{ tasks: [], timeZone: "UTC" }]);
    if (tag === "orchestration.getArchivedShellSnapshot")
      return this.exit(ws, id, {
        schemaVersion: 2,
        snapshotSequence: this.next(),
        projects: this.projects(),
        threads: this.rows("archive"),
      });
    if (tag === "orchestration.subscribeShell") {
      this.q("insert or replace into subs(ws,req,thread) values(?,?,'shell')", ws, id);
      return this.chunk(ws, id, [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: this.next(),
            threads: this.rows("active"),
            archivedThreads: this.rows("archive"),
            projects: this.projects(),
          },
        },
        { kind: "synchronized" },
      ]);
    }
    if (tag === "orchestration.subscribeThread") {
      if (!at)
        return this.sendTo(ws, {
          _tag: "Exit",
          requestId: f.id,
          exit: {
            _tag: "Failure",
            cause: [
              {
                _tag: "Fail",
                error: {
                  _tag: "OrchestrationV2GetThreadProjectionError",
                  threadId: p.threadId,
                  message: "It was deleted, or it belongs to another account.",
                },
              },
            ],
          },
        });
      this.q("insert or replace into subs(ws,req,thread) values(?,?,?)", ws, id, p.threadId);
      const h = this.history(p.threadId);
      if (h) this.chunk(ws, id, h);
      const s = socket.deserializeAttachment();
      socket.serializeAttachment({ ...s, focus: p.threadId });
      return this.attach(at);
    }
    if (p?.type === "thread.visit") {
      const r = this.q("select row from threads where id=?", p.threadId)[0];
      if (r?.row)
        this.q(
          "update threads set row=? where id=?",
          JSON.stringify({ ...JSON.parse(r.row), lastVisitedAt: p.visitedAt }),
          p.threadId,
        );
      return this.exit(ws, id, { sequence: this.next() });
    }
    if (
      tag === "orchestration.launchThread" ||
      p?.type === "thread.create" ||
      (tag === "orchestration.dispatchCommand" && at)
    )
      return this.accept(ws, id, tag, p, at);
    // Everything else (files, terminals, git) needs a machine: the one behind the thread asked about, or one that has this project.
    if (tag === "assets.createUrl" && p.resource?._tag === "project-favicon")
      return this.sendTo(ws, {
        _tag: "Exit",
        requestId: f.id,
        exit: {
          _tag: "Failure",
          cause: [
            {
              _tag: "Fail",
              error: { _tag: "AssetWorkspaceContextNotFoundError", resource: p.resource },
            },
          ],
        },
      });
    if (tag === "workspace.taskFolder") return this.exit(ws, id, { taskFolder: null }); // one checkout per cloud thread, never a folder of several
    if (/^pullRequests\./.test(tag) && (await this.pulls(ws, id, f, tag, p))) return;
    if (tag === "orchestration.searchThreads") return this.exit(ws, id, this.searchThreads(p));
    if (tag === "vcs.removeWorktree") return this.exit(ws, id); // a cloud thread's checkout goes with the thread
    const place = p?.threadId ? null : this.whose(p?.cwd);
    if (place && place.thread === undefined) {
      const v = await this.bare(tag, p, place.project).catch((e) => {
        this.log("github", String(e.message));
      });
      if (v?.chunk) return this.chunk(ws, id, [v.chunk]);
      if (v) return this.exit(ws, id, v.value);
    }
    const t = this.threadFor(p, socket.deserializeAttachment().focus),
      follow = FOLLOW.test(tag);
    if (t && (follow || ONCE.has(tag)))
      this.q(
        "insert or replace into subs(ws,req,frame,thread,once) values(?,?,?,?,?)",
        ws,
        id,
        JSON.stringify(f),
        t.id,
        follow ? 0 : 1,
      );
    if (t && this.toSlot(t.id, ws, f))
      return QUIET[tag] || /^subscribe/.test(tag) ? undefined : this.inUse(t.slot);
    const quiet = QUIET[tag]?.(p ?? {});
    if (quiet) return this.exit(ws, id, quiet);
    if (/^subscribe|\.subscribe/.test(tag)) return; // it starts by itself once a machine is up
    if (tag === "vcs.listRefs" && !t) return this.exit(ws, id, await this.branches(p.cwd, p.query));
    if (!t || NOT_YET.test(tag)) return this.fail(ws, id, "T3 Cloud can't do this yet.");
    this.q(
      "insert or replace into held values(?,?,?,?,?,?)",
      ws,
      id,
      JSON.stringify(f),
      t.slot,
      this.rootOf(t.slot),
      Date.now(),
    );
    this.q(
      "update slots set quiet=?, hold=? where name=?",
      Date.now(),
      Date.now() + 70_000,
      t.slot,
    );
    this.log("woken for", { slot: t.slot, tag });
    if (!this.connected("boat")) {
      this.q("delete from held where ws=? and req=?", ws, id);
      return this.fail(ws, id, "Connect your Boat account in T3 Cloud's settings first.");
    }
    this.waitStart(t.slot, { work: false });
    this.soon(WATCH_MS);
    return this.ensureSlot(t.slot);
  }
  /** The thread a request is about: the one it names, else the one on screen, else the latest one in the project whose folder it names. */
  threadFor(p, focus) {
    const byId = (id) =>
        id && this.q("select id, slot, project from threads where id=? and row is not null", id)[0],
      named = byId(p?.threadId ?? p?.sourceThreadId);
    if (named) return named;
    const w = this.whose(p?.cwd ?? p?.workspaceRoot ?? p?.path),
      pr = w?.project,
      seen = byId(focus);
    if (w?.thread) return w.thread;
    return !pr || seen?.project === pr.id
      ? seen
      : this.q(
          "select t.id, t.slot, t.project from threads t join slots s on s.name=t.slot where t.project=? and t.row is not null order by (s.state='up') desc, s.at desc limit 1",
          pr.id,
        )[0];
  }
  rootOf(slot) {
    const r = this.q(
      "select p.row from slots s join projects p on p.id=s.project where s.name=?",
      slot,
    )[0];
    return r ? JSON.parse(r.row).workspaceRoot : null;
  }
  /** Someone is using this machine right now, so it does not doze off under them. */
  inUse(slot) {
    const now = Date.now();
    this.used ??= new Map();
    if (now - (this.used.get(slot) ?? 0) < 8000) return;
    this.used.set(slot, now);
    this.q("update slots set quiet=? where name=? and quiet is not null", now, slot);
  }
  toSlot(thread, ws, f) {
    const slot =
        thread === "google"
          ? this.get("googleSlot")
          : this.q("select slot from threads where id=?", thread)[0]?.slot,
      s = slot && this.slotSocket(slot);
    if (!s || !s.deserializeAttachment().ready) return false;
    s.send(JSON.stringify({ k: "rpc", c: ws, f, root: this.rootOf(slot) }));
    return true;
  }
  attach(slot) {
    const s = this.slotSocket(slot);
    if (!s?.deserializeAttachment().ready) return;
    const root = this.rootOf(slot),
      waiting = this.q("select * from held where slot=? order by at", slot);
    for (const x of this.q(
      "select s.* from subs s join threads t on t.id=s.thread where t.slot=? and s.frame is not null and coalesce(s.once,0)=0",
      slot,
    ))
      s.send(JSON.stringify({ k: "rpc", c: x.ws, f: JSON.parse(x.frame), root }));
    for (const x of waiting) {
      s.send(
        JSON.stringify({
          k: "rpc",
          c: x.ws,
          f: JSON.parse(x.frame),
          root,
          ...(x.frame.includes('"pullRequests.')
            ? {
                project: this.q(
                  "select p.id, p.title, p.repo from slots s join projects p on p.id=s.project where s.name=?",
                  slot,
                )[0],
              }
            : {}),
        }),
      );
      this.q("delete from held where ws=? and req=?", x.ws, x.req);
    }
    if (waiting.length)
      this.q(
        "update slots set quiet=?, hold=? where name=?",
        Date.now(),
        Date.now() + 15_000,
        slot,
      );
  }

  // ---------- work ----------
  /** Written down before anything else happens. From here the message cannot be lost, whoever dies next. */
  accept(ws, req, tag, p, slot) {
    if (!this.connected("boat"))
      return this.fail(ws, req, "Connect your Boat account in T3 Cloud's settings first.");
    const launch = tag === "orchestration.launchThread";
    if (launch) {
      p.threadId ??= crypto.randomUUID();
      const w = p.workspaceStrategy ?? {},
        ref = (w.baseRef ?? w.branch ?? "").replace(/^origin\//, "");
      p.workspaceStrategy = { type: "root", ...(ref ? { branch: ref } : {}) };
    } // every cloud thread already has a checkout of its own
    if (this.q("select 1 from inbox where id=?", p.commandId).length)
      this.q("update inbox set ws=?, req=? where id=?", ws, req, p.commandId);
    else {
      slot ??=
        this.takeSpare(p.projectId ?? null, p.modelSelection?.instanceId) ??
        this.newSlot(`t-${p.threadId.slice(0, 13)}`, { project: p.projectId ?? null });
      this.q(
        "insert or ignore into threads(id, slot, project) values(?,?,?)",
        p.threadId,
        slot,
        p.projectId ?? null,
      );
      this.q(
        "insert into inbox values(?,?,?,?,?,?,?,?,?,'new')",
        p.commandId,
        this.next(),
        p.threadId,
        slot,
        tag,
        JSON.stringify(p),
        p.messageId ?? p.initialMessage?.messageId ?? null,
        ws,
        req,
      );
      this.log("accepted", `${p.type ?? tag} ${slot}`);
      if (launch) this.newThread(p, slot);
      if (p.type === "message.dispatch")
        this.q("update steps set held=-1 where thread=? and state='unknown'", p.threadId); // the user has seen where things stand and spoken: their word releases a held step
    }
    slot ??= this.q("select slot from inbox where id=?", p.commandId)[0].slot;
    this.q("update slots set quiet=null where name=?", slot);
    const awake = this.slotSocket(slot)?.deserializeAttachment().ready;
    if (launch || !awake) {
      if (launch) this.takeOver(slot);
      this.waitStart(slot, { work: true, copyRepo: launch });
      if (awake) this.step(slot, "machine", "done", "Using a machine that is already running");
    }
    this.flush(slot);
    this.soon(WATCH_MS);
    return this.ensureSlot(slot);
  }
  /** Stop, pressed while a new thread is still waiting for its machine. */
  cancelStart(thread) {
    const [i] = this.q(
      "select * from inbox where thread=? and tag='orchestration.launchThread' and state='new'",
      thread,
    );
    if (!i || !this.get(`draft:${thread}`)) return false;
    this.waitEnd(i.slot, "Stopped.");
    this.fail(i.ws, i.req, "Stopped before it started.");
    this.dropDraft(thread, i.slot);
    return true;
  }
  async branches(cwd, query) {
    const none = {
        refs: [],
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor: null,
        totalCount: 0,
      },
      pr = this.q("select id, repo from projects").find((x) => {
        const r = this.projectRow(x.id).workspaceRoot;
        return cwd === r || cwd?.startsWith(`${r}/`);
      }),
      name = /github\.com[/:](.+?)(?:\.git)?$/.exec(pr?.repo ?? "")?.[1];
    if (!name) return { ...none, isRepo: !!pr?.repo, hasPrimaryRemote: !!pr?.repo };
    const [b, r] = await Promise.all([
        this.gh(`/repos/${name}/branches?per_page=100`),
        this.gh(`/repos/${name}`),
      ])
        .then((x) => Promise.all(x.map((y) => (y.ok ? y.json() : null))))
        .catch(() => [null, null]),
      list = (b ?? []).filter((x) => !query || x.name.toLowerCase().includes(query.toLowerCase()));
    return {
      ...none,
      isAtRepositoryRoot: true,
      refs: list
        .map((x) => ({
          name: x.name,
          isRemote: false,
          current: x.name === r?.default_branch,
          isDefault: x.name === r?.default_branch,
          worktreePath: null,
        }))
        .sort((x, y) => y.isDefault - x.isDefault),
      totalCount: list.length,
    };
  }
  /** T3 ignores a commandId it has already seen, so sending twice is safe and losing one is not. */
  flush(slot) {
    const s = this.slotSocket(slot);
    if (!s?.deserializeAttachment().ready) return;
    for (const m of this.q(
      "select i.*, t.project from inbox i left join threads t on t.id=i.thread where i.slot=? and i.state in('new','later') order by i.at",
      slot,
    )) {
      const [pr] = this.q("select id, title, repo from projects where id=?", m.project ?? "");
      const payload = JSON.parse(m.payload);
      this.sendFiles(s, payload);
      s.send(
        JSON.stringify({
          k: "do",
          id: m.id,
          tag: m.tag,
          payload,
          project: pr ?? null,
          ref:
            m.tag === "orchestration.launchThread"
              ? (payload.workspaceStrategy?.branch ?? null)
              : null,
        }),
      );
      this.q(
        "update inbox set state=case when state='later' then 'sent later' else 'sent' end where id=?",
        m.id,
      );
      this.log("sent to slot", m.id);
    }
  }
  async fromSlot(who, m, ws) {
    const name = who.slot,
      now = Date.now();
    if (who.old || this.slot(name)?.epoch !== who.epoch)
      return m.k === "late" ? this.onLate(name, m) : undefined; // a replaced run may only report how its last steps ended
    if (m.k === "ready") {
      ws.serializeAttachment({ ...who, at: now, ready: true });
      const was = this.slot(name);
      this.q(
        "update slots set state='up', tries=0, why=null, at=?, version=? where name=?",
        now,
        m.version ?? null,
        name,
      );
      this.log("slot ready", { slot: name, box: was.box, lease: was.epoch, ...m.t });
      if (was.role === "builder") return;
      if (m.spare) this.q("update slots set quiet=? where name=?", now, name);
      this.q("update inbox set state='later' where slot=? and state='sent later'", name);
      if (
        !this.q(
          "select 1 from inbox where slot=? and state in('new','sent','running') limit 1",
          name,
        ).length
      )
        this.waitEnd(name);
      else this.step(name, "agent", "running", `Handing over to ${this.agentName(name)}`);
      this.q("update inbox set state='new' where slot=? and state in('sent','running')", name);
      this.flush(name);
      this.attach(name);
      for (const [id, w] of this.waitingHttp ?? []) if (w.slot === name) w.go();
      return this.soon(WATCH_MS);
    }
    if (m.k === "boot") {
      // a slot with a folder asks whether we hold something newer. Its folder counts only if it is from the run just before this one.
      const c = this.copy(name),
        s = this.slot(name),
        mine = m.have >= 0 && m.epoch >= s.epoch - 1,
        use = c && (!mine || c.seq > m.have),
        story = JSON.parse(s.story ?? "null");
      this.log("boot", {
        slot: name,
        have: m.have,
        folderLease: m.epoch,
        held: c?.seq ?? null,
        restored: !!use,
      });
      const [i] = this.q(
          "select payload from inbox where slot=? and message is not null and state<>'done' order by at limit 1",
          name,
        ),
        p = i && JSON.parse(i.payload);
      if (use) this.step(name, "restore", "running", "Bringing back your files and conversation");
      else this.step(name, "restore", "done", "Your files are already here");
      return ws.send(
        JSON.stringify({
          k: "start",
          thread:
            this.q("select id from threads where slot=? order by rowid limit 1", name)[0]?.id ??
            null,
          ...(use ? { seq: c.seq, data: c.data } : {}),
          ...(story
            ? {
                story: {
                  ...story,
                  copyAt: use ? c.at : story.lostAt,
                  request: p?.text ?? p?.initialMessage?.text ?? null,
                },
                steps: this.stepsToTell(name),
              }
            : {}),
        }),
      );
    }
    if (m.k === "at") {
      // how far a starting slot is, for whoever is waiting
      const repo = this.slotRepoName(name);
      if (m.v === "restored") this.step(name, "restore", "done", "Your files are back");
      if (m.v === "clone")
        this.step(name, "checkout", "running", `Copying ${repo ?? "the project"}`, m.percent);
      if (m.v === "cloned") this.step(name, "checkout", "done", `Copied ${repo ?? "the project"}`);
      return;
    }
    if (m.k === "step") {
      const r = this.onStep(name, who.epoch, m);
      return r && ws.send(JSON.stringify(r));
    }
    if (m.k === "step.done") return this.onStepDone(m);
    if (m.k === "out") return this.onOut(m);
    if (m.k === "brief") {
      for (const id of m.again ?? [])
        this.q("update steps set held=-1 where id=? and slot=? and state='unknown'", id, name);
      this.q("update slots set brief=? where name=?", m.text, name);
      return this.log("agent was told", {
        slot: name,
        done: m.done,
        unsure: m.unsure,
        lost: m.lost,
      });
    }
    if (m.k === "copy") {
      this.q("delete from copy where slot=?", name);
      for (let i = 0; i * PIECE < m.data.length; i++)
        this.q(
          "insert into copy values(?,?,?,?,?)",
          name,
          i,
          m.seq,
          m.at,
          m.data.slice(i * PIECE, (i + 1) * PIECE),
        );
      this.q("update slots set big=? where name=?", m.big ?? 0, name);
      return this.log("copy", {
        slot: name,
        why: m.why,
        seq: m.seq,
        kb: Math.round((m.data.length * 0.75) / 1024),
        ms: m.ms,
      });
    }
    if (m.k === "config") return (this.set("config", m.v), this.ctx.waitUntil(this.builderDone()));
    if (m.k === "provider") return this.fromGoogle(name, m);
    if (m.k === "http") {
      this.httpWait?.get(m.id)?.(m);
      return;
    }
    if (m.k === "rpc") {
      const url = m.f._tag === "Exit" && m.f.exit?.value?.relativeUrl;
      if (typeof url === "string" && url.startsWith("/api/assets/")) {
        const [, token, file] = /^\/api\/assets\/([^/]+)\/(.+)$/.exec(url) ?? [];
        if (token) {
          m.f.exit.value.relativeUrl = `/api/assets/${this.ctx.id.name}.${name}.${token}/${file}`;
          const k = `${m.c} ${JSON.stringify(m.f.requestId)}`,
            a = this.assetAsks?.get(k);
          if (a) {
            this.assetAsks.delete(k);
            this.set(`asset:${token.slice(-40)}`, a);
          }
        }
      }
      if (m.f._tag === "Exit")
        this.q("delete from subs where ws=? and req=?", m.c, JSON.stringify(m.f.requestId));
      return void this.sendTo(m.c, m.f);
    }
    if (m.k === "removed") return this.dropFamily(name, m.thread);
    if (m.k === "shell") {
      const { thread } = m.v;
      if (!thread) return;
      thread.worktreePath ??= this.threadPath(thread.id, thread.projectId);
      if (
        this.q(
          "select 1 from inbox where thread=? and state in('later','sent later') limit 1",
          thread.id,
        ).length
      )
        return;
      /* it has not heard of the latest edits yet */ const row = JSON.stringify(thread),
        was = this.q("select row from threads where id=?", thread.id)[0]?.row;
      this.q(
        "insert into threads(id, slot, project, place, row) values(?,?,?,?,?) on conflict(id) do update set place=excluded.place, row=excluded.row",
        thread.id,
        name,
        thread.projectId ?? null,
        m.v.location ?? "active",
        row,
      );
      if (was !== row) this.shell({ ...m.v, sequence: this.next() });
      return;
    }
    if (m.k === "history") {
      const th = m.v.projection?.thread;
      if (th) th.worktreePath ??= this.threadPath(th.id, th.projectId);
      const text = JSON.stringify(m.v);
      this.sizes.delete(m.thread);
      this.q("delete from history where thread=?", m.thread);
      this.q("delete from tail where thread=?", m.thread);
      for (let i = 0; i * PIECE < text.length; i++)
        this.q(
          "insert into history values(?,?,?)",
          m.thread,
          i,
          text.slice(i * PIECE, (i + 1) * PIECE),
        );
      if (m.show)
        for (const s of this.q(
          "select ws, req from subs where thread=? and frame is null",
          m.thread,
        ))
          this.chunk(s.ws, s.req, [m.v, { kind: "synchronized" }]);
      return;
    }
    if (m.k === "events") {
      for (const e of m.v)
        if (e.event?.payload && "worktreePath" in e.event.payload && /^thread\./.test(e.event.type))
          e.event.payload.worktreePath ??= this.threadPath(
            m.thread,
            this.q("select project from threads where id=?", m.thread)[0]?.project,
          );
      const text = JSON.stringify(m.v);
      this.q(
        "insert or replace into tail values(?,?,?,?)",
        m.thread,
        m.v[0].sequence,
        text,
        text.length,
      );
      for (const s of this.q("select ws, req from subs where thread=? and frame is null", m.thread))
        this.chunk(s.ws, s.req, m.v);
      const z = this.size(m.thread);
      z.tail += text.length;
      if (z.tail > Math.max(256_000, z.history) && !z.asked) {
        z.asked = true;
        ws.send(JSON.stringify({ k: "want", thread: m.thread }));
      }
      return;
    }
    if (m.k === "did") {
      // T3 has committed the command; the agent's work comes next
      const [i] = this.q("select * from inbox where id=?", m.id);
      if (!i) return;
      this.log("slot took it", m.id);
      this.q(
        "update inbox set state=? where id=?",
        i.message && m.exit._tag === "Success" ? "running" : "done",
        m.id,
      );
      if (i.state !== "sent later") {
        if (m.exit._tag === "Success") {
          this.q("delete from kv where k=?", `draft:${i.thread}`);
          this.step(name, "agent", "done", `${this.agentName(name)} is on it`);
          this.waitEnd(name);
        } else
          this.waitEnd(name, m.exit.cause?.[0]?.defect ?? "That did not work. Please try again.");
      }
      const p =
        i.tag === "orchestration.dispatchCommand" && m.exit._tag === "Success"
          ? JSON.parse(i.payload)
          : null;
      if (p?.type === "thread.archive" && i.state !== "sent later") this.markArchived(i.thread); // T3 has done it; its list of active threads says no more about it
      this.sendTo(i.ws, { _tag: "Exit", requestId: JSON.parse(i.req), exit: m.exit });
      if (p?.type === "thread.delete") return this.dropFamily(name, i.thread);
      if (m.exit._tag !== "Success") {
        this.log("refused", { slot: name, why: JSON.stringify(m.exit).slice(0, 300) });
        this.q("update slots set quiet=? where name=?", now, name);
        if (i.tag === "orchestration.launchThread") this.dropDraft(i.thread, name);
      }
      return;
    }
    if (m.k === "finished") {
      for (const id of m.messages)
        this.q("update inbox set state='done' where message=? and state<>'done'", id);
      this.log("finished", { slot: name, runs: m.runs });
      this.tellBoss(m.thread, now);
      if (m.idle) this.q("update slots set busy=0 where name=?", name);
      if (!this.unfinished(name)) this.q("update slots set story=null where name=?", name);
      if (m.idle) this.q("update slots set quiet=? where name=? and quiet is null", now, name);
      this.q("delete from steps where at<? and state<>'unknown'", now - 14 * 864e5);
      return this.soon(1000);
    }
    if (m.k === "busy") {
      this.q("update slots set quiet=null, busy=1 where name=?", name);
      return this.soon(WATCH_MS);
    }
    if (m.k === "slept") {
      this.q("update slots set state='asleep', at=? where name=?", now, name);
      return this.log("slot asleep", name);
    }
    if (m.k === "broken") {
      this.log("slot broke", { slot: name, why: m.why });
      this.q("update slots set why=? where name=?", m.why, name);
      if (this.slot(name).state === "starting") {
        this.cutOff(name, "could not start");
        this.q(
          "update slots set state=? where name=?",
          this.unfinished(name) ? "lost" : "asleep",
          name,
        );
        this.soon(1500);
      }
      return;
    }
    if (m.k === "note") return this.log("slot note", { slot: name, v: m.v });
  }
  /** True the first time only. */
  useOnce(nonce) {
    const k = `used:${nonce}`;
    if (this.get(k)) return false;
    this.q("delete from kv where k like 'used:%' and cast(v as integer) < ?", Date.now() - 36e5);
    this.set(k, Date.now());
    return true;
  }
  /** Boat's own report. Faster than silence when it comes, never required. */
  webhook(e) {
    this.log("webhook", { type: e.type, id: e.data?.sandbox?.id, to: e.data?.state });
    const [b] = this.q(
      "select name from boxes where boat=? and state in('up','starting')",
      e.data?.sandbox?.id ?? "",
    );
    if (b && e.type !== "sandbox.ready") return this.soon(10);
  }
  async alarm() {
    const now = Date.now();
    let again = await this.runFleet(now);
    for (const h of this.q("select * from held")) {
      if (now - h.at < 75_000) {
        again = Math.min(again, 3000);
        continue;
      }
      this.q("delete from held where ws=? and req=?", h.ws, h.req);
      this.log("gave up on", { slot: h.slot, frame: h.frame.slice(0, 120) });
      this.fail(h.ws, h.req, "This is taking longer than it should. Please try again.");
    }
    if (this.get("building")) {
      await this.checkBase();
      again = Math.min(again, 3000);
    }
    for (const b of this.q("select * from boxes where state in('up','starting','draining')"))
      if (!this.boxSocket(b.name) && (await this.boxDead(b))) {
        await this.loseBox(b.name, "stopped responding");
        again = Math.min(again, 1000);
      } else if (!this.boxSocket(b.name)) again = Math.min(again, 2000);
    if (this.q("select count(*) n from log")[0].n > 20_000)
      this.q("delete from log where rowid < (select max(rowid)-10000 from log)");
    if (again < Infinity) await this.soon(Math.max(50, again));
  }

  /** Lab only: stands in for email, chat or a payment. What arrives here cannot be taken back. */

  // ---------- first-time setup: needs a browser and nothing else ----------
  async setup(tries = 1, as = this.env.BASE) {
    const name = this.addBox("small");
    this.q("update boxes set role='builder' where name=?", name);
    this.set("building", { name, at: Date.now(), tries, as });
    this.newSlot("build", { role: "builder" });
    this.q(
      "update slots set box=?, epoch=epoch+1, state='starting', at=? where name='build'",
      name,
      Date.now(),
    );
    const v = await this.boat.create({
      key: `${this.env.LAB}-${name}`,
      name: `${this.env.LAB}-${name}`,
      labels: { "t3.lab": this.env.LAB, "t3.track": "core" },
      files: [await this.badge(name)],
      setupScript: `curl -fsSL ${this.env.HUB_URL}/cloud/install.sh | bash -s -- ${this.env.HUB_URL} ${this.env.T3_VERSION}`,
    });
    this.q("update boxes set boat=? where name=?", v.id, name);
    this.log("setup started", v.id);
    await this.soon(3000);
    return v.id;
  }
  async builderDone() {
    const b = this.get("building");
    if (b) {
      this.log("agents listed");
      this.toBox(b.name, { k: "clean" });
    }
  }
  async saveBase(name) {
    const b = this.box(name);
    await this.boat.save(b.boat, this.get("building")?.as ?? this.env.BASE);
    this.set("building", { ...this.get("building"), saving: true });
    this.log("saving base");
  }
  async checkBase() {
    const b = this.get("building"),
      row = this.box(b.name),
      drop = async () => {
        await this.boat
          .remove(row.boat)
          .catch((e) => this.log("remove refused", String(e.message)));
        this.q("delete from boxes where name=?", b.name);
        this.q("delete from slots where name='build'");
        this.set("building", null);
      };
    if (!b.saving) {
      const x = row?.boat && (await this.boat.get(row.boat).catch(() => null));
      if (x?.setupStatus !== "failed" && Date.now() - b.at < 240_000) return;
      this.log("setup failed", {
        try: b.tries,
        why: String(x?.setupError ?? "too slow").slice(0, 300),
      });
      await drop();
      if (b.tries < 2) await this.setup(b.tries + 1, b.as);
      return;
    }
    const s = await this.boat
        .saved(b.as ?? this.env.BASE)
        .catch((e) => ({ error: String(e.message) })),
      v = s.snapshot ?? s.savedSnapshot ?? s,
      st = v.status ?? v.state;
    if (this.lastSave !== st) this.log("base", st ?? s);
    this.lastSave = st;
    if (["ready", "completed", "available"].includes(st)) {
      await drop();
      this.set("base", { at: Date.now(), ms: Date.now() - b.at });
      this.log("setup done", { ms: Date.now() - b.at });
    }
  }
}
const frame = (id, body) => {
  const f = new Uint8Array(8 + body.length);
  f.set(new TextEncoder().encode(id));
  f.set(body, 8);
  return f;
};
Object.assign(
  Hub.prototype,
  Fleet,
  Steps,
  Models,
  Admin,
  Link,
  Account,
  GitHub,
  Progress,
  Light,
  Repo,
  Pulls,
  Tools,
  Options,
  Net,
  Google,
);
