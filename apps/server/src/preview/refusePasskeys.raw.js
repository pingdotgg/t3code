(() => {
  // Absent outside secure contexts.
  const container = globalThis.CredentialsContainer?.prototype;
  if (!container) return;
  const { warn } = console;
  for (const name of ["get", "create"]) {
    container[name] = new Proxy(container[name], {
      apply(target, credentials, args) {
        const options = args[0];
        const conditional = options?.mediation === "conditional";
        const allowed = options?.publicKey?.allowCredentials;
        // Chromium itself rejects these as unsupported, which sites tell apart from a cancelled prompt.
        const settles = name === "get" && (conditional || !allowed || allowed.length === 0);
        if (!options?.publicKey || options.signal?.aborted || settles)
          return Reflect.apply(target, credentials, args);
        // Pages start conditional requests by themselves, so nobody is waiting for a passkey prompt.
        if (!conditional) warn(__message__);
        return Promise.reject(new DOMException(__message__, "NotAllowedError"));
      },
    });
  }
})();
