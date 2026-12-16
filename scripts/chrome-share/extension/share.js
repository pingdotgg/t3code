const form = document.querySelector("form");
const input = document.querySelector("input");
const statusLine = document.querySelector("[role=status]");
async function load() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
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
  const submit = document.querySelector("button");
  include.onchange = async () => {
    preview.hidden = notice.hidden = true;
    delete details.outline;
    preview.textContent = "";
    if (!include.checked) return;
    submit.disabled = include.disabled = true;
    statusLine.textContent = "Reading this page…";
    try {
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: collectOutline,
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
    }
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    form.hidden = true;
    try {
      const reply = await chrome.runtime.sendNativeMessage("dev.t3code.share_tab", {
        ...details,
        code: input.value.toLowerCase(),
      });
      if (!reply.ok) throw new Error();
      statusLine.textContent = "Shared once.";
    } catch {
      statusLine.textContent = "Unable to share. Check the code and native host, then try again.";
      form.hidden = false;
      input.focus();
    }
  };
}
load().catch(() => {
  statusLine.textContent = "Only HTTP and HTTPS tabs can be shared.";
});

// Executed in Chrome's isolated world, in the main frame only.
function collectOutline(expectedUrl) {
  if (location.href !== expectedUrl) return null;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const lines = [];
  let length = 0;
  for (let n = 0; n < 15000 && length < 5980; n++) {
    const node = walker.nextNode();
    if (!node) break;
    const el = node.parentElement;
    if (
      !el ||
      el.closest(
        "script,style,template,noscript,textarea,input,select,[hidden],[inert],[aria-hidden=true],[role=textbox]",
      ) ||
      el.isContentEditable
    )
      continue;
    const text = node.data.slice(0, 6000).replace(/\s+/g, " ").trim();
    if (
      !text ||
      !el.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
        contentVisibilityAuto: true,
      })
    )
      continue;
    const role = el.closest(
      "h1,h2,h3,h4,h5,h6,a,button,label,th,li,[role=heading],[role=link],[role=button]",
    );
    const line = role ? "[" + (role.getAttribute("role") || role.localName) + "] " + text : text;
    lines.push(line);
    length += line.length + 1;
  }
  const result = lines.join("\n");
  return length >= 5980 ? result.slice(0, 5980) + "\n[… truncated]" : result;
}
