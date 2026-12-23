// Every part of T3 Cloud that can be switched, in one list. The defaults are what a new user gets, and nothing here has to be managed.
import { ANON } from "./boat.js";
import { NET_OPTIONS } from "./net.js";
import { GOOGLE_OPTIONS } from "./google.js";
const VENDORS = {
  anthropic: {
    name: "Anthropic",
    agent: "claudeAgent",
    base: "https://api.anthropic.com",
    head: (k) => ({ "x-api-key": k, "anthropic-version": "2023-06-01" }),
    get: "https://platform.claude.com/settings/keys",
  },
  openai: {
    name: "OpenAI",
    agent: "codex",
    base: "https://api.openai.com",
    head: (k) => ({ authorization: `Bearer ${k}` }),
    get: "https://platform.openai.com/api-keys",
  },
  gemini: {
    name: "Google Gemini",
    agent: "antigravity",
    base: "https://generativelanguage.googleapis.com",
    probe: "/v1beta/models?pageSize=1",
    head: (k) => ({ "x-goog-api-key": k }),
    get: "https://aistudio.google.com/apikey",
  },
};
export { VENDORS };
const keysOf = (which) =>
  Object.entries(VENDORS)
    .filter(([v]) => which(v))
    .map(([v, x]) => ({
      id: `key.${v}`,
      ...(v === "gemini"
        ? { group: "Agents", when: { antigravity: true } }
        : { group: "Models", when: { models: "keys" } }),
      kind: "secret",
      title: `${x.name} API key`,
      link: x.get,
      help: {
        anthropic: "Runs Claude.",
        openai: "Runs Codex.",
        gemini: "Optional. Runs Antigravity without a Google sign-in.",
      }[v],
    }));
export const OPTIONS = [
  {
    id: "models",
    group: "Models",
    kind: "choice",
    title: "Claude and GPT use",
    values: { keys: "My own API keys", proxy: "My proxy, for demos" },
    def: "keys",
    help: "A proxy runs on a computer you own and uses the logins there. For demos only: a product may not pass plan logins on.",
  },
  ...keysOf((v) => v !== "gemini"),
  {
    id: "proxyUrl",
    group: "Models",
    kind: "text",
    more: true,
    when: { models: "proxy" },
    title: "Proxy address",
    place: "https://",
    help: "Leave empty when the proxy runs on your own computer: that computer connects by itself.",
  },
  {
    id: "proxyKey",
    group: "Models",
    kind: "secret",
    more: true,
    when: { models: "proxy", proxyUrl: "*" },
    title: "Proxy key",
    help: "Only for a proxy with an address.",
  },
  ...GOOGLE_OPTIONS,
  ...keysOf((v) => v === "gemini"),
  {
    id: "remoteWork",
    group: "Work from other machines",
    kind: "switch",
    def: true,
    title: "Let my other machines start work here",
    help: "Agents on computers you linked can start threads and sub-agents in the cloud.",
  },
  {
    id: "bringBack",
    group: "Work from other machines",
    kind: "switch",
    def: true,
    title: "Bring sub-agents' edits back",
    help: "When a sub-agent changed files here, its answer says how to put those changes into the checkout it was started from. One command, and nothing is pushed.",
  },
  {
    id: "cloudToCloud",
    group: "Work from other machines",
    kind: "switch",
    def: true,
    title: "Let cloud threads use more cloud machines",
    help: "A thread here can hand work to your other cloud machines, the same way your own computers can.",
  },
  ...NET_OPTIONS,
];
export const Options = {
  /** What a setting is now. An account that already had a proxy before there was a choice keeps using it. */
  option(id) {
    const d = OPTIONS.find((o) => o.id === id),
      v = this.get("options")?.[id];
    if (v !== undefined) return v;
    return id === "models" && this.get("relay")
      ? "proxy"
      : (d?.def ?? (d?.kind === "text" ? "" : null));
  },
  options() {
    return OPTIONS.map((o) => ({
      ...o,
      ...(o.kind === "secret" ? { set: this.connected(o.id) } : { value: this.option(o.id) }),
      ...(this.optionState(o.id) ? { state: this.optionState(o.id) } : {}),
    }));
  },
  /** One short line about how it is going, where there is something to say. */
  optionState(id) {
    if (id === "models" && this.option("models") === "proxy" && !this.option("proxyUrl"))
      return this.ctx.getWebSockets("relay").some((w) => w.readyState === 1)
        ? { ok: true, text: "Your computer is connected" }
        : { ok: false, text: "Waiting for your computer" };
    if (
      id === "models" &&
      this.option("models") === "keys" &&
      !["claudeAgent", "codex"].some((a) => this.canThink(a))
    )
      return { ok: false, text: "Add a key to use Claude or GPT" };
    return id === "antigravity" ? this.googleState() : this.netState(id);
  },
  async setOption({ id, value }) {
    const o = OPTIONS.find((x) => x.id === id);
    if (!o) return { error: "There is no such option." };
    if (o.kind === "secret") {
      const v = value?.trim() || null,
        x = VENDORS[id.slice(4)];
      if (v && id.startsWith("key.")) {
        const r = await fetch(x.base + (x.probe ?? "/v1/models"), {
          headers: { ...x.head(v), "user-agent": ANON },
        }).catch(() => null);
        if (!r?.ok)
          return {
            error:
              r && [400, 401, 403].includes(r.status)
                ? `${x.name} did not accept that key.`
                : `${x.name} did not answer. Try again.`,
          };
      }
      await this.putSecret(id, v);
    } else {
      if (
        o.kind === "switch"
          ? typeof value !== "boolean"
          : o.kind === "choice"
            ? !(value in o.values)
            : typeof value !== "string" || value.length > 300
      )
        return { error: "That is not a possible value." };
      if (/Url$|Server$/.test(id) && value && !/^https?:\/\//.test(value))
        return { error: "The address has to start with https://" };
      if (id === "tailscaleTag" && value && !/^tag:[\w-]+(, *tag:[\w-]+)*$/.test(value.trim()))
        return { error: "A tag looks like tag:t3-cloud" };
      this.set("options", {
        ...(this.get("options") ?? {}),
        [id]: typeof value === "string" ? value.trim().replace(/\/+$/, "") : value,
      });
    }
    this.log(
      "option changed",
      o.kind === "secret" ? `${id} ${value ? "set" : "removed"}` : { [id]: value },
    );
    await this.optionChanged?.(id);
    this.tellConfig();
    return this.options();
  },
  /** Open apps see at once which agents they can now use. */
  tellConfig() {
    for (const s of this.q("select ws, req from subs where thread='config'"))
      this.chunk(s.ws, s.req, [{ version: 1, type: "snapshot", config: this.config() }]);
  },
  /** Whether an agent has something to think with. */
  canThink(agent) {
    if (agent === "antigravity") return !!this.googleMode();
    const v = Object.keys(VENDORS).find((k) => VENDORS[k].agent === agent);
    return (
      !v ||
      (this.option("models") === "proxy" && v !== "gemini") ||
      this.connected(`key.${v}`) ||
      !!this.env[`${v.toUpperCase()}_API_KEY`]
    );
  },
};
