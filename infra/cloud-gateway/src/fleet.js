// Machines ("boxes") and the private T3 each thread gets on one ("slots"). policy.mjs decides; this file carries it out.
// Every placement raises the slot's lease number, so whoever holds an older number knows it was replaced, however long it was cut off.
import { sign } from "./auth.js";
import * as P from "./policy.mjs";
export const DEAD_MS = 15_000;
const SLOT_START_MS = 45_000,
  BOX_START_MS = 60_000,
  WARM_MS = 570_000;
const OWN = {
  // settings the policy does not know about: [default, lowest, highest, what it trades]
  slotMaxMb: [
    3000,
    256,
    64000,
    "Most memory one thread may use before it is ended, so its neighbours are not. Heavy builds need more.",
  ],
  extraStartDollars: [
    1,
    0,
    100,
    "Most to spend per day on machine starts beyond the plan. One costs as much as about 100 minutes of a small machine.",
  ],
  subagentsPerSlot: [
    4,
    1,
    16,
    "Sub-agents of one parent that work side by side in one T3, each in its own checkout: more start at once, fewer share one memory limit.",
  ],
  keepHours: [
    24,
    1,
    336,
    "How long a stopped machine is kept before it is deleted. Threads keep their saved copy.",
  ],
};
export const ALL_KNOBS = { ...P.KNOBS, ...OWN };
const PLACED = "('starting','up','dozing','stopping')";

export const Fleet = {
  slot(n) {
    return this.q("select * from slots where name=?", n)[0];
  },
  box(n) {
    return this.q("select * from boxes where name=?", n)[0];
  },
  knobs() {
    const own = this.get("knobs") ?? {},
      mine = Object.fromEntries(Object.entries(OWN).map(([k, d]) => [k, own[k] ?? d[0]]));
    return {
      ...P.knobs(Object.fromEntries(Object.entries(own).filter(([k]) => k in P.KNOBS))),
      ...mine,
    };
  },
  heard(ws) {
    return Math.max(
      this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0,
      ws.deserializeAttachment()?.at ?? 0,
    );
  },
  alive(ws) {
    return !!ws && Date.now() - this.heard(ws) < DEAD_MS;
  },
  slotSocket(name) {
    const e = this.slot(name)?.epoch;
    return this.ctx
      .getWebSockets(`slot:${name}`)
      .find((w) => w.readyState === 1 && w.deserializeAttachment().epoch === e);
  },
  boxSocket(name) {
    return this.ctx.getWebSockets(`box:${name}`).find((w) => w.readyState === 1);
  },
  toBox(name, o) {
    const w = this.boxSocket(name);
    w?.send(JSON.stringify(o));
    return !!w;
  },
  /** Messages whose turn has not finished, plus one if an agent is working for any other reason. */
  /** The same, without counting someone who is only looking around. */
  working(slot) {
    return (
      this.q(
        "select (select count(*) from inbox where slot=?1 and state in('new','sent','running')) + (select coalesce(busy,0)>0 from slots where name=?1) n",
        slot,
      )[0]?.n ?? 0
    );
  },
  unfinished(slot) {
    return (
      this.q(
        "select (select count(*) from inbox where slot=?1 and state in('new','sent','running')) + (select coalesce(busy,0)>0 or coalesce(hold,0)>?2 from slots where name=?1) n",
        slot,
        Date.now(),
      )[0]?.n ?? 0
    );
  },
  async budget() {
    const b = this.get("budget");
    if (b && Date.now() - b.at < 60_000) return b;
    const n = {
        at: Date.now(),
        ...(await this.boat.startsLeft().catch((e) => {
          this.log("limits unknown", String(e.message));
          return { left: b?.left ?? 50, limit: b?.limit, used: b?.used, price: b?.price ?? 0 };
        })),
      },
      all = {
        ...n,
        spent: this.q(
          "select coalesce(sum(paid),0) d from uptime where up>?",
          Date.now() - 864e5,
        )[0].d,
      };
    this.set("budget", all);
    return all;
  },

  // ---------- the one place where decisions are made ----------
  view() {
    const slots = this.q(`select * from slots where box is not null and state in${PLACED}`);
    return this.q(
      "select * from boxes where state in('starting','up','asleep','draining') and coalesce(role,'')<>'builder'",
    ).map((b) => {
      const load = JSON.parse(b.load ?? "{}"),
        mem = Object.fromEntries((load.slots ?? []).map((s) => [s.name, s.memMb])),
        mine = slots.filter((s) => s.box === b.name);
      return {
        name: b.name,
        type: b.type,
        state: b.state,
        since: b.at,
        born: b.born ?? b.at,
        cpu: load.cpu ?? 0,
        memUsedMb: load.memUsedMb ?? 0,
        memTotalMb: load.memTotalMb ?? 0,
        projects: [...new Set(mine.map((s) => s.project).filter(Boolean))],
        slots: mine.map((s) => ({
          name: s.name,
          thread: s.spare ? null : s.name,
          projectId: s.project,
          active: s.state === "starting" || (s.state === "up" && this.unfinished(s.name) > 0),
          starting: s.state === "starting",
          memMb: mem[s.name] ?? 0,
          quietSince: s.quiet ?? s.at,
          spare: !!s.spare,
        })),
      };
    });
  },
  /** Looks at everything, asks the policy what should change, and does it. Safe to call at any time: from reading to writing there is no pause. */
  async fleet() {
    const b = await this.budget(),
      now = Date.now(),
      k = this.knobs(),
      price = b.price ?? null;
    const waiting = this.q(
      `select * from slots where state not in${PLACED} and coalesce(role,'')<>'builder' union select s.* from slots s join boxes x on x.name=s.box where s.state='dozing' and x.state='asleep'`,
    ).filter(
      (s) =>
        this.unfinished(s.name) > 0 &&
        !(s.tries > 2 && now - s.at < Math.min(120_000, 2000 * 2 ** s.tries)),
    );
    // After about ten minutes a stopped machine is only a disk. Waking it costs the same start as a new machine and is slower, so it is woken only for a thread with files too large to have been saved.
    const cold = (n) => {
        const b = n && this.box(n);
        return !!b && b.state === "asleep" && now - b.at >= WARM_MS;
      },
      google = this.googleBox()?.name,
      wants = new Set(
        google ? waiting.filter((s) => this.needsGoogle(s.name)).map((s) => s.name) : [],
      ),
      keep = new Set([
        ...waiting.filter((s) => s.big && cold(s.box)).map((s) => s.box),
        ...(wants.size ? [google] : []),
      ]);
    const threads = waiting.map((s) => ({
      id: s.name,
      projectId: s.project,
      active: true,
      lastActive: s.at,
      home: s.box,
      urgent: !!s.story,
      ...(wants.has(s.name) ? { pinned: google } : cold(s.box) && s.big ? { pinned: s.box } : {}),
    }));
    const budget = {
      startsLeftToday: b.left,
      startsPerDay: b.limit ?? 0,
      dayEndsAt: now + 864e5,
      startsLeftThisMinute: b.minute ?? 10,
      paidStartsLeft:
        price === null
          ? 0
          : price === 0
            ? 999
            : Math.max(0, Math.floor((k.extraStartDollars - (b.spent ?? 0)) / price + 1e-9)),
    };
    const actions = P.tick(
        this.view().filter((b) => !cold(b.name) || keep.has(b.name)),
        threads,
        budget,
        k,
        now,
      ),
      real = {},
      name = (n) => real[n] ?? n,
      jobs = [];
    for (const a of actions) {
      if (a.do === "startBox") {
        real[a.box] = this.addBox(a.type);
        jobs.push(() => this.createBox(name(a.box)));
      }
      if (a.do === "wakeBox") jobs.push(() => this.wakeBox(a.box));
      if (a.do === "startSlot") {
        this.assign(a.thread, name(a.box), now);
        jobs.push(
          () =>
            this.box(name(a.box))?.state === "up" &&
            this.slot(a.thread).state === "starting" &&
            !this.alive(this.slotSocket(a.thread)) &&
            this.startSlot(a.thread),
        );
      }
      if (a.do === "stopSlot" || a.do === "moveSlot") {
        const n = a.slot ?? a.thread;
        if (this.slot(n)?.spare) {
          this.toBox(a.box ?? a.from, { k: "forget", name: n });
          this.q("delete from slots where name=?", n);
        } else {
          this.q("update slots set state='stopping', at=? where name=?", now, n);
          this.slotSocket(n)?.send('{"k":"sleep"}');
        }
        this.log("slot sleep", { slot: n, why: a.why ?? "moving" });
      }
      if (a.do === "drainBox") {
        this.q("update boxes set state='draining' where name=?", a.box);
        this.log("box draining", { box: a.box, why: a.why });
      }
      if (a.do === "sleepBox") jobs.push(() => this.sleepBox(a.box));
      if (a.do === "stockSpare") {
        const n = this.newSlot(`s-${crypto.randomUUID().slice(0, 8)}`, { spare: 1 });
        this.assign(n, a.box, now);
        jobs.push(() => this.startSlot(n));
      }
    }
    const left = waiting.filter((s) => !["starting"].includes(this.slot(s.name).state));
    for (const s of left)
      if (s.state !== "waiting") {
        this.q(
          "update slots set state=case when state='dozing' then state else 'waiting' end where name=?",
          s.name,
        );
        this.step(
          s.name,
          "machine",
          "running",
          budget.startsLeftToday <= 0 && budget.paidStartsLeft <= 0
            ? "Today's limit for starting machines is reached. This starts when a running machine has room. You can raise the limit in T3 Cloud's settings"
            : "All your machines are busy. This starts as soon as one is free",
        );
        this.log("waiting for a machine", {
          slot: s.name,
          startsLeft: b.left,
          paidLeft: budget.paidStartsLeft,
        });
      }
    if (left.length) this.soon(3000);
    await Promise.all(jobs.map((j) => j()));
  },
  assign(name, box, now) {
    const s = this.slot(name),
      b = this.box(box);
    if (s.state === "dozing" && s.box === box && b.state === "asleep" && now - b.at < WARM_MS)
      this.q("update slots set state='starting', at=? where name=?", now, name); // same run, memory intact
    else
      this.q(
        "update slots set box=?, epoch=epoch+1, tries=coalesce(tries,0)+1, state='starting', at=?, quiet=null where name=?",
        box,
        now,
        name,
      );
    this.log("placed", {
      slot: name,
      box,
      state: b.state,
      type: b.type,
      lease: this.slot(name).epoch,
    });
    this.soon(5000);
    const asleep = b.state === "asleep",
      cold = asleep && now - b.at >= WARM_MS,
      size = { small: "", default: "larger ", large: "large " }[b.type] ?? "";
    if (b.state === "up")
      this.step(name, "machine", "done", "Using a machine that is already running");
    else
      this.step(
        name,
        "machine",
        "running",
        cold
          ? "Waking the machine with this thread's large files. After a long sleep this can take a minute"
          : asleep || b.boat
            ? "Waking your machine"
            : `Starting a new ${size}machine from your saved image`,
      );
  },

  // ---------- slots ----------
  /** Blank spares that never got used, and head starts nobody followed up, are not worth keeping once their machine is cold. */
  dropOldSpares(now) {
    for (const s of this.q(
      "select name, box from slots where spare=1 and state='up' and coalesce(version,'')<>?",
      this.env.ADDON ?? "",
    )) {
      this.toBox(s.box, { k: "forget", name: s.name });
      this.q("delete from slots where name=?", s.name);
      this.keepProgress(s.name, null);
    }
    for (const s of this.q(
      "select s.name, s.box from slots s left join boxes b on b.name=s.box where s.spare=1 and s.project is not null and coalesce(s.hold,0)<? and (s.box is null or s.state in('asleep','new','waiting') or (b.state='asleep' and b.at<?))",
      now,
      now - WARM_MS,
    )) {
      if (s.box) this.toBox(s.box, { k: "forget", name: s.name });
      this.q("delete from slots where name=?", s.name);
      this.keepProgress(s.name, null);
    }
  },
  newSlot(name, { project = null, spare = 0, role = null } = {}) {
    this.q(
      "insert or ignore into slots(name, epoch, state, at, project, spare, role) values(?,0,'new',?,?,?,?)",
      name,
      Date.now(),
      project,
      spare ? 1 : 0,
      role,
    );
    return name;
  },
  async startSlot(name) {
    this.step(name, "machine", "done");
    this.step(name, "agent", "running", "Starting T3 Code");
    if (!this.q("select 1 from copy where slot=? limit 1", name).length && this.slotRepoName(name))
      this.step(name, "checkout", "running", `Copying ${this.slotRepoName(name)}`);
    const s = this.slot(name),
      k = this.knobs(),
      fresh =
        !this.q("select 1 from copy where slot=? limit 1", name).length &&
        !this.q("select 1 from steps where slot=? limit 1", name).length;
    this.toBox(s.box, {
      k: "start",
      memMb: k.slotMaxMb,
      slot: {
        name,
        epoch: s.epoch,
        fresh,
        spare: !!s.spare,
        role: s.role,
        git: this.get("git") ?? { name: "T3 Cloud", email: "cloud@t3.local" },
        settings: this.get("settings") ?? null,
        project: fresh
          ? (this.q("select id, title, repo from projects where id=?", s.project ?? "")[0] ?? null)
          : null,
        plain: !!this.get(`plain:${name}`),
        cloud:
          s.role !== "builder" && this.option("cloudToCloud")
            ? await sign(this.env, "pair", `${this.ctx.id.name}~${crypto.randomUUID()}`, 600_000)
            : null,
        google: s.role === "builder" ? "account" : this.googleMode(),
        token: await sign(this.env, "slot", `${this.ctx.id.name}~${name}~${s.epoch}`, 6 * 864e5),
      },
    });
  },
  /** Is this slot with work really running? If not, write the run off and ask for a new place. */
  async ensureSlot(name) {
    const now = Date.now(),
      s = this.slot(name),
      ws = this.slotSocket(name),
      b = s.box && this.box(s.box);
    if (s.state === "up" && this.alive(ws) && ws.deserializeAttachment().ready) return;
    if (s.state === "starting" && now - s.at < SLOT_START_MS) return;
    if (s.state === "stopping" && now - s.at > 10_000)
      this.q("update slots set state='asleep' where name=?", name);
    if (["up", "starting"].includes(s.state) && b && b.state !== "asleep") {
      if (await this.boxDead(b)) return this.loseBox(b.name, "stopped responding");
      if (!this.alive(this.boxSocket(b.name))) return this.soon(1000); // cut off, but the lease has not run out yet
      if (this.alive(this.slotSocket(name)) && s.state === "up") return;
      if (s.state === "up" && !this.slotSocket(name) && now - (s.seen ?? 0) < 2500)
        return this.soon(1000); // it may only be redialling
      this.toBox(b.name, { k: "stop", name });
      this.cutOff(name, s.state === "up" ? "stopped responding" : "never came up");
      this.q("update slots set state='lost' where name=?", name); // the machine is fine, its T3 is not
    }
    return this.fleet();
  },
  /** Dead only when the lease has surely run out over there, or when Boat itself says the machine is off. A closed socket alone proves nothing. */
  async boxDead(b) {
    if (b.state === "starting")
      return Date.now() - b.at > (this.get(`cold:${b.name}`) ? 300_000 : BOX_START_MS);
    if (this.alive(this.boxSocket(b.name))) return false;
    if (Date.now() - (b.seen ?? b.at) > DEAD_MS) return true;
    const v =
      b.boat &&
      (await this.boat.get(b.boat).catch((e) => (e.status === 404 ? { state: "deleted" } : null)));
    return !!v && ["archived", "archiving", "error", "deleted"].includes(v.state);
  },
  /** The run on that machine is over as far as we are concerned. Whatever it was doing is now "unknown" until someone finds out. */
  cutOff(name, why) {
    const ws = this.slotSocket(name),
      s = this.slot(name),
      lostAt = Math.max(
        ws ? this.heard(ws) : (s.seen ?? Date.now()),
        this.q("select max(coalesce(ended, at)) t from steps where slot=?", name)[0].t ?? 0,
      );
    this.log("cut off", { slot: name, box: s.box, why });
    this.q(
      "update steps set state='unknown', ended=? where slot=? and state='running'",
      lostAt,
      name,
    );
    if (this.working(name))
      this.q(
        "update slots set story=? where name=?",
        JSON.stringify({
          ...(JSON.parse(s.story ?? "null") ?? { lostAt, why, box: s.box, epoch: s.epoch }),
          copyAt: this.q("select max(at) t from copy where slot=?", name)[0].t,
        }),
        name,
      );
    this.q("update inbox set state='new' where slot=? and state in('sent','running')", name);
    if (ws) {
      ws.send(JSON.stringify({ k: "replaced", epoch: s.epoch + 1 }));
      ws.serializeAttachment({ ...ws.deserializeAttachment(), old: true, ready: false });
    }
  },
  /** A slot nobody uses yet: one already holding this project first, then any blank one, then one of this project's that is still on its way. */
  takeSpare(project, agent) {
    const now = Date.now(),
      all = this.q(
        "select s.*, b.state bstate, b.at bat from slots s left join boxes b on b.name=s.box where s.spare=1",
      ).filter(
        (s) =>
          (!s.project || s.project === project) &&
          (agent !== "antigravity" ||
            this.googleMode() !== "account" ||
            !this.googleBox() ||
            s.box === this.googleBox().name),
      ),
      current = this.env.ADDON ?? "";
    const ready = (s) => {
      const w = this.slotSocket(s.name);
      return (
        s.state === "up" &&
        (s.version ?? "") === current &&
        this.alive(w) &&
        w.deserializeAttachment().ready
      );
    };
    const s =
      all.find((x) => x.project && ready(x)) ??
      all.find(ready) ??
      all.find(
        (x) => (x.project || x.hold > now) && x.state === "starting" && now - x.at < SLOT_START_MS,
      ) ??
      all.find(
        (x) =>
          x.project &&
          x.state === "dozing" &&
          x.bstate === "asleep" &&
          now - x.bat < WARM_MS &&
          (x.version ?? "") === current,
      );
    if (!s) return;
    this.q("update slots set spare=0, project=?, hold=null where name=?", project, s.name);
    this.log("spare used", { slot: s.name, was: s.state });
    this.soon(500);
    return s.name;
  },
  /** Someone just chose this project and will write to it soon. */
  async headStart(project) {
    if (
      !this.connected("boat") ||
      this.q(
        "select 1 from slots where spare=1 and project=? and state in('starting','up') limit 1",
        project,
      ).length
    )
      return;
    const n = this.newSlot(`s-${crypto.randomUUID().slice(0, 8)}`, { spare: 1, project });
    this.q("update slots set hold=? where name=?", Date.now() + 90_000, n);
    this.log("head start", n);
    this.waitStart(n, { work: true, copyRepo: true });
    await this.fleet();
  },

  // ---------- boxes ----------
  addBox(type) {
    const name = `b-${crypto.randomUUID().slice(0, 8)}`,
      now = Date.now();
    this.q(
      "insert into boxes(name, type, state, at, born) values(?,?,'starting',?,?)",
      name,
      type,
      now,
      now,
    );
    return name;
  },
  payStart() {
    const l = this.get("budget");
    if (!l) return 0;
    const paid = l.left > 0 ? 0 : (l.price ?? 0);
    this.set("budget", {
      ...l,
      left: Math.max(0, l.left - 1),
      used: (l.used ?? 0) + 1,
      spent: (l.spent ?? 0) + paid,
    });
    return paid;
  },
  meter(name, on, how) {
    const b = this.box(name);
    this.q("update uptime set down=? where box=? and down is null", Date.now(), name);
    if (on)
      this.q(
        "insert into uptime(box, type, up, how, paid) values(?,?,?,?,?)",
        name,
        b.type,
        Date.now(),
        how,
        how === "warm" ? 0 : this.payStart(),
      );
  },
  async createBox(name) {
    const t = Date.now(),
      b = this.box(name),
      key = b.key ?? crypto.randomUUID();
    this.q("update boxes set key=? where name=?", key, name); // written down first, so a gateway that dies half way asks for the same VM, not a second one
    try {
      const v = await this.boat.create({
        key,
        type: b.type,
        from: this.env.BASE,
        name: `${this.env.LAB}-${name}`,
        labels: { "t3.lab": this.env.LAB, "t3.track": "core" },
        files: [await this.badge(name)],
      });
      this.q("update boxes set boat=? where name=?", v.id, name);
      this.meter(name, true, "start");
      this.log("box start", { box: name, type: b.type, ms: Date.now() - t });
    } catch (e) {
      this.log("box start failed", { box: name, e: String(e.message) });
      this.q("update boxes set state='gone' where name=?", name);
      this.q(
        "update slots set state='waiting', box=null, at=? where box=? and state='starting'",
        Date.now(),
        name,
      );
      await this.soon(3000);
    }
  },
  async badge(name) {
    return {
      path: "/home/user/box.json",
      content: JSON.stringify({
        hub: this.env.HUB_URL,
        name,
        token: await sign(this.env, "box", `${this.ctx.id.name}~${name}`, 3e10),
      }),
    };
  },
  async wakeBox(name) {
    const b = this.box(name),
      t = Date.now(),
      warm = t - b.at < WARM_MS;
    if (b.state !== "asleep") return;
    this.set(`cold:${name}`, !warm);
    this.q("update boxes set state='starting', at=? where name=?", t, name);
    try {
      await this.boat.resume(b.boat);
      this.meter(name, true, warm ? "warm" : "resume");
      this.log("box wake", { box: name, warm, ms: Date.now() - t });
    } catch (e) {
      this.log("box wake failed", { box: name, e: String(e.message), code: e.code });
      await this.loseBox(name, "could not be woken");
    }
  },
  async sleepBox(name) {
    const b = this.box(name);
    if (
      !["up", "draining"].includes(b?.state) ||
      this.view()
        .find((x) => x.name === name)
        ?.slots.some((s) => s.active)
    )
      return;
    const socks = [
      this.boxSocket(name),
      ...this.q("select name from slots where box=?", name).map((s) => this.slotSocket(s.name)),
    ];
    this.q("update boxes set state='asleep', at=? where name=?", Date.now(), name);
    this.q("update slots set state='dozing' where box=? and state='up'", name);
    this.q("update slots set state='asleep' where box=? and state='stopping'", name);
    this.meter(name, false);
    this.log("box sleep", name);
    for (const w of socks) w?.close(4002, "sleep");
    await this.boat
      .stop(b.boat, { exact: true })
      .catch((e) => this.log("box sleep failed", { box: name, e: String(e.message) }));
  },
  /** A machine is written off. It is told so if it can hear us, and Boat is asked to stop it until Boat says it is off. */
  async loseBox(name, why) {
    const b = this.box(name);
    if (["retired", "gone"].includes(b.state)) return;
    const mine = this.q(`select name, spare from slots where box=? and state in${PLACED}`, name);
    this.log("box lost", { box: name, why, slots: mine.length });
    this.q("update boxes set state='retired', at=? where name=?", Date.now(), name);
    this.meter(name, false);
    for (const s of mine) {
      this.cutOff(s.name, why);
      if (!s.spare && this.working(s.name)) {
        this.waitStart(s.name, { work: true });
        this.step(
          s.name,
          "machine",
          "running",
          "Your machine stopped responding. Continuing on another one",
        );
      }
      if (s.spare) this.q("delete from slots where name=?", s.name);
      else
        this.q(
          "update slots set state=?, box=null, tries=0 where name=?",
          this.unfinished(s.name) ? "lost" : "asleep",
          s.name,
        );
    }
    this.toBox(name, { k: "replaced" });
    await this.soon(1000);
    return this.fleet();
  },
  async fromBox(name, m, ws) {
    if (m.k === "hello") {
      const b = this.box(name);
      if (["retired", "gone"].includes(b.state)) return ws.send(JSON.stringify({ k: "replaced" }));
      this.q(
        "update boxes set state=?, at=?, load=?, boot=?, version=? where name=?",
        b.role === "builder" ? "building" : b.state === "draining" ? "draining" : "up",
        b.state === "up" ? b.at : Date.now(),
        JSON.stringify(m),
        m.boot,
        m.version ?? null,
        name,
      );
      this.log("box ready", { box: name, slots: m.slots.length });
      ws.send(JSON.stringify({ k: "keys", ssh: this.get("ssh") ?? [] }));
      await this.joinNet(name);
      for (const { name: s } of this.q(
        "select name from slots where box=? and state='starting'",
        name,
      ))
        this.step(s, "machine", "done", "Your machine is ready");
      const there = Object.fromEntries(m.slots.map((s) => [s.name, s.epoch])),
        mine = this.q("select * from slots where box=?", name);
      let again = false;
      for (const s of mine) {
        if (there[s.name] === s.epoch) continue;
        if (s.state === "starting") await this.startSlot(s.name);
        else if (["up", "dozing"].includes(s.state)) {
          const work = this.unfinished(s.name);
          if (work) this.cutOff(s.name, "restarted");
          this.q("update slots set state=? where name=?", work ? "lost" : "asleep", s.name);
          again ||= work > 0;
        }
      }
      for (const f of m.folders ?? [])
        if (!mine.some((s) => s.name === f)) ws.send(JSON.stringify({ k: "forget", name: f }));
      if (again) await this.fleet();
      return this.soon(5000);
    }
    if (m.k === "load")
      return void this.q("update boxes set load=? where name=?", JSON.stringify(m), name);
    if (m.k === "net") return this.fromNet(name, m);
    if (m.k === "off") return this.log("replaced box has stopped all its work", name);
    if (m.k === "note") return this.log("box note", { box: name, v: m.v });
    if (m.k === "cleaned") return this.saveBase(name);
  },

  // ---------- on a timer ----------
  async runFleet(now) {
    for (const b of this.q(
      "select name from boxes where state='up' and coalesce(version,'')<>? and coalesce(role,'')<>'builder'",
      this.env.ADDON ?? "",
    )) {
      if (this.q("select 1 from slots where box=? and state='starting' limit 1", b.name).length)
        continue;
      for (const s of this.q("select name from slots where box=? and spare=1", b.name)) {
        this.toBox(b.name, { k: "forget", name: s.name });
        this.q("delete from slots where name=?", s.name);
      }
      this.toBox(b.name, { k: "update" });
      this.log("box updating", b.name);
    }
    for (const s of this.q(
      "select s.name from slots s left join boxes b on b.name=s.box where s.state='up' and coalesce(s.role,'')<>'builder' and coalesce(b.state,'gone') in('gone','kept','retired')",
    )) {
      this.log("was up with no machine", s.name);
      this.q(
        "update slots set state=?, box=null where name=?",
        this.unfinished(s.name) ? "lost" : "asleep",
        s.name,
      );
    }
    this.dropOldSpares(now);
    let again = Infinity;
    const k = this.knobs(),
      busy = this.q(
        "select slot from inbox where state in('new','sent','running') union select name from slots where (busy>0 or coalesce(hold,0)>?) and coalesce(role,'')<>'builder'",
        now,
      );
    for (const { slot } of busy) await this.ensureSlot(slot);
    if (busy.length) again = 5000;
    await this.fleet();
    for (const b of this.view()) {
      if (!["up", "draining"].includes(b.state) || b.slots.some((s) => s.active)) continue;
      again = Math.min(
        again,
        Math.max(
          1000,
          Math.max(b.since, ...b.slots.map((s) => s.quietSince)) +
            P.boxIdleMs(
              k,
              {
                startsLeftToday: this.get("budget")?.left ?? 0,
                startsPerDay: this.get("budget")?.limit ?? 0,
                dayEndsAt: now + 864e5,
              },
              now,
            ) -
            now +
            200,
        ),
      );
    }
    for (const b of this.q("select * from boxes where state in('up','draining')"))
      if (now - (b.ttl ?? b.at) > 25 * 60_000) {
        this.q("update boxes set ttl=? where name=?", now, b.name);
        await this.boat.keepOn(b.boat).catch((e) => this.log("keep on failed", String(e.message)));
      } else again = Math.min(again, 26 * 60_000);
    for (const b of this.q("select * from boxes where state in('asleep','kept')")) {
      const left =
        b.at +
        (b.name === this.get("google")?.box && this.googleMode() === "account"
          ? 13 * 24
          : k.keepHours) *
          3.6e6 -
        now;
      if (left > 0) {
        again = Math.min(again, left + 1000);
        continue;
      }
      this.q("update slots set state='asleep', box=null where box=?", b.name);
      this.q("update boxes set state='gone' where name=?", b.name);
      this.log("box deleted", b.name);
      await this.boat.remove(b.boat).catch((e) => this.log("remove refused", String(e.message)));
    }
    for (const b of this.q("select * from boxes where state='retired'")) {
      // keep asking until Boat confirms the replaced machine is off
      const wait = b.at + 8000 - now;
      if (!b.boat) {
        this.q("update boxes set state='gone' where name=?", b.name);
        continue;
      }
      if (wait > 0) {
        again = Math.min(again, wait + 100);
        continue;
      } // time for it to hand over what it knows
      const v = await this.boat
        .get(b.boat)
        .catch((e) => ({ state: e.status === 404 ? "deleted" : "unknown" }));
      if (v.state === "deleted") {
        this.q("update boxes set state='gone' where name=?", b.name);
        this.log("replaced box is gone", b.name);
        continue;
      }
      if (v.state === "archived") {
        this.q("update boxes set state='kept', at=? where name=?", now, b.name);
        this.log("replaced box is off, disk kept", { box: b.name, ms: now - b.at });
        continue;
      } // its disk may hold large files we never copied
      if (now - b.at > 120_000)
        await this.boat.remove(b.boat).then(
          () => this.log("replaced box would not stop, deleted", b.name),
          (e) => this.log("remove refused", { box: b.name, status: e.status }),
        ); // a stop can hang for good when the machine is already dead
      else if (!["archiving", "stopping"].includes(v.state))
        await this.boat
          .stop(b.boat)
          .catch((e) => this.log("stop refused", { box: b.name, code: e.code }));
      again = Math.min(again, 4000);
    }
    return again;
  },
};
