importScripts("outline.js");
chrome.action.onClicked.addListener((tab) => {
  void chrome.sidePanel.open({ windowId: tab.windowId }).then(() => {
    chrome.runtime.sendMessage({ action: "granted", windowId: tab.windowId }).catch(() => {});
  });
});
function checkHost() {
  return chrome.runtime.sendNativeMessage("dev.t3code.share_tab", { action: "probe" }).then(
    (reply) => reply?.ok === true,
    () => false,
  );
}
chrome.runtime.onInstalled.addListener(() => {
  void checkHost();
});
chrome.runtime.onStartup.addListener(() => {
  void checkHost();
});
const sessions = new Map();
function stop(tabId) {
  const session = sessions.get(tabId);
  if (!session) return;
  sessions.delete(tabId);
  session.port.disconnect();
  session.respond?.({ active: false });
  clearTimeout(session.timer);
  chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
  chrome.runtime.sendMessage({ action: "ended", tabId }).catch(() => {});
}
chrome.tabs.onRemoved.addListener((id) => stop(id));
chrome.tabs.onReplaced.addListener((_, oldId) => stop(oldId));
chrome.tabs.onUpdated.addListener((id, change) => {
  if (change.status === "loading" || change.url !== undefined) stop(id);
});
async function refresh(session) {
  const { tabId, url, documentId, code, port, info } = session;
  const target = { tabId, documentIds: [documentId] };
  const [frame] = await chrome.scripting.executeScript({
    target,
    func: (expected) => (location.href === expected ? document.title.slice(0, 256) : null),
    args: [url],
  });
  if (frame?.result == null || Date.now() >= info.until) throw Error();
  const data = { code, origin: info.origin, title: frame.result };
  if (info.outline) {
    const [text] = await chrome.scripting.executeScript({
      target,
      func: globalThis.collectOutline,
      args: [url],
    });
    if (typeof text?.result !== "string") throw Error();
    data.outline = text.result;
  }
  if (sessions.get(tabId) === session) port.postMessage(data);
}
async function connect(msg, respond) {
  const { tabId, url, details, code } = msg;
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => location.href,
  });
  if (
    !frame?.documentId ||
    frame.result !== url ||
    frame.documentId !== msg.documentId ||
    new URL(url).origin !== details.origin ||
    sessions.has(tabId)
  )
    throw Error();
  const port = chrome.runtime.connectNative("dev.t3code.share_tab");
  const info = {
    thread: msg.thread,
    sessionId: crypto.randomUUID(),
    origin: details.origin,
    outline: details.outline !== undefined,
    until: Date.now() + 900000,
    active: false,
  };
  const session = { tabId, url, documentId: frame.documentId, code, port, info, respond };
  sessions.set(tabId, session);
  const end = () => {
    if (sessions.get(tabId) === session) stop(tabId);
  };
  session.timer = setTimeout(end, 900000);
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    end();
  });
  port.onMessage.addListener(({ action }) => {
    if (sessions.get(tabId) !== session) return;
    if (action === "connected") {
      info.active = true;
      chrome.action.setBadgeText({ tabId, text: "ON" }).catch(end);
      respond(info);
      delete session.respond;
    } else if (action === "read" && info.active) refresh(session).catch(end);
  });
  port.postMessage({ ...details, live: true, code });
}
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (sender.url !== chrome.runtime.getURL("share.html")) return;
  if (msg.action === "probe") {
    checkHost().then(respond);
    return true;
  }
  if (msg.action === "sessions") {
    respond(
      Array.from(sessions, ([tabId, session]) => ({ tabId, ...session.info })).filter(
        (s) => s.active,
      ),
    );
    return;
  }
  if (msg.action === "connect") {
    connect(msg, respond).catch(() => respond({ active: false }));
    return true;
  }
  if (msg.action === "stop" && sessions.get(msg.tabId)?.info.sessionId === msg.sessionId)
    stop(msg.tabId);
  respond(sessions.get(msg.tabId)?.info ?? { active: false });
});
