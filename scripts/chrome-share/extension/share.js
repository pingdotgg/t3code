const form = document.querySelector("form");
const input = document.querySelector("input");
const statusLine = document.querySelector("[role=status]");
async function load() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const current = await chrome.runtime.sendMessage({ action: "status", tabId: tab.id });
  if (current?.active) {
    document.querySelector("#origin").textContent = current.origin;
    showConnection(tab.id, current);
    return;
  }
  void chrome.runtime.sendMessage({ action: "probe" }).then((ok) => {
    if (!ok && !statusLine.textContent)
      statusLine.textContent = "Native host unavailable. Check T3 Settings → Tools.";
  });
  const url = new URL(tab.url);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error();
  const details = { origin: url.origin, title: (tab.title ?? "").slice(0, 256) };
  document.querySelector("#origin").textContent = details.origin;
  document.querySelector("#title").textContent = details.title;
  form.hidden = false;
  input.focus();
  const include = document.querySelector("#include");
  const preview = document.querySelector("pre");
  const notice = document.querySelector("#notice");
  const submit = form.querySelector("button");
  const live = document.querySelector("#live");
  live.onchange = () => {
    document.querySelector("#warning").hidden = !live.checked;
    submit.textContent = live.checked ? "Connect for 15 minutes" : "Share once";
  };
  include.onchange = async () => {
    preview.hidden = notice.hidden = true;
    delete details.outline;
    preview.textContent = "";
    if (!include.checked) return;
    const restoreFocus = document.activeElement === include;
    submit.disabled = include.disabled = true;
    statusLine.textContent = "Reading this page…";
    try {
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: globalThis.collectOutline,
        args: [tab.url],
      });
      if (!frame.result) throw new Error();
      details.outline = frame.result;
      preview.textContent = details.outline;
      preview.hidden = notice.hidden = false;
      statusLine.textContent = "";
    } catch {
      include.checked = false;
      statusLine.textContent = "No outline available. You can still share the title and site.";
    } finally {
      submit.disabled = include.disabled = false;
      if (restoreFocus && document.activeElement === document.body) include.focus();
    }
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    form.hidden = true;
    try {
      if (live.checked) {
        const result = await chrome.runtime.sendMessage({
          action: "connect",
          tabId: tab.id,
          url: tab.url,
          details,
          code: input.value.toLowerCase(),
        });
        if (!result?.active) throw Error();
        showConnection(tab.id, result);
        return;
      }
      const reply = await chrome.runtime.sendNativeMessage("dev.t3code.share_tab", {
        ...details,
        code: input.value.toLowerCase(),
      });
      if (!reply.ok) throw new Error();
      statusLine.textContent = "Shared once.";
    } catch {
      statusLine.textContent =
        "Unable to share. Check the code, sharing mode and native host, then try again.";
      form.hidden = false;
      input.focus();
    }
  };
}
load().catch(() => {
  statusLine.textContent = "Only HTTP and HTTPS tabs can be shared.";
});

function showConnection(tabId, current) {
  const stop = document.querySelector("#stop");
  const end = () => {
    statusLine.textContent = "Disconnected. Reopen to share again.";
    stop.hidden = true;
  };
  statusLine.textContent =
    "Connected until " +
    new Date(current.until).toLocaleTimeString() +
    ". " +
    (current.outline ? "Page outline included." : "Title and site only.");
  stop.hidden = false;
  stop.focus();
  stop.onclick = async () => {
    await chrome.runtime.sendMessage({ action: "stop", tabId });
    end();
  };
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.action === "ended" && msg.tabId === tabId) end();
  });
}
