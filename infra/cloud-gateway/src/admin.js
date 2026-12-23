// What the dashboard sees and may do.
import { DOLLARS_PER_HOUR } from "./boat.js";
import { ALL_KNOBS } from "./fleet.js";
import { sign } from "./auth.js";
const TABLES = [
  "threads",
  "history",
  "tail",
  "inbox",
  "slots",
  "boxes",
  "subs",
  "copy",
  "steps",
  "uptime",
  "log",
  "held",
  "files",
];
export const Admin = {
  async admin(what, a, body) {
    const now = Date.now();
    if (what === "state") {
      const day = now - 864e5,
        k = this.knobs(),
        names = Object.fromEntries(
          this.q("select id, title, repo from projects").map((p) => [p.id, p]),
        ),
        mem = {};
      const boxes = this.q("select * from boxes where state<>'gone' order by at").map((b) => {
        const load = JSON.parse(b.load ?? "{}");
        for (const s of load.slots ?? []) mem[s.name] = s;
        const w = this.boxSocket(b.name);
        return {
          name: b.name,
          vm: b.boat,
          type: b.type,
          state: b.state,
          since: b.at,
          heardMsAgo: w ? now - this.heard(w) : null,
          cpu: load.cpu ?? null,
          cpus: load.cpus ?? null,
          memUsedMb: load.memUsedMb ?? null,
          memTotalMb: load.memTotalMb ?? null,
          diskFreeMb: load.diskFreeMb ?? null,
          dollarsPerHour: DOLLARS_PER_HOUR[b.type],
          net: this.get(`net:${b.name}`) ?? null,
        };
      });
      const slots = this.q("select * from slots").map((s) => {
        const th = this.q(
            "select id, row, project from threads where slot=? order by rowid limit 1",
            s.name,
          )[0],
          row = th?.row ? JSON.parse(th.row) : null,
          c = this.q(
            "select max(at) at, max(seq) seq, sum(length(data)) b from copy where slot=?",
            s.name,
          )[0],
          live = mem[s.name];
        return {
          name: s.name,
          box: s.box,
          state: s.state,
          lease: s.epoch,
          spare: !!s.spare,
          thread: th?.id ?? null,
          title: row?.title ?? null,
          project: names[s.project]?.title ?? null,
          model: row?.modelSelection?.model ?? null,
          working: this.working(s.name) > 0,
          quietSince: s.quiet,
          memMb: s.state === "up" ? (live?.memMb ?? null) : 0,
          cpuSeconds: live ? Math.round(live.cpuMs / 1000) : null,
          copyKb: Math.round(((c.b ?? 0) * 0.75) / 1024),
          copyAt: c.at,
          modelCalls: s.calls ?? 0,
          modelSentKb: Math.round((s.sent ?? 0) / 1024),
          recovering: !!s.story,
          problem: s.why,
          step:
            this.q(
              "select tool, input, state, at from steps where slot=? order by at desc limit 1",
              s.name,
            ).map((x) => ({ ...x, input: x.input.slice(0, 200) }))[0] ?? null,
        };
      });
      const used = this.q(
          "select * from uptime where coalesce(down, ?) > ?",
          now,
          now - 30 * 864e5,
        ),
        cost = (from) =>
          used.reduce(
            (n, u) =>
              n +
              (Math.max(0, (u.down ?? now) - Math.max(u.up, from)) / 3.6e6) *
                (DOLLARS_PER_HOUR[u.type] ?? 0),
            0,
          ),
        starts = this.q("select how, count(*) n from uptime where up>? group by how", day);
      return {
        now,
        boxes,
        slots,
        knobs: Object.fromEntries(
          Object.entries(ALL_KNOBS).map(([n, [def, low, high, help]]) => [
            n,
            {
              value: k[n],
              default: def,
              ...(Array.isArray(low) ? { options: low } : { min: low, max: high }),
              help,
            },
          ]),
        ),
        budget: await this.budget(),
        starts24h: Object.fromEntries(starts.map((s) => [s.how, s.n])),
        cost: {
          today: cost(day),
          days30: cost(0),
          extraStarts24h: this.q("select coalesce(sum(paid),0) d from uptime where up>?", day)[0].d,
          perHourNow: boxes
            .filter((b) => ["up", "starting"].includes(b.state))
            .reduce((n, b) => n + (b.dollarsPerHour ?? 0), 0),
        },
        unknownSteps: this.q("select count(*) n from steps where state='unknown'")[0].n,
        storageKb: Math.round(this.ctx.storage.sql.databaseSize / 1024),
        clients: this.ctx.getWebSockets("client").length,
        modelRelay: this.ctx.getWebSockets("relay").some((w) => w.readyState === 1)
          ? "connected"
          : this.option("models") === "keys"
            ? "api key"
            : "off",
        projects: Object.values(names),
      };
    }
    if (what === "account") return body ? this.connect(body) : this.account();
    if (what === "options") return body ? this.setOption(body) : this.options();
    if (what === "disconnect") {
      if (
        body.name === "boat" &&
        this.q("select 1 from boxes where state not in('gone') limit 1").length
      )
        return { error: "Delete your machines first." };
      await this.putSecret(body.name, null);
      return this.account();
    }
    if (what === "steps")
      return this.q(
        "select id, thread, slot, epoch, agent, tool, kind, input, cwd, state, at, ended, exit, out, bytes, late, held from steps where (thread=? or slot=?) order by at desc limit ?",
        a.thread ?? "",
        a.slot ?? "",
        Number(a.limit ?? 200),
      ).map((s) => ({ ...s, input: JSON.parse(s.input) }));
    if (what === "log")
      return this.q(
        "select rowid id, * from log where rowid>? order by rowid desc limit ?",
        Number(a.since ?? 0),
        Number(a.limit ?? 200),
      ).reverse();
    if (what === "brief")
      return this.q("select brief from slots where name=?", a.slot)[0]?.brief ?? null;
    if (what === "knob") {
      const d = ALL_KNOBS[body.name];
      if (!d) return { error: "no such setting" };
      const [, low, high] = d,
        opts = Array.isArray(low),
        v = opts ? body.value : Number(body.value);
      if (opts ? !low.includes(v) : !(v >= low && v <= high))
        return { error: `must be ${opts ? low.join(", ") : `${low} to ${high}`}` };
      this.set("knobs", { ...(this.get("knobs") ?? {}), [body.name]: v });
      this.log("setting changed", { [body.name]: v });
      await this.soon(10);
      return { ok: true, value: v };
    }
    if (what === "project") {
      const id = body.id ?? crypto.randomUUID();
      await this.addProject({ id, title: body.title, repo: body.repo ?? null });
      return { id };
    }
    if (what === "keys") {
      this.set("ssh", body.keys);
      for (const b of this.q("select name from boxes where state='up'"))
        this.toBox(b.name, { k: "keys", ssh: body.keys });
      return { ok: true };
    }
    if (what === "relay") return { token: await sign(this.env, "relay", this.ctx.id.name, 864e5) };
    if (what === "box") {
      // drain: finish elsewhere. sleep: only when idle. lose: write it off now.
      const b = this.box(body.name);
      if (!b) return { error: "no such machine" };
      if (body.do === "sleep") {
        await this.sleepBox(b.name);
        return { state: this.box(b.name).state };
      }
      if (body.do === "wake") {
        await this.wakeBox(b.name);
        return { state: this.box(b.name).state };
      }
      if (body.do === "lose") {
        await this.loseBox(b.name, "was stopped by you");
        return { ok: true };
      }
      if (body.do === "delete") {
        if (b.state === "up") return { error: "it is running" };
        this.q("update slots set state='asleep', box=null where box=?", b.name);
        await this.boat.remove(b.boat).catch((e) => {
          if (e.status !== 404) throw e;
        });
        this.q("update boxes set state='gone' where name=?", b.name);
        return { ok: true };
      }
    }
    if (what === "slot") {
      const s = this.slot(body.name);
      if (!s) return { error: "no such slot" };
      if (body.do === "restart") {
        if (s.box) this.toBox(s.box, { k: "stop", name: s.name });
        this.cutOff(s.name, "was restarted by you");
        this.q(
          "update slots set state=?, tries=0 where name=?",
          this.unfinished(s.name) ? "lost" : "asleep",
          s.name,
        );
        await this.fleet();
        return { ok: true };
      }
      if (body.do === "move") {
        if (this.unfinished(s.name))
          return { error: "it is working; moving waits for the turn to end" };
        const t = Date.now();
        this.slotSocket(s.name)?.send('{"k":"sleep"}');
        this.q("update slots set state='stopping', at=? where name=?", t, s.name);
        return { ok: true };
      }
    }
    // ---- for tests and repairs, behind the same sign-in ----
    if (what === "setup") return { builder: await this.setup(1, body?.as) };
    if (what === "config")
      return body?.config
        ? (this.set("config", body.config), this.tellConfig(), { ok: true })
        : this.get("config");
    if (what === "messages") {
      const h = this.history(a.thread) ?? [],
        all = new Map((h[0]?.projection?.messages ?? []).map((m) => [m.id, m]));
      for (const e of h)
        if (e.kind === "event" && e.event?.type === "message.updated")
          all.set(e.event.payload.id, e.event.payload);
      return [...all.values()].map((m) => ({
        role: m.role,
        text: (m.text ?? "").slice(0, Number(a.chars ?? 200)),
      }));
    }
    if (what === "refresh") {
      const s = this.q("select slot from threads where id=?", a.thread)[0]?.slot;
      this.slotSocket(s)?.send(JSON.stringify({ k: "want", thread: a.thread }));
      await new Promise((r) => setTimeout(r, 700));
      return { ok: true };
    }
    if (what === "threads")
      return this.q(
        "select id, slot, project, place, length(row) size, substr(row, 1, 300) head from threads",
      );
    if (what === "build") return { build: this.env.BUILD ?? null };
    if (what === "asked")
      return this.q(
        "select i.id, i.thread, i.slot, i.tag, i.state, i.at, i.payload, t.row is null as missing from inbox i left join threads t on t.id=i.thread order by i.at",
      ).map((i) => {
        const p = JSON.parse(i.payload);
        return {
          ...i,
          payload: undefined,
          title: p.title ?? null,
          text: p.initialMessage?.text ?? p.text ?? null,
          project: p.projectId ?? null,
        };
      });
    if (what === "tailkinds")
      return this.history(a.thread)
        ?.slice(1)
        .map((e) => `${e.kind} ${e.event?.type ?? ""} ${e.event?.payload?.type ?? ""}`)
        .slice(-40);
    if (what === "set") {
      this.set(body.name, body.value);
      return { ok: true };
    }
    if (what === "crash") {
      const s = this.slot(a.slot);
      this.toBox(s.box, { k: "forget", name: s.name });
      this.log("slot and its folder destroyed on request", s.name);
      return { ok: true };
    }
    if (what === "die") {
      this.log("gateway told to die");
      await this.ctx.storage.sync();
      this.ctx.abort("asked to");
    }
    if (what === "age") {
      this.q("update boxes set at=at-? where name=?", Number(a.ms ?? 6e5), a.box);
      return { ok: true };
    }
    if (what === "wipe") {
      for (const b of this.q("select boat from boxes where boat is not null and state<>'gone'"))
        await this.boat.remove(b.boat).catch(() => {});
      for (const t of TABLES) this.q(`delete from ${t}`);
      return { ok: true };
    }
    return { error: "unknown" };
  },
};
