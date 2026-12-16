const $ = (selector) => document.querySelector(selector);
const host = "dev.t3code.share_tab";
const include = $("#include");
const preview = $("pre");
let windowId,
  current,
  port,
  pending = [],
  connected = [],
  generation = 0,
  busy = false,
  loading = false,
  lastList;
function status(message, error = false) {
  $("#status").textContent = message;
  $("#status").classList.toggle("error", error);
}
function element(tag, text) {
  const n = document.createElement(tag);
  n.textContent = text;
  return n;
}
function draw() {
  const list = $("#requests");
  const blocked = !current || loading || busy;
  const key = JSON.stringify([pending, connected, blocked, current?.id]);
  if (lastList === key) return;
  lastList = key;
  list.replaceChildren();
  $("#empty").hidden = pending.length > 0;
  for (const request of pending) {
    const card = document.createElement("article");
    const button = element(
      "button",
      request.live ? "Allow repeated reads for 15 min" : "Share once",
    );
    button.className = "primary";
    button.disabled = blocked || (request.live && connected.some((s) => s.tabId === current?.id));
    button.onclick = () => approve(request);
    card.append(
      element("small", request.project),
      element("strong", request.thread),
      element(
        "small",
        [request.threadId.slice(0, 8), "Expires " + time(request.expiresAt)]
          .filter(Boolean)
          .join(" · "),
      ),
      element(
        "p",
        request.live
          ? "T3 can read this tab again, even in the background. An included outline updates on each read."
          : "T3 receives one snapshot of the details above.",
      ),
      button,
    );
    list.append(card);
  }
  $("#connected").hidden = !connected.length;
  $("#sessions").replaceChildren(
    ...connected.map((s) => {
      const card = document.createElement("article");
      const button = element("button", "Disconnect");
      button.onclick = async () => {
        await chrome.runtime.sendMessage({
          action: "stop",
          tabId: s.tabId,
          sessionId: s.sessionId,
        });
        status("Disconnected.");
        await sessions();
      };
      card.append(
        element("strong", s.thread),
        element("p", s.origin),
        element("p", (s.outline ? "With outline" : "Title and site") + " · Until " + time(s.until)),
        button,
      );
      return card;
    }),
  );
}
function time(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}
async function sessions() {
  connected = await chrome.runtime.sendMessage({ action: "sessions" });
  draw();
}
function poll() {
  if (document.hidden) return;
  if (!port) {
    const channel = chrome.runtime.connectNative(host);
    port = channel;
    channel.onMessage.addListener((reply) => {
      if (port !== channel) return;
      pending = reply.requests ?? [];
      $("#empty").textContent = reply.error
        ? "Could not check T3. Try Refresh."
        : "No pending requests. Ask T3 to read this Chrome tab.";
      draw();
    });
    channel.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (port !== channel) return;
      port = undefined;
      pending = [];
      $("#empty").textContent = "Native host unavailable. Check Settings → Tools in T3.";
      draw();
    });
  }
  port.postMessage({ action: "list" });
  void sessions();
}
async function inspect() {
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  if (!tab?.id || !/^https?:\/\//.test(tab.url ?? "")) throw Error();
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => ({
      url: location.href,
      title: document.title.slice(0, 256),
      origin: location.origin,
    }),
  });
  if (!frame?.documentId || frame.result?.url !== tab.url) throw Error();
  return { id: tab.id, documentId: frame.documentId, ...frame.result };
}
async function load() {
  const turn = ++generation;
  current = undefined;
  loading = false;
  include.checked = false;
  preview.hidden = true;
  preview.textContent = "";
  $("#option").hidden = true;
  $("#origin").textContent = "";
  $("#title").textContent = "Checking tab…";
  $("#hint").textContent = "";
  draw();
  try {
    const tab = await inspect();
    if (turn !== generation) return;
    current = tab;
    $("#title").textContent = tab.title || "Untitled";
    $("#origin").textContent = tab.origin;
    $("#option").hidden = false;
    $("#hint").textContent = "Only the title and site will be shared.";
  } catch {
    if (turn !== generation) return;
    $("#title").textContent = "Choose a webpage";
    $("#hint").textContent =
      "On an HTTP or HTTPS page, press Alt+Shift+Y or click T3 Share Tab to grant access to this tab.";
  }
  draw();
}
include.onchange = async () => {
  const tab = current;
  if (!tab) return;
  preview.hidden = true;
  preview.textContent = "";
  delete tab.outline;
  if (!include.checked) {
    $("#hint").textContent = "Only the title and site will be shared.";
    return;
  }
  loading = true;
  draw();
  include.disabled = true;
  try {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: tab.id, documentIds: [tab.documentId] },
      func: globalThis.collectOutline,
      args: [tab.url],
    });
    if (tab !== current) return;
    if (typeof frame?.result !== "string") throw Error();
    tab.outline = frame.result;
    preview.textContent = tab.outline;
    preview.hidden = false;
    $("#hint").textContent = "Review the entire outline before sharing.";
  } catch {
    if (tab === current) {
      include.checked = false;
      status("Outline unavailable. Only title and site can be shared.", true);
    }
  } finally {
    include.disabled = false;
    if (tab === current) {
      loading = false;
      draw();
    }
  }
};
async function approve(request) {
  const tab = current;
  if (!tab || busy || loading || !pending.some((r) => r.code === request.code)) return;
  busy = true;
  include.disabled = true;
  draw();
  status("Checking tab…");
  try {
    const check = await inspect();
    if (
      tab !== current ||
      check.id !== tab.id ||
      check.documentId !== tab.documentId ||
      check.url !== tab.url ||
      check.title !== tab.title
    ) {
      await load();
      status("The page changed. Review the new tab and try again.", true);
      return;
    }
    const details = {
      title: tab.title,
      origin: tab.origin,
      ...(tab.outline === undefined ? {} : { outline: tab.outline }),
    };
    const code = request.code;
    if (request.live) {
      const result = await chrome.runtime.sendMessage({
        action: "connect",
        tabId: tab.id,
        url: tab.url,
        documentId: tab.documentId,
        details,
        code,
        thread: request.thread,
      });
      if (!result?.active) throw Error();
    } else {
      const result = await chrome.runtime.sendNativeMessage(host, { ...details, code });
      if (!result?.ok) throw Error();
    }
    pending = pending.filter((r) => r.code !== code);
    status((request.live ? "Connected to " : "Shared once with ") + request.thread + ".");
    await load();
  } catch {
    status(
      "Could not share. Check that the request is still pending and the tab is accessible, then try again.",
      true,
    );
  } finally {
    busy = false;
    include.disabled = false;
    draw();
    poll();
  }
}
async function start() {
  windowId = (await chrome.windows.getCurrent()).id;
  chrome.tabs.onActivated.addListener((info) => {
    if (info.windowId === windowId) void load();
  });
  chrome.tabs.onUpdated.addListener((id, change, tab) => {
    if (tab.windowId === windowId && tab.active && (change.url || change.status)) void load();
  });
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.action === "granted" && msg.windowId === windowId) void load();
    if (msg.action === "ended") void sessions();
  });
  $("#refresh").onclick = () => {
    void load();
    poll();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      const old = port;
      port = undefined;
      old?.disconnect();
    } else {
      void load();
      poll();
    }
  });
  void chrome.runtime.sendMessage({ action: "probe" });
  void load();
  poll();
  setInterval(poll, 2000);
}
// Unpacked upgrades can serve new files while Chrome still uses the old popup manifest.
if (chrome.runtime.getManifest().action?.default_popup) {
  document.body.style.width = "320px";
  const reload = element("button", "Reload extension");
  reload.className = "primary";
  reload.onclick = () => chrome.runtime.reload();
  document.body.replaceChildren(
    element("h1", "Switch to the side panel"),
    element(
      "p",
      "Keep Developer mode on and reload T3 Share Tab once to finish updating. This closes the popup and disconnects any shared tabs.",
    ),
    reload,
    element("p", "Then open a webpage and press Alt+Shift+Y again."),
  );
  reload.focus();
} else {
  void start();
}
