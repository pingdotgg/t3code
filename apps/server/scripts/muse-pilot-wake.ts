// This expression runs once in the owner's selected T4 Preview tab. Only the pilot's
// public origin and correlation ID cross into the page. Never include the MCP key.
export function wakeExpression(url: URL, id: string) {
  if (
    url.protocol !== "https:" ||
    !/^[a-z0-9.-]+\.ts\.net:10000$/.test(url.host) ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)
  ) {
    throw new Error("Expected a Tailscale pilot and a fresh run ID.");
  }
  const name = `T4 Sum ${id.slice(0, 6)}`;
  return `(() => {
    const path = location.pathname;
    const connector = "${name}";
    const message = "A T4 arithmetic test is ready on ${name}. Use only that connector. Call t3_bridge_inbox once as museBot. Expect one message on thread:agent-bridge containing two space-separated integers. Add those numbers. Call t3_bridge_reply once as museBot on that thread with only the decimal sum as text and done true. Stop on unexpected data or a required approval. No polling, retries or other actions.";
    const chat = document.querySelector('[aria-label="Chat messages"]');
    const inputs = document.querySelectorAll('textarea[aria-label="Message"]');
    const input = inputs[0];
    const composer = input?.parentElement?.parentElement?.parentElement;
    const valid = () => location.origin === "https://muse.ai" && location.pathname === path &&
      path.startsWith("/thread/") && chat?.isConnected && chat.innerText.toLowerCase().includes(connector.toLowerCase()) &&
      inputs.length === 1 && input.isConnected && !input.disabled && !input.readOnly &&
      composer?.isConnected && !document.querySelector('[aria-modal="true"]') &&
      !composer.querySelector('img,video,[aria-label*="Remove"]') &&
      ![...composer.querySelectorAll('input[type=file]')].some(el => el.files.length);
    if (!valid() || input.value !== "" || window.t4PilotWake?.status === "armed") return "not ready";
    const controller = new AbortController();
    const state = { status: "armed", cancel: () => controller.abort() };
    window.t4PilotWake = state;
    const stop = () => { if (state.status === "armed") state.status = "cancelled"; controller.abort(); };
    const opts = { capture: true, signal: controller.signal };
    window.addEventListener("pagehide", stop, opts);
    for (const type of ["pointerdown", "keydown", "paste", "drop"]) {
      document.addEventListener(type, stop, opts);
    }
    const timeout = setTimeout(stop, 120000);
    fetch("${url.origin}/t4-muse-pilot/ready", {
      credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: controller.signal
    }).then(async response => {
      if (!response.ok || await response.text() !== "${id}" || controller.signal.aborted ||
          !valid() || input.value !== "") return;
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      set.call(input, message);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
      const send = [...composer.querySelectorAll("button")].filter(b =>
        !b.disabled && b.getBoundingClientRect().width > 0 &&
        [b.getAttribute("aria-label"), b.title, b.innerText.trim()].includes("Send"));
      if (controller.signal.aborted || !valid() || input.value !== message || send.length !== 1) return;
      state.status = "dispatch attempted";
      send[0].click();
    }).catch(() => {}).finally(() => {
      clearTimeout(timeout);
      if (state.status === "armed") state.status = "stopped";
      controller.abort();
    });
    return state.status;
  })()`;
}
