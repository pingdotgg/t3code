// The only file that knows which company runs the VMs.
export const ANON = "t3-cloud"; // what outside services see as the caller
export class Boat {
  /** `key` finds this user's own Boat key. */
  constructor(key) {
    this.key = key;
  }
  async call(method, path, body, headers = {}, key = null) {
    key ??= await this.key();
    if (!key) throw Object.assign(new Error("no Boat account"), { code: "no_account", status: 0 });
    const r = await fetch(`https://boat.dev/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...headers },
      body: body && JSON.stringify(body),
    });
    const text = await r.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { text: text.slice(0, 200) };
    }
    if (!r.ok)
      throw Object.assign(
        new Error(
          `boat ${method} ${path.split("/").slice(0, 2).join("/")} ${r.status} ${data.code ?? data.error?.code ?? ""}`,
        ),
        { status: r.status, code: data.code ?? data.error?.code },
      );
    return data;
  }
  create({ key, ...body }) {
    return this.call(
      "POST",
      "/sandboxes",
      { type: "small", noEnv: true, ttlSeconds: 3600, ...body },
      { "Idempotency-Key": key },
    ).then((d) => d.sandbox ?? d);
  }
  get(id) {
    return this.call("GET", `/sandboxes/${id}`).then((d) => d.sandbox ?? d);
  }
  resume(id) {
    return this.call("POST", `/sandboxes/${id}/resume`, { ttlSeconds: 3600 });
  }
  keepOn(id) {
    return this.call("PATCH", `/sandboxes/${id}`, { ttlSeconds: 3600, extendOnly: true });
  }
  stop(id, body = {}) {
    return this.call("POST", `/sandboxes/${id}/stop`, body);
  }
  remove(id) {
    return this.call("DELETE", `/sandboxes/${id}`, undefined, { "X-Ascii-Confirm-Delete": id });
  }
  save(id, name) {
    return this.call("POST", "/saved-snapshots", { sandboxId: id, name, exact: true });
  }
  saved(name) {
    return this.call("GET", `/saved-snapshots/${name}`);
  }
  async plan(key) {
    const d = await this.call("GET", "/limits", undefined, {}, key),
      l = d.limits ?? d;
    return {
      plan: l.sandboxPlanDollars ? `$${l.sandboxPlanDollars} a month` : (l.accountPlan ?? null),
      startsUsed: l.starts?.day?.used ?? null,
      startsLimit: l.starts?.day?.limit ?? null,
      hoursLeft: l.planIncluded?.vmHoursRemaining ?? null,
      wallet: l.wallet?.balanceDollars ?? null,
    };
  }
  /** Machine starts left inside the plan, and what the next one costs once they are used up (null: refused). */
  async startsLeft() {
    const d = await this.call("GET", "/limits"),
      l = d.limits ?? d,
      s = l.starts;
    if (!s || s.unlimited) return { left: 1e6, price: 0 };
    return {
      left: Math.min(s.day?.remaining ?? 1e6, s.hour?.remaining ?? 1e6),
      price: l.nextStartDollars ?? null,
      minute: s.minute?.remaining,
      used: s.day?.used,
      limit: s.day?.limit,
      wallet: l.wallet?.balanceDollars ?? null,
    };
  }
}
export const DOLLARS_PER_HOUR = { small: 0.018, default: 0.036, large: 0.072, xlarge: 0.2 }; // Boat list prices, 22 December 2026
