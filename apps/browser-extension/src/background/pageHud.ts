// Runs inside an agent tab, in the extension's isolated world, which the page's own scripts
// cannot reach. Self-contained, as `pageAgent` is: the browser serializes it.

/** Who drives the tab, and what they are doing. The worker owns it and pushes each change. */
export interface HudState {
  /** `unclaimed`: the user handed the tab over and no agent has taken it yet. */
  readonly owner: "agent" | "unclaimed";
  readonly environmentLabel: string;
  /** The operation running now, or nothing while the agent is idle. */
  readonly activity?: string;
}

export type HudCommand =
  /** `nonce` proves a "take back" came from the badge the worker drew in this tab. */
  | { readonly kind: "show"; readonly state: HudState; readonly nonce: string }
  /** Out of sight and out of the pointer's way, while the agent looks at or clicks the page. */
  | { readonly kind: "hide"; readonly hidden: boolean }
  | { readonly kind: "remove" };

/** The message the badge sends the worker when the user presses "Take back". */
export const HUD_TAKE_BACK = "t3-agent-hud:take-back";

export function pageHud(command: HudCommand, takeBackMessage: string): void {
  interface Mounted {
    readonly host: HTMLElement;
    readonly hud: HTMLElement;
    readonly environment: HTMLElement;
    readonly activity: HTMLElement;
    nonce: string;
  }
  const store = window as unknown as { __t3AgentHud?: Mounted };

  const mount = (): Mounted => {
    const host = document.createElement("div");
    host.setAttribute("data-t3-agent-hud", "");
    const root = host.attachShadow({ mode: "closed" });
    // A frame round the page says who drives it at a glance; the badge says what is happening.
    const css = `
      :host { all: initial !important; position: fixed !important; inset: 0 !important;
        z-index: 2147483647 !important; pointer-events: none !important; }
      .hud[hidden] { display: none; }
      .frame { position: fixed; inset: 0; border-radius: 0;
        box-shadow: inset 0 0 0 2px var(--tint),
          inset 0 0 18px -6px color-mix(in srgb, var(--tint) 70%, transparent); }
      .hud { --tint: #6574ff; }
      .hud.unclaimed .frame { display: none; }
      .badge { position: fixed; right: 14px; bottom: 14px; display: flex; align-items: center;
        gap: 12px; max-width: 340px; padding: 8px 8px 8px 12px; border-radius: 12px;
        background: #111113; color: #f4f4f5; pointer-events: auto;
        border: 1px solid rgba(255, 255, 255, 0.12);
        box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.4), 0 8px 24px rgba(0, 0, 0, 0.35);
        font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        -webkit-font-smoothing: antialiased; }
      .dot { display: inline-block; width: 7px; height: 7px; margin: 0 8px 1px 1px;
        vertical-align: middle; border-radius: 50%; background: var(--tint);
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--tint) 30%, transparent); }
      .hud.unclaimed .dot { background: #a1a1aa; box-shadow: none; }
      .text { display: flex; flex-direction: column; min-width: 0; }
      .text > * { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .title { font-weight: 600; letter-spacing: -0.005em; }
      .environment { color: #a1a1aa; font-weight: 400; }
      .activity { color: #a1a1aa; }
      button { flex: none; height: 28px; padding: 0 11px; border-radius: 8px; border: 0;
        cursor: pointer; background: #f4f4f5; color: #111113; font: inherit; font-weight: 600; }
      button:hover { background: #ffffff; }
      button:focus-visible { outline: 2px solid var(--tint); outline-offset: 2px; }
    `;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      root.adoptedStyleSheets = [sheet];
    } catch {
      // A browser that refuses an isolated world's stylesheet; the page's policy may block this.
      root.appendChild(document.createElement("style")).textContent = css;
    }
    const element = (tag: string, className: string, parent: Node, text = "") => {
      const made = document.createElement(tag);
      made.className = className;
      made.textContent = text;
      return parent.appendChild(made);
    };
    const hud = element("div", "hud", root);
    element("div", "frame", hud);
    const badge = element("div", "badge", hud);
    badge.setAttribute("role", "status");
    const text = element("div", "text", badge);
    const title = element("span", "title", text);
    element("span", "dot", title);
    title.append("T3 Code agent");
    const environment = element("span", "environment", title);
    const activity = element("span", "activity", text);
    const mounted: Mounted = { host, hud, environment, activity, nonce: "" };
    const takeBack = element("button", "", badge, "Take back");
    takeBack.addEventListener("click", (event) => {
      // A click the page or the agent scripted is not the user's.
      if (!event.isTrusted) return;
      const scope = globalThis as unknown as Record<
        "browser" | "chrome",
        { runtime: { sendMessage(message: unknown): unknown } } | undefined
      >;
      void (scope.browser ?? scope.chrome)?.runtime.sendMessage({
        type: takeBackMessage,
        nonce: mounted.nonce,
      });
    });
    return mounted;
  };

  if (command.kind === "remove") {
    store.__t3AgentHud?.host.remove();
    delete store.__t3AgentHud;
    return;
  }
  if (command.kind === "hide") {
    if (store.__t3AgentHud !== undefined) store.__t3AgentHud.hud.hidden = command.hidden;
    return;
  }
  const mounted = (store.__t3AgentHud ??= mount());
  mounted.nonce = command.nonce;
  mounted.environment.textContent = ` · ${command.state.environmentLabel}`;
  mounted.hud.classList.toggle("unclaimed", command.state.owner === "unclaimed");
  mounted.activity.textContent =
    command.state.owner === "unclaimed"
      ? "Waiting for an agent"
      : (command.state.activity ?? "Idle");
  // A page that rewrites its document takes the badge out with the rest.
  if (!mounted.host.isConnected) document.documentElement.appendChild(mounted.host);
}
