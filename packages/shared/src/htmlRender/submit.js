import { SUBMIT_METHOD, SUBMIT_STATE_METHOD } from "./protocol.ts";

export function installSubmit() {
  let available = false;
  let sequence = 0;
  let pending;
  let beforeClick;
  let disabled;

  function disableControls() {
    for (const control of document.querySelectorAll("button,input,select,textarea")) {
      if (!control.disabled) {
        disabled.add(control);
        control.disabled = true;
      }
    }
  }

  const observer = new MutationObserver(disableControls);
  function setSent(sent) {
    if (sent === Boolean(disabled)) return;
    document.documentElement.toggleAttribute("data-t3-sent", sent);
    if (sent) {
      disabled = new Set(pending?.controls);
      disableControls();
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributeFilter: ["disabled"],
      });
    } else {
      observer.disconnect();
      for (const control of disabled) control.disabled = false;
      disabled = undefined;
    }
  }

  // Capture before page handlers disable their own controls so withdrawal can restore them.
  function capture() {
    if (disabled || pending || beforeClick) return;
    beforeClick = document.querySelectorAll(
      "button:enabled,input:enabled,select:enabled,textarea:enabled",
    );
    setTimeout(() => {
      beforeClick = undefined;
    });
  }
  for (const type of ["click", "submit", "keydown"]) document.addEventListener(type, capture, true);

  window.addEventListener("message", ({ source, data }) => {
    if (source !== window.parent || data?.jsonrpc !== "2.0") return;
    if (data.method === SUBMIT_STATE_METHOD && data.params) {
      available = data.params.available === true;
      setSent(data.params.sent === true);
    } else if (pending && data.id === pending.id) {
      if (data.error) pending.reject(new Error(data.error.message || "Not sent."));
      else {
        setSent(true);
        pending.resolve();
      }
      pending = undefined;
    }
  });

  window.t3 = {
    submit(value, options) {
      return new Promise((resolve, reject) => {
        if (disabled) throw new Error("Already sent.");
        if (!available) throw new Error("Sending is not available here.");
        if (pending) throw new Error("Already sending.");
        const id = "t3-submit-" + ++sequence;
        const label = typeof options?.label === "string" ? options.label : "";
        const message = JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: SUBMIT_METHOD,
          params: { value: value ?? null, label },
        });
        if (window.parent !== window) window.parent.postMessage(JSON.parse(message), "*");
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
        else window.ReactNativeWebView.postMessage(message);
        pending = { id, resolve, reject, controls: beforeClick };
      });
    },
  };
}
