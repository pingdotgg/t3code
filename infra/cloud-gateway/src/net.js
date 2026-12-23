// The user's own Tailscale network. Every machine joins by itself when it starts or wakes, and leaves when it is given up.
import { ANON } from "./boat.js";
const API = "https://api.tailscale.com/api/v2",
  TAG = "tag:t3-cloud";
export const NET_OPTIONS = [
  {
    id: "tailscale",
    group: "Network",
    kind: "switch",
    def: false,
    title: "Put my cloud machines on my Tailscale network",
    help: "Threads can then reach your other devices, and your devices can reach them. Each machine joins by itself whenever it starts.",
  },
  {
    id: "tailscaleKey",
    group: "Network",
    kind: "secret",
    when: { tailscale: true },
    title: "Tailscale key",
    link: "https://login.tailscale.com/admin/settings/oauth",
    help: "Best is an OAuth client with the Auth Keys write scope: it keeps working, and machines only ever get a key that works once. A plain auth key works too, for up to 90 days.",
  },
  {
    id: "tailscaleTag",
    group: "Network",
    kind: "text",
    more: true,
    when: { tailscale: true },
    title: "Tag",
    place: TAG,
    help: "Optional. Lets your own Tailscale rules decide what these machines may reach. An OAuth client always needs one, and tag:t3-cloud is used if this is empty.",
  },
  {
    id: "tailscaleServer",
    group: "Network",
    kind: "text",
    more: true,
    when: { tailscale: true },
    title: "Own control server",
    place: "https://",
    help: "Only if you run Headscale instead of Tailscale.",
  },
];
export const Net = {
  netWanted() {
    return this.option("tailscale") && this.connected("tailscaleKey");
  },
  /** What a machine needs to join. A long-lived secret stays here: the machine gets a key that works once, for five minutes. */
  async netKey(name) {
    const key = await this.secret("tailscaleKey"),
      tag = this.option("tailscaleTag") || (key.startsWith("tskey-client-") ? TAG : "");
    if (!key.startsWith("tskey-client-")) return { key, tag };
    const id = key.split("-")[2],
      t = await fetch(`${API}/oauth/token`, {
        method: "POST",
        headers: { "user-agent": ANON },
        body: new URLSearchParams({
          client_id: id,
          client_secret: key,
          grant_type: "client_credentials",
        }),
      });
    if (!t.ok) throw new Error("Tailscale did not accept this OAuth client.");
    const r = await fetch(`${API}/tailnet/-/keys`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${(await t.json()).access_token}`,
        "content-type": "application/json",
        "user-agent": ANON,
      },
      body: JSON.stringify({
        description: `T3 Cloud ${name}`,
        expirySeconds: 300,
        capabilities: {
          devices: {
            create: {
              reusable: false,
              ephemeral: true,
              preauthorized: true,
              tags: tag.split(",").map((x) => x.trim()),
            },
          },
        },
      }),
    });
    const v = await r.json().catch(() => ({}));
    if (!r.ok)
      throw new Error(
        /tag/i.test(v.message ?? "")
          ? `Add ${tag} to tagOwners in your Tailscale rules, and give it to the OAuth client.`
          : (v.message ?? "Tailscale did not give out a key."),
      );
    return { key: v.key, tag: "" };
  },
  async joinNet(name) {
    const b = this.box(name);
    if (b?.role === "builder" || !this.boxSocket(name)) return;
    const was = this.get(`net:${name}`);
    if (!this.netWanted()) {
      if (was) {
        this.toBox(name, { k: "net", on: false });
        this.q("delete from kv where k=?", `net:${name}`);
      }
      return;
    }
    this.toBox(name, {
      k: "net",
      on: true,
      name: `t3-cloud-${name.slice(2)}`,
      server: this.option("tailscaleServer") || null,
    }); // it first says whether it is still in; only then is a key made
  },
  async fromNet(name, m) {
    if (m.need) {
      try {
        return void this.toBox(name, {
          k: "net",
          on: true,
          name: `t3-cloud-${name.slice(2)}`,
          server: this.option("tailscaleServer") || null,
          ...(await this.netKey(name)),
        });
      } catch (e) {
        m = { error: e.message };
      }
    }
    this.set(`net:${name}`, {
      at: Date.now(),
      ip: m.ip ?? null,
      name: m.name ?? null,
      error: m.error ?? null,
    });
    this.log(m.error ? "network not joined" : "network joined", {
      box: name,
      ...(m.error ? { why: m.error } : { name: m.name, ms: m.ms }),
    });
  },
  netState(id) {
    if (id !== "tailscale" || !this.option("tailscale")) return null;
    if (!this.connected("tailscaleKey")) return { ok: false, text: "Add a Tailscale key below" };
    const up = this.q("select name from boxes where state='up'")
        .map((b) => this.get(`net:${b.name}`))
        .filter(Boolean),
      bad = up.find((x) => x.error) ?? this.get("netError");
    if (bad?.error) return { ok: false, text: bad.error };
    const n = up.filter((x) => x.ip).length;
    return {
      ok: true,
      text: n ? `${n} machine${n === 1 ? "" : "s"} connected` : "Machines join when they start",
    };
  },
  async optionChanged(id) {
    if (/^tailscale/.test(id))
      for (const b of this.q("select name from boxes where state='up'")) {
        if (id !== "tailscale" && this.netWanted()) this.toBox(b.name, { k: "net", on: false });
        await this.joinNet(b.name);
      }
  },
};
