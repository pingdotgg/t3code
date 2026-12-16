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
  form.onsubmit = async (event) => {
    event.preventDefault();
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
