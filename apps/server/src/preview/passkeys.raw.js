(() => {
  if (typeof PublicKeyCredential !== "function") return;
  const container = CredentialsContainer.prototype;
  for (const name of ["create", "get"]) {
    const native = container[name];
    const replacement = {
      async [name](options) {
        if (!options?.publicKey || options.mediation === "conditional") {
          return native.call(this, options);
        }
        // Headless Chromium has no prompt and can leave a request pending for hours. A page can't tell
        // whether a security key is plugged into the host, hence a deadline and not a refusal.
        const deadline = new AbortController();
        const timer = setTimeout(() => {
          const message =
            "No passkey or security key answered in this T3 Code browser tab. Choose another sign-in method, or use your own browser.";
          console.warn(message);
          deadline.abort(new DOMException(message, "NotAllowedError"));
        }, 30_000);
        try {
          const signals = options.signal ? [options.signal, deadline.signal] : [deadline.signal];
          // A spread would drop inherited and non-enumerable options, which Chromium reads.
          return await native.call(
            this,
            Object.create(options, { signal: { value: AbortSignal.any(signals) } }),
          );
        } finally {
          clearTimeout(timer);
        }
      },
    };
    container[name] = replacement[name];
  }
})();
