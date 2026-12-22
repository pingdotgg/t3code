if (window === window.top) {
  window.tauriBridge = {
    pickFolder: (options) =>
      window.__TAURI_INTERNALS__.invoke("plugin:dialog|open", {
        options: { directory: true, defaultPath: options?.initialPath },
      }),
  };
}
