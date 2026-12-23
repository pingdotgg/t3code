(() => {
  // Absent outside secure contexts.
  const container = globalThis.CredentialsContainer?.prototype;
  if (!container) return;
  const { warn } = console;
  for (const name of ["get", "create"]) {
    container[name] = new Proxy(container[name], {
      apply(target, credentials, args) {
        const options = args[0];
        if (!options?.publicKey || options.signal?.aborted)
          return Reflect.apply(target, credentials, args);
        // Pages start conditional requests by themselves, so nobody is waiting for a passkey prompt.
        if (options.mediation !== "conditional") warn(__message__);
        return Promise.reject(new DOMException(__message__, "NotAllowedError"));
      },
    });
  }
})();
