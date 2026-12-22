// Each user's own Boat and GitHub accounts. Kept encrypted in that user's Hub, used only here, never sent to a machine.
import { ANON } from "./boat.js";
const enc = new TextEncoder(),
  dec = new TextDecoder(),
  b64 = (u) => btoa(String.fromCharCode(...u)),
  un = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const Account = {
  async vaultKey() {
    return (this.vault ??= await crypto.subtle.importKey(
      "raw",
      await crypto.subtle.digest(
        "SHA-256",
        enc.encode(`vault|${this.env.SESSION_KEY}|${this.ctx.id.name}`),
      ),
      "AES-GCM",
      false,
      ["encrypt", "decrypt"],
    ));
  },
  async putSecret(name, value) {
    this.secrets.delete(name);
    if (value === null) return void this.q("delete from kv where k=?", `secret:${name}`);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    this.set(`secret:${name}`, {
      iv: b64(iv),
      data: b64(
        new Uint8Array(
          await crypto.subtle.encrypt(
            { name: "AES-GCM", iv },
            await this.vaultKey(),
            enc.encode(value),
          ),
        ),
      ),
    });
  },
  async secret(name) {
    if (this.secrets.has(name)) return this.secrets.get(name);
    const s = this.get(`secret:${name}`);
    if (!s) return null;
    const v = dec.decode(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: un(s.iv) },
        await this.vaultKey(),
        un(s.data),
      ),
    );
    this.secrets.set(name, v);
    return v;
  },
  connected(name) {
    return !!this.get(`secret:${name}`);
  },
  /** What the account page shows. No secret ever leaves. */
  async account() {
    const boat = this.connected("boat")
        ? await this.boat.plan().catch((e) => ({
            problem:
              e.status === 401 || e.status === 403
                ? "Boat no longer accepts this key."
                : "Boat did not answer.",
          }))
        : null,
      gh = this.get("github");
    return {
      boat: boat && {
        ...boat,
        image: this.get("building") ? "building" : this.get("base") ? "ready" : "missing",
      },
      github: this.connected("github") ? { login: gh?.login ?? null } : null,
    };
  },
  /** Checks a key by using it, then keeps it. The first Boat key also starts building that account's machine image. */
  async connect({ boat, github }) {
    if (boat) {
      const plan = await this.boat.plan(boat.trim()).catch((e) => ({
        error:
          e.status === 401 || e.status === 403
            ? "Boat did not accept that key."
            : "Boat did not answer. Try again.",
      }));
      if (plan.error) return plan;
      await this.putSecret("boat", boat.trim());
      this.set("budget", null);
      this.log("boat account connected", plan.plan ?? "");
      if (!this.get("base") && !this.get("building"))
        this.ctx.waitUntil(this.setup().catch((e) => this.log("setup failed", String(e.message))));
    }
    if (github) {
      const r = await fetch("https://api.github.com/user", {
        headers: {
          authorization: `Bearer ${github.trim()}`,
          "user-agent": ANON,
          accept: "application/vnd.github+json",
        },
      });
      if (!r.ok)
        return {
          error:
            r.status === 401
              ? "GitHub did not accept that sign-in."
              : "GitHub did not answer. Try again.",
        };
      const u = await r.json();
      await this.putSecret("github", github.trim());
      this.set("github", { login: u.login, id: u.id });
      this.set("git", {
        name: u.name || u.login,
        email: `${u.id}+${u.login}@users.noreply.github.com`,
      });
      this.repoCache = null;
      this.log("github connected", u.login);
    }
    return this.account();
  },
};
