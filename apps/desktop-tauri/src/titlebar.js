if (window === window.top) {
  const updateActivity = () => {
    document.documentElement?.toggleAttribute(
      "data-tauri-inactive",
      document.hidden || !document.hasFocus(),
    );
  };
  window.addEventListener("focus", updateActivity);
  window.addEventListener("blur", updateActivity);
  document.addEventListener("visibilitychange", updateActivity);
  document.addEventListener("DOMContentLoaded", updateActivity, { once: true });

  const action = (command) => window.__TAURI_INTERNALS__.invoke("plugin:window|" + command);
  document.addEventListener("mousedown", (event) => {
    const target = event.target;
    if (
      event.button !== 0 ||
      event.defaultPrevented ||
      !(target instanceof Element) ||
      !target.closest(".drag-region") ||
      target.closest(
        'a,button,input,textarea,select,[role="button"],[role="tab"],[contenteditable],[data-drag-region-clipped-no-drag]',
      )
    ) {
      return;
    }
    event.preventDefault();
    void action(event.detail === 2 ? "toggle_maximize" : "start_dragging");
  });

  if (!navigator.platform.startsWith("Mac")) {
    document.addEventListener("DOMContentLoaded", () => {
      const controls = document.createElement("div");
      controls.style.cssText = "position:fixed;right:0;top:0;z-index:1000;display:flex";
      for (const [symbol, command] of [
        ["−", "minimize"],
        ["□", "toggle_maximize"],
        ["×", "close"],
      ]) {
        const button = document.createElement("button");
        button.textContent = symbol;
        button.style.cssText = "width:40px;height:40px;font-size:18px";
        button.onclick = () => action(command);
        controls.append(button);
      }
      document.body.append(controls);
      document.documentElement.classList.add("wco");
      document.documentElement.style.setProperty("--workspace-native-controls-inset", "132px");
      document.documentElement.style.setProperty("--workspace-controls-right", "132px");
    });
  }
}
