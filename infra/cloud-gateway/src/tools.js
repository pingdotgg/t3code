// What agents on the user's other machines may do here: start threads and sub-agents, follow them, answer them, stop them.
// Every call is one that any linked T3 Code answers. The gateway finds the slot; the T3 inside it does the work.
import { sign } from "./auth.js";
const RANK = {
    "read-only": -1,
    "approval-required": 0,
    "auto-accept-edits": 1,
    auto: 2,
    "full-access": 3,
  },
  MODES = ["approval-required", "auto-accept-edits", "auto", "full-access"];
const LOOKING = new Set([
  "orchestrator_capabilities",
  "t3_project_list",
  "t3_project_read",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_wait",
]);
const AGAIN = new Set([
  "t3_thread_read",
  "t3_thread_wait",
  "t3_thread_launch",
  "t3_thread_interrupt",
]); // safe to ask a second machine when the first one dies while answering
const hash = async (s) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))).slice(0, 8),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
/** The result inside an MCP answer, whichever of its two forms it came in. */
const resultOf = (text) => {
  for (const part of [
    text,
    ...text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5)),
  ])
    try {
      const r = JSON.parse(part).result;
      return r?.isError
        ? null
        : (r?.structuredContent ?? JSON.parse(r?.content?.[0]?.text ?? "null"));
    } catch {}
  return null;
};
const idOf = (text) => {
  for (const part of [
    text,
    ...text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5)),
  ])
    try {
      return JSON.parse(part).id;
    } catch {}
};
/** The narrower of what the calling agent may do and what the user allowed the link. */
const limited = (header, access) => {
  const [asked = "full-access", talk = "default"] = (header ?? "").split("/"),
    top = RANK[access] ?? 3;
  return `${(RANK[asked] ?? 3) <= top ? asked : MODES[Math.max(0, top)]}/${talk}`;
};

export const Tools = {
  /** Real projects, and, when T3 is matching a thread's repository, also the user's own repositories that are no project here yet. Each becomes one the moment it is used. */
  async projectsFor(a) {
    const real = this.projects();
    if (a.limit !== 100 || a.cursor || !this.connected("github")) return real;
    this.readySoon();
    const have = new Set(real.map((p) => p.repositoryIdentity?.canonicalKey)),
      { list } = await this.repos().catch(() => ({ list: [] })),
      now = new Date().toISOString();
    return [
      ...real,
      ...list
        .map((r) => ({ r, key: `github.com/${r.nameWithOwner}`.toLowerCase() }))
        .filter(({ key }) => !have.has(key))
        .slice(0, 300)
        .map(({ r, key }) => {
          const [owner, name] = r.nameWithOwner.split("/");
          return {
            id: `repo:${r.nameWithOwner}`,
            title: name,
            workspaceRoot: `/cloud/${owner}/${name}`,
            repositoryIdentity: {
              canonicalKey: key,
              locator: { source: "git-remote", remoteName: "origin", remoteUrl: r.url },
              displayName: r.nameWithOwner,
              provider: "github",
              owner,
              name,
            },
            defaultModelSelection: null,
            scripts: [],
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          };
        }),
    ];
  },
  async projectOf(full) {
    const key = `github.com/${full}`.toLowerCase(),
      have = this.projects().find((p) => p.repositoryIdentity?.canonicalKey === key);
    if (have) return have.id;
    const title = full.split("/")[1],
      row = await this.addProject({
        id: crypto.randomUUID(),
        title,
        repo: `https://github.com/${full}.git`,
        root: this.freeRoot(title),
      });
    this.log("project added for a linked machine", full);
    return row.id;
  },
  /** An agent on another machine is looking at this cloud: work usually follows within seconds, so a machine is got ready now. */
  readySoon() {
    if (
      !this.option("remoteWork") ||
      !this.connected("boat") ||
      this.q(
        "select 1 from slots where spare=1 and state in('new','starting','up','waiting') limit 1",
      ).length
    )
      return;
    const n = this.newSlot(`s-${crypto.randomUUID().slice(0, 8)}`, { spare: 1 });
    this.q("update slots set hold=? where name=?", Date.now() + 90_000, n);
    this.log("head start", `${n} for a linked machine`);
    this.ctx.waitUntil(this.fleet().catch((e) => this.log("error", String(e.message))));
  },
  /** `link` is { access, id } of the machine calling; `from` the thread there. Returns the HTTP answer, or null when the tool is not one of these. */
  async tool(name, a, { m, req, link, from, ok, no, encode }) {
    if (!LOOKING.has(name) && link.access === "read-only")
      return no(
        "capability_denied",
        "This link may only read. Link T3 Cloud again with more access to start or change work here.",
      );
    if (name === "orchestrator_capabilities") {
      this.readySoon();
      return ok(this.abilities(link, a.search));
    }
    if (name === "t3_thread_list") return ok(this.threadList(a));
    const launch = name === "t3_thread_launch";
    if (!launch && !a.threadId) return null;
    if (launch && !this.option("remoteWork"))
      return no(
        "capability_denied",
        "Starting work from other machines is turned off in T3 Cloud's options.",
      );
    let slot,
      project = null,
      extra = {};
    const args = { ...a };
    delete args.work;
    delete args.workFolder;
    if (launch) {
      if (
        a.projectId &&
        !(project = this.q("select id, title, repo from projects where id=?", a.projectId)[0])
      )
        return no(
          "invalid_request",
          `T3 Cloud has no project ${a.projectId}. t3_project_list with this environmentId lists them.`,
        );
      if (!this.connected("boat"))
        return no(
          "capability_denied",
          "T3 Cloud has no machines yet: the user has to connect a Boat account in its settings.",
        );
      if (a.modelSelection) {
        const pick = this.modelFor(a.modelSelection);
        if (pick.error) return no("provider_unavailable", pick.error);
        args.modelSelection = pick;
      }
      const w = a.workspaceStrategy ?? {},
        plain = (r) => r?.replace(/^refs\/heads\//, "").replace(/^origin\//, ""),
        base = plain(w.baseRef ?? (w.type === "worktree" ? undefined : w.branch)); // every cloud thread has a checkout of its own, so a worktree is that checkout on the branch asked for
      const ref = base && base !== "HEAD" ? base : null,
        make = w.type === "worktree" ? (plain(w.branch) ?? null) : null;
      const key = `launch:${await hash(`${link.id}/${from.env}/${from.thread}/${a.clientRequestId ?? crypto.randomUUID()}`)}`,
        was = this.get(key)?.slot,
        kin = `kin:${await hash(`${link.id}/${from.env}/${from.thread}/${a.projectId ?? ""}`)}`,
        home = from.thread && !a.scratch && !was ? this.kinSlot(kin) : null;
      slot =
        was && this.slot(was)
          ? was
          : (home ??
            this.takeSpare(a.projectId ?? null, args.modelSelection?.instanceId) ??
            this.newSlot(`r-${key.slice(7, 19)}`, { project: a.projectId ?? null }));
      if (home) {
        args.workspaceStrategy = {
          type: "worktree",
          startFromOrigin: true,
          ...(ref ? { baseRef: `origin/${ref}` } : {}),
          ...(make ? { branch: make } : {}),
        };
      } else {
        if (!a.scratch) args.workspaceStrategy = { type: "root" };
        extra = { ref, make };
      }
      if (a.work) {
        const f = this.file(a.work.attachmentId);
        if (!f) return no("invalid_request", "The code for this task did not arrive. Try again.");
        extra = {
          work: {
            id: key.slice(7),
            tip: a.work.tip,
            snapshot: a.work.snapshot,
            folder: a.workFolder ?? null,
            data: encode.b64(f.bytes),
          },
        };
      } // the parent's code as it is now, unpushed and uncommitted work included if (from.thread && !a.scratch) this.set(kin, { slot, at: Date.now() });
      if (args.modelSelection) this.set(`agent:${slot}`, args.modelSelection.instanceId);
      if (slot !== was) {
        this.set(key, { slot, at: Date.now() });
        this.q(
          "delete from kv where k like 'launch:%' and json_extract(v,'$.at')<?",
          Date.now() - 7 * 864e5,
        );
        this.log("work from another machine", { slot, title: String(a.title ?? "").slice(0, 60) });
        this.waitStart(slot, { work: true, copyRepo: !!project });
      }
    } else {
      slot = this.q("select slot from threads where id=?", a.threadId)[0]?.slot;
      if (!slot) return no("thread_not_found", `T3 Cloud has no thread ${a.threadId}.`);
      if (!LOOKING.has(name) && RANK[link.access] < 3 && this.get(`by:${a.threadId}`) !== link.id)
        return no(
          "capability_denied",
          "This link may only change threads it started. Link T3 Cloud again with full access to change others.",
        );
    }
    if (name === "t3_thread_wait") args.timeoutMs = Math.min(45_000, a.timeoutMs ?? 30_000);
    const headers = {
        ...encode.headers,
        "t3-mode-limit": limited(req.headers.get("t3-mode-limit"), link.access),
      },
      body = encode.b64(
        new TextEncoder().encode(
          JSON.stringify({ ...m, params: { ...m.params, arguments: args } }),
        ),
      );
    const r = await this.viaSlot(
      slot,
      { method: "POST", path: "/mcp", headers, body, project, ...extra },
      { again: AGAIN.has(name), hold: name === "t3_thread_read" ? 15_000 : 30_000 },
    ).catch((e) => ({ why: e.message }));
    if (r.why) return no("orchestration_error", r.why);
    if (
      name === "t3_thread_read" &&
      !a.itemId &&
      this.get(`by:${a.threadId}`) === link.id &&
      this.option("bringBack")
    )
      return this.withChanges(r, a.threadId, slot);
    if (!launch) return r;
    const text = await r.text(),
      made = resultOf(text);
    if (made?.threadId) {
      if (from.thread && this.q("select 1 from threads where id=?", from.thread).length)
        this.set(`boss:${made.threadId}`, from.thread);
      this.q(
        "insert or ignore into threads(id, slot, project) values(?,?,?)",
        made.threadId,
        slot,
        a.projectId ?? null,
      );
      this.set(`by:${made.threadId}`, link.id);
    } else {
      this.log("start refused", { slot, why: text.slice(0, 300) });
      this.waitEnd(slot);
    }
    return new Response(text, { status: r.status, headers: r.headers });
  },
  /** The parent reads a finished sub-agent's answer. If files changed here, that answer also says how to bring them over: the parent's checkout is on another machine. */
  async withChanges(r, thread, slot) {
    const text = await r.text(),
      same = () => new Response(text, { status: r.status, headers: r.headers }),
      got = resultOf(text),
      last = got?.items?.findLast((i) => i.type === "assistant_message");
    if (!last?.text || last.textTruncated || got.hasMore || got.thread?.activeRunId) return same();
    const c = await this.viaSlot(slot, { method: "GET", path: "/changes", thread }, { again: true })
      .then((x) => x.json())
      .catch(() => ({}));
    if (!c.stat) return same();
    if (c.patch)
      this.keepFile(
        `changes-${await hash(thread)}`,
        "text/x-diff",
        "changes.patch",
        Uint8Array.from(atob(c.patch), (x) => x.charCodeAt(0)),
      );
    last.text += c.tooBig
      ? `\n\nT3 Cloud: this work changed files in the cloud (${c.stat}). It is too large to send over. Ask this sub-agent to push a branch.`
      : `\n\nT3 Cloud: this work changed files in the cloud (${c.stat}). They are not in your checkout. To bring them there, download the patch with curl -fsSL ${this.env.HUB_URL}/api/changes/${await sign(this.env, "changes", `${this.ctx.id.name}~${await hash(thread)}`, 7 * 864e5)}, look it over, and run git apply on it (--3way if it does not fit).`;
    return Response.json({
      jsonrpc: "2.0",
      id: idOf(text),
      result: { content: [{ type: "text", text: JSON.stringify(got) }], structuredContent: got },
    });
  },
  /** An agent often names its own machine's provider and model. Take the closest one here instead of refusing over a name. */
  modelFor(s) {
    const all = this.config().providers.filter(
        (p) => p.instanceId !== "replay" || s.instanceId === "replay",
      ),
      has = (p) => p.models.some((m) => m.slug === s.model),
      p = all.find((x) => x.instanceId === s.instanceId && has(x)) ?? all.find(has);
    if (p) return { ...s, instanceId: p.instanceId };
    return {
      error: `T3 Cloud does not run ${s.model}. It runs: ${all.map((x) => `${x.instanceId} (${x.models.map((m) => m.slug).join(", ")})`).join("; ") || "nothing yet; the user has to connect a model in its options"}.`,
    };
  },
  abilities(link, search) {
    const first = this.firstModel(),
      find = search?.toLowerCase(),
      hit = (x) => !find || `${x.slug} ${x.name ?? ""}`.toLowerCase().includes(find);
    const options = (x) =>
      (x.capabilities?.optionDescriptors ?? [])
        .map((o) => ({
          id: o.id,
          values: o.type === "boolean" ? [true, false] : (o.options ?? []).map((c) => c.id),
          ...((o.default ?? o.defaultValue ?? o.options?.find((c) => c.isDefault)?.id) !== undefined
            ? { default: o.default ?? o.defaultValue ?? o.options?.find((c) => c.isDefault)?.id }
            : {}),
        }))
        .filter((o) => o.values.length);
    return {
      parentThreadId: null,
      inheritedProviderInstanceId: first.instanceId,
      inheritedModel: first.model,
      runtimeMode:
        link.access === "read-only" ? "approval-required" : (link.access ?? "full-access"),
      interactionMode: "default",
      providers: this.config().providers.map((p) => ({
        providerInstanceId: p.instanceId,
        driverKind: p.driver,
        displayName: p.displayName ?? null,
        models: p.models.filter(hit).map((x) => {
          const o = options(x);
          return {
            id: x.slug,
            ...(x.name && x.name !== x.slug ? { label: x.name } : {}),
            ...(o.length ? { options: o } : {}),
          };
        }),
        canRunChildTask: true,
        canRunCrossProviderChildTask: true,
        constraints: [],
      })),
      features: {
        appOwnedSubagents: true,
        asyncPolling: true,
        cancellation: true,
        batchThreadCreation: false,
        threadManagement: true,
        incrementalThreadRead: true,
        scheduledTasks: false,
        maxBatchThreads: 1,
      },
    };
  },
  /** Sub-agents of one parent share a T3, each in its own checkout: the next one starts in a second, not in ten. */
  kinSlot(kin) {
    const slot = this.get(kin)?.slot,
      s = slot && this.slot(slot);
    if (!s || s.state !== "up" || !this.slotSocket(slot)?.deserializeAttachment().ready)
      return null;
    const busy = this.q("select row from threads where slot=? and row is not null", slot).filter(
      (t) => JSON.parse(t.row).activeRunId,
    ).length;
    return busy < this.knobs().subagentsPerSlot ? slot : null;
  },
  /** A cloud thread whose sub-agent just finished on another machine may be asleep. Its T3 collects the answer as soon as it runs. */
  tellBoss(thread, now) {
    const boss = this.get(`boss:${thread}`),
      slot = boss && this.q("select slot from threads where id=?", boss)[0]?.slot;
    if (!slot || this.slot(slot)?.state === "up") return;
    this.log("waking the thread that asked", slot);
    this.q("update slots set hold=? where name=?", now + 90_000, slot);
    this.soon(200);
  },
  threadList(a) {
    const rows = this.rows(a.archived ? "archive" : "active")
        .filter(
          (t) =>
            (a.allProjects || !a.projectId || t.projectId === a.projectId) &&
            (a.includeSubagents || t.lineage?.relationshipToParent !== "subagent") &&
            (!a.titleContains || t.title.toLowerCase().includes(a.titleContains.toLowerCase())) &&
            (!a.statuses?.length || a.statuses.includes(t.status)),
        )
        .sort((x, y) => y.updatedAt.localeCompare(x.updatedAt)),
      from = a.cursor ?? 0,
      limit = Math.min(100, a.limit ?? 50),
      page = rows.slice(from, from + limit);
    return {
      projectId: a.allProjects ? null : (a.projectId ?? null),
      currentThreadId: null,
      total: rows.length,
      nextCursor: from + limit < rows.length ? from + limit : null,
      threads: page.map((t) => ({
        threadId: t.id,
        projectId: t.projectId,
        title: t.title,
        createdBy: t.createdBy,
        creationSource: t.creationSource,
        status: t.activityRunStatus ?? t.status,
        latestRunId: t.latestRunId ?? null,
        providerInstanceId: t.modelSelection.instanceId,
        model: t.modelSelection.model,
        runtimeMode: t.runtimeMode,
        interactionMode: t.interactionMode,
        linkedPullRequest: t.linkedPullRequest ?? null,
        settled: !!t.settledAt,
        settledAt: t.settledAt ?? null,
        snoozed: !!t.snoozedUntil && Date.parse(t.snoozedUntil) > Date.now(),
        snoozedUntil: t.snoozedUntil ?? null,
        pinned: t.pinnedAt != null,
        waitingForInput: t.pendingRuntimeRequest != null,
        parentThreadId: t.lineage?.parentThreadId ?? null,
        relationshipToParent: t.lineage?.relationshipToParent ?? null,
        ...(t.delegatedFrom ? { delegatedFrom: t.delegatedFrom } : {}),
        itemCount: t.itemCount ?? 0,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      })),
    };
  },
};
