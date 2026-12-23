// Antigravity. Google allows its own program to run behind another app, but its sign-in may not leave that program. So it runs unmodified on the
// user's machine, the user signs in there with T3's own button, and the sign-in stays on that machine. Its threads are sent to that machine.
export const GOOGLE_OPTIONS = [
  {
    id: "antigravity",
    group: "Agents",
    kind: "switch",
    def: false,
    title: "Antigravity",
    help: "Google's own program, on your machine. Sign in once under Settings, Providers in the app, or add a Gemini key. The sign-in never leaves the machine, so Antigravity threads run on that one.",
  },
];
const IDLE = {
  instanceId: "antigravity",
  phase: "idle",
  flowId: null,
  authorizationUrl: null,
  expiresAt: null,
  message: null,
  interaction: null,
  credentialOwner: "provider",
};
export const Google = {
  /** How Antigravity signs in here: with the user's Google account, with their Gemini key, or not at all. */
  googleMode() {
    return !this.option("antigravity") ? null : this.connected("key.gemini") ? "key" : "account";
  },
  googleBox() {
    const g = this.get("google"),
      b = g && this.box(g.box);
    return b && !["retired", "gone", "kept"].includes(b.state) ? b : null;
  },
  /** The agent a waiting slot is for, as far as we know it before its T3 runs. */
  agentOf(slot) {
    const t = this.q(
      "select row from threads where slot=? and row is not null order by rowid limit 1",
      slot,
    )[0];
    if (t) return JSON.parse(t.row).modelSelection?.instanceId ?? null;
    const i = this.q(
      "select payload from inbox where slot=? and tag='orchestration.launchThread' limit 1",
      slot,
    )[0];
    return (
      (i && JSON.parse(i.payload).modelSelection?.instanceId) ?? this.get(`agent:${slot}`) ?? null
    );
  },
  needsGoogle(slot) {
    return (
      this.googleMode() === "account" && !!this.googleBox() && this.agentOf(slot) === "antigravity"
    );
  },
  googleState() {
    const m = this.googleMode();
    if (!m) return null;
    if (m === "key") return { ok: true, text: "Uses your Gemini key" };
    const b = this.googleBox(),
      p = this.get("provider:antigravity");
    return b && p?.auth?.status === "authenticated"
      ? {
          ok: true,
          text: `Signed in${(p.auth.email ?? p.auth.label) ? ` as ${p.auth.email ?? p.auth.label}` : ""}`,
        }
      : {
          ok: false,
          text: this.get("google")
            ? "Its machine was replaced. Sign in again in the app: Settings, Providers"
            : "Sign in in the app: Settings, Providers",
        };
  },
  /** What a slot's own T3 says about Antigravity, which only it can know: signed in or not, and which models the account has. */
  fromGoogle(slot, m) {
    const box = this.slot(slot)?.box,
      had = this.get("provider:antigravity"),
      inNow = m.v.auth?.status === "authenticated";
    if (!inNow && this.get("google") && this.get("google").box !== box) return; // some other machine, which was never signed in
    this.set("provider:antigravity", m.v);
    if (this.googleMode() === "account") {
      if (inNow && this.get("google")?.box !== box) {
        this.set("google", { box, at: Date.now() });
        this.log("google signed in", box);
      }
      if (inNow)
        for (const s of this.q(
          "select name from slots where box=? and state='up' and name<>?",
          box,
          slot,
        ))
          this.slotSocket(s.name)?.send('{"k":"google"}');
      if (!inNow && had?.auth?.status === "authenticated" && this.get("google")?.box === box) {
        this.q("delete from kv where k='google'");
        this.log("google signed out", box);
      }
    }
    this.tellConfig();
  },
  /** T3's sign-in buttons. The conversation belongs to one T3 on one machine, so all of it goes there. */
  async googleAuth(socket, ws, id, f) {
    const verb = f.tag.slice("provider.auth.".length),
      now = Date.now(),
      ready = (n) => n && this.slotSocket(n)?.deserializeAttachment().ready;
    let at = this.get("googleSlot");
    if (!ready(at)) at = null;
    if (verb === "subscribe") {
      this.q(
        "insert or replace into subs(ws,req,frame,thread) values(?,?,?,'google')",
        ws,
        id,
        JSON.stringify(f),
      );
      if (at) this.slotSocket(at).send(JSON.stringify({ k: "rpc", c: ws, f, root: null }));
      else this.chunk(ws, id, [IDLE]);
      return;
    } // merely opening the settings starts nothing
    if (!at) {
      if (verb !== "start")
        return this.fail(ws, id, "This sign-in is no longer active. Start it again.");
      if (!this.connected("boat"))
        return this.fail(ws, id, "Connect your Boat account in T3 Cloud's settings first.");
      const box = this.googleBox()?.name,
        focus = socket.deserializeAttachment().focus,
        seen = focus && this.q("select slot from threads where id=?", focus)[0]?.slot,
        up = this.q(
          "select name, box from slots where state='up' and coalesce(role,'')<>'builder'",
        ).filter((s) => ready(s.name) && (!box || s.box === box));
      at = up.find((s) => s.name === seen)?.name ?? up[0]?.name;
      if (!at) {
        at = this.newSlot(`g-${crypto.randomUUID().slice(0, 8)}`, { spare: 1 });
        this.set(`agent:${at}`, "antigravity");
        this.log("starting a machine to sign in on", at);
        this.q("update slots set hold=? where name=?", now + 300_000, at);
        await this.fleet();
      }
      this.set("googleSlot", at);
    }
    this.q("update slots set quiet=?, hold=? where name=?", now, now + 300_000, at);
    this.soon(5000);
    const mine = this.q("select frame from subs where ws=? and thread='google'", ws).map((x) =>
      JSON.parse(x.frame),
    );
    if (verb === "start")
      for (let i = 0; i < 300 && !ready(at); i++) await new Promise((ok) => setTimeout(ok, 250));
    if (!ready(at))
      return this.fail(ws, id, "Your machine did not start in time. Please try again.");
    const s = this.slotSocket(at);
    if (verb === "start")
      for (const x of mine) s.send(JSON.stringify({ k: "rpc", c: ws, f: x, root: null }));
    s.send(JSON.stringify({ k: "rpc", c: ws, f, root: null }));
  },
};
