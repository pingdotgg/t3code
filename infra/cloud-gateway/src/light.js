// Things that must never start a machine: naming, pinning, archiving, deleting, project edits, settings, pictures, and a thread's first moments.
// The change shows at once. T3 inside the thread's machine hears about it the next time that machine is on.
import { sign, verify } from "./auth.js";
const iso = () => new Date().toISOString(),
  PIECE = 1_000_000,
  MAX_FILE = 20_000_000;
const LIGHT = {
  "thread.metadata.update": (r, p) =>
    p.regenerateTitle || p.worktreePath !== undefined
      ? null
      : {
          ...r,
          ...(p.title ? { title: p.title } : {}),
          ...(p.branch !== undefined ? { branch: p.branch } : {}),
        },
  "thread.archive": (r) => ({ ...r, archivedAt: iso() }),
  "thread.unarchive": (r) => ({ ...r, archivedAt: null }),
  "thread.settle": (r, p) => ({
    ...r,
    settledOverride: "settled",
    settledAt: p.settledAt ?? iso(),
    snoozedUntil: null,
    snoozedAt: null,
  }),
  "thread.unsettle": (r, p) => ({
    ...r,
    settledOverride: "active",
    settledAt: null,
    unsettledAt: p.restoreUnsettledAt ?? iso(),
  }),
  "thread.snooze": (r, p) => ({ ...r, snoozedUntil: p.snoozedUntil, snoozedAt: iso() }),
  "thread.unsnooze": (r) => ({ ...r, snoozedUntil: null, snoozedAt: null }),
  "thread.pin": (r, p) => ({ ...r, pinnedAt: iso(), pinOrderKey: p.orderKey ?? null }),
  "thread.unpin": (r) => ({ ...r, pinnedAt: null, pinOrderKey: null }),
  "thread.pin.reorder": (r, p) => ({ ...r, pinOrderKey: p.orderKey }),
  "thread.active.reorder": (r, p) => ({ ...r, activeOrderKey: p.orderKey }),
  "thread.tag.set": (r, p) => ({
    ...r,
    tags: p.tagged
      ? [...new Set([...(r.tags ?? []), p.tag])]
      : (r.tags ?? []).filter((t) => t !== p.tag),
  }),
  "thread.group.set": (r, p) => ({ ...r, group: p.group ?? undefined }),
  "thread.mark-unread": (r) => ({
    ...r,
    lastVisitedAt: r.latestRunCompletedAt
      ? new Date(Date.parse(r.latestRunCompletedAt) - 1).toISOString()
      : null,
  }),
  "thread.model-selection.set": (r, p) => ({ ...r, modelSelection: p.modelSelection }),
  "thread.runtime-mode.set": (r, p) => ({ ...r, runtimeMode: p.runtimeMode }),
  "thread.interaction-mode.set": (r, p) => ({ ...r, interactionMode: p.interactionMode }),
};
const EXT = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
  },
  b64u = (s) => btoa(s).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" })[c]),
  unb64u = (s) => atob(s.replace(/[-_]/g, (c) => ({ "-": "+", _: "/" })[c]));
const toB64 = (u) => {
  let s = "";
  for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768));
  return btoa(s);
};

export const Light = {
  // ---------- thread edits ----------
  /** True when it was handled here. */
  lightEdit(ws, id, p, slot) {
    const t = this.q("select row, place from threads where id=?", p.threadId)[0];
    if (!t?.row) return false;
    const row = JSON.parse(t.row),
      awake = this.slotSocket(slot)?.deserializeAttachment().ready;
    if (p.type === "thread.delete") {
      if (p.onlyIfUnused && row.latestRunId)
        return (this.exit(ws, id, { sequence: this.next() }), true);
      const rows = this.q(
          "select id, row from threads where slot=? and id<>? and row is not null",
          slot,
          p.threadId,
        ).map((x) => JSON.parse(x.row)),
        helper = (r) => r.lineage?.relationshipToParent === "subagent";
      if (rows.every(helper) && !helper(row)) this.forgetSlot(slot); // nothing else lives here: its helper agents go with it
      else if (awake) return false; // it shares the machine with a thread that stays. T3 deletes it, and "thread.removed" comes back
      else {
        this.q(
          "insert or ignore into inbox values(?,?,?,?,?,?,null,?,?,'later')",
          p.commandId,
          this.next(),
          p.threadId,
          slot,
          "orchestration.dispatchCommand",
          JSON.stringify(p),
          "",
          "null",
        );
        for (const r of [
          row,
          ...rows.filter((r) => helper(r) && r.lineage.parentThreadId === row.id),
        ])
          this.dropThread(r.id);
      }
      this.exit(ws, id, { sequence: this.next() });
      return true;
    }
    if (awake || !LIGHT[p.type]) return false;
    const next = LIGHT[p.type](row, p);
    if (!next) return false;
    next.updatedAt = iso();
    this.q(
      "insert or ignore into inbox values(?,?,?,?,?,?,null,?,?,'later')",
      p.commandId,
      this.next(),
      p.threadId,
      slot,
      "orchestration.dispatchCommand",
      JSON.stringify(p),
      "",
      "null",
    ); // already answered below
    const place =
      p.type === "thread.archive" ? "archive" : p.type === "thread.unarchive" ? "active" : t.place;
    this.q("update threads set row=?, place=? where id=?", JSON.stringify(next), place, p.threadId);
    this.shell({ kind: "thread.updated", sequence: this.next(), location: place, thread: next });
    this.exit(ws, id, { sequence: this.next() });
    return true;
  },
  /** A deleted thread and its helper agents. The machine's share goes too once nobody lives there. */
  dropFamily(slot, id) {
    for (const r of this.q("select row from threads where slot=? and row is not null", slot).map(
      (x) => JSON.parse(x.row),
    ))
      if (
        r.id === id ||
        (r.lineage?.relationshipToParent === "subagent" && r.lineage.parentThreadId === id)
      )
        this.dropThread(r.id);
    if (!this.q("select 1 from threads where slot=? limit 1", slot).length && this.slot(slot))
      this.forgetSlot(slot);
  },
  markArchived(id) {
    const [t] = this.q("select row, place from threads where id=?", id);
    if (!t?.row || t.place === "archive") return;
    const thread = { ...JSON.parse(t.row), archivedAt: iso() };
    this.q("update threads set row=?, place='archive' where id=?", JSON.stringify(thread), id);
    this.shell({ kind: "thread.updated", sequence: this.next(), location: "archive", thread });
  },
  /** One thread of several on the same machine. */
  dropThread(id) {
    const [t] = this.q("select place from threads where id=?", id);
    if (!t) return;
    this.shell({ kind: "thread.removed", sequence: this.next(), location: t.place, threadId: id });
    for (const [tb, c] of [
      ["history", "thread"],
      ["tail", "thread"],
      ["steps", "thread"],
      ["subs", "thread"],
      ["threads", "id"],
    ])
      this.q(`delete from ${tb} where ${c}=?`, id);
    this.sizes.delete(id);
  },
  /** A deleted thread leaves nothing behind: not its history, its saved copy, its step record, nor its folder on a machine. */
  forgetSlot(slot) {
    const s = this.slot(slot),
      gone = this.q("select id, place from threads where slot=?", slot);
    if (s?.box) this.toBox(s.box, { k: "forget", name: slot });
    for (const t of gone) {
      this.shell({
        kind: "thread.removed",
        sequence: this.next(),
        location: t.place,
        threadId: t.id,
      });
      for (const [tb, c] of [
        ["history", "thread"],
        ["tail", "thread"],
        ["steps", "thread"],
        ["subs", "thread"],
      ])
        this.q(`delete from ${tb} where ${c}=?`, t.id);
      this.sizes.delete(t.id);
    }
    for (const [tb, c] of [
      ["threads", "slot"],
      ["inbox", "slot"],
      ["copy", "slot"],
      ["held", "slot"],
      ["slots", "name"],
    ])
      this.q(`delete from ${tb} where ${c}=?`, slot);
    this.keepProgress(slot, null);
    this.log("thread deleted", slot);
  },

  // ---------- a new thread exists from the moment it is sent ----------
  newThread(p, slot) {
    const at = iso(),
      id = p.threadId,
      m = p.modelSelection,
      run = `run:thread:${id}:ordinal:1`,
      msg = p.initialMessage,
      mid = msg?.messageId ?? `message:${p.commandId}`;
    const base = {
      createdBy: "user",
      creationSource: p.creationSource ?? "web",
      id,
      projectId: p.projectId,
      title: p.title,
      providerInstanceId: m.instanceId,
      modelSelection: m,
      runtimeMode: p.runtimeMode,
      interactionMode: p.interactionMode,
      branch: p.workspaceStrategy?.branch ?? null,
      worktreePath: this.threadPath(id, p.projectId),
      pullRequests: [],
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      forkedFrom: null,
      activeProviderThreadId: null,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: at,
      deletedAt: null,
      ...(p.group ? { group: p.group } : {}),
    };
    const row = {
      ...base,
      latestRunId: run,
      latestRunRequestedAt: at,
      latestRunStartedAt: null,
      latestRunCompletedAt: null,
      latestRunStopRequested: false,
      latestRunBackgroundWake: false,
      latestRunQuiet: false,
      activeRunId: run,
      activityRunStartedAt: null,
      activityRunStatus: "preparing",
      blockedOnThreadWait: false,
      status: "preparing",
      lastError: null,
      lastErrorClass: null,
      lastErrorCode: null,
      usageLimitResetAt: null,
      pendingRuntimeRequest: null,
      pendingGuestMessageCount: 0,
      latestVisibleMessage: null,
      latestUserMessageAt: at,
      latestUserAuthoredMessageAt: at,
      hasActionableProposedPlan: false,
      pendingBackgroundTasks: [],
      providerInstanceHistory: [m.instanceId],
      goal: null,
      itemCount: 1,
      visibleItemCount: 1,
      unsettledAt: null,
      limitRecovery: null,
      pinnedAt: null,
      autoSettleDisabledAt: null,
      pinOrderKey: null,
      opens: null,
      titleRegeneration: null,
      lastTitleRegeneration: null,
    };
    const said = msg
        ? {
            createdBy: "user",
            creationSource: base.creationSource,
            threadId: id,
            runId: run,
            nodeId: null,
            text: msg.text,
            attachments: msg.attachments ?? [],
          }
        : null,
      item = said && {
        ...said,
        id: `turn-item:message:${mid}`,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1000001,
        status: "completed",
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type: "user_message",
        messageId: mid,
        inputIntent: "turn_start",
      };
    const projection = {
      thread: base,
      runs: msg
        ? [
            {
              id: run,
              threadId: id,
              ordinal: 1,
              providerInstanceId: m.instanceId,
              modelSelection: m,
              providerThreadId: null,
              userMessageId: mid,
              rootNodeId: null,
              activeAttemptId: null,
              status: "preparing",
              queuePosition: null,
              requestedAt: at,
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
              workspacePreparation: { type: "root" },
            },
          ]
        : [],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: said
        ? [{ ...said, id: mid, role: "user", streaming: false, createdAt: at, updatedAt: at }]
        : [],
      plans: [],
      turnItems: item ? [item] : [],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: item
        ? [{ position: 0, visibility: "local", sourceThreadId: id, sourceItemId: item.id, item }]
        : [],
      updatedAt: at,
    };
    this.q("update threads set row=? where id=? and row is null", JSON.stringify(row), id);
    this.q(
      "insert or replace into history values(?,0,?)",
      id,
      JSON.stringify({ kind: "snapshot", snapshotSequence: 0, projection }),
    );
    this.set(`draft:${id}`, true);
    this.shell({ kind: "thread.updated", sequence: this.next(), location: "active", thread: row });
  },
  /** The start did not work out. The app gives the words back to the person who wrote them. */
  dropDraft(thread, slot) {
    if (!this.get(`draft:${thread}`)) return;
    this.q("delete from kv where k=?", `draft:${thread}`);
    this.forgetSlot(slot);
  },

  // ---------- projects ----------
  projectRow(id) {
    const r = this.q("select row from projects where id=?", id)[0];
    return r && JSON.parse(r.row);
  },
  identity(repo) {
    const m = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?$/.exec(repo ?? ""),
      host = /(?:@|\/\/)([^/:]+)/.exec(repo ?? "")?.[1];
    return m
      ? {
          canonicalKey: `${host}/${m[1]}/${m[2]}`.toLowerCase(),
          locator: { source: "git-remote", remoteName: "origin", remoteUrl: repo },
          displayName: `${m[1]}/${m[2]}`,
          ...(host === "github.com" ? { provider: "github" } : {}),
          owner: m[1],
          name: m[2],
        }
      : null;
  },
  saveProject(row, repo) {
    this.q(
      "update projects set title=?, repo=coalesce(?, repo), row=? where id=?",
      row.title,
      repo ?? null,
      JSON.stringify(row),
      row.id,
    );
    this.shell({
      kind: "project.updated",
      sequence: this.next(),
      project: this.projects().find((x) => x.id === row.id),
    });
  },
  freeRoot(name) {
    const slug = name.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "project",
      used = new Set(this.projects().map((p) => p.workspaceRoot));
    for (let i = 1; ; i++) {
      const r = `/cloud/${slug}${i > 1 ? `-${i}` : ""}`;
      if (!used.has(r)) return r;
    }
  },
  async projectEdit(tag, p) {
    if (tag === "projects.ensureScratch") {
      const root = "/cloud/.no-project",
        have = this.projects().find((x) => x.workspaceRoot === root);
      return {
        projectId: (
          have ??
          (await this.addProject({
            id: crypto.randomUUID(),
            title: "No project",
            repo: null,
            root,
          }))
        ).id,
      };
    }
    if (tag === "projects.createNew") {
      const id = crypto.randomUUID(),
        row = await this.addProject({ id, title: p.name, repo: null, root: this.freeRoot(p.name) });
      return { projectId: id, workspaceRoot: row.workspaceRoot };
    }
    if (tag === "projects.mutate" && p.type === "project.create")
      return this.addProject({
        id: p.projectId,
        title: p.title,
        repo: this.get(`clone:${p.workspaceRoot}`) ?? null,
        root: p.workspaceRoot.startsWith("/cloud/") ? p.workspaceRoot : this.freeRoot(p.title),
      });
    const row = this.projectRow(p.projectId);
    if (tag !== "projects.mutate" || !row) return undefined;
    if (p.type === "project.update") {
      const next = { ...row, updatedAt: iso() };
      for (const k of [
        "defaultModelSelection",
        "autoPull",
        "projectIcon",
        "faviconPath",
        "defaultThreadEnvMode",
        "scripts",
      ])
        if (p[k] !== undefined) next[k] = p[k];
      if (p.title) Object.assign(next, { title: p.title, hasCustomTitle: true });
      if (p.pinned !== undefined) next.pinnedAt = p.pinned ? iso() : null;
      if (p.archived !== undefined) next.archivedAt = p.archived ? iso() : null;
      this.saveProject(next);
      return { deletedAt: null, ...next };
    }
    if (p.type === "project.delete") {
      const mine = this.q(
        "select id, slot from threads where project=? and row is not null",
        p.projectId,
      );
      if (mine.length && !p.force)
        throw Object.assign(new Error("This project still has threads."), { typed: undefined });
      for (const s of new Set(mine.map((t) => t.slot))) this.forgetSlot(s);
      this.q("delete from projects where id=?", p.projectId);
      this.shell({ kind: "project.removed", sequence: this.next(), projectId: p.projectId });
      return { ...row, deletedAt: iso() };
    }
  },

  // ---------- settings: kept here, given to every machine as it starts ----------
  settings() {
    return { ...(this.get("config")?.settings ?? {}), ...(this.get("settings") ?? {}) };
  },
  async saveSettings(p) {
    const patch = Object.fromEntries(
      Object.entries(p.patch ?? {}).filter(
        ([k]) => !/Directory$|secret|providerInstances/i.test(k),
      ),
    );
    this.set("settings", { ...(this.get("settings") ?? {}), ...patch });
    for (const s of this.q("select ws, req from subs where thread='config'"))
      this.chunk(s.ws, s.req, [{ version: 1, type: "snapshot", config: this.config() }]);
    return this.settings();
  },

  // ---------- pictures and files in messages ----------
  async fileUpload(p) {
    if (p.sizeBytes > MAX_FILE) throw new Error("Files up to 20 MB can be sent to the cloud.");
    const ext =
        p.type === "file"
          ? (/\.[a-z0-9]{1,10}$/.exec(p.name.toLowerCase())?.[0] ?? ".bin")
          : (EXT[p.mimeType] ?? ".png"),
      id = `pending-${crypto.randomUUID()}${p.type === "file" ? `-${ext.slice(1)}` : ""}`;
    this.q(
      "insert into files(id, n, mime, name, at) values(?,-1,?,?,?)",
      id,
      p.mimeType,
      `${id}${ext}`,
      Date.now(),
    );
    this.q(
      "delete from files where id in (select id from files where n=-1 and at<?)",
      Date.now() - 14 * 864e5,
    );
    return {
      attachmentId: id,
      relativeUrl: `/api/attachments/upload/cloud.${b64u(await sign(this.env, "upload", `${this.ctx.id.name}~${id}`, 600_000))}`,
      expiresAt: Date.now() + 600_000,
    };
  },
  keepFile(id, mime, name, bytes) {
    this.q(
      "insert or replace into files(id, n, mime, name, at) values(?,-1,?,?,?)",
      id,
      mime,
      name,
      Date.now(),
    );
    this.q("delete from files where id=? and n>=0", id);
    for (let i = 0; i * PIECE < bytes.length; i++)
      this.q(
        "insert into files(id, n, data) values(?,?,?)",
        id,
        i,
        bytes.slice(i * PIECE, (i + 1) * PIECE),
      );
  },
  file(id) {
    const [h] = this.q("select mime, name from files where id=? and n=-1", id),
      parts = h
        ? this.q("select data from files where id=? and n>=0 order by n", id).map(
            (r) => new Uint8Array(r.data),
          )
        : [];
    if (!parts.length) return null;
    const bytes = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
    let at = 0;
    for (const x of parts) {
      bytes.set(x, at);
      at += x.length;
    }
    return { ...h, bytes };
  },
  async fileRequest(req, url) {
    const up = /^\/api\/attachments\/upload\/cloud\.([\w-]+)$/.exec(url.pathname);
    if (up && req.method === "POST") {
      const id = (await verify(this.env, "upload", unb64u(up[1])))?.split("~")[1],
        [h] = id ? this.q("select mime, name from files where id=? and n=-1", id) : [];
      if (!h) return new Response("This upload has expired.", { status: 403 });
      const b = new Uint8Array(await req.arrayBuffer());
      if (b.length > MAX_FILE)
        return new Response("Files up to 20 MB can be sent to the cloud.", { status: 413 });
      this.keepFile(id, h.mime, h.name, b);
      return new Response(null, { status: 204 });
    }
    const own = /^\/api\/assets\/cloud\.([\w-]+)\//.exec(url.pathname),
      slot = /^\/api\/assets\/[\w-]+\.([\w-]+)\.([\w.-]+)\/([^/]+)$/.exec(url.pathname),
      serve = (f) =>
        new Response(f.bytes, {
          headers: {
            "content-type": f.mime,
            "cache-control": "private, max-age=86400",
            "x-content-type-options": "nosniff",
            "content-security-policy":
              "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
          },
        });
    if (own) {
      const id = (await verify(this.env, "asset", unb64u(own[1])))?.split("~")[1],
        f = id && this.file(id);
      return f ? serve(f) : new Response("Not found", { status: 404 });
    }
    if (slot && this.slot(slot[1])) {
      const r = await this.viaSlot(slot[1], {
        method: "GET",
        path: `/api/assets/${slot[2]}/${slot[3]}${url.search}`,
        headers: {},
      }).catch(() => null);
      if (!r) return new Response("Try again in a moment.", { status: 503 });
      const keep = this.get(`asset:${slot[2].slice(-40)}`);
      if (r.ok && keep) {
        const b = new Uint8Array(await r.arrayBuffer()),
          f = { mime: r.headers.get("content-type") ?? "application/octet-stream", bytes: b };
        if (b.length < 6_000_000) this.keepFile(keep, f.mime, slot[3], b);
        return serve(f);
      }
      return r;
    }
    return new Response("Not found", { status: 404 });
  },
  /** An address for a picture in a thread. Ones we already hold are shown without any machine. */
  async assetUrl(p) {
    const id = p.resource?._tag === "attachment" ? p.resource.attachmentId : null;
    if (!id || !this.q("select 1 from files where id=? and n=0", id).length) return null;
    const [h] = this.q("select name from files where id=? and n=-1", id);
    return {
      relativeUrl: `/api/assets/cloud.${b64u(await sign(this.env, "asset", `${this.ctx.id.name}~${id}`, 864e5))}/${encodeURIComponent(h.name)}`,
      expiresAt: Date.now() + 864e5,
    };
  },
  /** Files a message needs, sent to the machine just before the message. */
  sendFiles(sock, payload) {
    for (const a of [
      ...(payload.attachments ?? []),
      ...(payload.initialMessage?.attachments ?? []),
    ]) {
      const f = a.id && this.file(a.id);
      if (f) sock.send(JSON.stringify({ k: "file", name: f.name, data: toB64(f.bytes) }));
    }
  },
};
